import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { test } from 'node:test';
import vector from '../fixtures/cart-line-v3.json' with { type: 'json' };
import {
  type AuthorizationSigner,
  carrierBytes,
  carrierChars,
  DOMAIN_V3,
  decodeLineCarrierV3,
  decodePrefixV3,
  depthForCount,
  EMPTY_SLOT_V3,
  encodeHeaderV3,
  issueLineSetV3,
  LEAF_LABEL_V3,
  type LineRecordV3,
  leafHashV3,
  linearLineRecordsV3,
  lineCarrierIncludedV3,
  lineRefV3,
  merkleProofV3,
  merkleRootV3,
  nodeHashV3,
  PREFIX_V3_CHARS,
  proofRootV3,
  signedForV3,
  verifyLineSetV3,
} from '../src/line-v3.ts';

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing fixture value');
  return value;
}
const publicKey = Buffer.from(vector.publicHex, 'hex');

test('committed vectors are exactly what the production TypeScript issuer generates', () => {
  execFileSync(process.execPath, [
    new URL('../fixtures/generate-line-v3-vectors.mts', import.meta.url).pathname,
    '--check',
  ]);
  assert.equal(DOMAIN_V3.toString('hex'), vector.domainHex);
  assert.equal(LEAF_LABEL_V3.toString('hex'), vector.leafLabelHex);
  assert.equal(EMPTY_SLOT_V3.toString('hex'), vector.emptySlotHex);
});

test('every line decodes, is included and verifies alone, in any subset and order', () => {
  for (const entry of vector.cases) {
    const n = entry.records.length;
    assert.equal(entry.header.count, n);
    assert.equal(encodeHeaderV3(entry.header).toString('hex'), entry.headerHex, entry.name);
    assert.equal(merkleRootV3(entry.records).toString('hex'), entry.header.rootHex, entry.name);
    for (const [i, carrier] of entry.carriers.entries()) {
      assert.equal(carrier.length, carrierChars(depthForCount(n), entry.header.flags));
      assert.equal(carrier.slice(0, PREFIX_V3_CHARS), entry.prefix);
      const decoded = decodeLineCarrierV3(carrier);
      assert.deepEqual(decoded.header, entry.header);
      assert.deepEqual(decoded.record, entry.records[i]);
      assert.deepEqual(
        decoded.proof.map((p) => p.toString('hex')),
        entry.proofHex[i],
      );
      assert.equal(leafHashV3(decoded.record).toString('hex'), entry.leafHex[i]);
      assert.equal(lineCarrierIncludedV3(decoded), true);
      assert.equal(lineRefV3(entry.header.setHex, i), entry.refs[i]);
      assert.deepEqual(verifyLineSetV3([carrier], publicKey).records, [entry.records[i]]);
    }
    assert.equal(verifyLineSetV3(entry.carriers, publicKey).records.length, n);
    const subset = entry.carriers.filter((_, i) => i % 2 === 1).reverse();
    if (subset.length) assert.equal(verifyLineSetV3(subset, publicKey).records.length, subset.length);
    assert.deepEqual(decodePrefixV3(entry.prefix).header, entry.header);
  }
});

test('every shared negative vector is rejected by the TypeScript set verifier', () => {
  assert.ok(vector.negatives.length >= 40);
  for (const negative of vector.negatives) {
    const carriers = negative.lines.map((line) => line.carrier);
    // Context, day and observed price are caller checks; every vector also fails structure, inclusion or signature.
    assert.throws(() => verifyLineSetV3(carriers, publicKey), negative.name);
  }
});

