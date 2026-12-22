import { sql } from 'kysely';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { createDatabase } from '../src/client/database.js';

it('turns JIT compilation off before the first query and outside any transaction, and leaves the pool alone', async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const options = { ...pool.options };
  const database = createDatabase(pool);
  const jit = async (executor: Pick<typeof database, 'getExecutor'>) =>
    (await sql<{ jit: string }>`SHOW jit`.execute(executor)).rows[0]?.jit;
  try {
    await expect(
      database.transaction().execute(async (transaction) => {
        expect(await jit(transaction)).toBe('off');
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    expect(await jit(database)).toBe('off');
    expect(pool.options).toEqual(options);
  } finally {
    await database.destroy();
  }
});

it('gives a connection that is lost at once back to the pool, with the error of the caller’s own query', async () => {
  const statements: string[] = [];
  let released = 0;
  const lost = {
    query: async (statement: string | { text: string }) => {
      statements.push(typeof statement === 'string' ? statement : statement.text);
      throw new Error('Connection terminated');
    },
    release: () => released++,
  };
  const database = createDatabase({ connect: async () => lost } as unknown as Pool);
  await expect(sql`SELECT 1`.execute(database)).rejects.toThrow('Connection terminated');
  expect(statements).toEqual(['SET jit=off', 'SELECT 1']);
  expect(released).toBe(1);
});
