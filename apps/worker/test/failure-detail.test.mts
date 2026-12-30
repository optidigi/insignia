import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { PURCHASE_RECEIPT_ATTEMPTS } from '@insignia/database';
import { createObservability } from '@insignia/observability';
import {
  CatalogReadError,
  PublicationAdminError,
  readShopifyOrderChanges,
  ShopifyAdminUnavailableError,
  type ShopifyOrderChangesPage,
  type ShopifyOrderChangesTarget,
  ShopifyOrderReadError,
  UninstallSubscriptionError,
} from '@insignia/shopify';
import {
  AnalyticsUnavailableError,
  createWorkerFailureReporter,
  storeStop,
  WorkerCredentialError,
  WorkerTargetFailure,
  withCredentialCause,
} from '../dist/failure-detail.js';
import { credentialReauthReporter, credentialRefusalHeldReporter } from '../dist/handlers.js';
import { createPurchaseRunner } from '../dist/purchase-runner.js';
import { createUninstallEnrollmentReconciliation } from '../dist/uninstall-enrollment.js';
import { durableCoreFixture } from './support/durable-core-fixture.mts';

const shopId = '0cb4bd8b-db47-477a-bb79-c07b9691fa73';
const now = Date.parse('2026-12-01T19:49:39.000Z');
const claim = {
  shopId,
  installationGeneration: '2',
  since: '2026-12-01T19:39:09.000Z',
  until: '2026-12-01T19:49:39.000Z',
  cursor: 'synthetic-order-list-cursor',
  claimToken: 'claim-1',
};

function reporter(credential: { version: string; state: 'active' | 'revoked'; expiresAt: number } | null) {
  const lines: Record<string, unknown>[] = [];
  const levels: number[] = [];
  const clock = { now };
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, done) {
        const { level, time: _time, ...line } = JSON.parse(String(chunk));
        levels.push(level);
        lines.push(line);
        done();
      },
    }),
  });
  const metadataFor: { shopId: string; installationGeneration: string }[] = [];
  const core = durableCoreFixture({
    credentials: {
      async metadata(identity) {
        metadataFor.push(identity);
        if (!credential) return undefined;
        return {
          shop_id: identity.shopId,
          installation_generation: identity.installationGeneration,
          schema_version: 1,
          credential_version: credential.version,
          state: credential.state,
          access_expires_at: new Date(credential.expiresAt),
          refresh_expires_at: new Date(credential.expiresAt + 90 * 86_400_000),
          scopes: 'read_orders',
          wrapping_key_id: 'never-logged-key-id',
          refresh_claim_until: null,
          forced_refresh_at: null,
        };
      },
    },
  });
  const report = createWorkerFailureReporter({ core, logger, now: () => clock.now });
  return { lines, levels, clock, metadataFor, report };
}

async function discoveryFailure(
  report: ReturnType<typeof reporter>['report'],
  changes: (target: ShopifyOrderChangesTarget) => Promise<ShopifyOrderChangesPage>,
) {
  const failed: unknown[] = [];
  let reported: Promise<void> | undefined;
  const runner = createPurchaseRunner({
    core: durableCoreFixture({
      purchases: {
        claimPurchaseDiscovery: async (_limit, seen = []) => (seen.includes(shopId) ? [] : [claim]),
        async failPurchaseDiscovery(target) {
          failed.push(target);
        },
      },
    }),
    orders: { changes, read: async () => assert.fail('no order is read') },
    onError: (errorClass, failure) => {
      reported = report(errorClass, failure);
    },
  });
  assert.equal(await runner.discoverChanges(), 0);
  assert.deepEqual(failed, [claim]);
  await reported;
}

