import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { build, type Plugin } from 'esbuild';
import { Pool, type PoolConfig } from 'pg';
import { handleAdminRequest } from '../src/server/admin/http.ts';
import { WEB_POOL_TIMEOUTS } from '../src/server/database-pool.ts';
import { adminActor, adminServices } from './admin/support/fixtures.mts';

const LIMITS = { connectionTimeoutMillis: 5000, query_timeout: 10000, statement_timeout: 10000 };

/** Bundles a server module with `pg.Pool` recording each configuration it is built with (the pool stays real
 * and connects lazily) and, for the runtime, a queue that never connects. */
async function bundleRecordingPools(entry: string, name: string): Promise<string> {
  const recording: Plugin = {
    name: 'recording-pool',
    setup(plugin) {
      plugin.onResolve({ filter: /^(pg|@insignia\/worker)$/ }, (args) =>
        args.namespace === 'recording'
          ? { path: args.path, external: true }
          : { path: args.path, namespace: 'recording' },
      );
      plugin.onLoad({ filter: /^pg$/, namespace: 'recording' }, () => ({
        contents: `import pg from 'pg';
          export class Pool extends pg.Pool {
            constructor(config) { super(config); (globalThis.__recordedPools ??= []).push({ ...config }); }
          }`,
        loader: 'js',
      }));
      plugin.onLoad({ filter: /^@insignia\/worker$/, namespace: 'recording' }, () => ({
        contents: `export * from '@insignia/worker';
          export function createPgBossRuntime() { return { start: async () => {}, stop: async () => {} }; }`,
        loader: 'js',
      }));
    },
  };
  const output = new URL(`../.astro/${name}.mjs`, import.meta.url);
  await mkdir(new URL('../.astro/', import.meta.url), { recursive: true });
  await build({
    entryPoints: [new URL(entry, import.meta.url).pathname],
    outfile: output.pathname,
    platform: 'node',
    format: 'esm',
    bundle: true,
    packages: 'external',
    plugins: [recording],
    logLevel: 'silent',
  });
  return output.href;
}

const recordedPools = () => (globalThis as { __recordedPools?: PoolConfig[] }).__recordedPools ?? [];

test('the web pools without limits now share the buyer, purchase and notification limits', () => {
  assert.deepEqual({ ...WEB_POOL_TIMEOUTS }, LIMITS);
});

test('the runtime pool (webhook ingress, artwork, metrics) is built with the limits', async () => {
  const module = await import(await bundleRecordingPools('../src/server/runtime.ts', 'pool-timeouts-runtime'));
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgresql://synthetic-unused/runtime';
  const before = recordedPools().length;
  try {
    const { core } = await module.webRuntime();
    await core.close();
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
  const pools = recordedPools().slice(before);
  assert.equal(pools.length, 1);
  assert.deepEqual(pools[0], { connectionString: 'postgresql://synthetic-unused/runtime', ...LIMITS });
});

test('the admin pool is built with the limits; an injected pool stays its caller’s', async () => {
  const module = await import(await bundleRecordingPools('../src/server/admin/production.ts', 'pool-timeouts-admin'));
  const env = {
    DATABASE_URL: 'postgresql://synthetic-unused/admin',
    SHOPIFY_CLIENT_ID: 'synthetic-client',
    SHOPIFY_CLIENT_SECRET: 'synthetic-secret',
    APP_URL: 'https://app.example',
  };
  const before = recordedPools().length;
  module.createProductionAdminServices(env);
  const pools = recordedPools().slice(before);
  assert.equal(pools.length, 1);
  assert.deepEqual(pools[0], { connectionString: 'postgresql://synthetic-unused/admin', ...LIMITS });
  module.createProductionAdminServices(env, { query: async () => assert.fail('unused') });
  assert.equal(recordedPools().length, before + 1);
});

const postgres = {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 60_000,
};

test(
  'PostgreSQL: a slow statement on a limited pool fails after 10 s and the admin route answers its 503',
  postgres,
  async () => {
    assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the PostgreSQL test');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, ...WEB_POOL_TIMEOUTS });
    try {
      assert.equal(
        (await pool.query<{ statement_timeout: string }>('SHOW statement_timeout')).rows[0]?.statement_timeout,
        '10s',
      );
      const started = performance.now();
      const error = await pool.query('SELECT pg_sleep(30)').then(
        () => assert.fail('a 30 s statement completed'),
        (rejected: unknown) => rejected,
      );
      const elapsed = performance.now() - started;
      assert.ok(elapsed >= 9_500 && elapsed < 12_000, `gave up after ${Math.round(elapsed)} ms`);
      // Whichever side gives up first: the server's statement_timeout or the client's query_timeout.
      assert.ok(
        (error as { code?: unknown }).code === '57014' || (error as Error).message === 'Query read timeout',
        String(error),
      );
      // The pool is usable afterwards.
      assert.equal((await pool.query<{ one: number }>('SELECT 1 AS one')).rows[0]?.one, 1);

      // The admin route turns that failure into its existing recorded 503, not an unexplained 500.
      const recorded: Record<string, unknown>[] = [];
      const response = await handleAdminRequest(
        new Request('https://app.example/api/admin/products', { headers: { Authorization: 'Bearer synthetic' } }),
        adminServices({
          authenticate: async () => adminActor(),
          recordAdminFailure: (failure) => recorded.push(failure as unknown as Record<string, unknown>),
          catalog: {
            list: async () => {
              throw error;
            },
          },
        }),
        { kind: 'list' },
      );
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: 'Admin service unavailable' });
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0]?.adminRoute, 'catalog');
      // pg's DatabaseError carries SQLSTATE 57014 into the log; the client timeout is a plain Error.
      assert.deepEqual(
        [recorded[0]?.errorClass, recorded[0]?.errorCode],
        (error as { code?: unknown }).code === '57014' ? ['DatabaseError', '57014'] : ['Error', undefined],
      );
    } finally {
      await pool.end();
    }
  },
);

test('PostgreSQL: a request waiting for a connection from an exhausted pool fails after 5 s', postgres, async () => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the PostgreSQL test');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, ...WEB_POOL_TIMEOUTS });
  const held = await pool.connect();
  try {
    const started = performance.now();
    await assert.rejects(pool.query('SELECT 1'), /timeout exceeded when trying to connect/);
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 4_500 && elapsed < 7_000, `gave up after ${Math.round(elapsed)} ms`);
  } finally {
    held.release();
    await pool.end();
  }
});
