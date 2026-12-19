import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CREDENTIAL_MARGIN_MS } from '@insignia/application';
import { AdminOnlineIdentityError, INSTALLATION_READ_BUDGET_MS, MIN_INSTALLATION_ATTEMPT_MS } from '@insignia/shopify';
import type { AdminIdentityPort, AdminInstallation, OnlineAdminGrant } from '../../src/server/admin/auth.ts';
import {
  ADMIN_GRANT_REUSE_MAX_MS,
  ADMIN_INSTALLATION_REFRESH_AHEAD_MS,
  ADMIN_INSTALLATION_REUSE_MS,
  AdminAuthenticationBusyError,
  AdminInstallationReconciliationError,
  adminAuthenticationLogRecord,
  createAdminAuthenticationCache,
  createAdminAuthenticator,
  createAdminGrantAuthenticator,
} from '../../src/server/admin/auth.ts';
import { required } from './support/fixtures.mts';

const now = Date.now();
const identity = { shop: 'alpha.myshopify.com', staffId: '123', sessionId: 'session-123', expiresAtMs: now + 60_000 };
const grant = {
  shop: identity.shop,
  staffId: identity.staffId,
  expiresAtMs: now + 60_000,
  appScopes: ['write_products'],
  userScopes: ['write_products'],
};
const installation = {
  shop: identity.shop,
  shopId: 'gid://shopify/Shop/1',
  installationId: 'current',
  trustedInstallationId: 'current',
  tenantShopId: 'tenant-1',
  installationGeneration: '1',
  active: true,
  grantedScopes: ['write_products'],
};
const request = new Request('https://app.example.test/api/admin/products', {
  headers: { Authorization: 'Bearer synthetic' },
});

function setup(overrides: Partial<AdminIdentityPort> = {}) {
  let reads = 0;
  const auth = createAdminAuthenticator(
    {
      verifySessionToken: async () => identity,
      exchangeOnlineGrant: async () => grant,
      readInstallation: async () => {
        reads++;
        return installation;
      },
      ...overrides,
    },
    () => now,
  );
  return { auth, reads: () => reads };
}

test('current staff and installation grant read and edit; reinstallation is checked every request', async () => {
  const h = setup();
  assert.equal((await h.auth(request))?.canEdit, true);
  assert.equal((await h.auth(request))?.canRead, true);
  assert.equal(h.reads(), 2);
});

test('staff read access does not grant mutation', async () => {
  const h = setup({ exchangeOnlineGrant: async () => ({ ...grant, userScopes: ['read_products'] }) });
  assert.deepEqual((({ canRead, canEdit }) => ({ canRead, canEdit }))(required(await h.auth(request))), {
    canRead: true,
    canEdit: false,
  });
});

test('expired or cross-shop identity and stale installation fail closed', async () => {
  assert.equal(
    await setup({ verifySessionToken: async () => ({ ...identity, expiresAtMs: now - 1 }) }).auth(request),
    null,
  );
  assert.equal(
    await setup({ exchangeOnlineGrant: async () => ({ ...grant, shop: 'beta.myshopify.com' }) }).auth(request),
    null,
  );
  assert.equal(
    await setup({ readInstallation: async () => ({ ...installation, trustedInstallationId: 'reinstalled' }) }).auth(
      request,
    ),
    null,
  );
  assert.equal(await setup({ readInstallation: async () => ({ ...installation, active: false }) }).auth(request), null);
});

test('owner decision 25 Nov 2026: a fresh publish runs to its own deadline, past its session token, on the online grant', async () => {
  const token = { ...identity, expiresAtMs: now + 5_000 };
  const online = { ...grant, expiresAtMs: now + 86_399_000 };
  const h = setup({ verifySessionToken: async () => token, exchangeOnlineGrant: async () => online });
  const until = now + 60_000;
  const publisher = required(await h.auth(request, { fresh: true, authorityUntilMs: until }));
  assert.equal(publisher.expiresAtMs, until, 'the authority outlives the 5 s token');
  assert.equal(publisher.sessionTokenExpiresAtMs, token.expiresAtMs, "the token's own expiry stays known");
  // Any other request, and a publish deadline without a fresh exchange, still ends with the token.
  assert.equal(required(await h.auth(request)).expiresAtMs, token.expiresAtMs);
  assert.equal(required(await h.auth(request, { authorityUntilMs: until })).expiresAtMs, token.expiresAtMs);
  assert.equal(required(await h.auth(request, { fresh: true })).expiresAtMs, token.expiresAtMs);
});

test('owner decision 25 Nov 2026: a publish never outlasts its online staff grant', async () => {
  const online = { ...grant, expiresAtMs: now + 50_000 };
  const h = setup({ exchangeOnlineGrant: async () => online });
  const publisher = required(await h.auth(request, { fresh: true, authorityUntilMs: now + 60_000 }));
  assert.equal(publisher.expiresAtMs, online.expiresAtMs - CREDENTIAL_MARGIN_MS);
});

test('owner decision 25 Nov 2026: a publish whose session token is already expired is rejected as before', async () => {
  for (const expiresAtMs of [now, now - 1]) {
    const h = setup({ verifySessionToken: async () => ({ ...identity, expiresAtMs }) });
    assert.equal(await h.auth(request, { fresh: true, authorityUntilMs: now + 60_000 }), null);
  }
});

test('authentication stages distinguish grant and installation mismatches without identity data', async () => {
  const cases: [Partial<AdminIdentityPort>, string][] = [
    [{ exchangeOnlineGrant: async () => ({ ...grant, shop: 'beta.myshopify.com' }) }, 'ONLINE_GRANT_MISMATCH'],
    [
      { readInstallation: async () => ({ ...installation, active: false }) },
      'CURRENT_INSTALLATION_MISSING_OR_INACTIVE',
    ],
    [
      { readInstallation: async () => ({ ...installation, trustedInstallationId: 'other' }) },
      'CURRENT_INSTALLATION_ID_MISMATCH',
    ],
  ];
  for (const [overrides, stage] of cases) {
    const events: string[] = [];
    const auth = createAdminAuthenticator(
      {
        verifySessionToken: async () => identity,
        exchangeOnlineGrant: async () => grant,
        readInstallation: async () => installation,
        ...overrides,
      },
      () => now,
      (stage) => events.push(stage),
    );
    assert.equal(await auth(request), null);
    assert.equal(events.at(-1), stage);
    assert.ok(events.every((value) => typeof value === 'string' && /^[A-Z_]+$/.test(value)));
  }
});
test('downstream failures preserve only their safe stage and refresh type after verified identity', async () => {
  for (const stage of [
    'ONLINE_EXCHANGE_REFRESH_REQUIRED',
    'ONLINE_EXCHANGE_FAILED',
    'INSTALLATION_PROVIDER_READ_FAILED',
    'INSTALLATION_PROVIDER_SHAPE_OR_IDENTITY_MISMATCH',
    'TENANT_READ_FAILED',
    'CURRENT_INSTALLATION_READ_FAILED',
    'TENANT_NOT_FOUND_OR_SHOP_ID_MISMATCH',
  ] as const) {
    const exchange = stage.startsWith('ONLINE_');
    const failure =
      stage === 'TENANT_READ_FAILED' ||
      stage === 'TENANT_NOT_FOUND_OR_SHOP_ID_MISMATCH' ||
      stage === 'CURRENT_INSTALLATION_READ_FAILED'
        ? new AdminInstallationReconciliationError(stage)
        : new AdminOnlineIdentityError(stage);
    const events: string[] = [];
    const auth = createAdminAuthenticator(
      {
        verifySessionToken: async () => identity,
        exchangeOnlineGrant: async () => {
          if (exchange) throw failure;
          return grant;
        },
        readInstallation: async () => {
          throw failure;
        },
      },
      () => now,
      (value) => events.push(value),
    );
    await assert.rejects(auth(request), (error) => {
      assert.equal(error instanceof AdminOnlineIdentityError, exchange);
      assert.doesNotMatch(String(error), /synthetic|Bearer|staffId|sessionId/);
      return true;
    });
    assert.equal(events.at(-1), stage);
  }
});