test('a purchase discovery failure names the shop, the provider failure and the stored credential', async () => {
  const { lines, metadataFor, report } = reporter({ version: '1', state: 'active', expiresAt: now + 37 * 60_000 });
  await discoveryFailure(report, async () => {
    throw new ShopifyOrderReadError('access_denied');
  });
  assert.deepEqual(metadataFor, [{ shopId, installationGeneration: '2' }]);
  assert.deepEqual(lines, [
    {
      event: 'queue_job_rejected',
      shopId,
      errorClass: 'PURCHASE_DISCOVERY_UNAVAILABLE',
      installationGeneration: '2',
      credentialVersion: '1',
      failureKind: 'order_read.access_denied',
      credentialState: 'active',
      credentialAccessExpired: false,
    },
  ]);
});

for (const [status, kind] of [
  [401, 'access_denied'],
  [402, 'provider_unavailable'],
  [403, 'access_denied'],
  [404, 'provider_unavailable'],
  [423, 'provider_unavailable'],
  [429, 'throttled'],
  [500, 'provider_unavailable'],
  [503, 'provider_unavailable'],
] as const) {
  test(`a Shopify ${status} on the order list reports the exact status in the purchase discovery failure`, async () => {
    const { lines, levels, rejected } = await reportOrderListFailure(
      async () =>
        new Response('synthetic response body', { status, headers: { 'x-request-id': 'synthetic-request-id' } }),
    );
    assert.deepEqual(lines, [
      {
        event: 'queue_job_rejected',
        shopId,
        errorClass: 'PURCHASE_DISCOVERY_UNAVAILABLE',
        installationGeneration: '2',
        failureKind: `order_read.${kind}`,
        httpStatus: status,
        credentialState: 'absent',
      },
    ]);
    assert.deepEqual(levels, [status === 403 ? ERROR : WARN]);
    assert.deepEqual(rejected, status === 401 ? [{ shopId, installationGeneration: '2', credentialVersion: '4' }] : []);
  });
}

test('order-list transport and GraphQL failures have no HTTP error status and do not request a refresh', async () => {
  const transportFailure = async () => {
    throw new Error('synthetic transport failure');
  };
  const graphQLFailure = async () => Response.json({ errors: [{ extensions: { code: 'ACCESS_DENIED' } }] });
  for (const [fetchImpl, kind] of [
    [transportFailure, 'provider_unavailable'],
    [graphQLFailure, 'access_denied'],
  ] as const) {
    const { lines, rejected } = await reportOrderListFailure(fetchImpl);
    assert.deepEqual(lines, [
      {
        event: 'queue_job_rejected',
        shopId,
        errorClass: 'PURCHASE_DISCOVERY_UNAVAILABLE',
        installationGeneration: '2',
        failureKind: `order_read.${kind}`,
        credentialState: 'absent',
      },
    ]);
    assert.deepEqual(rejected, []);
  }
});

test('a refused offline credential reports why the worker could not refresh it', async () => {
  const { lines, report } = reporter({ version: '1', state: 'active', expiresAt: now - 60_000 });
  const credentials = {
    acquire: async () => ({ kind: 'temporarily_unavailable' as const, cause: 'refresh_unexpected_status' as const }),
  };
  await discoveryFailure(report, () =>
    withCredentialCause(credentials, (source) =>
      readShopifyOrderChanges(claim, { credentials: source, clock: () => new Date(now) }),
    ),
  );
  assert.deepEqual(lines, [
    {
      event: 'queue_job_rejected',
      shopId,
      errorClass: 'PURCHASE_DISCOVERY_UNAVAILABLE',
      installationGeneration: '2',
      credentialVersion: '1',
      failureKind: 'credential.refresh_unexpected_status',
      credentialState: 'active',
      credentialAccessExpired: true,
    },
  ]);
});