test('the signed flag fixes the carrier length; both kinds of record have their own lengths at every depth', () => {
  const lengths = (flags: number) => [0, 1, 2, 3, 4, 5].map((depth) => carrierChars(depth, flags));
  assert.deepEqual(lengths(0), [259, 302, 344, 387, 430, 472]);
  assert.deepEqual(lengths(1), [270, 312, 355, 398, 440, 483]);
  assert.deepEqual(lengths(3), lengths(1));
  assert.equal(carrierBytes(0, 1) - carrierBytes(0, 0), 8);
  assert.throws(() => carrierBytes(0, 2), /flags/);
  assert.throws(() => encodeHeaderV3({ ...must(vector.cases[0]).header, flags: 2 }), /flags/);
  for (const { header, records } of vector.cases)
    assert.equal(
      records.every((record) => (record as LineRecordV3).baseMinor !== undefined),
      header.flags !== 0,
    );
  for (const country of vector.countries)
    assert.ok(
      verifyLineSetV3(
        country.lines.map((line) => line.carrier),
        publicKey,
      ).records.length,
      country.name,
    );
});

test('a split signed line verifies once per identical carrier; a different carrier on its index rejects', () => {
  assert.ok(vector.splits.length >= 9);
  for (const split of vector.splits) {
    const carriers = split.lines.map((line) => line.carrier);
    if (split.typescript === 'reject') {
      assert.throws(() => verifyLineSetV3(carriers, publicKey), split.name);
      continue;
    }
    // One record per carrier, in input order: callers check each part's variant, price and quantity.
    const { records } = verifyLineSetV3(carriers, publicKey);
    assert.deepEqual(
      records.map((record) => record.variantId),
      split.lines.map((line) => decodeLineCarrierV3(line.carrier).record.variantId),
      split.name,
    );
  }
});

test('proofs are bound to the signed line count, index path and hash domains', () => {
  const entry = must(vector.cases.find((c) => c.name === 'five_lines'));
  const records = entry.records;
  const proof = merkleProofV3(records, 3);
  assert.equal(proofRootV3(must(records[3]), proof, 5).toString('hex'), entry.header.rootHex);
  assert.throws(() => proofRootV3(must(records[3]), proof.slice(1), 5), /proof length/);
  assert.throws(() => proofRootV3(must(records[3]), [...proof, must(proof[0])], 5), /proof length/);
  assert.throws(() => proofRootV3({ ...must(records[3]), index: 5 }, proof, 5), /index outside/);
  assert.notEqual(proofRootV3({ ...must(records[3]), index: 2 }, proof, 5).toString('hex'), entry.header.rootHex);
  // Tags separate leaves, nodes and padding: the same bytes never collide across roles.
  const leaf = leafHashV3(must(records[0]));
  assert.notDeepEqual(leaf, EMPTY_SLOT_V3);
  assert.notDeepEqual(nodeHashV3(leaf, leaf), leaf);
  assert.notDeepEqual(nodeHashV3(leaf, EMPTY_SLOT_V3), nodeHashV3(EMPTY_SLOT_V3, leaf));
  assert.deepEqual(
    leaf,
    createHash('sha512-256')
      .update(Buffer.concat([Buffer.of(0), LEAF_LABEL_V3, Buffer.from(must(entry.recordHex[0]), 'hex')]))
      .digest(),
  );
  for (const [count, depth] of [
    [1, 0],
    [2, 1],
    [3, 2],
    [4, 2],
    [5, 3],
    [16, 4],
    [17, 5],
    [32, 5],
  ] as const)
    assert.equal(depthForCount(count), depth);
  for (const count of [0, 33, 1.5, -1]) assert.throws(() => depthForCount(count));
});

