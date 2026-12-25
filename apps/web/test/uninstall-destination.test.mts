import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { DurableCore } from '@insignia/database';
import { createDurableCore } from '@insignia/database';
import { Pool } from 'pg';
import { installQueue } from '../../../scripts/database/install-queue.mts';
import { record, required, text } from './http-fixtures.mts';
import { type BuiltProcess, startBuilt } from './support/built-process.mts';
import { isolatedDatabase } from './support/isolated-database.mts';

test('built exclusive uninstall callback authenticates its bound generation, settles through queue before create acknowledgement and cannot deactivate a reinstall', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 70_000,
}, async () => {
  assert.ok(process.env.DATABASE_URL);
  const database = await isolatedDatabase('uninstall_http');
  const connectionString = database.connectionString;
  let core: DurableCore | undefined;
  let pool: Pool | undefined;
  const children: BuiltProcess[] = [];
  async function child(kind: 'web' | 'worker', env: NodeJS.ProcessEnv) {
    const started = await startBuilt(kind, env);
    children.push(started);
    return started;
  }
  async function waitFor(predicate: () => Promise<unknown>, message: string, maximum = 180) {
    for (let attempt = 0; attempt < maximum; attempt++) {
      if (await predicate().catch(() => false)) return;
      await delay(100);
    }
    assert.fail(
      `${message}: ${children
        .map((started) => started.output())
        .join('')
        .slice(-1200)}`,
    );
  }
  try {
    await installQueue(connectionString);
    core = createDurableCore(new Pool({ connectionString }));
    pool = new Pool({ connectionString });
    const shopId = randomUUID(),
      domain = `s${randomUUID().replaceAll('-', '')}.myshopify.com`,
      providerId = '91001';
    const wrongShop = randomUUID(),
      wrongDomain = `s${randomUUID().replaceAll('-', '')}.myshopify.com`;
    const externalInstallationId = 'gid://shopify/AppInstallation/91001';
    await required(core).transactions.run((tx) =>
      required(core).tenants.createShop(tx, {
        shopId,
        shopDomain: domain,
        shopifyShopId: providerId,
        externalInstallationId,
      }),
    );
    await required(core).transactions.run((tx) =>
      required(core).tenants.createShop(tx, {
        shopId: wrongShop,
        shopDomain: wrongDomain,
        shopifyShopId: '91002',
        externalInstallationId: 'gid://shopify/AppInstallation/91002',
      }),
    );
    const secret = 'synthetic-exclusive-uninstall-hmac';
    const origin = (
      await child('web', {
        ...process.env,
        DATABASE_URL: connectionString,
        SHOPIFY_WEBHOOK_SECRET: secret,
        APP_URL: 'https://lifecycle.example.test',
      })
    ).url;
    await waitFor(async () => required(await fetch(`${origin}/live`)).ok, 'built server readiness');
    const body = Buffer.from(JSON.stringify({ id: Number(providerId), myshopify_domain: domain }));
    async function post(path: string, overrides: Record<string, string> = {}, raw = body) {
      return fetch(origin + path, {
        method: 'POST',
        body: raw,
        headers: {
          'content-type': 'application/json',
          'x-shopify-hmac-sha256': createHmac('sha256', secret).update(raw).digest('base64'),
          'x-shopify-shop-domain': domain,
          'x-shopify-topic': 'app/uninstalled',
          'x-shopify-api-version': '2026-07',
          'x-shopify-webhook-id': randomUUID(),
          'x-shopify-triggered-at': new Date().toISOString(),
          ...overrides,
        },
      });
    }
    const generic = await post('/api/webhooks/shopify');
    assert.equal(generic.status, 200);
    const genericId = text(record(await generic.json()).inboxId);
    assert.equal(required(await required(core).webhooks.getById(genericId)).resolution, 'unqualified');
    const capability = randomBytes(32).toString('hex'),
      digest = createHash('sha256').update(capability).digest('hex');
    const binding = { shopId, installationGeneration: '1', externalInstallationId, capabilityDigest: digest };
    await required(core).uninstallLifecycle.reserve(binding);
    assert.equal(await required(core).uninstallLifecycle.dispatch(binding), true);
    const path = `/api/webhooks/uninstall/${capability}`;
    const wrongBody = Buffer.from(JSON.stringify({ id: 91002, myshopify_domain: wrongDomain }));
    for (const response of [
      await post(`/api/webhooks/uninstall/${randomBytes(32).toString('hex')}`),
      await post(path, { 'x-shopify-hmac-sha256': `${'A'.repeat(43)}=` }),
      await post(path, { 'x-shopify-shop-domain': wrongDomain }, wrongBody),
      await post(path, { 'x-shopify-shop-domain': wrongDomain }),
    ])
      assert.ok(response.status >= 400, `invalid callback admitted: ${response.status}`);
    assert.equal(
      required(await required(pool).query('SELECT count(*)::int AS n FROM uninstall_delivery_authority')).rows[0].n,
      0,
    );
    assert.equal(required(await required(core).tenants.getCurrentAdminInstallation(shopId)).active, true);
    const accepted = await post(path, { 'x-shopify-topic': 'orders/create' });
    assert.equal(accepted.status, 200);
    const acceptedId = text(record(await accepted.json()).inboxId);
    assert.equal(required(await required(core).webhooks.getById(acceptedId)).topic, 'app/uninstalled');
    assert.equal(required(await required(core).webhooks.getById(acceptedId)).installationGeneration, '1');
    assert.equal(
      required(
        await required(pool).query('SELECT state FROM uninstall_destinations WHERE capability_digest=$1', [digest]),
      ).rows[0].state,
      'dispatched',
      'provider create has not been acknowledged',
    );
    await child('worker', {
      ...process.env,
      DATABASE_URL: connectionString,
      APP_URL: 'https://lifecycle.example.test',
      INSIGNIA_CREDENTIAL_KEY_ID: 'synthetic-lifecycle-key',
      INSIGNIA_CREDENTIAL_KEY_BASE64: Buffer.alloc(32, 7).toString('base64'),
      SHOPIFY_CLIENT_ID: 'synthetic-client',
      SHOPIFY_CLIENT_SECRET: secret,
    });
    await waitFor(
      async () => !required(await required(core).tenants.getCurrentAdminInstallation(shopId)).active,
      'exclusive callback worker deactivation',
    );
    await waitFor(
      async () =>
        required(await required(pool).query('SELECT state FROM pgboss.job WHERE id=$1', [acceptedId])).rows[0]
          ?.state === 'completed',
      'exclusive queue completion',
    );
    assert.equal(required(await required(core).tenants.getCurrentAdminInstallation(wrongShop)).active, true);
    assert.equal(required(await required(core).webhooks.getById(genericId)).resolution, 'unqualified');
    assert.equal(required(await required(core).webhooks.getById(genericId)).state, 'pending');
    assert.equal(
      required(
        await required(pool).query('SELECT count(*)::int AS n FROM uninstall_delivery_authority WHERE inbox_id=$1', [
          genericId,
        ]),
      ).rows[0].n,
      0,
    );
    assert.equal(
      await required(core).transactions.run((tx) =>
        required(core).tenants.startInstallation(tx, shopId, 'gid://shopify/AppInstallation/91003'),
      ),
      '2',
    );
    const oldCallback = await post(path, { 'x-shopify-topic': 'shop/update' });
    assert.equal(oldCallback.status, 200);
    const oldId = text(record(await oldCallback.json()).inboxId);
    await waitFor(
      async () =>
        required(await required(pool).query('SELECT state FROM pgboss.job WHERE id=$1', [oldId])).rows[0]?.state ===
        'completed',
      'old callback queue settlement',
    );
    assert.equal(required(await required(core).webhooks.getById(oldId)).installationGeneration, '1');
    assert.equal(required(await required(core).webhooks.getById(oldId)).state, 'processed');
    const current = await required(core).tenants.getCurrentAdminInstallation(shopId);
    assert.equal(required(current).generation, '2');
    assert.equal(required(current).active, true);
    assert.equal(
      required(
        await required(pool).query(
          'SELECT deactivated_at FROM installation_generations WHERE shop_id=$1 AND generation=2',
          [shopId],
        ),
      ).rows[0].deactivated_at,
      null,
    );
    assert.equal(required(await required(core).tenants.getCurrentAdminInstallation(wrongShop)).active, true);
    assert.equal(
      required(
        await required(pool).query(
          'SELECT count(*)::int AS n FROM uninstall_delivery_authority WHERE capability_digest=$1',
          [digest],
        ),
      ).rows[0].n,
      2,
    );
  } finally {
    for (const started of children.reverse()) await started.stop();
    if (core) await required(core).close();
    if (pool) await required(pool).end();
    await database.close();
  }
});
