/** Reproducible synthetic cart-line v3 vectors from the production TypeScript issuer. Shared with Rust. */
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { BUYER_CART_CAPACITY } from '@insignia/contracts';
import {
  type AuthorizationSigner,
  DOMAIN_V3,
  EMPTY_SLOT_V3,
  encodeHeaderV3,
  encodeLineCarrierV3,
  encodeRecordV3,
  HEADER_V3_BYTES,
  type HeaderV3Claims,
  issueLineSetV3,
  LEAF_LABEL_V3,
  type LineRecordV3,
  leafHashV3,
  lineRefV3,
  lineV3SignBytes,
  merkleProofV3,
  merkleRootV3,
  PREFIX_V3_CHARS,
} from '../src/line-v3.ts';

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing fixture value');
  return value;
}
const label = 'Insignia cart-line v3 synthetic deterministic fixture only';
const privateKey = createPrivateKey({
  key: Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    createHash('sha256').update(label).digest(),
  ]),
  format: 'der',
  type: 'pkcs8',
});
const publicHex = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const signer: AuthorizationSigner = {
  signLineSet: async (input) => ({
    keyId: 7,
    publicKeyFingerprint: createHash('sha256').update(Buffer.from(publicHex, 'hex')).digest('hex'),
    firstValidDay: 20800,
    lastValidDay: 20802,
    signature: sign(null, input.message, privateKey),
  }),
};
const context = {
  keyId: 7,
  generationHex: '11111111111141118111111111111111',
  epoch: 4,
  currency: 'EUR',
  exponent: 2,
  country: 'DE',
  marketId: '42',
  validThroughDay: 20802,
};
const specs: {
  name: string;
  ordinaryLines: number;
  variants: string[];
  units: string[];
  bases: string[];
  companyLocationId?: string;
}[] = [
  { name: 'one_line', ordinaryLines: 0, variants: ['101'], units: ['1999'], bases: ['1500'] },
  {
    name: 'two_lines',
    ordinaryLines: 0,
    variants: ['9007199254740993', '9007199254740994'],
    units: ['3033', '3034'],
    bases: ['2500', '2501'],
  },
  {
    name: 'three_lines_shared_variant',
    ordinaryLines: 3,
    variants: ['401', '401', '402'],
    units: ['2500', '2700', '0'],
    bases: ['2000', '2000', '0'],
  },
  {
    name: 'five_lines',
    ordinaryLines: 0,
    variants: ['501', '502', '503', '504', '505'],
    units: ['100', '200', '300', '400', '9223372036854775807'],
    bases: ['100', '0', '250', '450', '18446744073709551615'],
  },
  {
    name: 'seventeen_lines',
    ordinaryLines: 0,
    variants: Array.from({ length: 17 }, (_, i) => String(600 + i)),
    units: Array.from({ length: 17 }, (_, i) => String(1000 + i)),
    bases: Array.from({ length: 17 }, (_, i) => String(800 + i)),
  },
  {
    name: 'thirty_two_plus_168',
    ordinaryLines: 168,
    variants: Array.from({ length: 32 }, (_, i) => String(200 + i)),
    units: Array.from({ length: 32 }, (_, i) => String(2000 + i)),
    bases: Array.from({ length: 32 }, (_, i) => String(1500 + i)),
  },
  {
    name: 'thirty_three_lines',
    ordinaryLines: 0,
    variants: Array.from({ length: 33 }, (_, i) => String(700 + i)),
    units: Array.from({ length: 33 }, (_, i) => String(3000 + i)),
    bases: Array.from({ length: 33 }, (_, i) => String(2500 + i)),
  },
  {
    name: 'sixty_four_plus_136',
    ordinaryLines: 136,
    variants: Array.from({ length: 64 }, (_, i) => String(300 + i)),
    units: Array.from({ length: 64 }, (_, i) => String(4000 + i)),
    bases: Array.from({ length: 64 }, (_, i) => String(3500 + i)),
  },
  // flags = 3: a company's own prices, for one Shopify B2B location.
  {
    name: 'company_two_lines',
    ordinaryLines: 1,
    variants: ['501', '502'],
    units: ['54000', '4500'],
    bases: ['50000', '4000'],
    companyLocationId: '5210341642',
  },
];
type VectorCase = {
  name: string;
  ordinaryLines: number;
  header: Awaited<ReturnType<typeof issueLineSetV3>>['header'];
  headerHex: string;
  signatureHex: string;
  records: LineRecordV3[];
  recordHex: string[];
  leafHex: string[];
  proofHex: string[][];
  prefix: string;
  carriers: string[];
  refs: string[];
};
const cases: VectorCase[] = [];
for (const [i, spec] of specs.entries()) {
  const records: LineRecordV3[] = spec.variants.map((variantId, index) => ({
    index,
    variantId,
    unitMinor: must(spec.units[index]),
    baseMinor: must(spec.bases[index]),
  }));
  const claims: HeaderV3Claims = {
    ...context,
    ...(spec.companyLocationId && { companyLocationId: spec.companyLocationId }),
    quoteHex: `${(i + 1).toString(16).padStart(8, '0')}000040008000000000000001`,
    setHex: `${(i + 1).toString(16).padStart(8, '0')}000040008000000000000002`,
  };
  const issued = await issueLineSetV3(claims, records, 20800, signer);
  const raw = Buffer.from(issued.prefix, 'base64url');
  cases.push({
    name: spec.name,
    ordinaryLines: spec.ordinaryLines,
    header: issued.header,
    headerHex: raw.subarray(0, HEADER_V3_BYTES).toString('hex'),
    signatureHex: raw.subarray(HEADER_V3_BYTES).toString('hex'),
    records,
    recordHex: records.map((r) => encodeRecordV3(r).toString('hex')),
    leafHex: records.map((r) => leafHashV3(r).toString('hex')),
    proofHex: records.map((r) => merkleProofV3(records, r.index).map((p) => p.toString('hex'))),
    prefix: issued.prefix,
    carriers: issued.carriers,
    refs: records.map((r) => lineRefV3(claims.setHex, r.index)),
  });
}