test('an uninstall enrollment failure names the shop and the provider status', async () => {
  const { lines, report } = reporter(null);
  const reconciliation = createUninstallEnrollmentReconciliation({
    core: {
      uninstallLifecycle: {
        listActive: async () => [
          {
            shopId,
            installationGeneration: '2',
            externalInstallationId: 'gid://shopify/AppInstallation/1',
            providerShopId: 'gid://shopify/Shop/1',
            shopDomain: 'review.myshopify.com',
          },
        ],
      },
    },
    credentials: {
      acquire: async () => ({
        kind: 'usable',
        shopDomain: 'review.myshopify.com',
        accessToken: 'synthetic-offline-only-token',
        accessExpiresAt: new Date(now + 60_000),
      }),
    },
    enroll: async () => {
      throw new UninstallSubscriptionError('HTTP_401');
    },
    logger: { warn: () => assert.fail('a usable credential is not a credential warning') },
    now: () => now,
  });
  await report('UNINSTALL_ENROLLMENT_UNAVAILABLE', await reconciliation.runOnce().catch((error: unknown) => error));
  assert.deepEqual(lines, [
    {
      event: 'queue_job_rejected',
      shopId,
      errorClass: 'UNINSTALL_ENROLLMENT_UNAVAILABLE',
      installationGeneration: '2',
      providerCode: 'HTTP_401',
      failureKind: 'uninstall_subscription.unavailable',
      credentialState: 'absent',
    },
  ]);
});

test('an unclassified failure names only its own-code site; a failure without a shop stays a bare class', async () => {
  const { lines, report } = reporter(null);
  await discoveryFailure(report, async () => {
    throw new Error('provider text https://review.myshopify.com must never be logged');
  });
  await report('ARTWORK_CLEANUP_UNAVAILABLE', new Error('storage unavailable'));
  assert.equal(lines.length, 2);
  const [discovery, cleanup] = lines;
  assert.equal(discovery?.failureKind, 'unexpected.error');
  assert.match(String(discovery?.errorSite), /^apps\/worker\/test\/failure-detail\.test\.mts:\d+$/);
  assert.doesNotMatch(JSON.stringify(lines), /myshopify|provider text/);
  assert.deepEqual(cleanup, { event: 'queue_job_rejected', errorClass: 'ARTWORK_CLEANUP_UNAVAILABLE' });
});

const WARN = 40;
const ERROR = 50;
const busy = () => new WorkerTargetFailure(claim, new WorkerCredentialError('busy'));

test('a job that met a credential refresh in progress warns; it errors only once the refresh stays busy', async () => {
  const { lines, levels, clock, report } = reporter({ version: '7', state: 'active', expiresAt: now - 60_000 });
  const at = async (minutes: number) => {
    clock.now = now + minutes * 60_000;
    await report('UNINSTALL_ENROLLMENT_UNAVAILABLE', busy());
  };
  await at(0);
  await at(0.5);
  await at(60);
  assert.deepEqual(levels, [WARN, WARN, WARN]);
  assert.equal(lines[0]?.failureKind, 'credential.busy');
  await at(65);
  await at(80);
  assert.deepEqual(levels.slice(3), [ERROR, ERROR]);
});

test('a lost refresh race warns like a busy one, and each installation is judged on its own', async () => {
  const { levels, clock, report } = reporter(null);
  await report('PURCHASE_DISCOVERY_UNAVAILABLE', busy());
  clock.now = now + 6 * 60_000;
  const other = { shopId: 'b4d9a7de-41a5-4c53-9a0e-3a52d6a3f0b1', installationGeneration: '1' };
  await report('PURCHASE_DISCOVERY_UNAVAILABLE', new WorkerTargetFailure(other, new WorkerCredentialError('stale')));
  assert.deepEqual(levels, [WARN, WARN]);
});

test('a failure that is not credential contention stays an error', async () => {
  const { levels, report } = reporter(null);
  for (const kind of ['reauth_required', 'refresh_unexpected_status', 'refresh_blocked', 'expired'] as const)
    await report('UNINSTALL_ENROLLMENT_UNAVAILABLE', new WorkerTargetFailure(claim, new WorkerCredentialError(kind)));
  await report('UNINSTALL_ENROLLMENT_UNAVAILABLE', new WorkerTargetFailure(claim, new Error('unclassified')));
  await report('ARTWORK_CLEANUP_UNAVAILABLE', new Error('storage unavailable'));
  assert.deepEqual(levels, [ERROR, ERROR, ERROR, ERROR, ERROR, ERROR]);
});