test('issuer signs domain-separated header bytes once and refuses incomplete or unbounded sets', async () => {
  const seed = createHash('sha256').update('Insignia cart-line v3 issuer test').digest();
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const raw = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32);
  const messages: Buffer[] = [];
  const window = { firstValidDay: 20800, lastValidDay: 20802 };
  const signer: AuthorizationSigner = {
    signLineSet: async ({ keyId, message }) => {
      messages.push(message);
      return { keyId, publicKeyFingerprint: 'synthetic', ...window, signature: sign(null, message, key) };
    },
  };
  const claims = {
    keyId: 7,
    generationHex: '11'.repeat(16),
    epoch: 4,
    quoteHex: '22'.repeat(16),
    setHex: '33'.repeat(16),
    currency: 'EUR',
    exponent: 2,
    country: 'DE',
    marketId: '42',
    validThroughDay: 20802,
  };
  const records: LineRecordV3[] = [
    { index: 0, variantId: '1', unitMinor: '100' },
    { index: 1, variantId: '1', unitMinor: '150' },
    { index: 2, variantId: '2', unitMinor: '0' },
  ];
  const issued = await issueLineSetV3(claims, records, 20800, signer);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0], Buffer.concat([DOMAIN_V3, encodeHeaderV3(issued.header)]));
  assert.equal(verifyLineSetV3(issued.carriers, raw).records.length, 3);
  assert.equal(issued.header.flags, 0);
  const withBase = records.map((record) => ({ ...record, baseMinor: '90' }));
  const based = await issueLineSetV3(claims, withBase, 20800, signer);
  assert.equal(based.header.flags, 1);
  assert.deepEqual(verifyLineSetV3(based.carriers, raw).records, withBase);
  const forCompany = await issueLineSetV3({ ...claims, companyLocationId: '77' }, withBase, 20800, signer);
  assert.equal(forCompany.header.flags, 3);
  assert.deepEqual(verifyLineSetV3(forCompany.carriers, raw).records, withBase);
  for (const [companyLocationId, own, company] of [
    [undefined, true, false],
    ['77', false, true],
    ['42', false, false],
  ] as const) {
    const context = { country: 'DE', marketId: '42', ...(companyLocationId && { companyLocationId }) };
    assert.equal(signedForV3(based.header, context), own);
    assert.equal(signedForV3(forCompany.header, context), company);
    assert.equal(signedForV3(forCompany.header, { ...context, country: 'FR' }), false);
  }
  messages.length = 1;
  await assert.rejects(issueLineSetV3({ ...claims, companyLocationId: '77' }, records, 20800, signer), /base prices/);
  for (const mixed of [
    [must(withBase[0]), ...records.slice(1)],
    [must(records[0]), ...withBase.slice(1)],
  ])
    await assert.rejects(issueLineSetV3(claims, mixed, 20800, signer), /base price/);
  await assert.rejects(issueLineSetV3(claims, [{ ...must(records[0]), baseMinor: '1.5' }], 20800, signer));
  await assert.rejects(issueLineSetV3(claims, records, 20799, signer), /D\+2/);
  await assert.rejects(issueLineSetV3(claims, [], 20800, signer));
  await assert.rejects(issueLineSetV3(claims, [must(records[1]), must(records[0])], 20800, signer), /index-ordered/);
  await assert.rejects(
    issueLineSetV3(claims, [{ ...must(records[0]), variantId: '0' }], 20800, signer),
    /zero variant/,
  );
  await assert.rejects(issueLineSetV3(claims, [{ ...must(records[0]), unitMinor: '-1' }], 20800, signer));
  await assert.rejects(issueLineSetV3({ ...claims, currency: 'XXX' }, records, 20800, signer));
  assert.equal(messages.length, 1, 'no rejected set reached the signer');
  // The signer's key must cover all three days.
  for (const short of [{ firstValidDay: 20801 }, { lastValidDay: 20801 }]) {
    const late = async (input: Parameters<typeof signer.signLineSet>[0]) => ({
      ...(await signer.signLineSet(input)),
      ...short,
    });
    await assert.rejects(issueLineSetV3(claims, records, 20800, { signLineSet: late }), /key validity/);
  }
});