// flags = 0, which the issuer no longer makes: reconciliation reads it, the Functions refuse it.
const plainRecords: LineRecordV3[] = [
  { index: 0, variantId: '501', unitMinor: '100' },
  { index: 1, variantId: '502', unitMinor: '200' },
];
const plainHeader = {
  ...context,
  flags: 0,
  quoteHex: '000000ff000040008000000000000001',
  setHex: '000000ff000040008000000000000002',
  count: plainRecords.length,
  rootHex: merkleRootV3(plainRecords).toString('hex'),
};
const plainPrefix = Buffer.concat([encodeHeaderV3(plainHeader), sign(null, lineV3SignBytes(plainHeader), privateKey)]);
const withoutBasePrices = {
  header: plainHeader,
  records: plainRecords,
  carriers: plainRecords.map((r) => encodeLineCarrierV3(plainPrefix, r, merkleProofV3(plainRecords, r.index))),
};

// Carts that both the Rust Function core and the TypeScript set verifier must reject.
const five = must(cases.find((c) => c.name === 'five_lines'));
const two = must(cases.find((c) => c.name === 'two_lines'));
const seventeen = must(cases.find((c) => c.name === 'seventeen_lines'));
const thirtyTwo = must(cases.find((c) => c.name === 'thirty_two_plus_168'));
const sixtyFour = must(cases.find((c) => c.name === 'sixty_four_plus_136'));
type SignedSet = Pick<VectorCase, 'records' | 'carriers'>;
const line = (c: SignedSet, index: number, carrier = must(c.carriers[index])) => ({
  carrier,
  variantId: must(c.records[index]).variantId,
  quantity: 1,
  observedUnitMinor: must(c.records[index]).unitMinor,
});
const raw = (carrier: string) => Buffer.from(carrier, 'base64url');
const enc = (bytes: Buffer) => bytes.toString('base64url');
function mutate(carrier: string, offset: number, xor = 1): string {
  const b = raw(carrier);
  b[offset] = must(b[offset]) ^ xor;
  return enc(b);
}
/** Re-signed with the real key, so only structural rules can reject it. */
function resigned(c: SignedSet, index: number, edit: (header: Buffer) => void, domain = DOMAIN_V3) {
  const b = raw(must(c.carriers[index]));
  const header = b.subarray(0, HEADER_V3_BYTES);
  edit(header);
  sign(null, Buffer.concat([domain, header]), privateKey).copy(b, HEADER_V3_BYTES);
  return enc(b);
}
const tailStart = HEADER_V3_BYTES + 64;
const swappedRecord = raw(must(five.carriers[3]));
encodeRecordV3(must(five.records[2])).copy(swappedRecord, tailStart);
const paddingClaim = raw(must(five.carriers[4]));
paddingClaim[tailStart] = 5; // n=5 has padding slots 5..7.
const otherSet = must(cases.find((c) => c.name === 'three_lines_shared_variant'));
const one = must(cases.find((c) => c.name === 'one_line'));
const company = must(cases.find((c) => c.name === 'company_two_lines'));
function withProof(c: VectorCase, index: number, pick: (proof: string[]) => (string | undefined)[]): string {
  const proof = pick(must(c.proofHex[index])).map((hash) => Buffer.from(must(hash), 'hex'));
  return enc(Buffer.concat([raw(must(c.carriers[index])).subarray(0, tailStart + 25), ...proof]));
}
function reflagged(c: SignedSet, index: number, flags: number): string {
  const b = raw(resigned(c, index, (h) => (h[5] = flags)));
  const recordEnd = tailStart + encodeRecordV3(must(c.records[index])).length;
  const record = Buffer.concat([b.subarray(tailStart, recordEnd), Buffer.alloc(8)]).subarray(0, flags ? 25 : 17);
  return enc(Buffer.concat([b.subarray(0, tailStart), record, b.subarray(recordEnd)]));
}
const negatives = [
  {
    name: 'forged_proof_sibling',
    rust: 'Proof',
    lines: [line(five, 3, mutate(must(five.carriers[3]), tailStart + 25))],
  },
  {
    name: 'forged_last_proof_byte',
    rust: 'Proof',
    lines: [line(five, 3, mutate(must(five.carriers[3]), tailStart + 25 + 95))],
  },
  ...[five, sixtyFour].flatMap((c) => [
    {
      name: `swapped_proof_hashes_of_${c.records.length}`,
      rust: 'Proof',
      lines: [
        line(
          c,
          3,
          withProof(c, 3, ([a, b, ...rest]) => [b, a, ...rest]),
        ),
      ],
    },
    {
      name: `duplicated_proof_hash_of_${c.records.length}`,
      rust: 'Proof',
      lines: [
        line(
          c,
          3,
          withProof(c, 3, ([a, _, ...rest]) => [a, a, ...rest]),
        ),
      ],
    },
    {
      name: `proof_of_another_line_of_${c.records.length}`,
      rust: 'Proof',
      lines: [
        line(c, 0),
        line(
          c,
          3,
          withProof(c, 3, () => must(c.proofHex[0])),
        ),
      ],
    },
  ]),
  {
    name: 'forged_last_proof_hash_beside_proven_lines',
    rust: 'Proof',
    lines: [line(sixtyFour, 0), line(sixtyFour, 1, mutate(must(sixtyFour.carriers[1]), tailStart + 25 + 191))],
  },
  {
    name: 'proof_one_hash_short_of_depth_six',
    rust: 'MixedSet',
    lines: [
      line(
        sixtyFour,
        63,
        withProof(sixtyFour, 63, (proof) => proof.slice(0, 5)),
      ),
    ],
  },
  {
    name: 'swapped_record_keeps_other_proof',
    rust: 'Line',
    lines: [{ ...line(five, 3, enc(swappedRecord)), variantId: must(five.records[2]).variantId }],
  },
  {
    name: 'swapped_record_matching_variant',
    rust: 'Proof',
    lines: [
      {
        ...line(five, 3, enc(swappedRecord)),
        variantId: must(five.records[2]).variantId,
        observedUnitMinor: must(five.records[2]).unitMinor,
      },
    ],
  },
  {
    name: 'wrong_index_same_proof',
    rust: 'Proof',
    lines: [line(five, 3, mutate(must(five.carriers[3]), tailStart, 3 ^ 2))],
  },
  { name: 'index_in_padding_slot', rust: 'Line', lines: [line(five, 4, enc(paddingClaim))] },
  { name: 'index_255', rust: 'Line', lines: [line(five, 4, mutate(must(five.carriers[4]), tailStart, 4 ^ 255))] },
  {
    name: 'wrong_unit_in_record',
    rust: 'Proof',
    lines: [{ ...line(five, 1, mutate(must(five.carriers[1]), tailStart + 16)), observedUnitMinor: '201' }],
  },
  {
    name: 'wrong_variant_in_record',
    rust: 'Line',
    lines: [line(five, 1, mutate(must(five.carriers[1]), tailStart + 8))],
  },
  { name: 'tampered_root_unsigned', rust: 'Proof', lines: [line(five, 0, mutate(must(five.carriers[0]), 80))] },
  {
    name: 'resigned_root_of_other_tree',
    rust: 'Proof',
    lines: [
      line(
        five,
        0,
        resigned(five, 0, (h) => merkleRootV3(two.records).copy(h, 80)),
      ),
    ],
  },
  { name: 'tampered_header_market', rust: 'Signature', lines: [line(five, 0, mutate(must(five.carriers[0]), 75))] },
  { name: 'tampered_header_set', rust: 'Signature', lines: [line(five, 0, mutate(must(five.carriers[0]), 59))] },
  { name: 'tampered_header_quote', rust: 'Signature', lines: [line(five, 0, mutate(must(five.carriers[0]), 43))] },
  { name: 'tampered_header_key_id', rust: 'UnknownKey', lines: [line(five, 0, mutate(must(five.carriers[0]), 7))] },
  {
    name: 'tampered_signature',
    rust: 'Signature',
    lines: [line(five, 0, mutate(must(five.carriers[0]), HEADER_V3_BYTES + 10))],
  },
  {
    name: 'signature_s_high_bit',
    rust: 'Signature',
    lines: [line(five, 0, mutate(must(five.carriers[0]), HEADER_V3_BYTES + 63, 0x80))],
  },
  {
    name: 'other_domain_signature',
    rust: 'Signature',
    lines: [
      line(
        five,
        0,
        resigned(five, 0, () => {}, Buffer.from('Insignia\0CartLineAuthorization\0v4\0', 'ascii')),
      ),
    ],
  },
  {
    name: 'resigned_magic',
    rust: 'Header',
    lines: [
      line(
        five,
        0,
        resigned(five, 0, (h) => h.write('ISG4', 0, 'ascii')),
      ),
    ],
  },
  {
    name: 'resigned_version',
    rust: 'Header',
    lines: [
      line(
        five,
        0,
        resigned(five, 0, (h) => (h[4] = 2)),
      ),
    ],
  },
  {
    name: 'resigned_unknown_flags',
    rust: 'Header',
    lines: [
      line(
        five,
        0,
        resigned(five, 0, (h) => (h[5] = 2)),
      ),
    ],
  },
  {
    name: 'flag_cleared_on_base_records',
    rust: 'Header',
    lines: [
      line(
        five,
        0,
        resigned(five, 0, (h) => (h[5] = 0)),
      ),
    ],
  },
  {
    name: 'flag_set_and_record_padded',
    rust: 'Proof',
    lines: [line(withoutBasePrices, 1, reflagged(withoutBasePrices, 1, 1))],
  },
  { name: 'flag_cleared_and_record_cut', rust: 'Header', lines: [line(five, 1, reflagged(five, 1, 0))] },
  {
    // One line: the record is the whole tree, so only its hash and the signature bind the flag.
    name: 'flag_cleared_and_record_cut_one_line',
    rust: 'Header',
    lines: [line(one, 0, reflagged(one, 0, 0))],
  },
  {
    name: 'flag_flipped_unsigned',
    rust: 'Header',
    lines: [line(five, 0, mutate(must(five.carriers[0]), 5))],
  },
  {
    name: 'unknown_flag_beside_base',
    rust: 'Header',
    lines: [
      line(
        five,
        0,
        resigned(five, 0, (h) => (h[5] = 5)),
      ),
    ],
  },
  // The flag only says how to read the place, so without a new signature it can't turn one kind of set into the other.
  {
    name: 'company_flag_added_unsigned',
    rust: 'Context',
    lines: [line(five, 0, mutate(must(five.carriers[0]), 5, 2))],
  },
  {
    name: 'company_flag_cleared_unsigned',
    rust: 'Signature',
    lines: [line(company, 0, mutate(must(company.carriers[0]), 5, 2))],
  },
  {
    name: 'forged_base_in_record',
    rust: 'Proof',
    lines: [line(five, 2, mutate(must(five.carriers[2]), tailStart + 24))],
  },
  { name: 'mixed_flags', rust: 'Header', lines: [line(withoutBasePrices, 0), line(five, 1)] },
  { name: 'mixed_flags_base_first', rust: 'MixedSet', lines: [line(five, 0), line(withoutBasePrices, 1)] },
  {
    name: 'resigned_reserved',
    rust: 'Header',
    lines: [
      line(
        five,
        0,
        resigned(five, 0, (h) => (h[112] = 1)),
      ),
    ],
  },
  {
    name: 'resigned_depth_too_small',
    rust: 'Header',
    lines: [
      line(
        five,
        0,
        resigned(five, 0, (h) => (h[61] = 2)),
      ),
    ],
  },
  {
    name: 'resigned_depth_too_large',
    rust: 'Header',
    lines: [
      line(
        five,
        0,
        resigned(five, 0, (h) => (h[61] = 4)),
      ),
    ],
  },
  {
    name: 'resigned_count_zero',
    rust: 'Header',
    lines: [
      line(
        five,
        0,
        resigned(five, 0, (h) => (h[60] = 0)),
      ),
    ],
  },
  {
    name: 'resigned_count_33',
    rust: 'Header',
    lines: [
      line(
        seventeen,
        0,
        resigned(seventeen, 0, (h) => (h[60] = 33)),
      ),
    ],
  },
  {
    // With the depth that 65 lines would have, so only the line limit rejects it.
    name: 'resigned_count_65',
    rust: 'Header',
    lines: [
      line(
        sixtyFour,
        0,
        resigned(sixtyFour, 0, (h) => {
          h[60] = 65;
          h[61] = 7;
        }),
      ),
    ],
  },
  {
    // Same depth (17..32 all use five proof levels), so only the index bound rejects it.
    name: 'resigned_count_shrunk_below_index',
    rust: 'Line',
    lines: [
      line(
        thirtyTwo,
        31,
        resigned(thirtyTwo, 31, (h) => (h[60] = 17)),
      ),
    ],
  },
  {
    name: 'resigned_lowercase_currency',
    rust: 'UnsupportedCurrency',
    lines: [
      line(
        five,
        0,
        resigned(five, 0, (h) => h.write('eur', 62, 'ascii')),
      ),
    ],
  },
  {
    name: 'resigned_wrong_exponent',
    rust: 'UnsupportedCurrency',
    lines: [
      line(
        five,
        0,
        resigned(five, 0, (h) => (h[65] = 3)),
      ),
    ],
  },
  { name: 'truncated_one_char', rust: 'MixedSet', lines: [line(five, 0, must(five.carriers[0]).slice(0, -1))] },
  {
    name: 'truncated_one_hash',
    rust: 'MixedSet',
    lines: [line(five, 0, enc(raw(must(five.carriers[0])).subarray(0, -32)))],
  },
  { name: 'prefix_only', rust: 'MixedSet', lines: [line(five, 0, five.prefix)] },
  { name: 'short_of_prefix', rust: 'Encoding', lines: [line(five, 0, five.prefix.slice(0, 200))] },
  { name: 'extended_one_char', rust: 'MixedSet', lines: [line(five, 0, `${five.carriers[0]}A`)] },
  {
    name: 'extended_one_hash',
    rust: 'MixedSet',
    lines: [line(five, 0, enc(Buffer.concat([raw(must(five.carriers[0])), Buffer.alloc(32)])))],
  },
  { name: 'oversized_carrier', rust: 'MixedSet', lines: [line(five, 0, `${five.carriers[0]}${'A'.repeat(4096)}`)] },
  {
    name: 'noncanonical_tail_trailing_bits',
    rust: 'Encoding',
    // 25 + 32*3 = 121 bytes: 121 % 3 == 1, so the last character carries four unused bits.
    lines: [
      line(
        five,
        0,
        `${must(five.carriers[0]).slice(0, -1)}${String.fromCharCode((must(five.carriers[0]).at(-1)?.charCodeAt(0) ?? 0) + 1)}`,
      ),
    ],
  },
  { name: 'padded_carrier', rust: 'MixedSet', lines: [line(five, 0, `${five.carriers[0]}=`)] },
  {
    name: 'standard_alphabet',
    rust: 'Encoding',
    lines: [
      line(
        two,
        0,
        `${must(two.carriers[0]).slice(0, PREFIX_V3_CHARS)}${must(two.carriers[0])
          .slice(PREFIX_V3_CHARS)
          .replace(/[A-Za-z0-9]/, '+')}`,
      ),
    ],
  },
  { name: 'mixed_sets', rust: 'MixedSet', lines: [line(five, 0), line(otherSet, 0)] },
];

