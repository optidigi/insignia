import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { build, type Plugin } from 'esbuild';
import { Pool, type PoolConfig } from 'pg';
import { PRODUCTION } from '../../../scripts/release/profile-fixture.mts';
import { handleAdminRequest } from '../src/server/admin/http.ts';
import { WEB_LOCKING_POOL_TIMEOUTS } from '../src/server/database-pool.ts';
import { adminActor, adminServices } from './admin/support/fixtures.mts';

const LIMITS = { connectionTimeoutMillis: 5000, query_timeout: 50000, statement_timeout: 45000 };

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
          export function createPgBossRuntime(options) { globalThis.__recordedQueue = options; return { start: async () => {}, stop: async () => {} }; }`,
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

test('the runtime and admin limits clear a publication lock hold; the server cancels before the client gives up', () => {
  assert.deepEqual({ ...WEB_LOCKING_POOL_TIMEOUTS }, LIMITS);
  // Publication advance() holds the shop lock across three ~8 s Shopify calls (production-publication.ts).
  assert.ok(WEB_LOCKING_POOL_TIMEOUTS.statement_timeout > 3 * 8000);
  assert.ok(WEB_LOCKING_POOL_TIMEOUTS.query_timeout > WEB_LOCKING_POOL_TIMEOUTS.statement_timeout);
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
  // A webhook handoff holds a runtime connection while it waits on the queue's own pool (#1076).
  assert.deepEqual((globalThis as { __recordedQueue?: { timeouts?: unknown } }).__recordedQueue?.timeouts, {
    connectionTimeoutMillis: 5000,
    query_timeout: 12000,
    statement_timeout: 10000,
  });
});

test('the admin pool is built with the limits; an injected pool stays its caller’s', async () => {
  const module = await import(await bundleRecordingPools('../src/server/admin/production.ts', 'pool-timeouts-admin'));
  const env = {
    DATABASE_URL: 'postgresql://synthetic-unused/admin',
    SHOPIFY_CLIENT_ID: 'synthetic-client',
    SHOPIFY_CLIENT_SECRET: 'synthetic-secret',
    APP_URL: 'https://app.example',
    INSIGNIA_RELEASE_PROFILE: PRODUCTION.name,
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

/** A real server-side statement cancellation on a pool built with the production limits. The configured 45 s is
 * lowered for this one transaction only, so the test does not sleep for 45 s. */
async function cancelledStatement(pool: Pool): Promise<{ error: unknown; elapsed: number }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout = '1s'");
    const started = performance.now();
    const error = await client.query('SELECT pg_sleep(30)').then(
      () => assert.fail('a 30 s statement completed'),
      (rejected: unknown) => rejected,
    );
    const elapsed = performance.now() - started;
    await client.query('ROLLBACK');
    return { error, elapsed };
  } finally {
    client.release();
  }
}

test(
  'PostgreSQL: the locking pools carry a 45 s statement limit and the server cancels with 57014',
  postgres,
  async () => {
    assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the PostgreSQL test');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, ...WEB_LOCKING_POOL_TIMEOUTS });
    try {
      const setting = async () =>
        (await pool.query<{ statement_timeout: string }>('SHOW statement_timeout')).rows[0]?.statement_timeout;
      assert.equal(await setting(), '45s');
      const { error, elapsed } = await cancelledStatement(pool);
      assert.equal((error as { code?: unknown }).code, '57014', String(error));
      assert.ok(elapsed >= 900 && elapsed < 3_000, `cancelled after ${Math.round(elapsed)} ms`);
      // The override ended with its transaction, and the pool is usable afterwards.
      assert.equal(await setting(), '45s');
      assert.equal((await pool.query<{ one: number }>('SELECT 1 AS one')).rows[0]?.one, 1);
    } finally {
      await pool.end();
    }
  },
);

test(
  'PostgreSQL: the admin route maps a real statement timeout to its recorded 503 (stubbed catalog)',
  postgres,
  async () => {
    assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the PostgreSQL test');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, ...WEB_LOCKING_POOL_TIMEOUTS });
    let error: unknown;
    try {
      ({ error } = await cancelledStatement(pool));
    } finally {
      await pool.end();
    }
    // Only the error comes from PostgreSQL; the catalog that throws it is a stub, not the admin pool.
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
    assert.equal(recorded[0]?.errorClass, 'DatabaseError');
    assert.equal(recorded[0]?.errorCode, '57014');
  },
);

test('PostgreSQL: a request waiting for a connection from an exhausted pool fails after 5 s', postgres, async () => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the PostgreSQL test');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, ...WEB_LOCKING_POOL_TIMEOUTS });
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
