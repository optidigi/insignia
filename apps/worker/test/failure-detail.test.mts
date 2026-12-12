import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { PURCHASE_RECEIPT_ATTEMPTS } from '@insignia/database';
import { createObservability } from '@insignia/observability';
import {
  readShopifyOrderChanges,
  type ShopifyOrderChangesPage,
  ShopifyOrderReadError,
  UninstallSubscriptionError,
} from '@insignia/shopify';
import {
  createWorkerFailureReporter,
  WorkerCredentialError,
  WorkerTargetFailure,
  withCredentialCause,
} from '../dist/failure-detail.js';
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
  cursor: null,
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
  changes: () => Promise<ShopifyOrderChangesPage>,
) {
  let reported: Promise<void> | undefined;
  const runner = createPurchaseRunner({
    core: durableCoreFixture({
      purchases: {
        claimPurchaseDiscovery: async (_limit, seen = []) => (seen.includes(shopId) ? [] : [claim]),
        failPurchaseDiscovery: async () => {},
      },
    }),
    orders: { changes, read: async () => assert.fail('no order is read') },
    onError: (errorClass, failure) => {
      reported = report(errorClass, failure);
    },
  });
  assert.equal(await runner.discoverChanges(), 0);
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