// One index may repeat only with the byte-identical carrier and variant; `accept` is the sum per index.
// `typescript` covers carriers only: variant, price, plan and quantity are its callers' checks.
const part = (
  c: VectorCase,
  index: number,
  quantity: number,
  edit: Partial<ReturnType<typeof line> & { sellingPlan: boolean }> = {},
) => ({
  ...line(c, index),
  quantity,
  sellingPlan: false,
  ...edit,
});
const splits = [
  {
    name: 'split_identical_carrier',
    accept: [[1, 3]],
    typescript: 'accept',
    lines: [part(five, 1, 2), part(five, 1, 1)],
  },
  {
    name: 'split_beside_other_lines',
    accept: [
      [0, 1],
      [1, 3],
    ],
    typescript: 'accept',
    lines: [part(two, 1, 2), part(two, 0, 1), part(two, 1, 1)],
  },
  {
    name: 'split_three_parts_on_every_index',
    accept: [
      [0, 3],
      [1, 3],
    ],
    typescript: 'accept',
    lines: [part(two, 0, 1), part(two, 1, 1), part(two, 0, 1), part(two, 1, 1), part(two, 0, 1), part(two, 1, 1)],
  },
  {
    name: 'unsplit_regression',
    accept: [
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 4],
    ],
    typescript: 'accept',
    lines: [part(five, 0, 1), part(five, 1, 2), part(five, 2, 3), part(five, 3, 4)],
  },
  {
    name: 'every_line_has_its_own_unit_bound',
    accept: [
      [0, 500_000],
      [1, 500_000],
    ],
    typescript: 'accept',
    lines: [part(two, 0, 250_000), part(two, 1, 500_000), part(two, 0, 250_000)],
  },
  {
    name: 'split_index_different_carrier',
    rust: 'Duplicate',
    typescript: 'reject',
    lines: [part(five, 3, 2), part(five, 3, 1, { carrier: mutate(must(five.carriers[3]), tailStart + 25) })],
  },
  {
    name: 'split_part_from_another_set',
    rust: 'MixedSet',
    typescript: 'reject',
    lines: [part(five, 0, 2), part(otherSet, 0, 1, { variantId: must(five.records[0]).variantId })],
  },
  {
    name: 'split_index_different_variant',
    rust: 'Line',
    typescript: 'accept',
    lines: [part(five, 1, 2), part(five, 1, 1, { variantId: must(five.records[2]).variantId })],
  },
  {
    // Only Validation observes the pre-discount unit; Transform sets the signed price on every part.
    name: 'split_part_wrong_price',
    rust: 'Line',
    observedPriceOnly: true,
    typescript: 'accept',
    lines: [part(five, 1, 2), part(five, 1, 1, { observedUnitMinor: '0' })],
  },
  {
    name: 'split_part_selling_plan',
    rust: 'Line',
    typescript: 'accept',
    lines: [part(five, 1, 2), part(five, 1, 1, { sellingPlan: true })],
  },
  {
    name: 'split_parts_over_unit_bound',
    rust: 'Line',
    typescript: 'accept',
    lines: [part(five, 0, 250_000), part(five, 0, 250_001)],
  },
];