test('early authentication rejection emits one bounded stage without downstream access', async () => {
  const cases: [string | null, AdminIdentityPort['verifySessionToken'], string][] = [
    [null, async () => identity, 'BEARER_MISSING'],
    ['Basic synthetic-private', async () => identity, 'BEARER_MALFORMED'],
    ...(
      [
        'SESSION_TOKEN_SIGNATURE_REJECTED',
        'SESSION_TOKEN_AUDIENCE_REJECTED',
        'SESSION_TOKEN_TIME_REJECTED',
        'SESSION_TOKEN_FORMAT_REJECTED',
        'SESSION_TOKEN_REJECTED',
      ] as const
    ).map((stage): [string, AdminIdentityPort['verifySessionToken'], string] => [
      'Bearer synthetic',
      async () => {
        throw new AdminOnlineIdentityError(stage);
      },
      stage,
    ]),
    [
      'Bearer synthetic',
      async () => {
        throw new Error('synthetic-private-SDK-token');
      },
      'SESSION_TOKEN_REJECTED',
    ],
    [
      'Bearer synthetic',
      async () => {
        throw new AdminOnlineIdentityError('SESSION_IDENTITY_REJECTED');
      },
      'SESSION_IDENTITY_REJECTED',
    ],
    ['Bearer synthetic', async () => ({ ...identity, expiresAtMs: now - 1 }), 'SESSION_IDENTITY_REJECTED'],
  ];
  for (const [authorization, verification, expected] of cases) {
    const events: string[] = [];
    const auth = createAdminAuthenticator(
      {
        verifySessionToken: verification,
        exchangeOnlineGrant: async () => {
          assert.fail('rejected identity reached exchange');
        },
        readInstallation: async () => {
          assert.fail('rejected identity reached installation');
        },
      },
      () => now,
      (stage) => events.push(stage),
    );
    const headers = new Headers();
    if (authorization !== null) headers.set('Authorization', authorization);
    assert.equal(await auth(new Request('https://app.example.test/api/admin/products', { headers })), null);
    assert.deepEqual(events, [expected]);
  }
});

test('private artwork permissions require the verified online account owner, independently of product scopes', async () => {
  assert.equal(required(await setup().auth(request)).canReadArtwork, false);
  assert.equal(required(await setup().auth(request)).canUploadArtwork, false);
  const owner = required(
    await setup({ exchangeOnlineGrant: async () => ({ ...grant, accountOwner: true }) }).auth(request),
  );
  assert.equal(owner.canReadArtwork, true);
  assert.equal(owner.canUploadArtwork, true);
  const reader = required(
    await setup({
      exchangeOnlineGrant: async () => ({ ...grant, accountOwner: true, userScopes: ['read_products'] }),
    }).auth(request),
  );
  assert.equal(reader.canReadArtwork, true);
  assert.equal(reader.canUploadArtwork, false);
});

test('purchase access requires account owner and read_orders in online app, user and current installation grants', async () => {
  const allowed = {
    ...grant,
    accountOwner: true,
    appScopes: ['write_products', 'read_orders'],
    userScopes: ['write_products', 'read_orders'],
  };
  const current = { ...installation, grantedScopes: ['write_products', 'read_orders'] };
  const verified = required(
    await setup({
      exchangeOnlineGrant: async () => allowed,
      readInstallation: async () => current,
    }).auth(request),
  );
  assert.equal(verified.canReadOrders, true);
  for (const [online, installed] of [
    [{ ...allowed, accountOwner: false }, current],
    [{ ...allowed, appScopes: ['write_products'] }, current],
    [{ ...allowed, userScopes: ['write_products'] }, current],
    [allowed, { ...current, grantedScopes: ['write_products'] }],
  ] satisfies [OnlineAdminGrant, AdminInstallation][]) {
    const actor = required(
      await setup({
        exchangeOnlineGrant: async () => online,
        readInstallation: async () => installed,
      }).auth(request),
    );
    assert.equal(actor.canReadOrders, false);
  }
});

function cachedSetup(overrides: Partial<AdminIdentityPort> = {}, options: { now?: () => number } = {}) {
  const counts = { verify: 0, exchange: 0, read: 0, confirm: 0 };
  const events: string[] = [];
  const cache = createAdminAuthenticationCache();
  const port: AdminIdentityPort = {
    verifySessionToken: async (token) => {
      counts.verify++;
      if (token !== 'synthetic') throw new AdminOnlineIdentityError('SESSION_TOKEN_SIGNATURE_REJECTED');
      return identity;
    },
    exchangeOnlineGrant: async () => {
      counts.exchange++;
      return grant;
    },
    readInstallation: async () => {
      counts.read++;
      return installation;
    },
    confirmInstallation: async () => {
      counts.confirm++;
      return true;
    },
    ...overrides,
  };
  const auth = createAdminAuthenticator(port, options.now ?? (() => now), (stage) => events.push(stage), cache);
  return { auth, counts, events, cache };
}

test('#435: repeated requests from one staff session reuse one online exchange and one installation read', async () => {
  const h = cachedSetup();
  for (let i = 0; i < 5; i++) assert.equal(required(await h.auth(request)).canEdit, true);
  // Before the fix every request exchanged and read the installation (5 and 5).
  assert.deepEqual(h.counts, { verify: 5, exchange: 1, read: 1, confirm: 4 });
  assert.ok(h.events.includes('ONLINE_GRANT_REUSED_SUCCEEDED'));
  assert.ok(h.events.includes('INSTALLATION_OBSERVATION_REUSED_SUCCEEDED'));
});

test('#435: concurrent first requests share one exchange and one installation read', async () => {
  const h = cachedSetup();
  const actors = await Promise.all(Array.from({ length: 4 }, () => h.auth(request)));
  assert.ok(actors.every((actor) => actor?.canEdit === true));
  assert.equal(h.counts.exchange, 1);
  assert.equal(h.counts.read, 1);
});

test('#435: session token identity checks still run on every request', async () => {
  const h = cachedSetup();
  assert.ok(await h.auth(request));
  const forged = new Request(request.url, { headers: { Authorization: 'Bearer forged' } });
  assert.equal(await h.auth(forged), null);
  let expired = false;
  const late = cachedSetup({
    verifySessionToken: async () => (expired ? { ...identity, expiresAtMs: now - 1 } : identity),
  });
  assert.ok(await late.auth(request));
  expired = true;
  assert.equal(await late.auth(request), null);
});

test('#435: a fresh request bypasses both caches; staff-sensitive actions exchange again', async () => {
  const h = cachedSetup();
  await h.auth(request);
  await h.auth(request, { fresh: true });
  assert.equal(h.counts.exchange, 2);
  assert.equal(h.counts.read, 2);
  await h.auth(request);
  assert.equal(h.counts.exchange, 2);
});

test('#435: a grant is reused only for the same shop, staff and session, and never near its expiry', async () => {
  let session = identity.sessionId;
  let staff = identity.staffId;
  let clock = now;
  const h = cachedSetup(
    {
      verifySessionToken: async () => ({
        ...identity,
        staffId: staff,
        sessionId: session,
        expiresAtMs: clock + 60_000,
      }),
      exchangeOnlineGrant: async () => {
        h.counts.exchange++;
        return { ...grant, staffId: staff, expiresAtMs: now + 120_000 };
      },
    },
    { now: () => clock },
  );
  await h.auth(request);
  session = 'session-456';
  await h.auth(request);
  assert.equal(h.counts.exchange, 2);
  staff = '456';
  await h.auth(request);
  assert.equal(h.counts.exchange, 3);
  await h.auth(request);
  assert.equal(h.counts.exchange, 3);
  clock = now + 91_000; // within the 30 s reuse margin before the online grant's expiry
  await h.auth(request);
  assert.equal(h.counts.exchange, 4);
});

test('#435: installation reuse is bounded in time and fenced against the durable installation', async () => {
  let clock = now;
  let current = true;
  const h = cachedSetup(
    {
      exchangeOnlineGrant: async () => {
        h.counts.exchange++;
        return { ...grant, expiresAtMs: now + 3_600_000 };
      },
      confirmInstallation: async () => {
        h.counts.confirm++;
        return current;
      },
    },
    { now: () => clock },
  );
  await h.auth(request);
  // Before the refresh-ahead age, so no background refresh (#913) renews the observation.
  clock = now + ADMIN_INSTALLATION_REFRESH_AHEAD_MS - 1;
  await h.auth(request);
  assert.equal(h.counts.read, 1);
  clock = now + ADMIN_INSTALLATION_REUSE_MS;
  await h.auth(request);
  assert.equal(h.counts.read, 2);
  // Uninstall/reinstall: the durable fence no longer matches the cached observation.
  current = false;
  const exchanges = h.counts.exchange;
  await h.auth(request);
  assert.equal(h.counts.read, 3);
  assert.equal(h.counts.exchange, exchanges + 1);
});

test('#435: a reinstalled installation is never served from the cache', async () => {
  let reinstalled = false;
  const h = cachedSetup({
    readInstallation: async () => {
      h.counts.read++;
      return reinstalled ? { ...installation, trustedInstallationId: 'reinstalled' } : installation;
    },
    confirmInstallation: async () => {
      h.counts.confirm++;
      return !reinstalled;
    },
  });
  assert.ok(await h.auth(request));
  reinstalled = true;
  assert.equal(await h.auth(request), null);
  assert.equal(await h.auth(request), null);
  assert.equal(h.counts.read, 3);
});

