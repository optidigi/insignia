import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test from 'node:test';
import { requireReviewedLedger, reviewedLedger } from './reviewed-ledger.mts';

const files = readdirSync(new URL('../../packages/database/migrations/', import.meta.url));

test('the fixture is reviewed for exactly the migrations in this checkout', () => {
  assert.equal(requireReviewedLedger().length, reviewedLedger.count);
});

test('an unreviewed migration or a half-updated pin fails and says what to do', () => {
  const instruction = /Check whether each migration after \d{14} adds or changes shop data.*Run: node test-fixtures/s;
  for (const changed of [
    [...files, '20991231000100_new_shop_table.sql'],
    files.filter((file) => !file.startsWith(reviewedLedger.last)),
  ])
    assert.throws(() => requireReviewedLedger(changed), instruction);
  assert.throws(() => requireReviewedLedger(files, 'count(*)<>86'), /authority\.sql does not pin/);
});