// `transform` and `validation`: whether each Function accepts. Transform observes the garment's price,
// Validation the price Transform left on the line.
const priced = (c: VectorCase, index: number, garment: string, charged = must(c.records[index]).unitMinor) => {
  const { observedUnitMinor: _, ...rest } = line(c, index);
  return { ...rest, garmentUnitMinor: garment, chargedUnitMinor: charged };
};
const base = (c: VectorCase, index: number) => must(must(c.records[index]).baseMinor);
const elsewhere = { country: 'FR', marketId: '43' };
const signedPlace = { country: context.country, marketId: context.marketId };
const allWithBase = five.records.map((r) => priced(five, r.index, base(five, r.index)));
const atCompany = { companyLocationId: company.header.marketId };
const companyLines = company.records.map((r) => priced(company, r.index, base(company, r.index)));
const countries = [
  { name: 'same_base', ...elsewhere, transform: true, validation: true, lines: allWithBase },
  {
    name: 'same_base_other_market_only',
    ...signedPlace,
    marketId: '43',
    transform: true,
    validation: true,
    lines: allWithBase,
  },
  {
    name: 'one_other_base',
    ...elsewhere,
    transform: false,
    validation: false,
    // Transform refused, so every line still costs the garment's own price.
    lines: [priced(five, 1, '0', '0'), priced(five, 2, '251', '251')],
  },
  {
    name: 'changed_base_in_signed_country',
    ...signedPlace,
    transform: true,
    validation: true,
    lines: [priced(five, 2, '275')],
  },
  {
    name: 'free_customization_without_transform',
    ...elsewhere,
    transform: true,
    validation: true,
    lines: [priced(five, 0, '100', '100')],
  },
  {
    name: 'other_base_equals_signed_unit',
    ...elsewhere,
    transform: false,
    validation: true,
    lines: [priced(five, 2, '300', '300')],
  },
  {
    name: 'coincidence_beside_an_ordinary_difference',
    ...elsewhere,
    transform: false,
    validation: false,
    lines: [priced(five, 2, '300', '300'), priced(five, 3, '450', '450')],
  },
  { name: 'company', ...signedPlace, ...atCompany, transform: true, validation: true, lines: companyLines },
  {
    name: 'company_other_country_same_base',
    ...elsewhere,
    ...atCompany,
    transform: true,
    validation: true,
    lines: companyLines,
  },
  {
    name: 'company_other_country_other_base',
    ...elsewhere,
    ...atCompany,
    transform: false,
    validation: false,
    lines: [priced(company, 0, '51000', '51000')],
  },
  { name: 'company_set_without_company', ...signedPlace, transform: false, validation: false, lines: companyLines },
  {
    name: 'company_set_at_another_location',
    ...signedPlace,
    companyLocationId: '5210341643',
    transform: false,
    validation: false,
    lines: [priced(company, 0, '54000', '54000')],
  },
  {
    name: 'base_set_for_a_company',
    ...signedPlace,
    ...atCompany,
    transform: false,
    validation: false,
    lines: allWithBase,
  },
  {
    name: 'base_set_for_a_company_numbered_as_its_market',
    ...signedPlace,
    companyLocationId: signedPlace.marketId,
    transform: false,
    validation: false,
    lines: allWithBase,
  },
];

const hashes = {
  domainHex: DOMAIN_V3.toString('hex'),
  leafLabelHex: LEAF_LABEL_V3.toString('hex'),
  emptySlotHex: EMPTY_SLOT_V3.toString('hex'),
};
const vector = {
  version: 'cart-line-v3-vectors-v1',
  provenance: 'Derived synthetic fixture; deterministic key material is constructed only in generator memory',
  context: { ...context, currentDay: 20800, keyFirstDay: 20800, keyLastDay: 20802 },
  publicHex,
  /** Rust has its own constants, and compares them with these. */
  limits: BUYER_CART_CAPACITY,
  ...hashes,
  cases,
  negatives,
  splits,
  countries,
  withoutBasePrices,
};
const serialized = `${JSON.stringify(vector, null, 2)}\n`;
const target = new URL('cart-line-v3.json', import.meta.url);
if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8') !== serialized) throw Error('cart-line-v3.json differs from production TypeScript');
} else writeFileSync(target, serialized);