test('#435: rejected installations are not cached', async () => {
  let active = false;
  const h = cachedSetup({
    readInstallation: async () => {
      h.counts.read++;
      return { ...installation, active };
    },
  });
  assert.equal(await h.auth(request), null);
  active = true;
  assert.ok(await h.auth(request));
  assert.equal(h.counts.read, 2);
});

test('#435: the process cache is bounded', async () => {
  const cache = createAdminAuthenticationCache({ maxGrants: 3, maxInstallations: 2 });
  let session = 0;
  let exchanges = 0;
  const auth = createAdminAuthenticator(
    {
      verifySessionToken: async () => ({ ...identity, sessionId: `session-${session}` }),
      exchangeOnlineGrant: async () => {
        exchanges++;
        return grant;
      },
      readInstallation: async () => installation,
      confirmInstallation: async () => true,
    },
    () => now,
    () => {},
    cache,
  );
  for (session = 0; session < 10; session++) await auth(request);
  assert.ok(cache.size().grants <= 3);
  assert.ok(cache.size().installations <= 2);
  session = 9;
  await auth(request);
  assert.equal(exchanges, 10);
  session = 0;
  await auth(request);
  assert.equal(exchanges, 11);
});

test('#446: a throttled installation read surfaces as a retryable busy failure with its provider code', async () => {
  const events: { stage: string; providerCode?: string }[] = [];
  const auth = createAdminAuthenticator(
    {
      verifySessionToken: async () => identity,
      exchangeOnlineGrant: async () => grant,
      readInstallation: async () => {
        throw new AdminOnlineIdentityError('INSTALLATION_PROVIDER_READ_FAILED', {
          transient: true,
          providerCode: 'THROTTLED',
        });
      },
    },
    () => now,
    (stage, detail) => events.push({ stage, ...detail }),
  );
  await assert.rejects(auth(request), AdminAuthenticationBusyError);
  assert.deepEqual(events.at(-1), { stage: 'INSTALLATION_PROVIDER_READ_FAILED', providerCode: 'THROTTLED' });
});

test('#451 review: a reused grant revoked in Shopify is dropped and the read succeeds with a fresh exchange', async () => {
  let clock = now;
  let token = 'revoked';
  const reads: string[] = [];
  const h = cachedSetup(
    {
      verifySessionToken: async () => ({ ...identity, expiresAtMs: clock + 60_000 }),
      exchangeOnlineGrant: async () => {
        h.counts.exchange++;
        return { ...grant, expiresAtMs: now + 3_600_000, appScopes: ['write_products', `token:${token}`] };
      },
      readInstallation: async (current) => {
        h.counts.read++;
        const used = current.appScopes.find((scope) => scope.startsWith('token:'))!;
        reads.push(used);
        if (used === 'token:revoked' && h.counts.read > 1)
          throw new AdminOnlineIdentityError('INSTALLATION_PROVIDER_READ_FAILED', { providerCode: 'HTTP_401' });
        return installation;
      },
    },
    { now: () => clock },
  );
  assert.ok(await h.auth(request));
  token = 'current';
  clock = now + ADMIN_INSTALLATION_REUSE_MS; // the observation expired; the grant is still reusable
  assert.ok(await h.auth(request));
  assert.deepEqual(reads, ['token:revoked', 'token:revoked', 'token:current']);
  assert.equal(h.counts.exchange, 2);
  // The fresh grant is remembered in place of the revoked one.
  clock = now + 2 * ADMIN_INSTALLATION_REUSE_MS;
  assert.ok(await h.auth(request));
  assert.equal(h.counts.exchange, 2);
  assert.deepEqual(reads.at(-1), 'token:current');
});

test('#451 review: a fresh grant whose read is denied is not retried', async () => {
  const h = cachedSetup({
    readInstallation: async () => {
      h.counts.read++;
      throw new AdminOnlineIdentityError('INSTALLATION_PROVIDER_READ_FAILED', { providerCode: 'HTTP_403' });
    },
  });
  await assert.rejects(h.auth(request), { message: 'Authentication unavailable' });
  assert.equal(h.counts.exchange, 1);
  assert.equal(h.counts.read, 1);
});

test('#451 review: a remembered grant is reused for at most five minutes', async () => {
  let clock = now;
  const h = cachedSetup(
    {
      verifySessionToken: async () => ({ ...identity, expiresAtMs: clock + 60_000 }),
      exchangeOnlineGrant: async () => {
        h.counts.exchange++;
        return { ...grant, expiresAtMs: now + 3_600_000 };
      },
    },
    { now: () => clock },
  );
  await h.auth(request);
  clock = now + ADMIN_GRANT_REUSE_MAX_MS - 1;
  await h.auth(request);
  assert.equal(h.counts.exchange, 1);
  clock = now + ADMIN_GRANT_REUSE_MAX_MS;
  await h.auth(request);
  assert.equal(h.counts.exchange, 2);
  assert.equal(ADMIN_GRANT_REUSE_MAX_MS, 300_000);
});

