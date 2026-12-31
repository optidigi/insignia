import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Kysely } from 'kysely';
import { Pool } from 'pg';
import { createDatabase, type Database } from '../../src/client/database.js';
import { createDashboardFacts, createSwitchboard, type DashboardFacts, type Switchboard } from '../../src/index.js';
import { migrate } from './migrated-database.js';

export type DashboardDatabase = {
  /** The schema owner. */
  owner: Pool;
  db: Kysely<Database>;
  /** The dashboard's role, as it is in production. */
  pool: Pool;
  facts: DashboardFacts;
  board: Switchboard;
  close(): Promise<void>;
};
/** A database of its own, for tests about every store or about the role. */
export async function openDashboardDatabase(): Promise<DashboardDatabase> {
  const name = `dashboard_${randomUUID().replaceAll('-', '')}`;
  const address = new URL(process.env.DATABASE_URL!);
  address.pathname = `/${name}`;
  const admin = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await admin.query(`CREATE DATABASE ${name}`);
  const owner = new Pool({ connectionString: address.href, max: 4 });
  await migrate(owner, address.href);
  const db = createDatabase(owner);
  const role = await readFile(
    new URL('../../../../scripts/database/dashboard-role.sql', import.meta.url).pathname,
    'utf8',
  );
  // Twice: it is run again after each change of the file.
  await owner.query(role);
  await owner.query(role);
  const password = randomUUID();
  await owner.query(`ALTER ROLE insignia_dashboard PASSWORD '${password}'`);
  address.username = 'insignia_dashboard';
  address.password = password;
  const pool = new Pool({ connectionString: address.href, max: 5 });
  return {
    owner,
    db,
    pool,
    facts: createDashboardFacts(pool),
    board: createSwitchboard(pool),
    async close() {
      await pool.end();
      await db.destroy();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.query('DROP ROLE IF EXISTS insignia_dashboard');
      await admin.end();
    },
  };
}