test('issuance carries the same records that were committed before requesting a signature', async () => {
  const entry = must(vector.cases.find(({ records }) => records.length === 5));
  const records = entry.records.map((record) => ({ ...record }));
  const issued = await issueLineSetV3(entry.header, records, entry.header.validThroughDay - 2, {
    async signLineSet() {
      must(records[0]).unitMinor = '999';
      records.pop();
      return {
        keyId: entry.header.keyId,
        publicKeyFingerprint: 'synthetic',
        firstValidDay: entry.header.validThroughDay - 2,
        lastValidDay: entry.header.validThroughDay,
        signature: Buffer.from(entry.signatureHex, 'hex'),
      };
    },
  });
  assert.deepEqual(issued.carriers, entry.carriers);
  assert.deepEqual(verifyLineSetV3(issued.carriers, publicKey).records, entry.records);
});

test('v3 issuance refuses quantity-dependent economics', () => {
  const group = {
    setupMinor: '0',
    setupComponents: [],
    unitComponents: [{ selectedMinQuantity: null }],
    customizationUnitMinor: '100',
    variants: [
      { variantId: '700', contextualBaseMinor: '150' },
      { variantId: '701', contextualBaseMinor: '150' },
    ],
  };
  const line = (index: number, extra: Record<string, unknown> = {}) => ({
    lineIndex: index,
    variantId: String(700 + index),
    quantity: 3,
    unitPriceMinor: '250',
    setupPerUnitMinor: '0',
    lineTotalMinor: '750',
    canonicalIdentitySha256: 'a'.repeat(64),
    productId: '1',
    ...extra,
  });
  assert.deepEqual(linearLineRecordsV3({ groups: [group], lines: [line(0), line(1)] }, false), [
    { index: 0, variantId: '700', unitMinor: '250' },
    { index: 1, variantId: '701', unitMinor: '250' },
  ]);
  for (const bad of [
    { groups: [{ ...group, setupMinor: '1' }], lines: [line(0)] },
    { groups: [{ ...group, setupComponents: [{}] }], lines: [line(0)] },
    { groups: [{ ...group, unitComponents: [{ selectedMinQuantity: 10 }] }], lines: [line(0)] },
    { groups: [group], lines: [line(0, { setupPerUnitMinor: '1' })] },
    { groups: [group], lines: [line(0, { lineTotalMinor: '751' })] },
    { groups: [group], lines: [line(0), line(1, { variantId: '700' })] },
    { groups: [group], lines: [line(1)] },
  ])
    assert.throws(() => linearLineRecordsV3(bad as never, false), /linear|ordered/);
});

test('a record signs the garment price its own quoted line was calculated from', () => {
  const group = (customizationUnitMinor: string, variants: Record<string, string>) => ({
    setupMinor: '0',
    setupComponents: [],
    unitComponents: [],
    customizationUnitMinor,
    variants: Object.entries(variants).map(([variantId, contextualBaseMinor]) => ({ variantId, contextualBaseMinor })),
  });
  const line = (lineIndex: number, variantId: string, unitPriceMinor: string, design: string) => ({
    lineIndex,
    variantId,
    quantity: 1,
    unitPriceMinor,
    setupPerUnitMinor: '0',
    lineTotalMinor: unitPriceMinor,
    canonicalIdentitySha256: design,
    productId: '1',
  });
  const groups = [group('500', { 700: '1000', 701: '1200' }), group('-100', { 700: '1000' })];
  const lines = [line(0, '700', '1500', 'a'), line(1, '701', '1700', 'a'), line(2, '700', '900', 'b')];
  assert.deepEqual(linearLineRecordsV3({ groups, lines }, true), [
    { index: 0, variantId: '700', unitMinor: '1500', baseMinor: '1000' },
    { index: 1, variantId: '701', unitMinor: '1700', baseMinor: '1200' },
    { index: 2, variantId: '700', unitMinor: '900', baseMinor: '1000' },
  ]);
  for (const bad of [
    { groups: groups.slice(0, 1), lines },
    { groups: [...groups].reverse(), lines },
    { groups: [...groups, group('0', { 702: '1' })], lines },
    { groups, lines: [line(0, '700', '1501', 'a'), ...lines.slice(1)] },
  ])
    assert.throws(() => linearLineRecordsV3(bad, true), /garment prices|outside/);
});