test('#451 review: a waiter that joined a failed shared read retries once with its own grant', async () => {
  let release: (() => void) | undefined;
  let reads = 0;
  const h = cachedSetup({
    verifySessionToken: async (token) => ({
      ...identity,
      sessionId: token === 'synthetic' ? 'session-a' : 'session-b',
    }),
    readInstallation: async () => {
      reads++;
      if (reads === 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        throw new AdminOnlineIdentityError('INSTALLATION_PROVIDER_READ_FAILED', { providerCode: 'HTTP_401' });
      }
      return installation;
    },
  });
  const first = h.auth(request);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const other = h.auth(new Request(request.url, { headers: { Authorization: 'Bearer other' } }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  release?.();
  await assert.rejects(first, { message: 'Authentication unavailable' });
  assert.ok(await other);
  assert.equal(reads, 2);
});

/** Fake Shopify session that, like the observed provider, revokes a staff session's previous
 * online token when a new one is exchanged for the same shop, staff and session (#480). */
function revokingSession() {
  type TokenGrant = OnlineAdminGrant & { token: number };
  let clock = now;
  let current = 0;
  let exchanges = 0;
  let release: (() => void) | undefined;
  let releaseExchange: (() => void) | undefined;
  let afterRead: (() => Promise<void>) | undefined;
  let confirm: (() => Promise<boolean>) | undefined;
  let gated = false;
  let failGated = false;
  let exchangeGated = false;
  let beforeIssue: (() => Promise<void>) | undefined;
  const budgets: number[] = [];
  let onRead: (() => void) | undefined;
  const events: { stage: string; providerCode?: string }[] = [];
  const cache = createAdminAuthenticationCache<TokenGrant>();
  const revoked = () => new AdminOnlineIdentityError('INSTALLATION_PROVIDER_READ_FAILED', { providerCode: 'HTTP_401' });
  const authenticate = createAdminGrantAuthenticator<TokenGrant>(
    {
      verifySessionToken: async () => ({ ...identity, expiresAtMs: clock + 60_000 }),
      exchangeOnlineGrant: async () => {
        exchanges++;
        const issue = beforeIssue;
        beforeIssue = undefined;
        await issue?.();
        // Shopify revokes the previous token when it mints the new one, before answering.
        const token = ++current;
        if (exchangeGated) {
          exchangeGated = false;
          await new Promise<void>((resolve) => {
            releaseExchange = resolve;
          });
        }
        return { ...grant, expiresAtMs: now + 3_600_000, token };
      },
      readInstallation: async (online, budgetMs) => {
        budgets.push(budgetMs ?? Number.NaN);
        onRead?.();
        if (online.token !== current) throw revoked(); // provider read
        const finish = afterRead;
        afterRead = undefined;
        if (gated) {
          gated = false;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          if (failGated) throw new Error('Synthetic database failure');
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        // Later stage on the same online token (uninstall enrollment in production).
        if (online.token !== current)
          throw new AdminInstallationReconciliationError('UNINSTALL_ENROLLMENT_FAILED', { providerCode: 'HTTP_401' });
        await finish?.();
        return installation;
      },
      async confirmInstallation() {
        const check = confirm;
        confirm = undefined;
        return check ? check() : true;
      },
    },
    () => clock,
    (stage, detail) => events.push({ stage, ...detail }),
    cache,
  );
  return {
    authenticate,
    auth: async (...args: Parameters<typeof authenticate>) => (await authenticate(...args))?.actor ?? null,
    events,
    cache,
    budgets,
    exchanges: () => exchanges,
    onRead(hook: (() => void) | undefined) {
      onRead = hook;
    },
    afterNextRead(hook: () => Promise<void>) {
      afterRead = hook;
    },
    onNextConfirmation(hook: () => Promise<boolean>) {
      confirm = hook;
    },
    gateNextExchange() {
      exchangeGated = true;
    },
    beforeNextIssue(hook: () => Promise<void>) {
      beforeIssue = hook;
    },
    releaseExchange: () => releaseExchange?.(),
    advance(ms: number) {
      clock += ms;
    },
    gateNextRead(fail = false) {
      gated = true;
      failGated = fail;
    },
    /** Another process exchanged a new token; nothing newer is cached here. */
    revokeOutside() {
      current++;
    },
    /** Another request of this process finished a (fresh) exchange for the same session:
     * Shopify revoked the previous token and the newer grant is published to the cache. */
    exchangeElsewhere() {
      exchanges++;
      const token = ++current;
      cache.rememberGrant(
        `${identity.shop}\n${identity.staffId}\n${identity.sessionId}`,
        { ...grant, expiresAtMs: now + 3_600_000, token },
        clock,
      );
    },
    release: () => release?.(),
  };
}

test('#480: a fresh exchange that revokes the reused online token does not fail concurrent requests', async () => {
  const h = revokingSession();
  assert.ok(await h.auth(request));
  // The installation observation expired; the remembered grant is still reusable.
  h.advance(ADMIN_INSTALLATION_REUSE_MS);
  h.gateNextRead();
  const reused = [h.auth(request), h.auth(request), h.auth(request)];
  await new Promise((resolve) => setTimeout(resolve, 0));
  // A staff-sensitive request (publish, order artwork) always exchanges fresh, which revokes the reused token.
  h.advance(50);
  const fresh = h.auth(request, { fresh: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  h.release();
  const results = await Promise.allSettled([...reused, fresh]);
  assert.deepEqual(
    results.map((result) => result.status),
    ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'],
  );
  assert.ok(results.every((result) => result.status === 'fulfilled' && result.value?.canEdit === true));
  // The recovering requests take the newest grant instead of exchanging again,
  // which would in turn revoke the fresh request's token.
  assert.equal(h.exchanges(), 2);
  // The failing later stage is logged under its own name with its provider code.
  assert.ok(
    h.events.some((event) => event.stage === 'UNINSTALL_ENROLLMENT_FAILED' && event.providerCode === 'HTTP_401'),
  );
  // Later reuse picks the newest token without another exchange.
  h.advance(ADMIN_INSTALLATION_REUSE_MS);
  assert.ok(await h.auth(request));
  assert.equal(h.exchanges(), 2);
});

test('#480: a revoked reused grant gets one shared fresh exchange when no newer grant is cached', async () => {
  const h = revokingSession();
  assert.ok(await h.auth(request));
  h.advance(ADMIN_INSTALLATION_REUSE_MS);
  h.gateNextRead();
  const reused = [h.auth(request), h.auth(request)];
  await new Promise((resolve) => setTimeout(resolve, 0));
  h.revokeOutside();
  h.release();
  const results = await Promise.allSettled(reused);
  assert.deepEqual(
    results.map((result) => result.status),
    ['fulfilled', 'fulfilled'],
  );
  // Both requests share one fresh exchange for the same shop, staff and session.
  assert.equal(h.exchanges(), 2);
});

test('#480: a joined waiter whose own reused grant is then rejected still gets one fresh exchange', async () => {
  const h = revokingSession();
  assert.ok(await h.auth(request));
  h.advance(ADMIN_INSTALLATION_REUSE_MS);
  h.gateNextRead(true);
  const leader = h.auth(request);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const waiter = h.auth(request);
  await new Promise((resolve) => setTimeout(resolve, 0));
  h.revokeOutside();
  h.release();
  // The leader's own failure is not a rejected grant: unchanged, it answers unavailable.
  await assert.rejects(leader, { message: 'Authentication unavailable' });
  assert.equal(required(await waiter).canEdit, true);
  assert.equal(h.exchanges(), 2);
});

test('#480 review: a reused grant refused while a fresh exchange is in flight joins that exchange', async () => {
  const h = revokingSession();
  assert.ok(await h.auth(request));
  h.advance(ADMIN_INSTALLATION_REUSE_MS);
  // Billing's exchange has revoked the old token at Shopify but has not answered yet.
  h.gateNextExchange();
  const fresh = h.auth(request, { fresh: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const reused = h.auth(request);
  await new Promise((resolve) => setTimeout(resolve, 5));
  h.releaseExchange();
  const results = await Promise.allSettled([fresh, reused]);
  assert.deepEqual(
    results.map((result) => result.status),
    ['fulfilled', 'fulfilled'],
  );
  assert.ok(results.every((result) => result.status === 'fulfilled' && result.value?.canEdit === true));
  // One exchange besides the first request: the reused request joined billing's.
  assert.equal(h.exchanges(), 2);
});

test('editor recovery reuses the newer grant or joins its exchange without revoking it', async (t) => {
  for (const inFlight of [false, true]) {
    await t.test(inFlight ? 'joins pending exchange' : 'reuses completed exchange', async () => {
      const h = revokingSession();
      const original = required(await h.authenticate(request));
      if (inFlight) h.gateNextExchange();
      const fresh = h.authenticate(request, { fresh: true });
      if (inFlight) await new Promise((resolve) => setTimeout(resolve, 0));
      else await fresh;
      const retry = h.authenticate(request, { recoverFrom: original.actor }, original.grant);
      if (inFlight) h.releaseExchange();
      const publish = required(await fresh);
      const recovered = required(await retry);
      assert.equal(recovered.grant, publish.grant);
      assert.equal(h.exchanges(), 2);
      assert.equal(required(await h.authenticate(request)).grant, publish.grant);
    });
  }
});

test('a late editor recovery cannot rewind the grant cache after publish exchanges', async () => {
  const h = revokingSession();
  const original = required(await h.authenticate(request));
  const atDurableRead = Promise.withResolvers<void>();
  const finishDurableRead = Promise.withResolvers<void>();
  h.afterNextRead(() => {
    atDurableRead.resolve();
    return finishDurableRead.promise;
  });
  const recovery = h.authenticate(request, { recoverFrom: original.actor }, original.grant);
  await atDurableRead.promise;
  const publish = required(await h.authenticate(request, { fresh: true }));
  finishDurableRead.resolve();
  await recovery;
  assert.equal(required(await h.authenticate(request)).grant, publish.grant);
  assert.equal(h.exchanges(), 3);
});

test('editor recovery leaves an overlapping installation confirmation and publish grant intact', async () => {
  const h = revokingSession();
  const original = required(await h.authenticate(request));
  const publish = required(await h.authenticate(request, { fresh: true }));
  const atConfirmation = Promise.withResolvers<void>();
  const finishConfirmation = Promise.withResolvers<boolean>();
  h.onNextConfirmation(() => {
    atConfirmation.resolve();
    return finishConfirmation.promise;
  });
  const waiting = h.authenticate(request);
  await atConfirmation.promise;
  const recovered = required(await h.authenticate(request, { recoverFrom: original.actor }, original.grant));
  assert.equal(recovered.grant, publish.grant);
  finishConfirmation.resolve(true);
  assert.equal(required(await waiting).grant, publish.grant);
  assert.equal(h.exchanges(), 2);
});

test('an ordinary reader sharing editor recovery cannot put the superseded grant back', async () => {
  const h = revokingSession();
  const original = required(await h.authenticate(request));
  h.advance(ADMIN_GRANT_REUSE_MAX_MS);
  h.gateNextExchange();
  const recovery = h.authenticate(request, { recoverFrom: original.actor }, original.grant);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const ordinary = h.authenticate(request);
  const atDurableRead = Promise.withResolvers<void>();
  const finishDurableRead = Promise.withResolvers<void>();
  let reads = 0;
  h.onRead(() => {
    if (++reads === 2)
      h.afterNextRead(() => {
        atDurableRead.resolve();
        return finishDurableRead.promise;
      });
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  h.releaseExchange();
  await atDurableRead.promise;
  await recovery;
  const publish = required(await h.authenticate(request, { fresh: true }));
  finishDurableRead.resolve();
  assert.ok(await ordinary);
  assert.equal(required(await h.authenticate(request)).grant, publish.grant);
  assert.equal(h.exchanges(), 3);
});

test('a fresh publish exchange waits behind a dispatched editor recovery exchange', async () => {
  const h = revokingSession();
  const original = required(await h.authenticate(request));
  const atExchange = Promise.withResolvers<void>();
  const issueRecovery = Promise.withResolvers<void>();
  h.beforeNextIssue(() => {
    atExchange.resolve();
    return issueRecovery.promise;
  });
  const recovery = h.authenticate(request, { recoverFrom: original.actor }, original.grant);
  await atExchange.promise;
  const publish = h.authenticate(request, { fresh: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const exchangesBeforeRelease = h.exchanges();
  issueRecovery.resolve();
  const results = await Promise.allSettled([recovery, publish]);
  assert.equal(exchangesBeforeRelease, 2);
  assert.equal(results[1].status, 'fulfilled');
  const active = required(await publish);
  assert.equal(active.grant.token, 3);
  assert.equal(required(await h.authenticate(request)).grant, active.grant);
});

test('a queued publish does not exchange an expired App Bridge session token', async () => {
  const h = revokingSession();
  const original = required(await h.authenticate(request));
  const atExchange = Promise.withResolvers<void>();
  const issueRecovery = Promise.withResolvers<void>();
  h.beforeNextIssue(() => {
    atExchange.resolve();
    return issueRecovery.promise;
  });
  const recovery = h.authenticate(request, { recoverFrom: original.actor }, original.grant);
  await atExchange.promise;
  const publish = h.authenticate(request, { fresh: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  h.advance(60_000);
  issueRecovery.resolve();
  await Promise.all([recovery, assert.rejects(publish, { stage: 'ONLINE_EXCHANGE_REFRESH_REQUIRED' })]);
  assert.equal(h.exchanges(), 2);
});

test("#480 review: a waiter that joined another staff member's refused read retries with its own grant", async () => {
  let clock = now;
  const current = new Map<string, number>([
    ['123', 0],
    ['456', 0],
  ]);
  const exchanges = new Map<string, number>([
    ['123', 0],
    ['456', 0],
  ]);
  let release: (() => void) | undefined;
  let gated = false;
  type StaffGrant = OnlineAdminGrant & { token: number };
  const auth = createAdminAuthenticator<StaffGrant>(
    {
      verifySessionToken: async (token) => ({
        ...identity,
        staffId: token === 'synthetic' ? '123' : '456',
        sessionId: token === 'synthetic' ? 'session-a' : 'session-b',
        expiresAtMs: clock + 60_000,
      }),
      exchangeOnlineGrant: async (_token, verified) => {
        exchanges.set(verified.staffId, exchanges.get(verified.staffId)! + 1);
        const token = current.get(verified.staffId)! + 1;
        current.set(verified.staffId, token);
        return { ...grant, staffId: verified.staffId, expiresAtMs: now + 3_600_000, token };
      },
      readInstallation: async (online) => {
        if (gated) {
          gated = false;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        if (online.token !== current.get(online.staffId))
          throw new AdminOnlineIdentityError('INSTALLATION_PROVIDER_READ_FAILED', { providerCode: 'HTTP_401' });
        return installation;
      },
      confirmInstallation: async () => true,
    },
    () => clock,
    () => {},
    createAdminAuthenticationCache<StaffGrant>(),
  );
  const staffB = new Request(request.url, { headers: { Authorization: 'Bearer other' } });
  assert.ok(await auth(request));
  assert.ok(await auth(staffB));
  clock += ADMIN_INSTALLATION_REUSE_MS;
  current.set('123', current.get('123')! + 1); // staff A's token is revoked elsewhere
  gated = true;
  const a = auth(request);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const b = auth(staffB);
  await new Promise((resolve) => setTimeout(resolve, 0));
  release?.();
  assert.ok(await a);
  assert.equal(required(await b).staffId, '456');
  assert.equal(exchanges.get('456'), 1, 'staff B keeps its own valid grant');
  assert.equal(exchanges.get('123'), 2);
});

test('#480 review: each installation read gets the remaining budget and no retry starts without a minimum attempt', async () => {
  const h = revokingSession();
  assert.ok(await h.auth(request));
  assert.equal(h.budgets[0], INSTALLATION_READ_BUDGET_MS);
  h.advance(ADMIN_INSTALLATION_REUSE_MS);
  h.revokeOutside();
  h.onRead(() => h.advance(2_000));
  assert.ok(await h.auth(request));
  assert.deepEqual(h.budgets.slice(1), [INSTALLATION_READ_BUDGET_MS, INSTALLATION_READ_BUDGET_MS - 2_000]);
  // A refused read that leaves less than a minimum attempt is not retried.
  h.advance(ADMIN_INSTALLATION_REUSE_MS);
  h.revokeOutside();
  h.onRead(() => h.advance(INSTALLATION_READ_BUDGET_MS - MIN_INSTALLATION_ATTEMPT_MS + 1));
  const exchanges = h.exchanges();
  await assert.rejects(h.auth(request), { message: 'Authentication unavailable' });
  assert.equal(h.exchanges(), exchanges);
});

test('#480 review: a grant past the five-minute cap stays remembered until its replacement is published', async () => {
  const h = revokingSession();
  assert.ok(await h.auth(request));
  h.advance(ADMIN_GRANT_REUSE_MAX_MS);
  h.gateNextRead();
  const pending = h.auth(request);
  await new Promise((resolve) => setTimeout(resolve, 0));
  // The new grant replaces the capped one before the installation checks finish.
  assert.equal(h.cache.grants.get(`${identity.shop}\n${identity.staffId}\n${identity.sessionId}`)?.grant.token, 2);
  h.release();
  assert.ok(await pending);
  assert.equal(h.exchanges(), 2);
});

test('#480 review: a throttled or 5xx uninstall enrollment answers busy', async () => {
  for (const providerCode of ['HTTP_429', 'HTTP_5XX'] as const) {
    const h = setup({
      readInstallation: async () => {
        throw new AdminInstallationReconciliationError('UNINSTALL_ENROLLMENT_FAILED', { providerCode });
      },
    });
    await assert.rejects(h.auth(request), AdminAuthenticationBusyError);
  }
  const denied = setup({
    readInstallation: async () => {
      throw new AdminInstallationReconciliationError('UNINSTALL_ENROLLMENT_FAILED', { providerCode: 'HTTP_403' });
    },
  });
  await assert.rejects(denied.auth(request), { message: 'Authentication unavailable' });
});

test('B2: two fresh exchanges close together do not fail a request reusing the session grant', async () => {
  const h = revokingSession();
  assert.ok(await h.auth(request));
  h.advance(ADMIN_INSTALLATION_REUSE_MS);
  let reads = 0;
  // Each of the request's first two reads is overtaken by another request's fresh exchange
  // (e.g. a publish and an artwork preview), which revokes the token it is using.
  h.onRead(() => {
    if (++reads <= 2) h.exchangeElsewhere();
  });
  const actor = await h.auth(request);
  assert.equal(required(actor).canEdit, true);
  assert.equal(reads, 3);
  // It adopted each newer grant; it never exchanged itself (which would revoke those in turn).
  assert.equal(h.exchanges(), 3);
});

test('B2: a fresh request whose new grant is revoked by a later fresh exchange adopts that newer grant', async () => {
  const h = revokingSession();
  assert.ok(await h.auth(request));
  let reads = 0;
  h.onRead(() => {
    if (++reads === 1) h.exchangeElsewhere();
  });
  const fresh = await h.authenticate(request, { fresh: true });
  assert.equal(required(fresh).grant.token, 3);
  assert.equal(reads, 2);
  // Its own exchange plus the other request's: no third exchange.
  assert.equal(h.exchanges(), 3);
});

test('B2: a revoked grant with no newer grant gets at most one exchange of its own', async () => {
  const h = revokingSession();
  assert.ok(await h.auth(request));
  h.advance(ADMIN_INSTALLATION_REUSE_MS);
  // Revoked outside this process before every read: nothing newer is ever cached here.
  h.onRead(() => h.revokeOutside());
  await assert.rejects(h.auth(request), { message: 'Authentication unavailable' });
  assert.equal(h.exchanges(), 2);
});

test('B3: an exchange outside authentication (signing setup) waits for the session exchange in flight and is adopted', async () => {
  const h = revokingSession();
  assert.ok(await h.auth(request));
  h.advance(ADMIN_INSTALLATION_REUSE_MS);
  h.gateNextExchange();
  const fresh = h.authenticate(request, { fresh: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const key = `${identity.shop}\n${identity.staffId}\n${identity.sessionId}`;
  let signingStarted = false;
  const signing = h.cache.exchange(
    key,
    async () => {
      signingStarted = true;
      h.exchangeElsewhere();
      return required(h.cache.grants.get(key)).grant;
    },
    () => true,
    () => now,
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  // Shopify issues one token at a time for the session: signing waits for the fresh exchange.
  assert.equal(signingStarted, false);
  h.releaseExchange();
  const published = await signing;
  assert.equal(published.token, 3);
  // The signing exchange revoked the fresh request's token before its read: it adopted the newer grant.
  assert.equal(required(await fresh).grant, published);
  // A later request reuses the signing grant instead of exchanging again.
  assert.equal(required(await h.authenticate(request)).grant, published);
  assert.equal(h.exchanges(), 3);
});

test('B4: a grant rejected on the last read is not replaced by an exchange no read would use', async () => {
  const h = revokingSession();
  assert.ok(await h.auth(request));
  h.advance(ADMIN_INSTALLATION_REUSE_MS);
  let reads = 0;
  // Two newer grants from other requests overtake the first two reads; the third read's grant is
  // then revoked outside this process. An exchange now would only revoke the other requests' token.
  h.onRead(() => {
    if (++reads <= 2) h.exchangeElsewhere();
    else h.revokeOutside();
  });
  await assert.rejects(h.auth(request), { message: 'Authentication unavailable' });
  assert.equal(reads, 3);
  assert.equal(h.exchanges(), 3);
});

test('B4: a request that joined a failed in-flight exchange falls back to its own exchange', async () => {
  const h = revokingSession();
  assert.ok(await h.auth(request));
  h.advance(ADMIN_INSTALLATION_REUSE_MS);
  const key = `${identity.shop}\n${identity.staffId}\n${identity.sessionId}`;
  let failLeader: ((error: unknown) => void) | undefined;
  let leader: Promise<unknown> | undefined;
  let reads = 0;
  // Another request's exchange (e.g. one whose session token expired while queued) is in flight when
  // this request's reused grant is rejected, and then fails without issuing a token.
  h.onRead(() => {
    if (++reads > 1) return;
    h.revokeOutside();
    leader = h.cache
      .exchange(
        key,
        () => new Promise((_resolve, reject) => (failLeader = reject)),
        () => true,
        () => now,
      )
      .catch(() => {});
    setTimeout(() => failLeader?.(new AdminOnlineIdentityError('ONLINE_EXCHANGE_REFRESH_REQUIRED')), 5);
  });
  const actor = await h.authenticate(request);
  await leader;
  assert.equal(required(actor).grant.token, 3);
  assert.equal(reads, 2);
  assert.equal(h.exchanges(), 2);
});

/** #913: a reused installation observation is refreshed in the background once it is
 * ADMIN_INSTALLATION_REFRESH_AHEAD_MS old. Every read is held until the test settles it. */
function refreshSetup(options: { syncThrow?: boolean; throwingLogger?: boolean } = {}) {
  let clock = now;
  let confirmed = true;
  let session = identity.sessionId;
  let exchangeGate: Promise<void> | undefined;
  const reads: {
    grant: OnlineAdminGrant;
    budgetMs?: number;
    resolve: (value: AdminInstallation) => void;
    reject: (error: unknown) => void;
  }[] = [];
  const events: { stage: string; providerCode?: string; durationMs?: number; failureStage?: string }[] = [];
  const counts = { exchange: 0, confirm: 0 };
  const cache = createAdminAuthenticationCache();
  const auth = createAdminGrantAuthenticator(
    {
      verifySessionToken: async () => ({ ...identity, sessionId: session, expiresAtMs: clock + 60_000 }),
      exchangeOnlineGrant: async () => {
        await exchangeGate;
        counts.exchange++;
        // Each exchange's grant is distinguishable by its expiry.
        return { ...grant, expiresAtMs: now + 3_600_000 + counts.exchange };
      },
      readInstallation: (readGrant, budgetMs, readOptions) => {
        if (options.syncThrow && readOptions?.background) throw new Error('synchronous port failure');
        return new Promise<AdminInstallation>((resolve, reject) =>
          reads.push({ grant: readGrant, budgetMs, resolve, reject }),
        );
      },
      confirmInstallation: async () => {
        counts.confirm++;
        return confirmed;
      },
    },
    () => clock,
    (stage, detail) => {
      if (options.throwingLogger && stage.startsWith('INSTALLATION_REFRESH_AHEAD_')) throw new Error('logger failed');
      events.push({ stage, ...detail });
    },
    cache,
  );
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    cache,
    counts,
    events,
    reads,
    settle,
    at(ms: number) {
      clock = now + ms;
    },
    unconfirm() {
      confirmed = false;
    },
    useSession(id: string) {
      session = id;
    },
    /** Holds exchanges until the returned function releases them, or fails them with `error`. */
    holdExchanges() {
      let release!: () => void;
      let fail!: (error: unknown) => void;
      exchangeGate = new Promise<void>((resolve, reject) => {
        release = resolve;
        fail = reject;
      });
      return (error?: unknown) => {
        exchangeGate = undefined;
        if (error === undefined) release();
        else fail(error);
      };
    },
    async auth(options = {}) {
      return (await auth(request, options))?.actor ?? null;
    },
    /** Authenticates and requires the answer without waiting for any read. */
    async cached(options = {}) {
      const pending = auth(request, options);
      let answered = false;
      void pending.then(
        () => (answered = true),
        () => (answered = true),
      );
      for (let turn = 0; !answered; turn++) {
        assert.ok(turn < 50, 'answers from the cached observation without waiting for a read');
        await settle();
      }
      return (await pending)?.actor ?? null;
    },
    /** Authenticates while the next read is answered with `value`. */
    async authReading(value: AdminInstallation = installation, options = {}) {
      const pending = auth(request, options);
      for (let turn = 0; !reads.some((read) => !('done' in read)); turn++) {
        assert.ok(turn < 50, 'the request reads the installation');
        await settle();
      }
      const read = reads.find((entry) => !('done' in entry))!;
      Object.assign(read, { done: true });
      read.resolve(value);
      return (await pending)?.actor ?? null;
    },
    /** Answers the oldest unanswered read. */
    async answer(value: AdminInstallation | Error) {
      const read = reads.find((entry) => !('done' in entry));
      assert.ok(read, 'a read is in flight');
      Object.assign(read, { done: true });
      if (value instanceof Error) read.reject(value);
      else read.resolve(value);
      await settle();
    },
    open: () => reads.filter((entry) => !('done' in entry)).length,
  };
}

test('#913: a request near the reuse limit answers from the cache and refreshes the installation in the background', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS - 1);
  assert.ok(await h.cached());
  assert.equal(h.reads.length, 1, 'no refresh before the refresh-ahead age');
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  // Answers at once although the refresh it starts has not been answered.
  assert.equal(required(await h.cached()).canEdit, true);
  assert.equal(h.open(), 1);
  assert.equal(h.reads.at(-1)!.budgetMs, INSTALLATION_READ_BUDGET_MS);
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS + 400);
  await h.answer(installation);
  assert.deepEqual(h.events.at(-1), { stage: 'INSTALLATION_REFRESH_AHEAD_SUCCEEDED', durationMs: 400 });
  // Past the original observation's limit the refreshed one (observed when the refresh started) is used.
  h.at(ADMIN_INSTALLATION_REUSE_MS + 5_000);
  assert.ok(await h.cached());
  assert.equal(h.reads.length, 2);
  // ...and it is bounded from the refresh's start, not its end.
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS + ADMIN_INSTALLATION_REUSE_MS);
  let answered = false;
  const late = h.auth().then((actor) => {
    answered = true;
    return actor;
  });
  await h.settle();
  assert.equal(answered, false, 'the refreshed observation expired; the request waits for its own read');
  assert.equal(h.open(), 1);
  await h.answer(installation);
  assert.ok(await late);
  assert.equal(h.counts.exchange, 1);
  assert.ok(ADMIN_INSTALLATION_REFRESH_AHEAD_MS < ADMIN_INSTALLATION_REUSE_MS);
});

test('#913: an expired observation is never served while its refresh is still in flight', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await h.cached());
  h.at(ADMIN_INSTALLATION_REUSE_MS);
  let answered = false;
  const expired = h.auth().then((actor) => {
    answered = true;
    return actor;
  });
  await h.settle();
  assert.equal(answered, false, 'waits for a read instead of using the expired observation');
  assert.equal(h.open(), 2, 'reads for itself exactly as before, without joining the background refresh');
  // The late refresh is superseded: it neither answers the request nor is cached.
  await h.answer(installation);
  assert.equal(answered, false);
  assert.equal(h.cache.installations.size, 0);
  // The request's own read finds the app uninstalled.
  await h.answer({ ...installation, active: false });
  assert.equal(await expired, null);
  assert.equal(h.cache.installations.size, 0);
});

// Defensive: production's read fails rather than return an inactive or mismatched installation
// (see the next test), but a refreshed observation is held to the same checks as an inline one.
test('#913: a refreshed observation that fails the installation checks drops the shop and its grants', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await h.cached());
  assert.equal(h.cache.size().grants, 1);
  await h.answer({ ...installation, active: false });
  assert.deepEqual(h.events.at(-1), {
    stage: 'INSTALLATION_REFRESH_AHEAD_REJECTED',
    failureStage: 'CURRENT_INSTALLATION_MISSING_OR_INACTIVE',
    durationMs: 0,
  });
  assert.deepEqual(h.cache.size(), { grants: 0, installations: 0 });
  // Still inside the cached observation's 30 s: the request reads again and is refused.
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS + 1_000);
  assert.equal(await h.authReading({ ...installation, active: false }), null);
  // A refreshed installation with another identity is rejected the same way.
  h.at(60_000);
  assert.ok(await h.authReading());
  h.at(60_000 + ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await h.cached());
  await h.answer({ ...installation, trustedInstallationId: 'reinstalled' });
  assert.equal(h.events.at(-1)!.stage, 'INSTALLATION_REFRESH_AHEAD_REJECTED');
  assert.equal(h.cache.installations.size, 0);
});

test('#913: a scope change seen by the refresh applies to the next request', async () => {
  const h = refreshSetup();
  assert.equal(required(await h.authReading()).canEdit, true);
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await h.cached());
  await h.answer({ ...installation, grantedScopes: ['read_products'] });
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS + 1);
  const actor = required(await h.cached());
  assert.equal(actor.canRead, true);
  assert.equal(actor.canEdit, false);
});

test('#913: a failed refresh keeps the observation only until its limit and is not retried per request', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await h.cached());
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS + 250);
  await h.answer(new AdminInstallationReconciliationError('UNINSTALL_ENROLLMENT_FAILED', { providerCode: 'HTTP_429' }));
  assert.deepEqual(h.events.at(-1), {
    stage: 'INSTALLATION_REFRESH_AHEAD_FAILED',
    failureStage: 'UNINSTALL_ENROLLMENT_FAILED',
    providerCode: 'HTTP_429',
    durationMs: 250,
  });
  // The failure neither drops nor extends the observation, and starts no second refresh.
  h.at(ADMIN_INSTALLATION_REUSE_MS - 1);
  assert.ok(await h.cached());
  assert.equal(h.reads.length, 2);
  h.at(ADMIN_INSTALLATION_REUSE_MS);
  assert.ok(await h.authReading());
  assert.equal(h.reads.length, 3);
});

test('#480: a refresh refused on a token that a newer exchange replaced is logged at info as superseded', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await h.cached());
  // A fresh request of the same staff session exchanges while the refresh is in flight.
  const fresh = h.auth({ fresh: true });
  await h.settle();
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS + 600);
  await h.answer(new AdminInstallationReconciliationError('UNINSTALL_ENROLLMENT_FAILED', { providerCode: 'HTTP_401' }));
  assert.deepEqual(h.events.at(-1), {
    stage: 'INSTALLATION_REFRESH_AHEAD_SUPERSEDED',
    failureStage: 'UNINSTALL_ENROLLMENT_FAILED',
    durationMs: 600,
  });
  assert.equal(
    adminAuthenticationLogRecord('INSTALLATION_REFRESH_AHEAD_SUPERSEDED', '01234567-89ab-4cde-8123-456789abcdef', {
      failureStage: 'UNINSTALL_ENROLLMENT_FAILED',
      durationMs: 600,
    }).level,
    'info',
  );
  // The refresh neither exchanged nor dropped anything.
  assert.equal(h.counts.exchange, 2);
  assert.deepEqual(h.cache.size(), { grants: 1, installations: 1 });
  await h.answer(installation);
  assert.ok(await fresh);
});

