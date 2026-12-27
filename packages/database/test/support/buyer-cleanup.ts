import { type Kysely, sql, type Transaction } from 'kysely';
import type { Database } from '../../src/client/database.js';

/** The erasure reads the database clock, so the shop's rows move to it and back. */
export async function cleanupAt(
  buyerRepository: (tx: Transaction<Database>) => { cleanupDue(limit: number): Promise<number> },
  db: Kysely<Database>,
  shopId: string,
  at: Date,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const clock = await sql<{
      ms: string;
    }>`SELECT floor(extract(epoch FROM clock_timestamp())*1000)::text AS ms`.execute(tx);
    const offset = Number(clock.rows[0]?.ms) - at.getTime();
    async function shift(ms: number) {
      const by = sql`${ms}::bigint*interval '1 millisecond'`;
      await sql`SET LOCAL session_replication_role=replica`.execute(tx);
      await sql`UPDATE buyer_sessions SET created_at=created_at+${by},expires_at=expires_at+${by},grant_expires_at=grant_expires_at+${by},write_window=write_window+${by} WHERE shop_id=${shopId}`.execute(
        tx,
      );
      await sql`UPDATE design_drafts SET expires_at=expires_at+${by} WHERE shop_id=${shopId}`.execute(tx);
      await sql`UPDATE quote_proposals SET created_at=created_at+${by},expires_at=expires_at+${by},retain_private_until=retain_private_until+${by} WHERE shop_id=${shopId}`.execute(
        tx,
      );
      await sql`SET LOCAL session_replication_role=origin`.execute(tx);
    }
    await shift(offset);
    const buyers = buyerRepository(tx);
    while ((await buyers.cleanupDue(1000)) === 1000);
    await shift(-offset);
  });
}
