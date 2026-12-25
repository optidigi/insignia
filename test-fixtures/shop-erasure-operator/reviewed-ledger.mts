import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

/**
 * The application schema this fixture was reviewed against. The pin is deliberate: authority.sql counts
 * and erases shop data by table name, so a later migration can add shop data the rehearsal would miss.
 */
export const reviewedLedger = { count: 103, last: '20261225000100' };

const migrations = new URL('../../packages/database/migrations/', import.meta.url);
const authority = new URL('./authority.sql', import.meta.url);

/** Fails with the steps to take when a migration was added after the review; returns the ledger versions. */
export function requireReviewedLedger(
  files: readonly string[] = readdirSync(migrations),
  sql = readFileSync(authority, 'utf8'),
) {
  const versions = files
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((file) => file.slice(0, 14));
  const { count, last } = reviewedLedger;
  const steps = `To continue:
  1. Check whether each migration after ${last} adds or changes shop data, and cover it in
     test-fixtures/shop-erasure-operator/authority.sql and the v3 restore if it does.
  2. Set the new count and last version in test-fixtures/shop-erasure-operator/reviewed-ledger.mts
     and in shop_erasure_operator.require_fixture() in authority.sql.
  3. Run: node test-fixtures/shop-erasure-operator/rehearse.mts (and again with --restore-only)`;
  assert(
    versions.length === count && versions.at(-1) === last,
    `The shop erasure fixture is reviewed for ${count} migrations through ${last}, but this checkout has ${versions.length} through ${versions.at(-1)}.\n${steps}`,
  );
  assert(
    sql.includes(`count(*)<>${count} OR max(version)<>'${last}'`),
    `authority.sql does not pin the reviewed ledger (${count} migrations through ${last}).\n${steps}`,
  );
  return versions;
}
