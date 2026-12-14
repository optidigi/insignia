import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import {
  bootstrapExpiringOfflineCredentials,
  type CredentialReauthEvent,
  createAdminReadCredentialSource,
  type ExpiringOfflineTokenPair,
} from '@insignia/application';
import { createDurableCore, type DurableCore } from '@insignia/database';
import { createObservability } from '@insignia/observability';
import { createShopifyOfflineRefreshTransport, readShopifyOrderChanges } from '@insignia/shopify';
import { Pool } from 'pg';
import { withCredentialCause } from '../dist/failure-detail.js';
import {
  credentialLifecycle,
  credentialReauthReporter,
  credentialRefusalHeldReporter,
  credentialUnpersistedReporter,
} from '../dist/handlers.js';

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

/**
 * The fleet guard counts every shop's recent refusals, live holds and forced-refresh chains between holds; age the
 * ones other tests left in its window (and this test's own, afterwards) so each case decides from its own shops
 * only. A held row's claim moves with it, so it stays held but its hold leaves the window; a chain stays a chain.
 */
async function quietFleet(shopIds?: string[]) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await pool.query(
      `UPDATE shop_credentials SET updated_at=updated_at-interval '1 hour',
         refresh_claim_until=refresh_claim_until-interval '1 hour'
       WHERE (updated_at>clock_timestamp()-interval '1 hour' OR refresh_claim_until>clock_timestamp()-interval '1 hour')
         AND (state IN ('reauth-required','refresh-in-progress')
           OR (state='active' AND forced_refresh_at IS NOT NULL AND updated_at<forced_refresh_at))
         AND ($1::text[] IS NULL OR shop_id=ANY($1::text[]))`,
      [shopIds ?? null],
    );
  } finally {
    await pool.end();
  }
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
  admin: { calls: number; arrived?: Promise<unknown> },
) {
  const until = new Date(Date.now() - 1000).toISOString().replace(/\.\d{3}Z$/, '.000Z');
  return withCredentialCause(source, (credentials) =>
    readShopifyOrderChanges(
      { ...shop, since: new Date(Date.now() - 600_000).toISOString().replace(/\.\d{3}Z$/, '.000Z'), until },
      {
        credentials,
        fetchImpl: (async () => {
          admin.calls++;
          // Optionally answer only once every concurrent reader holds its token.
          await admin.arrived;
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
    await quietFleet();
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
    await quietFleet();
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
    // Both workers hold version 1 before either hears the 401, as when their reads overlap; otherwise the
    // second could acquire only after the first expired the token and claim the refresh itself.
    let arrive = () => {};
    const both = new Promise<void>((resolve) => {
      let count = 0;
      arrive = () => {
        if (++count === 2) resolve();
      };
    });
    const admin = {
      calls: 0,
      get arrived() {
        arrive();
        return both;
      },
    };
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
    // Version 2 came from that forced refresh minutes ago, so a 401 on it forces nothing more (#912).
    assert.equal(await source.rejected({ ...identity, credentialVersion: '2' }), 'reauth_required');
    assert.equal(await source.rejected({ ...identity, credentialVersion: '2' }), 'unchanged');
    assert.equal(refresh.state.calls, 1);
    assert.equal((await first.credentials.metadata(identity))?.state, 'reauth-required');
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

for (const refusal of [
  // An undocumented OAuth code, e.g. a rotated client secret reported that way.
  { status: 400, error: 'invalid_grant', failureKind: 'credential.refresh_terminal_refused' },
  // The documented refusal, which Shopify also answers for an unknown token: a deploy with the wrong app
  // credentials gets it for every shop.
  { status: 401, error: 'invalid_request', failureKind: 'credential.refresh_terminal_invalid_refresh' },
])
  test(`#790: an app-wide ${refusal.status} ${refusal.error} marks two shops, holds the rest, and the merchant recovers a held one`, {
    skip,
    timeout: 30_000,
  }, async () => {
    assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the credential recovery test');
    const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }), { credentialKeys: keys });
    const shops: string[] = [];
    try {
      await quietFleet();
      // Every shop's refresh is refused the same way at once.
      const refresh = refreshEndpoint(() => Response.json({ error: refusal.error }, { status: refusal.status }));
      const lines: Record<string, unknown>[] = [];
      const observability = createObservability({
        stream: new Writable({
          write(chunk, _encoding, done) {
            lines.push(JSON.parse(String(chunk)) as Record<string, unknown>);
            done();
          },
        }),
      });
      const source = createAdminReadCredentialSource({
        tenants: core.tenants,
        credentials: credentialLifecycle(core),
        refresh: refresh.transport,
        onReauthRequired: credentialReauthReporter(observability),
        onRefusalHeld: credentialRefusalHeldReporter(observability),
      });
      const installed = [];
      for (let index = 0; index < 4; index++) {
        const shop = await installedShop(core);
        shops.push(shop.shopId);
        installed.push(shop);
        await assert.rejects(discover(source, shop, { calls: 0 }), { kind: 'access_denied' });
      }
      assert.equal(refresh.state.calls, 4);
      const states = await Promise.all(installed.map(async (shop) => (await core.credentials.metadata(shop))?.state));
      assert.deepEqual(states, ['reauth-required', 'reauth-required', 'refresh-in-progress', 'refresh-in-progress']);
      assert.deepEqual(
        lines.map((line) => [line.event, line.level, line.shopId, line.failureKind, line.providerCode]),
        [
          ['offline_credential_reauth_required', 50, shops[0], refusal.failureKind, `HTTP_${refusal.status}`],
          ['offline_credential_reauth_required', 50, shops[1], refusal.failureKind, `HTTP_${refusal.status}`],
          [
            'offline_credential_refresh_refused_fleet',
            50,
            shops[2],
            'credential.refresh_refused_fleet',
            `HTTP_${refusal.status}`,
          ],
          [
            'offline_credential_refresh_refused_fleet',
            50,
            shops[3],
            'credential.refresh_refused_fleet',
            `HTTP_${refusal.status}`,
          ],
        ],
      );
      assert.ok(!JSON.stringify(lines).includes('synthetic'), 'the log carries no token or secret');
      // A held shop keeps its credential: the next pass waits out the hold instead of refreshing again.
      const [, , held] = installed;
      assert.ok(held);
      await assert.rejects(discover(source, held, { calls: 0 }), { name: 'WorkerCredentialError', kind: 'busy' });
      assert.equal(refresh.state.calls, 4);
      // The merchant opening the app during the hold exchanges a new offline token, as for reauth-required.
      const identity = { shopId: held.shopId, installationGeneration: '1' };
      const scope = await core.tenants.getActiveAuthorizationScope(identity);
      assert.ok(scope);
      const exchanged = await bootstrapExpiringOfflineCredentials({
        credentials: core.credentials,
        identity: {
          ...identity,
          authorizationGeneration: scope.authorizationGeneration,
          authorizationEpoch: scope.authorizationEpoch,
          externalInstallationId: held.externalInstallationId,
        },
        exchange: async () => pair('held-v2'),
      });
      assert.equal(exchanged, 'installed');
      const usable = await source.acquire(identity);
      if (usable.kind !== 'usable') throw new Error(`Expected a usable credential, got ${usable.kind}`);
      assert.equal(usable.accessToken, 'synthetic-access-held-v2');
      assert.equal(usable.credentialVersion, '2');
      assert.equal(refresh.state.calls, 4);
    } finally {
      await quietFleet(shops).catch(() => {});
      await core.close();
    }
  });

/** Shopify's refresh endpoint issuing a new pair each call, as when it accepts the refresh token. */
function issuingEndpoint() {
  return refreshEndpoint((call) =>
    Response.json({
      access_token: `synthetic-access-r${call}`,
      refresh_token: `synthetic-refresh-r${call}`,
      expires_in: 3600,
      refresh_token_expires_in: 86_400,
      scope: 'read_orders',
    }),
  );
}

/** Captures the worker's JSON log lines. */
function capturedObservability() {
  const lines: Record<string, unknown>[] = [];
  const observability = createObservability({
    stream: new Writable({
      write(chunk, _encoding, done) {
        lines.push(JSON.parse(String(chunk)) as Record<string, unknown>);
        done();
      },
    }),
  });
  return { lines, observability };
}

/** Only the forced-refresh stamp moves, as if that version had been stored `ms` earlier. Reads no token. */
async function ageForcedRefresh(shopId: string, ms: number) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await pool.query(
      `UPDATE shop_credentials SET forced_refresh_at=forced_refresh_at-$2*interval '1 millisecond' WHERE shop_id=$1`,
      [shopId, ms],
    );
  } finally {
    await pool.end();
  }
}

async function merchantExchange(core: DurableCore, shop: Awaited<ReturnType<typeof installedShop>>, label: string) {
  const identity = { shopId: shop.shopId, installationGeneration: '1' };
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
    exchange: async () => pair(label),
  });
  assert.equal(exchanged, 'installed');
}

