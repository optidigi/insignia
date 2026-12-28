import type { Pool } from 'pg';
import { createDatabase } from './client/database.js';
import { createSwitchboardRepository } from './repositories/store-switches.js';

/**
 * For the dashboard only: web and worker may not write these tables. Its database role needs SELECT, INSERT, UPDATE and
 * DELETE on the three switch tables, INSERT on `operator_changes`, SELECT(shop_id, shop_domain, current_generation) and
 * UPDATE(updated_at), for the row lock, on `shops`, and SELECT(shop_id, installation_generation) on
 * `shop_privacy_fences`. `store_plans` has each store's last known plan; SELECT is enough for it.
 */
export const createSwitchboard = (pool: Pool) => createSwitchboardRepository(createDatabase(pool));
export type Switchboard = ReturnType<typeof createSwitchboard>;
