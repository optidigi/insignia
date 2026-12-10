import { BuyerRejectedError, type QuotePersistenceDeadline } from '@insignia/application';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../client/database.js';

// Replay and cart application may hand carriers to a buyer. They require a
// permanent record so a replay cannot deliver an abandoned provisional set.
export const authorizationIsIssued = sql<boolean>`(a.set_id IS NOT NULL AND
  (a.provisional_issuance_expires_at IS NULL OR EXISTS (
    SELECT 1 FROM public.quote_issuance_confirmations c WHERE c.set_id = a.set_id
  )))`;

export async function beginTimedIssuance(transaction: Kysely<Database>, deadline: QuotePersistenceDeadline) {
  deadline.assertOpen();
  await sql`SET LOCAL synchronous_commit = on`.execute(transaction);
}

// Call after the carrier transaction acknowledges COMMIT. The database samples
// its own clock after reading that committed set. Confirming preserves the
// eligibility of that set and must settle before web can hand out carriers.
export async function confirmTimedIssuance(
  database: Kysely<Database>,
  setId: string,
  deadline: QuotePersistenceDeadline,
) {
  deadline.assertOpen();
  await database.transaction().execute(async (transaction) => {
    await sql`SET LOCAL synchronous_commit = on`.execute(transaction);
    const { rows } = await sql`INSERT INTO public.quote_issuance_confirmations (set_id)
      VALUES (${setId}::uuid) RETURNING set_id`.execute(transaction);
    if (!rows.length)
      throw new BuyerRejectedError('UNSUPPORTED_MARKET', 'EUR Netherlands qualification window is closed');
  });
  deadline.assertOpen();
}