test('#912: Shopify issuing new pairs but rejecting each access token stops after one forced refresh; the merchant recovers', {
  skip,
  timeout: 30_000,
}, async () => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the credential recovery test');
  const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }), { credentialKeys: keys });
  const shops: string[] = [];
  try {
    await quietFleet();
    const shop = await installedShop(core);
    shops.push(shop.shopId);
    const identity = { shopId: shop.shopId, installationGeneration: '1' };
    const refresh = issuingEndpoint();
    const { lines, observability } = capturedObservability();
    const source = createAdminReadCredentialSource({
      tenants: core.tenants,
      credentials: credentialLifecycle(core),
      refresh: refresh.transport,
      onReauthRequired: credentialReauthReporter(observability),
      onRefusalHeld: credentialRefusalHeldReporter(observability),
    });
    const admin = { calls: 0 };

    // The first 401 forces one refresh: Shopify issues version 2.
    await assert.rejects(discover(source, shop, admin), { kind: 'access_denied' });
    assert.equal(refresh.state.calls, 1);
    assert.equal((await core.credentials.metadata(identity))?.credential_version, '2');
    assert.equal(lines.length, 0);
    // Shopify rejects version 2 as well: no second refresh, the credential needs a new exchange, one error line.
    await assert.rejects(discover(source, shop, admin), { kind: 'access_denied' });
    assert.equal(refresh.state.calls, 1);
    const cutOff = await core.credentials.metadata(identity);
    assert.equal(cutOff?.state, 'reauth-required');
    assert.equal(cutOff?.credential_version, '2');
    assert.deepEqual(
      lines.map((line) => [line.event, line.level, line.shopId, line.installationGeneration, line.failureKind]),
      [['offline_credential_reauth_required', 50, shop.shopId, '1', 'credential.forced_refresh_rejected']],
    );
    assert.equal(lines[0]?.providerCode, undefined);
    assert.ok(!JSON.stringify(lines).includes('synthetic'), 'the log carries no token or secret');
    // Later passes stop at the credential: no Admin request, no refresh, no further line.
    for (let pass = 0; pass < 3; pass++)
      await assert.rejects(discover(source, shop, admin), { name: 'WorkerCredentialError', kind: 'reauth_required' });
    assert.equal(admin.calls, 2);
    assert.equal(refresh.state.calls, 1);
    assert.equal(lines.length, 1);

    // The merchant opens the app: the exchanged version is forced normally once, and bounded again after.
    await merchantExchange(core, shop, 'v3');
    await assert.rejects(discover(source, shop, admin), { kind: 'access_denied' });
    assert.equal(refresh.state.calls, 2);
    assert.equal((await core.credentials.metadata(identity))?.credential_version, '4');
    await assert.rejects(discover(source, shop, admin), { kind: 'access_denied' });
    assert.equal(refresh.state.calls, 2);
    assert.equal((await core.credentials.metadata(identity))?.state, 'reauth-required');
    assert.equal(lines.length, 2);
  } finally {
    await quietFleet(shops).catch(() => {});
    await core.close();
  }
});

