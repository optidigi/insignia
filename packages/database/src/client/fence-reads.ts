import { AsyncLocalStorage } from 'node:async_hooks';
import type { Kysely } from 'kysely';
import type { Database } from './database.js';

type Fence = { database: Kysely<Database>; transaction: Kysely<Database> };
const fence = new AsyncLocalStorage<Fence>();

/** Stored-fact reads inside the signing callback use the fence's own connection (lock waiters may hold every
 * other pool connection). */
export function runInsideFence<T>(database: Kysely<Database>, transaction: Kysely<Database>, run: () => Promise<T>) {
  return fence.run({ database, transaction }, run);
}

export function fenceReader(database: Kysely<Database>): Kysely<Database> {
  const current = fence.getStore();
  return current?.database === database ? current.transaction : database;
}