test('order discovery that Shopify keeps failing is an error once its window is ten minutes old', async () => {
  const { levels, clock, report } = reporter(null);
  for (const [minutes, failure] of [
    [0, new ShopifyOrderReadError('provider_unavailable', 503)],
    [5, new WorkerCredentialError('refresh_server_failure')],
    [7, new ShopifyOrderReadError('access_denied', 401)],
    [8, new ShopifyOrderReadError('provider_order_error', 500)],
    [9, new ShopifyOrderReadError('provider_unavailable')],
    [10, new ShopifyOrderReadError('provider_unavailable', 503)],
    [11, new ShopifyOrderReadError('access_denied', 401)],
  ] as const) {
    clock.now = now + minutes * 60_000;
    await discoveryFailure(report, async () => {
      throw failure;
    });
  }
  assert.deepEqual(levels, [WARN, WARN, WARN, WARN, WARN, ERROR, ERROR]);
});

test('a task that comes back to a store after its own interval still tells a lasting outage or refused token from a passing one', async () => {
  for (const [task, cause, minutes] of [
    ['LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE', new PublicationAdminError('provider_unavailable'), 5],
    ['PRODUCT_PRESENCE_UNAVAILABLE', new ShopifyAdminUnavailableError('Catalog read failed', 'http_5xx'), 65],
    ['UNINSTALL_ENROLLMENT_UNAVAILABLE', new UninstallSubscriptionError('HTTP_5XX'), 8 * 60],
    // Shopify refuses the token a moment before we hear of an uninstall.
    ['LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE', new PublicationAdminError('unauthorized'), 5],
    ['PRODUCT_PRESENCE_UNAVAILABLE', new CatalogReadError('http_error', 'Catalog read failed', 401), 65],
    ['UNINSTALL_ENROLLMENT_UNAVAILABLE', new UninstallSubscriptionError('HTTP_401'), 8 * 60],
  ] as const) {
    const { levels, clock, report } = reporter(null);
    const fail = (target = claim) => report(task, new WorkerTargetFailure(target, cause));
    await fail();
    await fail({ ...claim, shopId: 'b4d9a7de-41a5-4c53-9a0e-3a52d6a3f0b1' });
    // Another task's outage at the same store doesn't make this one last.
    await report('PURCHASE_DISCOVERY_ORDER_SKIPPED', new WorkerTargetFailure(claim, cause));
    assert.deepEqual(levels.splice(0), [WARN, WARN, ERROR], task);
    for (let passed = 0; passed < 10; passed += minutes) {
      clock.now += minutes * 60_000;
      await fail();
    }
    assert.equal(levels.at(-1), ERROR, task);
    clock.now += 25 * 3_600_000;
    await fail();
    assert.equal(levels.at(-1), WARN, task);
  }
});

test('an outage ends when the task succeeds at that store, so a later one is new', async () => {
  const { levels, clock, report } = reporter(null);
  const task = 'PRODUCT_PRESENCE_UNAVAILABLE';
  const outage = new WorkerTargetFailure(claim, new ShopifyAdminUnavailableError('Catalog read failed', 'http_5xx'));
  const after = async (minutes: number, failure: WorkerTargetFailure) => {
    clock.now += minutes * 60_000;
    await report(task, failure);
  };
  await after(0, outage);
  report.succeeded(task, { ...claim, shopId: 'b4d9a7de-41a5-4c53-9a0e-3a52d6a3f0b1' });
  await after(65, outage);
  report.succeeded(task, claim);
  await after(65, outage);
  await after(0, busy());
  report.succeeded(task, claim);
  await after(10, busy());
  assert.deepEqual(levels, [WARN, ERROR, WARN, WARN, WARN]);
});

