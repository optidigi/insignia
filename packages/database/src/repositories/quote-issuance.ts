import type { QuotePersistenceDeadline } from '@insignia/application';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../client/database.js';

// Every carrier reader uses this predicate on quote_authorization_sets AS a. Historical and
// unrestricted issuances have no confirmation requirement.
export const authorizationIsIssued = sql<boolean>`(NOT a.requires_issuance_confirmation OR EXISTS (
  SELECT 1 FROM quote_issuance_confirmations c WHERE c.set_id = a.set_id
))`;

export async function beginTimedIssuance(transaction: Kysely<Database>, deadline: QuotePersistenceDeadline) {
  deadline.assertOpen();
  await sql`SET LOCAL synchronous_commit = on`.execute(transaction);
}

// Call only after the transaction that stored the quote and carriers acknowledges COMMIT.
// Observing that synchronous commit before cutoff proves the immutable payload was durable in time.
// The second write records this fact. Delayed or ambiguous first commits never become replayable.
export async function confirmTimedIssuance(
  database: Kysely<Database>,
  setId: string,
  deadline: QuotePersistenceDeadline,
) {
  const observedAt = deadline.assertOpen();
  await database.transaction().execute(async (transaction) => {
    await sql`SET LOCAL synchronous_commit = on`.execute(transaction);
    await sql`INSERT INTO quote_issuance_confirmations (set_id, expires_at, commit_observed_at)
      VALUES (${setId}::uuid, ${deadline.expiresAt}, ${observedAt})`.execute(transaction);
  });
  deadline.assertOpen();
}
