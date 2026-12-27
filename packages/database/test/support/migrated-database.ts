import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { installQueue } from '../../../../scripts/database/install-queue.mts';
import { readMigrations } from '../../../../scripts/operations/guarded-migration.mts';

export const migrations = readMigrations(fileURLToPath(new URL('../../migrations/', import.meta.url)));

/** Gives an empty database the full schema and the queue. */
export async function migrate(pool: Pool, address: string) {
  await pool.query('CREATE TABLE public.schema_migrations(version character varying NOT NULL PRIMARY KEY)');
  for (const migration of migrations) {
    await pool.query(migration.source.split('-- migrate:down')[0]!);
    await pool.query('INSERT INTO public.schema_migrations VALUES($1)', [migration.version]);
  }
  await installQueue(address);
}