test('a store that Shopify put out of use is no error of ours, however long it lasts', async () => {
  const { levels, clock, report } = reporter(null);
  const causes = [
    [new ShopifyOrderReadError('provider_unavailable', 402), 'STORE_FROZEN'],
    [new ShopifyOrderReadError('provider_unavailable', 404), 'STORE_CLOSED'],
    [new CatalogReadError('http_error', 'Catalog read failed', 423), 'STORE_LOCKED'],
    [new PublicationAdminError('graphql_error', 402), 'STORE_FROZEN'],
    [new UninstallSubscriptionError('HTTP_OTHER', 402), 'STORE_FROZEN'],
    [new WorkerCredentialError('refresh_unexpected_status', { status: 402 }), 'STORE_FROZEN'],
  ] as const;
  for (const [cause, stop] of causes) {
    assert.equal(storeStop(cause), stop);
    await report('PURCHASE_DISCOVERY_UNAVAILABLE', new WorkerTargetFailure(claim, cause, undefined, { final: true }));
    clock.now += 24 * 3_600_000;
  }
  assert.deepEqual(levels.splice(0), Array(causes.length).fill(WARN));
  const blocked = new ShopifyOrderReadError('access_denied', 403);
  assert.equal(storeStop(blocked), 'STORE_BLOCKED');
  await report('PURCHASE_DISCOVERY_UNAVAILABLE', new WorkerTargetFailure(claim, blocked));
  assert.deepEqual(levels.splice(0), [ERROR], 'it can also be our own access');
  for (const cause of [
    new WorkerCredentialError('refresh_unexpected_status', { status: 403 }),
    new ShopifyOrderReadError('access_denied', 401),
    new ShopifyOrderReadError('access_denied'),
  ]) {
    assert.equal(storeStop(cause), undefined);
    await report('PURCHASE_DISCOVERY_UNAVAILABLE', new WorkerTargetFailure(claim, cause));
  }
  assert.deepEqual(levels, [ERROR, ERROR, ERROR]);
});

test('a refresh that a frozen store refuses keeps its status up to the saved code', async () => {
  const failed: unknown[] = [];
  const credentials = {
    acquire: async () => ({
      kind: 'temporarily_unavailable' as const,
      cause: 'refresh_unexpected_status' as const,
      providerStatus: 402,
    }),
  };
  const runner = createPurchaseRunner({
    core: durableCoreFixture({
      purchases: {
        claimPurchaseDiscovery: async (_limit: number, visited: readonly string[]) => (visited.length ? [] : [claim]),
        failPurchaseDiscovery: async (_claim: unknown, stop: unknown) => {
          failed.push(stop);
        },
      },
    }),
    orders: {
      read: async () => assert.fail('no order is read'),
      changes: (target) =>
        withCredentialCause(credentials, (source) => readShopifyOrderChanges(target, { credentials: source })),
    },
  });
  await runner.discoverChanges();
  assert.deepEqual(failed, ['STORE_FROZEN']);
});

test('a missing permission or another refusal is an error at once in every task', async () => {
  const { levels, report } = reporter(null);
  const refusals = [
    ['LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE', new PublicationAdminError('forbidden', 403)],
    ['LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE', new PublicationAdminError('forbidden')],
    ['PURCHASE_DISCOVERY_UNAVAILABLE', new ShopifyOrderReadError('provider_order_error')],
    ['PRODUCT_PRESENCE_UNAVAILABLE', new CatalogReadError('http_error', 'Catalog read failed', 403)],
    ['UNINSTALL_ENROLLMENT_UNAVAILABLE', new UninstallSubscriptionError('HTTP_403', 403)],
    ['UNINSTALL_ENROLLMENT_UNAVAILABLE', new UninstallSubscriptionError('HTTP_OTHER')],
    ['UNINSTALL_ENROLLMENT_UNAVAILABLE', new UninstallSubscriptionError()],
  ] as const;
  for (const [task, cause] of refusals) await report(task, new WorkerTargetFailure(claim, cause));
  assert.deepEqual(levels, Array(refusals.length).fill(ERROR));
});