test('#912: a version a forced refresh stored over an hour ago, or an ordinary refresh stored, is forced as before', {
  skip,
  timeout: 30_000,
}, async () => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the credential recovery test');
  const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }), { credentialKeys: keys });
  const shops: string[] = [];
  try {
    await quietFleet();
    const refresh = issuingEndpoint();
    const events: CredentialReauthEvent[] = [];
    const source = createAdminReadCredentialSource({
      tenants: core.tenants,
      credentials: credentialLifecycle(core),
      refresh: refresh.transport,
      onReauthRequired: (event) => events.push(event),
    });
    const older = await installedShop(core);
    shops.push(older.shopId);
    await assert.rejects(discover(source, older, { calls: 0 }), { kind: 'access_denied' });
    assert.equal(refresh.state.calls, 1);
    await ageForcedRefresh(older.shopId, 3_600_000 + 1000);
    await assert.rejects(discover(source, older, { calls: 0 }), { kind: 'access_denied' });
    assert.equal(refresh.state.calls, 2);
    const forcedAgain = await core.credentials.metadata(older);
    assert.equal(forcedAgain?.state, 'active');
    assert.equal(forcedAgain?.credential_version, '3');

    // Version 2 comes from an ordinary refresh (its access token ran out), so its 401 forces one refresh.
    const ordinary = await installedShop(core);
    shops.push(ordinary.shopId);
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      await pool.query(
        `UPDATE shop_credentials SET access_expires_at=clock_timestamp()+interval '10 seconds' WHERE shop_id=$1`,
        [ordinary.shopId],
      );
    } finally {
      await pool.end();
    }
    const acquired = await source.acquire(ordinary);
    assert.equal(acquired.kind, 'usable');
    assert.equal(refresh.state.calls, 3);
    await assert.rejects(discover(source, ordinary, { calls: 0 }), { kind: 'access_denied' });
    assert.equal(refresh.state.calls, 4);
    const forcedOnce = await core.credentials.metadata(ordinary);
    assert.equal(forcedOnce?.state, 'active');
    assert.equal(forcedOnce?.credential_version, '3');
    assert.deepEqual(events, []);
  } finally {
    await quietFleet(shops).catch(() => {});
    await core.close();
  }
});