test('#480: a refused refresh stays a warned failure unless a 401 has a newer token to explain it', async () => {
  const refused = (providerCode: 'HTTP_401' | 'HTTP_429') =>
    new AdminInstallationReconciliationError('UNINSTALL_ENROLLMENT_FAILED', { providerCode });
  const failed = (providerCode: string) => ({
    stage: 'INSTALLATION_REFRESH_AHEAD_FAILED',
    failureStage: 'UNINSTALL_ENROLLMENT_FAILED',
    providerCode,
    durationMs: 0,
  });
  // The refused token is still the session's current one.
  const current = refreshSetup();
  assert.ok(await current.authReading());
  current.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await current.cached());
  await current.answer(refused('HTTP_401'));
  assert.deepEqual(current.events.at(-1), failed('HTTP_401'));
  assert.equal(
    adminAuthenticationLogRecord('INSTALLATION_REFRESH_AHEAD_FAILED', '01234567-89ab-4cde-8123-456789abcdef', {
      providerCode: 'HTTP_401',
    }).level,
    'warn',
  );
  // Any other refusal is reported even when a newer token exists.
  const other = refreshSetup();
  assert.ok(await other.authReading());
  other.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await other.cached());
  const fresh = other.auth({ fresh: true });
  await other.settle();
  await other.answer(refused('HTTP_429'));
  assert.deepEqual(other.events.at(-1), failed('HTTP_429'));
  await other.answer(installation);
  assert.ok(await fresh);
});

