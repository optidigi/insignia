import { sql } from 'kysely';

/**
 * Whether the active installation may read the order data in `row` (a table or alias with shop_id and
 * installation_generation). It also covers the shop's earlier installations, until their data must be erased: see
 * the view's migration, 20261222000400. The caller still selects the shop.
 */
export const orderDataReadable = (row: string) =>
  sql<boolean>`EXISTS(SELECT 1 FROM order_data_readable d WHERE d.shop_id=${sql.ref(`${row}.shop_id`)} AND d.installation_generation=${sql.ref(`${row}.installation_generation`)})`;