test('the deletion at PostHog warns while PostHog gives no answer', async () => {
  const { levels, report } = reporter(null);
  await report('ANALYTICS_DELETION_UNAVAILABLE', new AnalyticsUnavailableError());
  await report('ANALYTICS_DELETION_UNAVAILABLE', new Error('PostHog answered 401'));
  assert.deepEqual(levels, [WARN, ERROR]);
});

test('a skipped order that stays unread during an outage warns; another failure of it is an error', async () => {
  const { levels, clock, report } = reporter(null);
  let failure = new ShopifyOrderReadError('provider_unavailable', 503);
  const reported: Promise<void>[] = [];
  const skip = { shopId, installationGeneration: '2', orderId: 'gid://shopify/Order/1', updatedAt: claim.since };
  const runner = createPurchaseRunner({
    core: durableCoreFixture({ purchases: { claimPurchaseDiscoverySkips: async () => [skip] } }),
    orders: {
      changes: async () => assert.fail('no page is read'),
      read: async () => {
        throw failure;
      },
    },
    onError: (errorClass, failed) => {
      reported.push(report(errorClass, failed));
    },
  });
  await runner.retryDiscoverySkips();
  clock.now += 24 * 3_600_000;
  await runner.retryDiscoverySkips();
  failure = new ShopifyOrderReadError('invalid_provider_shape');
  await runner.retryDiscoverySkips();
  await Promise.all(reported);
  assert.deepEqual(levels, [WARN, WARN, ERROR]);
});

test('a receipt recovery that is busy warns while attempts remain and errors on its last one', async () => {
  const { levels, report } = reporter(null);
  let attempts = 0;
  const reported: Promise<void>[] = [];
  const runner = createPurchaseRunner({
    core: durableCoreFixture({
      purchases: {
        selectPurchaseRecoveryHints: async () => [hint()],
        claimPurchaseReconciliationHint: async () => ({
          ...hint(),
          claimToken: '5fec2a39-0000-4000-8000-000000000002',
        }),
        failPurchaseReconciliation: async () => {},
      },
    }),
    orders: {
      read: async () => {
        throw new WorkerCredentialError('busy');
      },
    },
    onError: (errorClass, failure) => {
      reported.push(report(errorClass, failure));
    },
  });
  function hint() {
    return {
      inboxId: '5fec2a39-0000-4000-8000-000000000001',
      shopId,
      installationGeneration: '2',
      orderId: 'gid://shopify/Order/1',
      apiVersion: '2026-07',
      topic: 'orders/paid',
      status: 'leased',
      attempts,
    };
  }
  for (const attempt of [PURCHASE_RECEIPT_ATTEMPTS - 1, PURCHASE_RECEIPT_ATTEMPTS]) {
    attempts = attempt;
    await runner.recover();
  }
  await Promise.all(reported);
  assert.deepEqual(levels, [WARN, ERROR]);
});

function rejectingSource(rejectedImpl: () => Promise<unknown> = async () => 'refreshed') {
  const rejected: { shopId: string; installationGeneration: string; credentialVersion: string }[] = [];
  return {
    rejected,
    source: {
      acquire: async () => ({
        kind: 'usable' as const,
        shopDomain: 'review.myshopify.com',
        accessToken: 'synthetic-offline-only-token',
        accessExpiresAt: new Date(now + 3_600_000),
        credentialVersion: '4',
      }),
      rejected: async (input: { shopId: string; installationGeneration: string; credentialVersion: string }) => {
        rejected.push(input);
        return rejectedImpl();
      },
    },
  };
}