const refreshAheadEvents = (events: { stage: string }[]) =>
  events.filter((event) => event.stage.startsWith('INSTALLATION_REFRESH_AHEAD_'));

test('#993: a refresh refused while a newer exchange of the session is still in flight is logged at info as superseded', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await h.cached());
  // A fresh request of the same staff session is exchanging: Shopify has already revoked the
  // refresh's token, but the newer one has not been answered yet when the refresh is refused.
  const release = h.holdExchanges();
  const fresh = h.auth({ fresh: true });
  await h.settle();
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS + 600);
  await h.answer(new AdminInstallationReconciliationError('UNINSTALL_ENROLLMENT_FAILED', { providerCode: 'HTTP_401' }));
  assert.deepEqual(refreshAheadEvents(h.events), [], 'nothing is logged before the newer exchange settles');
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS + 607);
  release();
  await h.settle();
  // The read's own duration, as for any other outcome.
  assert.deepEqual(refreshAheadEvents(h.events), [
    { stage: 'INSTALLATION_REFRESH_AHEAD_SUPERSEDED', failureStage: 'UNINSTALL_ENROLLMENT_FAILED', durationMs: 600 },
  ]);
  // The refresh neither exchanged nor dropped anything.
  assert.equal(h.counts.exchange, 2);
  assert.deepEqual(h.cache.size(), { grants: 1, installations: 1 });
  await h.answer(installation);
  assert.ok(await fresh);
});

