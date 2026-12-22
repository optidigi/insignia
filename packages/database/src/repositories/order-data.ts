import { sql } from 'kysely';

/**
 * Whether the active installation of `shopId` may read the order data in `row` (a table or alias with shop_id and
 * installation_generation). It also covers the shop's earlier installations, until their data must be erased: see
 * the view's migration, 20261222000400. The shop's few installations are read once per query, not once per row.
 */
export const orderDataReadable = (row: string, shopId: string) =>
  sql<boolean>`(${sql.ref(`${row}.shop_id`)}=${shopId} AND ${sql.ref(`${row}.installation_generation`)}=ANY(ARRAY(SELECT installation_generation FROM order_data_readable WHERE shop_id=${shopId})))`;
