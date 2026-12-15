import { randomUUID } from 'node:crypto';
import type { ArtworkRecord } from '@insignia/application';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/client/database.js';
import { createArtworkRepository } from '../src/repositories/artwork.js';
import { createPurchaseListRepository } from '../src/repositories/purchase-list.js';
import { createTestShop, openTestDatabase } from './support/postgres.js';

// Audit 3.4 and 3.5 (14 December 2026): the orders list and upload admission must read a page or a
// bounded window of a large shop, not every row it ever had. Volumes are a busy shop's: thousands of
// orders and tens of thousands of retained upload tombstones, next to other shops' rows.
const ORDERS = 4000;
const TOMBSTONES = 20000;
// Uploads not yet erased: a week of retention at about 70 a day, all older than the last day.
const RETAINED = 500;

type Captured = { text: string; values: unknown[] };
type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Index Searches'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: PlanNode[];
};
const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

/** The rows each scan of `relation` touched: returned plus discarded by filters, across loops. */
function rowsRead(plan: PlanNode, relation: string) {
  return nodes(plan)
    .filter((node) => node['Relation Name'] === relation)
    .reduce(
      (sum, node) =>
        sum +
        ((node['Actual Rows'] ?? 0) +
          (node['Rows Removed by Filter'] ?? 0) +
          (node['Rows Removed by Index Recheck'] ?? 0)) *
          (node['Actual Loops'] ?? 1),
      0,
    );
}

