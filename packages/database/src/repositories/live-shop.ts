import { sql } from 'kysely';
import type { DatabaseExecutor } from '../client/database.js';

/**
 * Whether the shop exists and its data isn't erased. It holds the shop until the transaction ends, so an erasure either
 * finished before this or takes along what is written after it.
 */
export const holdLiveShop = (tx: DatabaseExecutor, shopId: string): Promise<boolean> => holdLiveShops(tx, [shopId]);
/** The same for all of these shops, held in one order. Each may be named once. */
export async function holdLiveShops(tx: DatabaseExecutor, shopIds: readonly string[]): Promise<boolean> {
  await sql`SELECT 1 FROM shops WHERE shop_id=ANY(${shopIds}::text[]) ORDER BY shop_id FOR KEY SHARE`.execute(tx);
  // Only a new statement sees an erasure that the first one waited for.
  const live = await sql`SELECT 1 FROM shops s WHERE s.shop_id=ANY(${shopIds}::text[]) AND NOT EXISTS (
    SELECT 1 FROM shop_privacy_fences f
    WHERE f.shop_id=s.shop_id AND f.installation_generation=s.current_generation)`.execute(tx);
  return live.rows.length === shopIds.length;
}
