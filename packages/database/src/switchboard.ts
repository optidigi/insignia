import type { Pool } from 'pg';
import { createDatabase } from './client/database.js';
import { createDashboardRepository } from './repositories/dashboard.js';
import { createSwitchboardRepository } from './repositories/store-switches.js';

/**
 * For the dashboard only: web and worker may not write the switches. Its database role has just what these two need
 * (scripts/database/dashboard-role.sql).
 */
export const createSwitchboard = (pool: Pool) => createSwitchboardRepository(createDatabase(pool));
export type Switchboard = ReturnType<typeof createSwitchboard>;
export const createDashboardFacts = (pool: Pool) => createDashboardRepository(createDatabase(pool));
export type DashboardFacts = ReturnType<typeof createDashboardFacts>;
