import { sql } from 'kysely';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { createDatabase } from '../src/client/database.js';

it('connects without JIT compilation, beside the pool’s own options', async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, options: '-c lock_timeout=3000ms' });
  const database = createDatabase(pool);
  try {
    const setting = async (name: string) =>
      (await sql<{ value: string }>`SELECT current_setting(${name}) AS value`.execute(database)).rows[0]?.value;
    expect(await setting('jit')).toBe('off');
    expect(await setting('lock_timeout')).toBe('3s');
    // The code that uses the pool itself gets the same connections.
    expect((await pool.query('SHOW jit')).rows).toEqual([{ jit: 'off' }]);
  } finally {
    await database.destroy();
  }
});
