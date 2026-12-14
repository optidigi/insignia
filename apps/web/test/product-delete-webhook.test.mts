import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CONFIG_DRAFT_STORAGE_VERSION, createDurableCore, type DurableCore } from '@insignia/database';
import { Pool } from 'pg';
import { installQueue } from '../../../scripts/database/install-queue.mts';
import { record, required, text } from './http-fixtures.mts';
import { type BuiltProcess, startBuilt } from './support/built-process.mts';
import { isolatedDatabase } from './support/isolated-database.mts';

// #945: Shopify's products/delete reaches the built web route, the durable inbox and pg-boss, and the
// built worker marks the setup deleted. Every receipt ends processed, whatever its content.
test('a signed products/delete marks the setup deleted in Shopify through the built web route, queue and worker', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 90_000,
}, async () => {
  assert.ok(process.env.DATABASE_URL);
  const database = await isolatedDatabase('product_delete');
  const connectionString = database.connectionString;
  let core: DurableCore | undefined;
  let pool: Pool | undefined;
  const children: BuiltProcess[] = [];
  async function waitFor(predicate: () => Promise<unknown>, message: string) {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (await predicate().catch(() => false)) return;
      await delay(100);
    }
    assert.fail(
      `${message}: ${children
        .map((started) => started.output())
        .join('')
        .slice(-1500)}`,
    );
  }
  try {
    await installQueue(connectionString);
    core = createDurableCore(new Pool({ connectionString }));
    pool = new Pool({ connectionString });
    const db = required(core);
    const shopId = randomUUID(),
      domain = `s${randomUUID().replaceAll('-', '')}.myshopify.com`;
    await db.transactions.run((tx) =>
      db.tenants.createShop(tx, {
        shopId,
        shopDomain: domain,
        shopifyShopId: '94501',
        externalInstallationId: 'gid://shopify/AppInstallation/94501',
      }),
    );
    // 2^53 + 1: a product id that a Number would round to its neighbour, which is also stored.
    const exact = '9007199254740993',
      neighbour = '9007199254740992';
    await db.transactions.run(async (tx) => {
      for (const productId of [exact, neighbour])
        await db.configs.createConfig(tx, {
          shopId,
          configId: randomUUID(),
          externalProductId: productId,
          draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
          draftValue: { version: 'm5-merchant-draft-v1' },
        });
    });
    const secret = 'synthetic-product-delete-hmac';
    const web = await startBuilt('web', {
      ...process.env,
      DATABASE_URL: connectionString,
      SHOPIFY_WEBHOOK_SECRET: secret,
      APP_URL: 'https://presence.example.test',
    });
    children.push(web);
    await waitFor(async () => required(await fetch(`${web.url}/live`)).ok, 'built server readiness');
    async function post(raw: string, id = randomUUID(), apiVersion = '2026-07') {
      const body = Buffer.from(raw);
      const response = await fetch(`${web.url}/api/webhooks/shopify`, {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-shopify-hmac-sha256': createHmac('sha256', secret).update(body).digest('base64'),
          'x-shopify-shop-domain': domain,
          'x-shopify-topic': 'products/delete',
          'x-shopify-api-version': apiVersion,
          'x-shopify-webhook-id': id,
          'x-shopify-triggered-at': '2026-12-14T10:00:00.000Z',
        },
      });
      assert.equal(response.status, 200);
      return text(record(await response.json()).inboxId);
    }
    const deliveryId = randomUUID();
    const marked = await post(`{"id":${exact}}`, deliveryId);
    const others = [
      await post('{"id":945945}', undefined, '2026-10'), // unknown product
      await post('{"id":"abc"}'), // malformed id
      await post('not json'),
    ];
    const state = async (inboxId: string) =>
      required(await required(pool).query('SELECT state FROM inbox_messages WHERE id=$1', [inboxId])).rows[0]?.state;
    children.push(
      await startBuilt('worker', {
        ...process.env,
        DATABASE_URL: connectionString,
        APP_URL: 'https://presence.example.test',
        INSIGNIA_CREDENTIAL_KEY_ID: 'synthetic-presence-key',
        INSIGNIA_CREDENTIAL_KEY_BASE64: Buffer.alloc(32, 7).toString('base64'),
        SHOPIFY_CLIENT_ID: 'synthetic-client',
        SHOPIFY_CLIENT_SECRET: secret,
      }),
    );
    for (const inboxId of [marked, ...others])
      await waitFor(async () => (await state(inboxId)) === 'processed', `receipt ${inboxId} processed`);
    await waitFor(
      async () =>
        required(await required(pool).query('SELECT state FROM pgboss.job WHERE id=$1', [marked])).rows[0]?.state ===
        'completed',
      'queue completion',
    );
    assert.equal(await db.configs.isShopifyDeleted(shopId, exact), true);
    assert.equal(await db.configs.isShopifyDeleted(shopId, neighbour), false);
    const stamp = async () =>
      required(
        await required(pool).query(
          'SELECT shopify_deleted_at FROM product_configs WHERE shop_id=$1 AND external_product_id=$2',
          [shopId, exact],
        ),
      ).rows[0]?.shopify_deleted_at as Date;
    const first = await stamp();
    // Shopify's retry of the same delivery is the same receipt and changes nothing.
    assert.equal(await post(`{"id":${exact}}`, deliveryId), marked);
    assert.equal(await state(marked), 'processed');
    assert.deepEqual(await stamp(), first);
    // A processed receipt leaves no webhook obligation that would hold back privacy erasure.
    assert.equal(
      required(
        await required(pool).query(
          `SELECT count(*)::int AS n FROM inbox_messages WHERE shop_id=$1 AND state<>'processed'`,
          [shopId],
        ),
      ).rows[0].n,
      0,
    );
  } finally {
    for (const started of children.reverse()) await started.stop();
    await core?.close();
    await pool?.end();
    await database.close();
  }
});
