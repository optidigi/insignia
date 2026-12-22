import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { test } from 'node:test';
import matrix from '../fixtures/currency-matrix-v2.json' with { type: 'json' };
import persisted from '../fixtures/persisted-negative-vector.json' with { type: 'json' };
// Static JSON imports retain the exact immutable fixture values and expose their real DTO shapes to tsc.
import vector from '../fixtures/whole-quote-v2.json' with { type: 'json' };
import { CURRENCY_EXPONENTS, CURRENCY_MATRIX_VERSION, currencyExponent } from '../src/currency.ts';
import { DOMAIN, decodeEnvelope, decodeMemberCarrier, encodeHeader, encodeMember } from '../src/whole-quote.ts';

test('every admitted code matches the versioned matrix and unknown/digital values reject', () => {
  assert.equal(matrix.version, CURRENCY_MATRIX_VERSION);
  assert.deepEqual(
    Object.fromEntries([...CURRENCY_EXPONENTS].sort(([a], [b]) => a.localeCompare(b))),
    matrix.exponents,
  );
  // Shopify gives these two no decimals, where ISO 4217 gives them two.
  for (const code of ['MGA', 'MRU']) assert.equal(currencyExponent(code), 0);
  for (const code of ['XXX', 'CFP', 'BTC', 'USX', 'usd', '']) assert.equal(currencyExponent(code), undefined);
});
test('production-generated carriers decode, conserve and verify for every complete set', () => {
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(vector.publicHex, 'hex')]),
    format: 'der',
    type: 'spki',
  });
  for (const entry of vector.cases) {
    const decoded = decodeEnvelope(entry.envelope);
    assert.deepEqual(decoded.header, entry.header);
    assert.deepEqual(entry.memberCarriers.map(decodeMemberCarrier), entry.members);
    assert.equal(entry.memberCarriers.length, entry.header.count);
    assert.equal(entry.groupRevisionAssociation.length, entry.header.count);
    const message = Buffer.concat([DOMAIN, encodeHeader(entry.header), ...entry.members.map(encodeMember)]);
    assert.equal(verify(null, message, key, decoded.signature), true, entry.name);
    const mutated = Buffer.from(message);
    const last = mutated[mutated.length - 1];
    assert.notEqual(last, undefined);
    if (last === undefined) throw new Error('Empty signed message');
    mutated[mutated.length - 1] = last ^ 1;
    assert.equal(verify(null, mutated, key, decoded.signature), false, entry.name);
  }
});

test('PostgreSQL-persisted negative adjustment has exact signed quote and member economics', () => {
  const quote = persisted.quote;
  const entry = persisted.functionVector;
  assert.equal(persisted.schemaVersion, 'm4-002-pg-persisted-vector-v1');
  assert.equal(quote.economics.version, 'm4-quote-economics-v1');
  assert.equal(createHash('sha256').update(JSON.stringify(quote)).digest('hex'), persisted.quoteSha256);
  assert.equal(quote.quoteId, persisted.quoteId);
  assert.equal(persisted.totalMinor, quote.economics.totalMinor);
  assert.deepEqual(
    persisted.lineUnitMinor,
    quote.economics.lines.map((line: { unitPriceMinor: string }) => line.unitPriceMinor),
  );
  assert.deepEqual(persisted.lineUnitMinor, ['1', '0']);
  assert.equal(JSON.stringify(quote).includes('"art"'), false);
  assert.equal(entry.header.quoteHex, persisted.quoteId.replaceAll('-', ''));
  assert.equal(entry.header.setHex, persisted.setId.replaceAll('-', ''));
  assert.equal(entry.header.generationHex, quote.authorizationGeneration.replaceAll('-', ''));
  assert.equal(entry.header.epoch, quote.authorizationEpoch);
  assert.equal(entry.header.totalMinor, quote.economics.totalMinor);
  assert.equal(entry.header.totalQuantity, quote.economics.customizedQuantity);
  assert.deepEqual(entry.memberCarriers.map(decodeMemberCarrier), entry.members);
  assert.deepEqual(
    entry.members,
    quote.economics.lines.map(
      (line: { lineIndex: number; variantId: string; quantity: number; unitPriceMinor: string }) => ({
        index: line.lineIndex,
        variantId: line.variantId,
        quantity: line.quantity,
        unitMinor: line.unitPriceMinor,
      }),
    ),
  );
  const decoded = decodeEnvelope(entry.envelope);
  assert.deepEqual(decoded.header, entry.header);
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(entry.publicHex, 'hex')]),
    format: 'der',
    type: 'spki',
  });
  const message = Buffer.concat([DOMAIN, encodeHeader(entry.header), ...entry.members.map(encodeMember)]);
  assert.equal(verify(null, message, key, decoded.signature), true);
});
