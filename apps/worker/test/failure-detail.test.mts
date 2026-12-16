import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { PURCHASE_RECEIPT_ATTEMPTS } from '@insignia/database';
import { createObservability } from '@insignia/observability';
import {
  readShopifyOrderChanges,
  type ShopifyOrderChangesPage,
  type ShopifyOrderChangesTarget,
  ShopifyOrderReadError,
  UninstallSubscriptionError,
} from '@insignia/shopify';
import {
  createWorkerFailureReporter,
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

/** The real worker logger, so the line shows exactly what reaches the log. */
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

/** A discovery pass whose one shop fails with `failure`; resolves once its failure line is written. */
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
  [403, 'access_denied'],
  [404, 'provider_unavailable'],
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
    assert.deepEqual(levels, [ERROR]);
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
  // The hourly refresh, then again an hour later: separate contentions.
  await at(0);
  await at(0.5);
  await at(60);
  assert.deepEqual(levels, [WARN, WARN, WARN]);
  assert.equal(lines[0]?.failureKind, 'credential.busy');
  // Retries keep meeting it: after five minutes it is no longer a refresh in progress.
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
      nextAttemptAt: null,
    };
  }
  for (const attempt of [PURCHASE_RECEIPT_ATTEMPTS - 1, PURCHASE_RECEIPT_ATTEMPTS]) {
    attempts = attempt;
    await runner.recover();
  }
  await Promise.all(reported);
  assert.deepEqual(levels, [WARN, ERROR]);
});

/** #790: a source that hands out version 4 and records each forced-refresh request. */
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
    // The job keeps its own failure; it is retried on the next normal attempt, not now.
    assert.equal(failure, error);
    assert.deepEqual(rejected, forced ? [{ shopId, installationGeneration: '2', credentialVersion: '4' }] : []);
  }
  // A failing forced refresh never replaces the job's failure.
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
  // #912: the fleet guard held a forced-refresh bound instead of clearing the credential.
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
    nextAttemptAt: null,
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
  // The claim counts the attempt it reserves: the receipt's last attempt is PURCHASE_RECEIPT_ATTEMPTS.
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
