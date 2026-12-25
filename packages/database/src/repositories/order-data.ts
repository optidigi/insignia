import { sql } from 'kysely';

/** Also covers the shop's earlier installations, until their data must be erased (view in migration
 * 20261222000400). Installations are read once per query, not once per row. */
export const orderDataReadable = (row: string, shopId: string) =>
  sql<boolean>`(${sql.ref(`${row}.shop_id`)}=${shopId} AND ${sql.ref(`${row}.installation_generation`)}=ANY(ARRAY(SELECT installation_generation FROM order_data_readable WHERE shop_id=${shopId})))`;