test('#936: a refresh Shopify accepted after its claim lease lapsed is still stored', {
  skip,
  timeout: 30_000,
}, async () => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the credential recovery test');
  const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }), { credentialKeys: keys });
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const shop = await installedShop(core);
    const identity = { shopId: shop.shopId, installationGeneration: '1' };
    // Shopify answers slowly: by the time the new pair arrives, the claim's lease has lapsed (nobody took it over).
    const refresh = refreshEndpoint(async (call) => {
      await pool.query(
        `UPDATE shop_credentials SET refresh_claim_until=clock_timestamp()-interval '1 second' WHERE shop_id=$1`,
        [shop.shopId],
      );
      return Response.json({
        access_token: `synthetic-access-r${call}`,
        refresh_token: `synthetic-refresh-r${call}`,
        expires_in: 3600,
        refresh_token_expires_in: 86_400,
        scope: 'read_orders',
      });
    });
    const { lines, observability } = capturedObservability();
    const source = createAdminReadCredentialSource({
      tenants: core.tenants,
      credentials: credentialLifecycle(core),
      refresh: refresh.transport,
      onRefreshUnpersisted: credentialUnpersistedReporter(observability),
    });
    await assert.rejects(discover(source, shop, { calls: 0 }), { kind: 'access_denied' });
    assert.equal(refresh.state.calls, 1);
    const stored = await core.credentials.metadata(identity);
    assert.equal(stored?.state, 'active');
    assert.equal(stored?.credential_version, '2');
    const usable = await source.acquire(identity);
    if (usable.kind !== 'usable') throw new Error(`Expected a usable credential, got ${usable.kind}`);
    assert.equal(usable.accessToken, 'synthetic-access-r1');
    assert.equal(refresh.state.calls, 1);
    assert.deepEqual(lines, []);
  } finally {
    await Promise.all([core.close(), pool.end()]);
  }
});

test('#936: a transient failure storing an accepted refresh is retried once, and the pair is stored', {
  skip,
  timeout: 30_000,
}, async () => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the credential recovery test');
  const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }), { credentialKeys: keys });
  try {
    const shop = await installedShop(core);
    const identity = { shopId: shop.shopId, installationGeneration: '1' };
    const refresh = issuingEndpoint();
    const lifecycle = credentialLifecycle(core);
    let failures = 0;
    const { lines, observability } = capturedObservability();
    const source = createAdminReadCredentialSource({
      tenants: core.tenants,
      credentials: {
        ...lifecycle,
        async replaceClaim(input) {
          if (failures++ === 0) throw new Error('Connection terminated unexpectedly');
          return lifecycle.replaceClaim(input);
        },
      },
      refresh: refresh.transport,
      onRefreshUnpersisted: credentialUnpersistedReporter(observability),
    });
    await assert.rejects(discover(source, shop, { calls: 0 }), { kind: 'access_denied' });
    assert.equal(refresh.state.calls, 1);
    assert.equal(failures, 2);
    const stored = await core.credentials.metadata(identity);
    assert.equal(stored?.state, 'active');
    assert.equal(stored?.credential_version, '2');
    const usable = await source.acquire(identity);
    if (usable.kind !== 'usable') throw new Error(`Expected a usable credential, got ${usable.kind}`);
    assert.equal(usable.accessToken, 'synthetic-access-r1');
    assert.deepEqual(lines, []);
  } finally {
    await core.close();
  }
});

test('#936: an accepted refresh that cannot be stored logs one error line, with no token', {
  skip,
  timeout: 30_000,
}, async () => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the credential recovery test');
  const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }), { credentialKeys: keys });
  try {
    const shop = await installedShop(core);
    const refresh = issuingEndpoint();
    const lifecycle = credentialLifecycle(core);
    let failures = 0;
    const { lines, observability } = capturedObservability();
    const source = createAdminReadCredentialSource({
      tenants: core.tenants,
      credentials: {
        ...lifecycle,
        async replaceClaim() {
          failures++;
          throw new Error('Connection terminated unexpectedly');
        },
      },
      refresh: refresh.transport,
      onReauthRequired: credentialReauthReporter(observability),
      onRefusalHeld: credentialRefusalHeldReporter(observability),
      onRefreshUnpersisted: credentialUnpersistedReporter(observability),
    });
    await assert.rejects(discover(source, shop, { calls: 0 }));
    assert.equal(refresh.state.calls, 1);
    assert.equal(failures, 2);
    assert.deepEqual(
      lines.map((line) => Object.keys(line).sort()),
      [['event', 'level', 'shopId', 'time', 'unpersistedStage']],
    );
    assert.deepEqual(
      lines.map((line) => [line.event, line.level, line.shopId, line.unpersistedStage]),
      [['offline_credential_refresh_unpersisted', 50, shop.shopId, 'store_failed']],
    );
    assert.ok(!JSON.stringify(lines).includes('synthetic'), 'the log carries no token or secret');
  } finally {
    await core.close();
  }
});
