import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type TestContext, test } from 'node:test';
import { createDurableCore } from '@insignia/database';
import { Pool } from 'pg';

import { describeWorkerFailure, type WorkerTargetFailure } from '../dist/failure-detail.js';
import { createWorkerLeftoverProductFields } from '../dist/leftover-product-fields.js';
import { durableCoreFixture } from './support/durable-core-fixture.mts';

const connectionString = process.env.DATABASE_URL;
const postgres = { skip: !connectionString && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1', timeout: 60_000 };
/** `writtenAt`: when the fields were last written, in seconds after Shopify created the product; an hour by default, as
 * after a publication. */
type Fields = { registration: string | null; policy: string | null; writtenAt?: number };
const NONE: Fields = { registration: null, policy: null };
const START_DELAY_MS = 10 * 60_000;
const gid = (number: number) => `gid://shopify/Product/${number}`;

test('the removal is on by default, off with its switch, and refuses an unknown value at startup', () => {
  const create = (value?: string) =>
    createWorkerLeftoverProductFields({
      core: durableCoreFixture({}),
      env: value === undefined ? {} : { INSIGNIA_LEFTOVER_PRODUCT_FIELDS: value },
      credentials: { acquire: async () => ({ kind: 'missing' }) },
    });
  assert.ok(create());
  assert.ok(create('on'));
  assert.equal(create('off'), undefined);
  assert.throws(() => create('yes'), /INSIGNIA_LEFTOVER_PRODUCT_FIELDS/);
});

/** One reinstalled shop in PostgreSQL and its products in a fake Shopify that answers in pages of `pageSize`. */
async function reinstalledShop(t: TestContext, pageSize = 50) {
  const pool = new Pool({ connectionString });
  const core = createDurableCore(new Pool({ connectionString }));
  t.after(() => Promise.all([core.close(), pool.end()]));
  const shopId = randomUUID();
  const shopDomain = `m${shopId.replaceAll('-', '')}.myshopify.com`;
  const shopifyShopId = BigInt(`0x${shopId.replaceAll('-', '').slice(0, 13)}`).toString();
  await core.transactions.run((tx) => core.tenants.createShop(tx, { shopId, shopDomain, shopifyShopId }));
  async function reinstall(generation: number) {
    await pool.query(
      'UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=$1 AND deactivated_at IS NULL',
      [shopId],
    );
    await core.transactions.run((tx) => core.tenants.startInstallation(tx, shopId));
    await pool.query(
      `INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,scopes,wrapping_key_id,access_envelope,refresh_envelope)
       VALUES($1,$2,'active',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 day','read_products','synthetic','{}','{}')`,
      [shopId, generation],
    );
  }
  await reinstall(2);
  const hex = async (generation: number) =>
    (
      await pool.query<{ hex: string }>(
        `SELECT replace(authorization_generation::text,'-','') AS hex FROM installation_generations WHERE shop_id=$1 AND generation=$2`,
        [shopId, generation],
      )
    ).rows[0]!.hex;
  const fieldsOf = async (generation: number, state = 'ready', policy = 'required'): Promise<Fields> => {
    const prefix = `${await hex(generation)}:1`;
    return { registration: `${prefix}:${state}`, policy: `${prefix}:${policy}` };
  };
  const products = new Map<number, Fields>();
  const requests: string[] = [];
  const failures: string[] = [];
  const warnings: unknown[] = [];
  const shopify = {
    /** Answers instead of the normal one; `land` applies the removal. Null: the normal answer. */
    intercept: null as
      | null
      | ((kind: 'read' | 'remove', land: () => void, after?: string) => Response | Promise<Response> | null),
  };
  /** What Shopify says is left of the shop's 2,000 budget points. */
  const budget = { left: 2_000 };
  let now = Date.now();
  let started = true;
  const createStarting = () =>
    createWorkerLeftoverProductFields({
      core: {
        leftoverProductFields: {
          ...core.leftoverProductFields,
          // Shops of other tests in the same database would take this pass's places.
          selectDue: async (budget) => {
            for (;;) {
              const pages = await core.leftoverProductFields.selectDue({ ...budget, shops: 5 });
              const own = pages.filter((page) => page.shopId === shopId);
              if (own.length || !pages.length) return own;
              await pool.query(`UPDATE leftover_product_fields SET next_at='infinity' WHERE shop_id<>$1`, [shopId]);
            }
          },
        },
      },
      env: {},
      clock: () => (started ? now : now - START_DELAY_MS),
      credentials: {
        acquire: async () => ({
          kind: 'usable',
          shopDomain,
          accessToken: 'synthetic',
          accessExpiresAt: new Date(Date.now() + 3_600_000),
        }),
      },
      observability: {
        logger: { info: () => {}, warn: (event: string, details: unknown) => warnings.push([event, details]) },
      } as never,
      onFailure: (failure: WorkerTargetFailure) => failures.push(String(describeWorkerFailure(failure).failureKind)),
      fetchImpl: async (_url, init) => {
        const { query, variables } = JSON.parse(String(init?.body));
        const kind = query.startsWith('mutation') ? 'remove' : 'read';
        requests.push(kind);
        const land = () => {
          for (const { ownerId, key } of variables.metafields) {
            const product = products.get(Number(ownerId.split('/').at(-1)));
            if (product) product[key === 'insignia_policy_v2' ? 'policy' : 'registration'] = null;
          }
        };
        const instead = await shopify.intercept?.(kind, land, variables.after);
        if (instead) return instead;
        if (kind === 'remove') {
          land();
          return Response.json({ data: { metafieldsDelete: { deletedMetafields: [], userErrors: [] } } });
        }
        const rest = [...products].filter(([number]) => number > Number(variables.after ?? 0));
        const nodes = rest.slice(0, pageSize);
        const createdAt = Date.UTC(2026, 11, 1);
        const value = (text: string | null, { writtenAt = 3_600 }: Fields) =>
          text === null ? null : { value: text, updatedAt: new Date(createdAt + writtenAt * 1_000).toISOString() };
        return Response.json({
          extensions: { cost: { throttleStatus: { maximumAvailable: 2_000, currentlyAvailable: budget.left } } },
          data: {
            shop: { id: `gid://shopify/Shop/${shopifyShopId}` },
            products: {
              nodes: nodes.map(([number, fields]) => ({
                id: gid(number),
                createdAt: new Date(createdAt).toISOString(),
                registration: value(fields.registration, fields),
                policy: value(fields.policy, fields),
              })),
              pageInfo: { hasNextPage: rest.length > pageSize, endCursor: String(nodes.at(-1)?.[0] ?? '') || null },
            },
          },
        });
      },
    })!;
  /** A worker that has been up long enough to begin. */
  const create = () => {
    started = false;
    const worker = createStarting();
    started = true;
    return worker;
  };
  /** Passes until every page is done or one fails. */
  const finish = async (worker = create()) => {
    const total = { pages: 0, cleaned: 0, failed: 0 };
    for (;;) {
      const pass = await worker.runOnce();
      for (const key of ['pages', 'cleaned', 'failed'] as const) total[key] += pass[key];
      if (!pass.pages || pass.failed) return total;
    }
  };
  /** What a publication of the product leaves in our records. */
  const recorded = async (number: number, status: string, generation = 2) => {
    const id = randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(
        `INSERT INTO product_configs(shop_id,config_id,external_product_id,draft_schema_version,draft_value)
         VALUES($1,$2,$3,'synthetic','{}')`,
        [shopId, id, String(number)],
      );
      await client.query(
        `INSERT INTO publication_operations(shop_id,config_id,operation_id,revision_id,installation_generation,
           operation_sequence,expected_projection,expected_projection_digest,status,acknowledged_at,observed_at,
           observed_projection,observed_projection_digest,activated_at,failed_at,superseded_at)
         VALUES($1,$2,$2,$2,$3,1,'{}',$4,$5,now(),now(),'{}',$4,now(),now(),now())`,
        [shopId, id, generation, 'a'.repeat(64), status],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  };
  const row = async () =>
    (
      await pool.query('SELECT next_at,after_cursor,fenced_products FROM leftover_product_fields WHERE shop_id=$1', [
        shopId,
      ])
    ).rows[0];
  return {
    pool,
    core,
    shopId,
    products,
    requests,
    failures,
    warnings,
    shopify,
    budget,
    create,
    createStarting,
    finish,
    reinstall,
    fieldsOf,
    row,
    recorded,
    fenced: (number: number) =>
      core.transactions.run((tx) => core.leftoverProductFields.fencedUntil(tx, shopId, String(number))),
    passTime: async (ms: number) => {
      now += ms;
      await pool.query(
        `UPDATE leftover_product_fields SET fenced_until=fenced_until-make_interval(secs=>$2),
           next_at=next_at-make_interval(secs=>$2) WHERE shop_id=$1`,
        [shopId, ms / 1000],
      );
    },
  };
}

test(
  'after a reinstall every leftover goes; current, foreign and absent fields are never touched',
  postgres,
  async (t) => {
    const shop = await reinstalledShop(t, 3);
    const old = () => shop.fieldsOf(1);
    shop.products.set(1, await old());
    shop.products.set(2, { ...NONE });
    shop.products.set(3, await shop.fieldsOf(2));
    // Halfway a publish of the current installation: only its registration is written over the old policy.
    shop.products.set(4, { ...(await old()), registration: (await shop.fieldsOf(2, 'pending')).registration });
    shop.products.set(5, { registration: 'something:else', policy: null });
    shop.products.set(6, { registration: null, policy: (await shop.fieldsOf(1, 'ready', 'optional')).policy });
    shop.products.set(7, { registration: `${'f'.repeat(32)}:1:ready`, policy: null });
    const before = structuredClone(shop.products);
    const worker = shop.create();
    assert.deepEqual(await shop.finish(worker), { pages: 3, cleaned: 2, failed: 0 });
    assert.deepEqual(shop.products.get(1), NONE);
    assert.deepEqual(shop.products.get(6), NONE);
    for (const number of [2, 3, 4, 5, 7])
      assert.deepEqual(shop.products.get(number), before.get(number), String(number));
    assert.equal(await shop.fenced(1), null, 'A confirmed removal lifts its fence');

    // Nothing more is read for a while; a shop that reinstalls once more starts over at once.
    shop.requests.length = 0;
    assert.deepEqual(await worker.runOnce(), { pages: 0, cleaned: 0, failed: 0 });
    assert.deepEqual(shop.requests, []);
    await shop.reinstall(3);
    assert.deepEqual(await shop.finish(worker), { pages: 3, cleaned: 2, failed: 0 });
    assert.deepEqual(shop.products.get(3), NONE, 'The second installation ended too');
    assert.deepEqual(shop.products.get(4), NONE);
    assert.deepEqual(shop.products.get(5), before.get(5));
  },
);

test('the first pass waits until a web process from before the fence is gone', postgres, async (t) => {
  const shop = await reinstalledShop(t);
  shop.products.set(1, await shop.fieldsOf(1));
  const worker = shop.createStarting();
  await shop.passTime(START_DELAY_MS - 1);
  assert.deepEqual(await worker.runOnce(), { pages: 0, cleaned: 0, failed: 0 });
  assert.deepEqual(shop.requests, []);
  await shop.passTime(1);
  assert.deepEqual(await worker.runOnce(), { pages: 1, cleaned: 1, failed: 0 });
});

test('a shop that uses its Shopify budget itself is left alone, and nothing of it is fenced', postgres, async (t) => {
  const shop = await reinstalledShop(t);
  shop.products.set(1, await shop.fieldsOf(1));
  shop.budget.left = 900;
  const worker = shop.create();
  assert.deepEqual(await worker.runOnce(), { pages: 1, cleaned: 0, failed: 1 });
  assert.deepEqual(shop.failures, ['product_fields.throttled']);
  assert.deepEqual(shop.requests, ['read']);
  assert.equal(await shop.fenced(1), null);
  shop.budget.left = 2_000;
  assert.equal((await worker.runOnce()).pages, 0);
  await shop.passTime(5 * 60_000);
  assert.deepEqual(await worker.runOnce(), { pages: 1, cleaned: 1, failed: 0 });
});

test(
  'a pass takes one page, and a throttled shop rests and goes on where it was after a restart',
  postgres,
  async (t) => {
    const shop = await reinstalledShop(t, 1);
    for (let number = 1; number <= 4; number++) shop.products.set(number, await shop.fieldsOf(1));
    const first = shop.create();
    assert.deepEqual(await first.runOnce(), { pages: 1, cleaned: 1, failed: 0 });
    assert.deepEqual(shop.requests, ['read', 'read', 'remove', 'read']);
    await first.runOnce();
    assert.equal((await shop.row()).after_cursor, '2');
    shop.shopify.intercept = () =>
      Response.json({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] });
    const worker = shop.create();
    assert.deepEqual(await worker.runOnce(), { pages: 1, cleaned: 0, failed: 1 });
    assert.deepEqual(shop.failures, ['product_fields.throttled']);
    shop.shopify.intercept = null;
    shop.requests.length = 0;
    await shop.passTime(60_000);
    await worker.runOnce();
    assert.deepEqual(shop.requests, [], 'Left alone for five minutes');
    // A new worker process goes on at the third product.
    assert.deepEqual(await shop.finish(), { pages: 2, cleaned: 2, failed: 0 });
    assert.ok([...shop.products.values()].every((fields) => !fields.registration && !fields.policy));
  },
);

test('a worker that is stopping sends no removal, keeps the page and leaves no fence', postgres, async (t) => {
  const shop = await reinstalledShop(t);
  shop.products.set(1, await shop.fieldsOf(1));
  const worker = shop.create();
  assert.deepEqual(await worker.runOnce(() => true), { pages: 0, cleaned: 0, failed: 0 });
  assert.deepEqual(shop.requests, []);
  for (const reads of [1, 2]) {
    shop.requests.length = 0;
    assert.deepEqual(await worker.runOnce(() => shop.requests.length >= reads), { pages: 1, cleaned: 0, failed: 0 });
    assert.deepEqual(shop.requests, Array(reads).fill('read'));
    assert.equal(await shop.fenced(1), null);
  }
  assert.deepEqual(await worker.runOnce(), { pages: 1, cleaned: 1, failed: 0 });
});

test('a removal without an answer keeps publications away until it can no longer arrive', postgres, async (t) => {
  const shop = await reinstalledShop(t);
  shop.products.set(1, await shop.fieldsOf(1));
  shop.products.set(2, { ...NONE });
  let late = () => {};
  shop.shopify.intercept = (kind, land) => {
    if (kind === 'read') return null;
    late = land;
    throw new TypeError('synthetic lost answer');
  };
  const worker = shop.create();
  assert.deepEqual(await worker.runOnce(), { pages: 1, cleaned: 0, failed: 1 });
  assert.ok(await shop.fenced(1), 'A publication of this product waits');
  assert.equal(await shop.fenced(2), null, 'Other products publish');
  shop.shopify.intercept = null;
  shop.requests.length = 0;
  await shop.create().runOnce();
  assert.deepEqual(shop.requests, [], 'So does another worker');
  late();
  await shop.passTime(6 * 60_000);
  assert.equal(await shop.fenced(1), null);
  assert.deepEqual(await worker.runOnce(), { pages: 1, cleaned: 0, failed: 0 });
  assert.deepEqual(shop.requests, ['read'], 'It had arrived: the page reads as clean');
  assert.equal((await worker.runOnce()).pages, 0);
});

test(
  'a publication that finished just before the fence is not undone, and a failed reread sends nothing',
  postgres,
  async (t) => {
    const shop = await reinstalledShop(t);
    shop.products.set(1, await shop.fieldsOf(1));
    const published = await shop.fieldsOf(2);
    let reads = 0;
    shop.shopify.intercept = (kind) => {
      assert.equal(kind, 'read');
      return ++reads === 2 ? new Response('', { status: 503 }) : null;
    };
    assert.equal((await shop.create().runOnce()).failed, 1);
    assert.equal(await shop.fenced(1), null, 'Nothing was sent, so nothing waits');
    reads = 0;
    shop.shopify.intercept = () => {
      if (++reads === 2) shop.products.set(1, { ...published });
      return null;
    };
    assert.deepEqual(await shop.create().runOnce(), { pages: 1, cleaned: 0, failed: 0 });
    assert.deepEqual(shop.products.get(1), published);
    assert.equal(shop.requests.includes('remove'), false);
  },
);

test('a removal that did not happen is a failure and is tried again', postgres, async (t) => {
  const shop = await reinstalledShop(t);
  shop.products.set(1, await shop.fieldsOf(1));
  shop.shopify.intercept = (kind) =>
    kind === 'remove'
      ? Response.json({ data: { metafieldsDelete: { deletedMetafields: [null, null], userErrors: [] } } })
      : null;
  const worker = shop.create();
  assert.equal((await worker.runOnce()).failed, 1);
  shop.shopify.intercept = null;
  await shop.passTime(6 * 60_000);
  assert.deepEqual(await worker.runOnce(), { pages: 1, cleaned: 1, failed: 0 });
});

test('a duplicate becomes an ordinary product, and its original stays as it is', postgres, async (t) => {
  const shop = await reinstalledShop(t, 2);
  const fields = await shop.fieldsOf(2);
  shop.products.set(1, { ...fields });
  await shop.recorded(1, 'activated');
  const worker = shop.create();
  assert.deepEqual(await shop.finish(worker), { pages: 1, cleaned: 0, failed: 0 });
  // Duplicated twice, and one of the copies once more. Shopify dates a copy's fields when it makes the copy; should it
  // keep the original's date instead, they are older than the copy.
  shop.products.set(2, { ...fields, writtenAt: 1 });
  shop.products.set(3, { ...fields, writtenAt: 10 });
  shop.products.set(4, { ...(await shop.fieldsOf(2, 'ready', 'optional')), writtenAt: -86_400 });
  assert.equal((await worker.runOnce()).pages, 0);
  await shop.passTime(5 * 60_000);
  assert.deepEqual(await shop.finish(worker), { pages: 2, cleaned: 3, failed: 0 });
  for (const number of [2, 3, 4]) {
    const { registration, policy } = shop.products.get(number)!;
    assert.deepEqual({ registration, policy }, NONE, String(number));
  }
  assert.deepEqual(shop.products.get(1), fields);
  // The next check reads only the last page again.
  shop.requests.length = 0;
  await shop.passTime(5 * 60_000);
  assert.deepEqual(await shop.finish(worker), { pages: 1, cleaned: 0, failed: 0 });
  assert.deepEqual(shop.requests, ['read']);
});

test('fields that may be the product’s own are never removed', postgres, async (t) => {
  const shop = await reinstalledShop(t);
  const fields = await shop.fieldsOf(2);
  // Without a record, as after restoring an older database: written after the product was made, so by a publication.
  shop.products.set(1, { ...fields, writtenAt: 11 });
  shop.products.set(2, { ...fields });
  // With a record, whatever the dates say: live or taken off, running, stopped, superseded or resolved by hand, and
  // published by the earlier installation only.
  for (const [number, status, generation] of [
    [3, 'activated', 2],
    [4, 'requested', 2],
    [5, 'observed', 2],
    [6, 'superseded', 2],
    [7, 'failed', 2],
    [8, 'activated', 1],
  ] as const) {
    shop.products.set(number, { ...fields, writtenAt: 1 });
    await shop.recorded(number, status, generation);
  }
  // Duplicated during a publication, or changed by something else.
  const hex = fields.registration!.split(':')[0];
  const values: [string | null, string | null][] = [
    [`${hex}:1:pending`, null],
    [`${hex}:1:pending`, `${hex}:1:required`],
    [`${hex}:2:pending`, `${hex}:1:required`],
    [`${hex}:2:ready`, `${hex}:1:required`],
    [`${hex}:1:ready`, null],
    [null, `${hex}:1:required`],
    [`${hex}:1:ready`, 'something:else'],
    [`${'f'.repeat(32)}:1:ready`, `${'f'.repeat(32)}:1:required`],
  ];
  for (const [index, [registration, policy]] of values.entries())
    shop.products.set(20 + index, { registration, policy, writtenAt: 1 });
  const before = structuredClone(shop.products);
  assert.deepEqual(await shop.finish(), { pages: 1, cleaned: 0, failed: 0 });
  assert.deepEqual(shop.products, before);
  assert.equal(shop.requests.includes('remove'), false);
});

test('a duplicate that is published between the first read and the fence keeps its new fields', postgres, async (t) => {
  const shop = await reinstalledShop(t);
  shop.products.set(1, { ...(await shop.fieldsOf(2)), writtenAt: 1 });
  let reads = 0;
  shop.shopify.intercept = () => {
    // The policy can keep the copied value; the registration is always written again.
    if (++reads === 2) shop.products.get(1)!.writtenAt = 60;
    return null;
  };
  assert.deepEqual(await shop.finish(), { pages: 1, cleaned: 0, failed: 0 });
  assert.equal(shop.requests.includes('remove'), false);
});

test(
  'a cursor that Shopify no longer accepts starts the shop over; any other failure keeps its place',
  postgres,
  async (t) => {
    const shop = await reinstalledShop(t, 1);
    for (const number of [1, 2]) shop.products.set(number, { ...NONE });
    const worker = shop.create();
    assert.deepEqual(await shop.finish(worker), { pages: 2, cleaned: 0, failed: 0 });
    assert.equal((await shop.row()).after_cursor, '1');
    shop.products.set(3, { ...(await shop.fieldsOf(2)), writtenAt: 1 });
    const refusal = () => Response.json({ errors: [{ message: 'synthetic refusal' }] });
    // Shopify answers nothing at all.
    shop.shopify.intercept = refusal;
    await shop.passTime(5 * 60_000);
    assert.equal((await worker.runOnce()).failed, 1);
    assert.equal((await shop.row()).after_cursor, '1');
    // Shopify itself fails, on this page only.
    shop.shopify.intercept = (_kind, _land, after) =>
      after === '1'
        ? Response.json({ errors: [{ message: 'synthetic', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] })
        : null;
    await shop.passTime(5 * 60_000);
    assert.equal((await worker.runOnce()).failed, 1);
    assert.equal((await shop.row()).after_cursor, '1');
    // It refuses only the cursor.
    shop.shopify.intercept = (_kind, _land, after) => (after === '1' ? refusal() : null);
    await shop.passTime(5 * 60_000);
    assert.equal((await worker.runOnce()).failed, 1);
    assert.equal((await shop.row()).after_cursor, null);
    assert.deepEqual(shop.failures, [
      'product_fields.graphql_error',
      'product_fields.provider_unavailable',
      'product_fields.graphql_error',
    ]);
    shop.shopify.intercept = null;
    await shop.passTime(5 * 60_000);
    assert.deepEqual(await shop.finish(worker), { pages: 3, cleaned: 1, failed: 0 });
  },
);

test(
  'finished fields without a record that are too new for a duplicate are logged once, by number only',
  postgres,
  async (t) => {
    const shop = await reinstalledShop(t);
    const fields = await shop.fieldsOf(2);
    shop.products.set(1, { ...fields });
    await shop.recorded(1, 'activated');
    shop.products.set(2, { ...fields, writtenAt: 11 });
    shop.products.set(3, { ...fields, writtenAt: 60 });
    const worker = shop.create();
    await shop.finish(worker);
    const line = (count: number) => [
      'unrecorded_product_fields',
      { shopId: shop.shopId, installationGeneration: '2', count },
    ];
    assert.deepEqual(shop.warnings, [line(2)]);
    shop.products.set(4, { ...fields, writtenAt: 60 });
    for (let check = 0; check < 2; check++) {
      await shop.passTime(5 * 60_000);
      assert.equal((await shop.finish(worker)).pages, 1);
    }
    assert.deepEqual(shop.warnings, [line(2), line(1)]);
  },
);