test('#993: a refresh refused while an exchange is in flight that then fails stays a warned failure, and the session recovers as before', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await h.cached());
  const release = h.holdExchanges();
  const fresh = h.auth({ fresh: true });
  await h.settle();
  await h.answer(new AdminInstallationReconciliationError('UNINSTALL_ENROLLMENT_FAILED', { providerCode: 'HTTP_401' }));
  assert.deepEqual(refreshAheadEvents(h.events), [], 'nothing is logged before the in-flight exchange settles');
  release(new Error('exchange failed'));
  await assert.rejects(fresh);
  await h.settle();
  // No newer token explains the 401: the session's current token was refused.
  assert.deepEqual(refreshAheadEvents(h.events), [
    {
      stage: 'INSTALLATION_REFRESH_AHEAD_FAILED',
      failureStage: 'UNINSTALL_ENROLLMENT_FAILED',
      providerCode: 'HTTP_401',
      durationMs: 0,
    },
  ]);
  assert.equal(
    adminAuthenticationLogRecord('INSTALLATION_REFRESH_AHEAD_FAILED', '01234567-89ab-4cde-8123-456789abcdef', {
      failureStage: 'UNINSTALL_ENROLLMENT_FAILED',
      providerCode: 'HTTP_401',
    }).level,
    'warn',
  );
  // As before #993: the failure keeps the observation until its limit and starts no second refresh.
  h.at(ADMIN_INSTALLATION_REUSE_MS - 1);
  assert.ok(await h.cached());
  assert.equal(h.reads.length, 2);
  assert.equal(h.counts.exchange, 1);
  // Past it, the request reads for itself; Shopify refuses the token again, so the request
  // exchanges once and reads with the new token.
  h.at(ADMIN_INSTALLATION_REUSE_MS);
  const next = h.auth();
  for (let turn = 0; h.open() === 0; turn++) {
    assert.ok(turn < 50, 'the request reads the installation');
    await h.settle();
  }
  await h.answer(new AdminInstallationReconciliationError('UNINSTALL_ENROLLMENT_FAILED', { providerCode: 'HTTP_401' }));
  for (let turn = 0; h.open() === 0; turn++) {
    assert.ok(turn < 50, 'the request reads again with its new token');
    await h.settle();
  }
  assert.equal(h.counts.exchange, 2);
  assert.notEqual(h.reads.at(-1)?.grant, h.reads.at(-2)?.grant);
  await h.answer(installation);
  assert.ok(await next);
});

