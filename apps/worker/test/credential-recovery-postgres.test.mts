import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  bootstrapExpiringOfflineCredentials,
  type CredentialReauthEvent,
  createAdminReadCredentialSource,
  type ExpiringOfflineTokenPair,
} from '@insignia/application';
import { createDurableCore, type DurableCore } from '@insignia/database';
import { createShopifyOfflineRefreshTransport, readShopifyOrderChanges } from '@insignia/shopify';
import { Pool } from 'pg';
import { withCredentialCause } from '../dist/failure-detail.js';
import { credentialLifecycle } from '../dist/handlers.js';

/**
 * #790: on review stores Shopify refused an unexpired offline access token (Admin 401) and then its refresh
 * token with a 4xx other than the documented `401 {"error":"invalid_request"}`. The credential stayed active at
 * version 1 and discovery failed every pass. These run the worker's real composition against PostgreSQL.
 */
const skip = !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1';
const keys = { currentKeyId: 'synthetic-key', keys: { 'synthetic-key': Buffer.alloc(32, 29) } };

function pair(label: string): ExpiringOfflineTokenPair {
  return {
    schemaVersion: 'm3-offline-credential-v1',
    accessToken: `synthetic-access-${label}`,
    refreshToken: `synthetic-refresh-${label}`,
    accessExpiresAt: new Date(Date.now() + 3_600_000),
    refreshExpiresAt: new Date(Date.now() + 86_400_000),
    scopes: 'read_orders',
  };
}

async function installedShop(core: DurableCore) {
  const shopId = randomUUID();
  const shopDomain = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const externalInstallationId = `gid://shopify/AppInstallation/${Math.floor(Math.random() * 1e9)}`;
  await core.transactions.run((tx) =>
    core.tenants.createShop(tx, {
      shopId,
      shopifyShopId: `${Date.now()}${Math.floor(Math.random() * 100000)}`,
      shopDomain,
      externalInstallationId,
    }),
  );
  await credentialLifecycle(core).install({ shopId, installationGeneration: '1', pair: pair('v1') });
  return { shopId, shopDomain, externalInstallationId, installationGeneration: '1' };
}

/** Shopify's refresh endpoint: counts requests and answers with `answer`. Never echoes the request. */
function refreshEndpoint(answer: (call: number) => Response | Promise<Response>) {
  const state = { calls: 0 };
  const fetchImpl = (async () => answer(++state.calls)) as typeof fetch;
  return {
    state,
    transport: createShopifyOfflineRefreshTransport({
      clientId: 'synthetic-client',
      clientSecret: 'synthetic-secret',
      fetchImpl,
    }),
  };
}

/** One discovery read of the shop's orders through the worker's credential wrapper; the Admin API says 401. */
function discover(
  source: Parameters<typeof withCredentialCause>[0],
  shop: { shopId: string; installationGeneration: string },
  admin: { calls: number },
) {
  const until = new Date(Date.now() - 1000).toISOString().replace(/\.\d{3}Z$/, '.000Z');
  return withCredentialCause(source, (credentials) =>
    readShopifyOrderChanges(
      { ...shop, since: new Date(Date.now() - 600_000).toISOString().replace(/\.\d{3}Z$/, '.000Z'), until },
      {
        credentials,
        fetchImpl: (async () => {
          admin.calls++;
          return new Response('{"errors":"[API] Invalid API key or access token"}', { status: 401 });
        }) as typeof fetch,
      },
    ),
  );
}

test('#790: an Admin 401 and a refused refresh end in reauth-required; the next admin session exchanges again', {
  skip,
  timeout: 30_000,
}, async () => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the credential recovery test');
  const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }), { credentialKeys: keys });
  try {
    const shop = await installedShop(core);
    const identity = { shopId: shop.shopId, installationGeneration: '1' };
    // Shopify refuses the refresh token with a 401 that is not the documented invalid_request body.
    const refresh = refreshEndpoint(() => Response.json({ error: 'invalid_grant' }, { status: 401 }));
    const events: CredentialReauthEvent[] = [];
    const source = createAdminReadCredentialSource({
      tenants: core.tenants,
      credentials: credentialLifecycle(core),
      refresh: refresh.transport,
      onReauthRequired: (event) => events.push(event),
    });
    const admin = { calls: 0 };

    await assert.rejects(discover(source, shop, admin), { name: 'ShopifyOrderReadError', kind: 'access_denied' });
    assert.equal(admin.calls, 1);
    // The 401 forced exactly one refresh, which Shopify refused: the credential needs a new exchange.
    assert.equal(refresh.state.calls, 1);
    const marked = await core.credentials.metadata(identity);
    assert.equal(marked?.state, 'reauth-required');
    assert.equal(marked?.credential_version, '1');
    assert.deepEqual(events, [{ ...identity, failure: 'refresh_terminal_refused', providerStatus: 401 }]);
    assert.ok(!JSON.stringify(events).includes('synthetic'), 'the report carries no token');

    // The next pass stops at the credential: no Admin request, no refresh, no second report.
    await assert.rejects(discover(source, shop, admin), { name: 'WorkerCredentialError', kind: 'reauth_required' });
    assert.equal(admin.calls, 1);
    assert.equal(refresh.state.calls, 1);
    assert.equal(events.length, 1);

    // A merchant opening the app exchanges a new offline token; the version goes up.
    const scope = await core.tenants.getActiveAuthorizationScope(identity);
    assert.ok(scope);
    const exchanged = await bootstrapExpiringOfflineCredentials({
      credentials: core.credentials,
      identity: {
        ...identity,
        authorizationGeneration: scope.authorizationGeneration,
        authorizationEpoch: scope.authorizationEpoch,
        externalInstallationId: shop.externalInstallationId,
      },
      exchange: async () => pair('v2'),
    });
    assert.equal(exchanged, 'installed');
    const recovered = await core.credentials.metadata(identity);
    assert.equal(recovered?.state, 'active');
    assert.equal(recovered?.credential_version, '2');
    const usable = await source.acquire(identity);
    if (usable.kind !== 'usable') throw new Error(`Expected a usable credential, got ${usable.kind}`);
    assert.equal(usable.accessToken, 'synthetic-access-v2');
    assert.equal(usable.credentialVersion, '2');
  } finally {
    await core.close();
  }
});