test('#790: only an Admin 401 on the handed-out token asks for a forced refresh of that version', async () => {
  for (const [error, forced] of [
    [new ShopifyOrderReadError('access_denied', 401), true],
    [new ShopifyOrderReadError('access_denied'), false],
    [new ShopifyOrderReadError('throttled'), false],
    [new Error('anything else'), false],
  ] as const) {
    const { rejected, source } = rejectingSource();
    const failure = await withCredentialCause(source, async (credentials) => {
      await credentials.acquire({ shopId, installationGeneration: '2' });
      throw error;
    }).catch((caught: unknown) => caught);
    assert.equal(failure, error);
    assert.deepEqual(rejected, forced ? [{ shopId, installationGeneration: '2', credentialVersion: '4' }] : []);
  }
  const { source } = rejectingSource(async () => {
    throw new Error('database unavailable');
  });
  const error = new ShopifyOrderReadError('access_denied', 401);
  const failure = await withCredentialCause(source, async (credentials) => {
    await credentials.acquire({ shopId, installationGeneration: '2' });
    throw error;
  }).catch((caught: unknown) => caught);
  assert.equal(failure, error);
});

async function reportOrderListFailure(fetchImpl: typeof fetch) {
  const { lines, levels, report } = reporter(null);
  const { rejected, source } = rejectingSource();
  let requests = 0;
  await discoveryFailure(report, (target) =>
    withCredentialCause(source, (credentials) =>
      readShopifyOrderChanges(target, {
        credentials,
        clock: () => new Date(now),
        fetchImpl: (...args) => {
          requests++;
          return fetchImpl(...args);
        },
      }),
    ),
  );
  assert.equal(requests, 1);
  return { lines, levels, rejected };
}

test('#790: an uninstall enrollment 401 forces one refresh; a 403 does not', async () => {
  for (const [providerCode, forced] of [
    ['HTTP_401', true],
    ['HTTP_403', false],
  ] as const) {
    const { rejected, source } = rejectingSource();
    const reconciliation = createUninstallEnrollmentReconciliation({
      core: {
        uninstallLifecycle: {
          listActive: async () => [
            {
              shopId,
              installationGeneration: '2',
              externalInstallationId: 'gid://shopify/AppInstallation/1',
              providerShopId: 'gid://shopify/Shop/1',
              shopDomain: 'review.myshopify.com',
            },
          ],
        },
      },
      credentials: source,
      enroll: async () => {
        throw new UninstallSubscriptionError(providerCode);
      },
      logger: { warn: () => assert.fail('a usable credential is not a credential warning') },
      now: () => now,
    });
    const failure = await reconciliation.runOnce().catch((error: unknown) => error);
    assert.ok(failure instanceof WorkerTargetFailure);
    assert.ok(failure.cause instanceof UninstallSubscriptionError);
    assert.deepEqual(rejected, forced ? [{ shopId, installationGeneration: '2', credentialVersion: '4' }] : []);
  }
});

test('#790: a credential that becomes reauth-required logs one error line with fixed codes and counts it', async () => {
  const lines: Record<string, unknown>[] = [];
  const levels: number[] = [];
  const observability = createObservability({
    stream: new Writable({
      write(chunk, _encoding, done) {
        const { level, time: _time, ...line } = JSON.parse(String(chunk));
        levels.push(level);
        lines.push(line);
        done();
      },
    }),
  });
  const report = credentialReauthReporter(observability);
  report({ shopId, installationGeneration: '2', failure: 'refresh_terminal_refused', providerStatus: 400 });
  report({ shopId, installationGeneration: '3', failure: 'refresh_token_expired' });
  assert.deepEqual(lines, [
    {
      event: 'offline_credential_reauth_required',
      shopId,
      installationGeneration: '2',
      failureKind: 'credential.refresh_terminal_refused',
      providerCode: 'HTTP_400',
    },
    {
      event: 'offline_credential_reauth_required',
      shopId,
      installationGeneration: '3',
      failureKind: 'credential.refresh_token_expired',
    },
  ]);
  assert.deepEqual(levels, [ERROR, ERROR]);
  assert.match(
    await observability.registry.metrics(),
    /insignia_credential_refresh_total\{outcome="reauth_required"\} 2/,
  );
});