test('#913: concurrent requests start one refresh; idle sessions start none', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS + 2_000);
  const actors = await Promise.all(Array.from({ length: 5 }, () => h.cached()));
  assert.ok(actors.every(Boolean));
  assert.equal(h.reads.length, 2);
  await h.answer(installation);
  // Nothing refreshes without requests: no timer keeps reading Shopify for an open, idle page.
  h.at(10 * 60_000);
  await h.settle();
  assert.equal(h.reads.length, 2);
  assert.ok(await h.authReading());
  assert.equal(h.reads.length, 3);
});

test('#913: fresh requests and refreshes superseded by the durable fence do not refresh or re-cache', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await h.authReading(installation, { fresh: true }));
  assert.equal(h.reads.length, 2, 'a fresh request reads for itself and starts no refresh');
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS * 2);
  assert.ok(await h.cached());
  assert.equal(h.open(), 1);
  // The durable installation changes while the refresh is in flight.
  h.unconfirm();
  const refused = h.auth();
  await h.settle();
  assert.equal(h.cache.installations.size, 0);
  await h.answer(installation);
  assert.equal(h.cache.installations.size, 0, 'the superseded refresh is not cached');
  await h.answer({ ...installation, active: false });
  assert.equal(await refused, null);
});

test('#913: after an uninstall the refresh fails and the durable fence or the 30 s bound still decides', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await h.cached());
  // Production's read refuses a changed installation (or Shopify refuses the token) instead of
  // returning it inactive: the refresh fails and the observation is kept, not dropped.
  await h.answer(new AdminInstallationReconciliationError('INSTALLATION_BOOTSTRAP_STALE_STATE'));
  assert.deepEqual(h.events.at(-1), {
    stage: 'INSTALLATION_REFRESH_AHEAD_FAILED',
    failureStage: 'INSTALLATION_BOOTSTRAP_STALE_STATE',
    durationMs: 0,
  });
  assert.equal(h.cache.size().installations, 1);
  // Once the uninstall is recorded durably, the fence refuses the observation and the request reads.
  h.unconfirm();
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS + 1_000);
  assert.equal(await h.authReading({ ...installation, active: false }), null);
});

test('#913: the refresh reads with the grant of the request that started it', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  const first = h.reads[0]!.grant;
  // Another staff session of the shop exchanges a newer grant and reuses the observation.
  h.useSession('session-other');
  h.at(1_000);
  assert.ok(await h.cached());
  assert.equal(h.counts.exchange, 2);
  h.useSession(identity.sessionId);
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await h.cached());
  assert.equal(h.reads.length, 2);
  assert.equal(h.reads[1]!.grant, first);
});

test('#913: a refresh whose port throws synchronously or whose logging fails never fails a request', async () => {
  const sync = refreshSetup({ syncThrow: true });
  assert.ok(await sync.authReading());
  sync.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await sync.cached());
  await sync.settle();
  assert.deepEqual(sync.events.at(-1), {
    stage: 'INSTALLATION_REFRESH_AHEAD_FAILED',
    failureStage: 'INSTALLATION_PROVIDER_READ_FAILED',
    durationMs: 0,
  });
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', record);
  try {
    const logging = refreshSetup({ throwingLogger: true });
    assert.ok(await logging.authReading());
    logging.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
    assert.ok(await logging.cached());
    await logging.answer(installation);
    await logging.settle();
    assert.equal(
      logging.cache.installations.get(identity.shop)!.observedAtMs,
      now + ADMIN_INSTALLATION_REFRESH_AHEAD_MS,
    );
  } finally {
    process.off('unhandledRejection', record);
  }
  assert.deepEqual(unhandled, []);
});

test('a read that observes another installation revokes the reused grants of the shop', async () => {
  // Inline: the expired observation is replaced by one of a new generation.
  const inline = refreshSetup();
  assert.ok(await inline.authReading());
  inline.at(ADMIN_INSTALLATION_REUSE_MS);
  assert.ok(await inline.authReading({ ...installation, installationGeneration: '2' }));
  assert.equal(inline.cache.size().grants, 0);
  assert.ok(await inline.cached());
  assert.equal(inline.counts.exchange, 2, 'the next request exchanges again');
  // The same observation again revokes nothing.
  inline.at(ADMIN_INSTALLATION_REUSE_MS * 2);
  assert.ok(await inline.authReading({ ...installation, installationGeneration: '2' }));
  assert.equal(inline.cache.size().grants, 1);
  // Background: the refresh observes a reinstalled installation.
  const background = refreshSetup();
  assert.ok(await background.authReading());
  background.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  assert.ok(await background.cached());
  await background.answer({ ...installation, installationId: 'next', trustedInstallationId: 'next' });
  assert.equal(background.events.at(-1)!.stage, 'INSTALLATION_REFRESH_AHEAD_SUCCEEDED');
  assert.deepEqual(background.cache.size(), { grants: 0, installations: 1 });
});

test('#913: authentication log records keep bounded fields and warn on provider codes or installation mismatches', () => {
  const id = '01234567-89ab-4cde-8123-456789abcdef';
  assert.deepEqual(adminAuthenticationLogRecord('INSTALLATION_REFRESH_AHEAD_SUCCEEDED', id, { durationMs: 412 }), {
    level: 'info',
    details: { authStage: 'INSTALLATION_REFRESH_AHEAD_SUCCEEDED', correlationId: id, durationMs: 412 },
  });
  assert.deepEqual(
    adminAuthenticationLogRecord('INSTALLATION_REFRESH_AHEAD_FAILED', id, {
      failureStage: 'INSTALLATION_BOOTSTRAP_STALE_STATE',
      durationMs: 9,
    }),
    {
      level: 'warn',
      details: {
        authStage: 'INSTALLATION_REFRESH_AHEAD_FAILED',
        correlationId: id,
        failureStage: 'INSTALLATION_BOOTSTRAP_STALE_STATE',
        durationMs: 9,
      },
    },
  );
  assert.equal(
    adminAuthenticationLogRecord('INSTALLATION_REFRESH_AHEAD_FAILED', id, { failureStage: 'TENANT_READ_FAILED' }).level,
    'info',
  );
  assert.equal(
    adminAuthenticationLogRecord('INSTALLATION_REFRESH_AHEAD_REJECTED', id, {
      failureStage: 'CURRENT_INSTALLATION_ID_MISMATCH',
    }).level,
    'warn',
  );
  assert.equal(
    adminAuthenticationLogRecord('INSTALLATION_PROVIDER_READ_FAILED', id, { providerCode: 'HTTP_429' }).level,
    'warn',
  );
  assert.deepEqual(adminAuthenticationLogRecord('AUTHENTICATION_SUCCEEDED', id), {
    level: 'info',
    details: { authStage: 'AUTHENTICATION_SUCCEEDED', correlationId: id },
  });
});

test('#913: an observation dropped while its request was exchanging starts no refresh', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  h.at(ADMIN_INSTALLATION_REFRESH_AHEAD_MS);
  // A new staff session reuses the observation, then waits for its own exchange...
  h.useSession('session-other');
  const release = h.holdExchanges();
  const waiting = h.auth();
  await h.settle();
  // ...while the shop's facts are dropped (here, by a refresh-free forget such as a failed fence).
  h.cache.forgetShop(identity.shop);
  release();
  assert.ok(await waiting);
  await h.settle();
  assert.equal(h.reads.length, 1, 'no read for an observation that is no longer cached');
});

test('a fresh request that observes another installation revokes the reused grants of the shop', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  assert.equal(h.cache.size().grants, 1);
  h.at(1_000);
  assert.ok(await h.authReading({ ...installation, installationGeneration: '2' }, { fresh: true }));
  assert.equal(h.cache.size().grants, 0);
});

test('a request that finishes after another recorded the installation change keeps grants exchanged since', async () => {
  const h = refreshSetup();
  assert.ok(await h.authReading());
  h.at(ADMIN_INSTALLATION_REUSE_MS);
  // B (fresh) and A (its observation expired) both start while generation 1 is cached.
  const b = h.auth({ fresh: true });
  await h.settle();
  const a = h.auth();
  await h.settle();
  assert.equal(h.open(), 2);
  // B observes the reinstall first and revokes the shop's grants.
  await h.answer({ ...installation, installationGeneration: '2' });
  assert.ok(await b);
  assert.equal(h.cache.size().grants, 0);
  // C reuses generation 2 and exchanges a new grant.
  h.useSession('session-c');
  assert.ok(await h.cached());
  assert.equal(h.cache.size().grants, 1);
  // A finishes with the same generation 2: nothing changed since, so C's grant stays.
  await h.answer({ ...installation, installationGeneration: '2' });
  assert.ok(await a);
  assert.equal(h.cache.size().grants, 1);
  const exchanges = h.counts.exchange;
  assert.ok(await h.cached());
  assert.equal(h.counts.exchange, exchanges);
});