describe.runIf(Boolean(process.env.DATABASE_URL))('large-shop query bounds', () => {
  let db: Awaited<ReturnType<typeof openTestDatabase>>;
  let pool: Pool;
  const captured: Captured[] = [];
  let capturing: Pool;
  let shopId: string;
  const seededShops: string[] = [];
  const now = new Date('2026-12-15T12:00:00Z');

  async function explain(query: Captured, analyze: boolean): Promise<PlanNode> {
    const result = await pool.query<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
      `EXPLAIN (${analyze ? 'ANALYZE, BUFFERS, ' : ''}FORMAT JSON) ${query.text}`,
      query.values,
    );
    const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
    if (!plan) throw new Error('missing plan');
    return plan;
  }
  function lastQuery(match: RegExp) {
    const query = [...captured].reverse().find((entry) => match.test(entry.text));
    if (!query) throw new Error(`no captured query matching ${match}`);
    return query;
  }

  beforeAll(async () => {
    db = await openTestDatabase();
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    // Record the SQL the real repositories send, so the plans below are of the shipped queries.
    capturing = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    const connect = capturing.connect.bind(capturing) as () => Promise<PoolClient>;
    Object.assign(capturing, {
      async connect() {
        const client = await connect();
        if (!(client as PoolClient & { recorded?: true }).recorded) {
          const query = client.query.bind(client) as (...args: unknown[]) => unknown;
          Object.assign(client, {
            recorded: true,
            query: (...args: unknown[]) => {
              const [first, second] = args;
              if (typeof first === 'string') captured.push({ text: first, values: (second as unknown[]) ?? [] });
              else if (first && typeof first === 'object' && 'text' in first)
                captured.push({ text: String(first.text), values: (first as { values?: unknown[] }).values ?? [] });
              return query(...args);
            },
          });
        }
        return client;
      },
    });
    const shops = [await createTestShop(db), await createTestShop(db), await createTestShop(db)];
    shopId = shops[0]?.shopId ?? '';
    seededShops.push(...shops.map((shop) => shop.shopId));
    for (const [index, shop] of shops.entries()) {
      await pool.query(
        `INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor)
         SELECT gen_random_uuid(),$1,1,'gid://shopify/Order/'||($2::bigint+n),$3::timestamptz-n*interval '1 hour','USD',0 FROM generate_series(1,$4::int) n`,
        [shop.shopId, (index + 1) * 10_000_000, now, ORDERS],
      );
      await pool.query(
        `INSERT INTO purchase_order_labels(shop_id,purchase_id,order_name) SELECT shop_id,purchase_id,'#'||substr(order_id,22) FROM purchase_orders WHERE shop_id=$1`,
        [shop.shopId],
      );
      // Lifetime uploads: tombstones are never purged (spec §8.4 keeps the row as the erasure record).
      await pool.query(
        `INSERT INTO artwork_assets(asset_id,shop_id,installation_generation,owner_hash,declared_mime,declared_bytes,state,quarantine_key,original_key,preview_key,collected_at,upload_until,expires_at)
         SELECT id,$1,1,NULL,'image/png',1000,'DELETED','q/'||id,'o/'||id,'p/'||id,c,c+interval '5 minutes',c+interval '7 days'
         FROM (SELECT gen_random_uuid() AS id,$2::timestamptz-interval '2 days'-n*interval '10 minutes' AS c FROM generate_series(1,$3::int) n) s`,
        [shop.shopId, now, TOMBSTONES],
      );
      await pool.query(
        `INSERT INTO artwork_assets(asset_id,shop_id,installation_generation,owner_hash,declared_mime,declared_bytes,state,quarantine_key,original_key,preview_key,collected_at,upload_until,expires_at,rejection)
         SELECT id,$1,1,repeat('b',64),'image/png',1000,'REJECTED','q/'||id,'o/'||id,'p/'||id,c,c+interval '5 minutes',c+interval '7 days','synthetic'
         FROM (SELECT gen_random_uuid() AS id,$2::timestamptz-interval '1 day'-n*interval '15 minutes' AS c FROM generate_series(1,$3::int) n) s`,
        [shop.shopId, now, RETAINED],
      );
    }
    await pool.query('ANALYZE purchase_orders, purchase_order_labels, artwork_assets');
  }, 120_000);
  afterAll(async () => {
    // The suite shares one database: leave no uploads for the artwork cleanup sweeps of later files.
    // Orders are immutable (no DELETE). They stay under their own shops, with no payloads, paid facts or
    // customer links for a sweep to pick up.
    await pool?.query('DELETE FROM artwork_assets WHERE shop_id=ANY($1::text[])', [seededShops]);
    await capturing?.end();
    await pool?.end();
    await db?.destroy();
  });

  it('reads one page of orders for each date-sorted page, not the whole shop', async () => {
    const list = createPurchaseListRepository(createDatabase(capturing));
    const first = await list.listIds(shopId, { sort: 'date-desc', before: null, limit: 20 });
    expect(first).toHaveLength(20);
    const newest = await explain(lastQuery(/FROM purchase_orders o/), true);
    expect(rowsRead(newest, 'purchase_orders')).toBeLessThanOrEqual(40);

    // The next page, from the cursor of the last order shown.
    await list.listIds(shopId, { sort: 'date-desc', before: first.at(-1) ?? null, limit: 20 });
    const next = await explain(lastQuery(/FROM purchase_orders o/), true);
    expect(rowsRead(next, 'purchase_orders')).toBeLessThanOrEqual(40);
  });

  it('looks up ordered artwork by its key under the artwork filter', async () => {
    const list = createPurchaseListRepository(createDatabase(capturing));
    await list.listIds(shopId, { sort: 'date-desc', artwork: 'complete', before: null, limit: 20 });
    const plan = await explain(lastQuery(/FROM purchase_orders o/), false);
    const assetScans = nodes(plan).filter((node) => node['Relation Name'] === 'artwork_assets');
    expect(assetScans.length).toBeGreaterThan(0);
    for (const scan of assetScans) expect(scan['Index Name']).toBe('artwork_assets_pkey');
  });

  it('reads only the 60-day statistics window', async () => {
    const list = createPurchaseListRepository(createDatabase(capturing));
    await list.statistics(shopId, 'UTC', now);
    const plan = await explain(lastQuery(/WITH relevant AS/), true);
    // 60 days of hourly orders is 1,440 rows; the shop has 4,000.
    expect(rowsRead(plan, 'purchase_orders')).toBeLessThanOrEqual(1500);
  });

  it('admits an upload by reading the last day and retained uploads, not every tombstone', async () => {
    const store = createArtworkRepository(capturing, createDatabase(pool));
    const assetId = randomUUID();
    const input: ArtworkRecord = {
      assetId,
      shopId,
      installationGeneration: '1',
      ownerHash: 'a'.repeat(64),
      declaredMime: 'image/png',
      declaredBytes: 10,
      state: 'UPLOADING',
      quarantineKey: `quarantine/${assetId}`,
      originalKey: `original/${assetId}`,
      previewKey: `preview/${assetId}`,
      collectedAt: now,
      uploadUntil: new Date(+now + 300_000),
      expiresAt: new Date(+now + 604_800_000),
      claimId: null,
      manifest: null,
      rejection: null,
    };
    await store.create(input);
    const plan = await explain(lastQuery(/AS owner_daily_free_at/), true);
    // Retained uploads are bounded by retention; tombstones are not, and are not read.
    expect(rowsRead(plan, 'artwork_assets')).toBeLessThanOrEqual(RETAINED + 100);
    // The 24-hour window is a skip scan of artwork_tenant (shop, generation, collected_at): one descent
    // per installation generation, not a walk over the shop's index entries.
    const window = nodes(plan).filter(
      (node) => node['Relation Name'] === 'artwork_assets' && node['Index Name'] === 'artwork_tenant',
    );
    expect(window).toHaveLength(1);
    expect(window[0]?.['Index Searches']).toBeLessThanOrEqual(3);
    // Pages touched for the whole admission read, against thousands for a scan of the tombstones.
    expect((plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0)).toBeLessThanOrEqual(200);
  });
});