test('#790: concurrent 401s force one refresh per credential version, through the refresh claim', {
  skip,
  timeout: 30_000,
}, async () => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the credential recovery test');
  const first = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }), { credentialKeys: keys });
  const second = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }), { credentialKeys: keys });
  try {
    const shop = await installedShop(first);
    const identity = { shopId: shop.shopId, installationGeneration: '1' };
    // Shopify issues a new pair after a short delay, so both workers' reports overlap the refresh.
    const refresh = refreshEndpoint(async (call) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return Response.json({
        access_token: `synthetic-access-r${call}`,
        refresh_token: `synthetic-refresh-r${call}`,
        expires_in: 3600,
        refresh_token_expires_in: 86_400,
        scope: 'read_orders',
      });
    });
    const sources = [first, second].map((core) =>
      createAdminReadCredentialSource({
        tenants: core.tenants,
        credentials: credentialLifecycle(core),
        refresh: refresh.transport,
      }),
    );
    const admin = { calls: 0 };
    const results = await Promise.allSettled(sources.map((source) => discover(source, shop, admin)));
    assert.deepEqual(
      results.map((result) => result.status),
      ['rejected', 'rejected'],
    );
    assert.equal(admin.calls, 2);
    // Both workers saw the 401 on version 1; only one refresh reached Shopify.
    assert.equal(refresh.state.calls, 1);
    const refreshed = await first.credentials.metadata(identity);
    assert.equal(refreshed?.state, 'active');
    assert.equal(refreshed?.credential_version, '2');

    // A repeat report for the replaced version changes nothing.
    const [source] = sources;
    assert.ok(source);
    assert.equal(await source.rejected({ ...identity, credentialVersion: '1' }), 'unchanged');
    assert.equal(refresh.state.calls, 1);
    // The new version still gets its own single forced refresh, and no more.
    assert.equal(await source.rejected({ ...identity, credentialVersion: '2' }), 'refreshed');
    assert.equal(await source.rejected({ ...identity, credentialVersion: '2' }), 'unchanged');
    assert.equal(refresh.state.calls, 2);
    assert.equal((await first.credentials.metadata(identity))?.credential_version, '3');
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test('#790: a transient refresh failure after a 401 keeps the credential and retries on the next attempt', {
  skip,
  timeout: 30_000,
}, async () => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the credential recovery test');
  const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }), { credentialKeys: keys });
  try {
    const shop = await installedShop(core);
    const identity = { shopId: shop.shopId, installationGeneration: '1' };
    const refresh = refreshEndpoint((call) =>
      call === 1
        ? new Response('slow down', { status: 429 })
        : Response.json({
            access_token: 'synthetic-access-r2',
            refresh_token: 'synthetic-refresh-r2',
            expires_in: 3600,
            refresh_token_expires_in: 86_400,
            scope: 'read_orders',
          }),
    );
    const source = createAdminReadCredentialSource({
      tenants: core.tenants,
      credentials: credentialLifecycle(core),
      refresh: refresh.transport,
    });
    await assert.rejects(discover(source, shop, { calls: 0 }), { kind: 'access_denied' });
    assert.equal(refresh.state.calls, 1);
    const kept = await core.credentials.metadata(identity);
    assert.equal(kept?.state, 'active');
    assert.equal(kept?.credential_version, '1');
    assert.ok(kept && kept.access_expires_at.getTime() <= Date.now(), 'the refused access token is not reused');
    // The next normal acquire refreshes the stale token; nothing loops in between.
    const next = await source.acquire(identity);
    if (next.kind !== 'usable') throw new Error(`Expected a usable credential, got ${next.kind}`);
    assert.equal(next.accessToken, 'synthetic-access-r2');
    assert.equal(refresh.state.calls, 2);
    assert.equal((await core.credentials.metadata(identity))?.credential_version, '2');
  } finally {
    await core.close();
  }
});