test('#790: a refusal the fleet guard holds logs one error line with fixed codes, never a reauth', async () => {
  const lines: Record<string, unknown>[] = [];
  const levels: number[] = [];
  const observability = createObservability({
    stream: new Writable({
      write(chunk, _encoding, done) {
        const { level, time: _time, ...line } = JSON.parse(String(chunk));
        levels.push(level);
        lines.push(line);
        done();
      },
    }),
  });
  const report = credentialRefusalHeldReporter(observability);
  report({ shopId, installationGeneration: '2', failure: 'refresh_refused_fleet', providerStatus: 401 });
  report({ shopId, installationGeneration: '3', failure: 'refresh_refused_fleet' });
  report({ shopId, installationGeneration: '4', failure: 'forced_refresh_rejected_fleet' });
  assert.deepEqual(lines, [
    {
      event: 'offline_credential_refresh_refused_fleet',
      shopId,
      installationGeneration: '2',
      failureKind: 'credential.refresh_refused_fleet',
      providerCode: 'HTTP_401',
    },
    {
      event: 'offline_credential_refresh_refused_fleet',
      shopId,
      installationGeneration: '3',
      failureKind: 'credential.refresh_refused_fleet',
    },
    {
      event: 'offline_credential_refresh_refused_fleet',
      shopId,
      installationGeneration: '4',
      failureKind: 'credential.forced_refresh_rejected_fleet',
    },
  ]);
  assert.deepEqual(levels, [ERROR, ERROR, ERROR]);
  const metrics = await observability.registry.metrics();
  assert.match(metrics, /insignia_credential_refresh_total\{outcome="transient"\} 3/);
  assert.doesNotMatch(metrics, /outcome="reauth_required"\} [1-9]/);
});

test('a receipt recovery that fails warns while attempts remain and errors on its last one (#903)', async () => {
  const { lines, levels, report } = reporter(null);
  let attempts = 0;
  const reported: Promise<void>[] = [];
  const hint = () => ({
    inboxId: '5fec2a39-0000-4000-8000-000000000003',
    shopId,
    installationGeneration: '2',
    orderId: 'gid://shopify/Order/1',
    apiVersion: '2026-07',
    topic: 'orders/paid',
    status: 'leased',
    attempts,
  });
  const runner = createPurchaseRunner({
    core: durableCoreFixture({
      purchases: {
        selectPurchaseRecoveryHints: async () => [hint()],
        claimPurchaseReconciliationHint: async () => ({
          ...hint(),
          claimToken: '5fec2a39-0000-4000-8000-000000000004',
        }),
        failPurchaseReconciliation: async () => {},
      },
    }),
    orders: {
      read: async () => {
        throw new ShopifyOrderReadError('order_changed');
      },
    },
    onError: (errorClass, failure) => {
      reported.push(report(errorClass, failure));
    },
  });
  for (const attempt of [1, PURCHASE_RECEIPT_ATTEMPTS - 1, PURCHASE_RECEIPT_ATTEMPTS]) {
    attempts = attempt;
    await runner.recover();
  }
  await Promise.all(reported);
  assert.deepEqual(levels, [WARN, WARN, ERROR]);
  assert.deepEqual(lines[2], {
    event: 'queue_job_rejected',
    errorClass: 'PURCHASE_RECONCILIATION_UNAVAILABLE',
    shopId,
    installationGeneration: '2',
    failureKind: 'order_read.order_changed',
    credentialState: 'absent',
  });
});
