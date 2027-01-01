import { createAdminReadCredentialSource } from '@insignia/application';
import { currencyExponent } from '@insignia/cart-authorization';
import { createUsageTracking, reportProcessErrors } from '@insignia/observability';
import { createShopifyOfflineRefreshTransport, readShopifyOrder, readShopifyOrderChanges } from '@insignia/shopify';
import { createAnalyticsDeletion, createVisitorDeletion } from './analytics-deletion.js';
import { loadCredentialKeys, resolveWorkerHealthHost } from './config.js';
import { createWorkerDatabase } from './database.js';
import { createDesignerDays } from './designer-days.js';
import { runLocalDiagnostic } from './diagnostic.js';
import { createWorkerFailureReporter, withCredentialCause } from './failure-detail.js';
import {
  createDurableWorkerHandlers,
  credentialLifecycle,
  credentialReauthReporter,
  credentialRefusalHeldReporter,
  credentialUnpersistedReporter,
} from './handlers.js';
import { createWorkerLeftoverProductFields } from './leftover-product-fields.js';
import {
  createWorkerResources,
  exitAfterFailedStart,
  installWorkerSignalHandlers,
  startWorkerProcess,
} from './process.js';
import { createWorkerProductPresence } from './product-presence.js';
import { createPurchaseRunner } from './purchase-runner.js';
import { createWorkerReconciliation } from './reconciliation.js';
import { createSchemaLedgerCheck } from './schema-ledger.js';
import { createAutomaticUninstallEnrollment, createUninstallEnrollmentReconciliation } from './uninstall-enrollment.js';

const USAGE_STOP_MS = 1000;
const PULSE_MS = 60 * 60_000;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

if (process.argv.includes('--diagnostic')) {
  console.log(JSON.stringify(await runLocalDiagnostic()));
} else {
  if (process.env.INSIGNIA_ARTWORK_HOST_RUNNER === '1')
    throw new Error('Use the dedicated artwork inspection entrypoint');
  const connectionString = required('DATABASE_URL');
  const keys = loadCredentialKeys(process.env);
  const clientId = required('SHOPIFY_CLIENT_ID');
  const clientSecret = required('SHOPIFY_CLIENT_SECRET');
  const portArgument = process.argv.find((value) => value.startsWith('--port='));
  const port = portArgument ? Number(portArgument.slice('--port='.length)) : 4301;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid worker port');
  const healthHost = resolveWorkerHealthHost(process.env);
  const { pool, core, queue } = createWorkerDatabase(connectionString, keys);
  const transport = createShopifyOfflineRefreshTransport({ clientId, clientSecret });
  // Purchase and lifecycle reads use the shop's offline token.
  const offlineCredentials = createAdminReadCredentialSource({
    tenants: core.tenants,
    credentials: credentialLifecycle(core),
    refresh: transport,
    onReauthRequired: credentialReauthReporter(queue.observability),
    onRefusalHeld: credentialRefusalHeldReporter(queue.observability),
    onRefreshUnpersisted: credentialUnpersistedReporter(queue.observability),
  });
  const reportFailure = createWorkerFailureReporter({ core, logger: queue.observability.logger });
  const usage = createUsageTracking({
    env: process.env,
    store: () => core.storeAnalytics,
    logger: queue.observability.logger,
  });
  reportProcessErrors(usage, 'worker');
  const track = usage.enabled ? usage.track : undefined;
  const productPresence = createWorkerProductPresence({
    core,
    env: process.env,
    credentials: offlineCredentials,
    observability: queue.observability,
    onFailure: (failure) => void reportFailure('PRODUCT_PRESENCE_UNAVAILABLE', failure),
    onSuccess: (target) => reportFailure.succeeded('PRODUCT_PRESENCE_UNAVAILABLE', target),
  });
  const leftoverProductFields = createWorkerLeftoverProductFields({
    core,
    env: process.env,
    credentials: offlineCredentials,
    observability: queue.observability,
    onFailure: (failure) => void reportFailure('LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE', failure),
    onSuccess: (target) => reportFailure.succeeded('LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE', target),
  });
  const purchaseRunner =
    process.env.INSIGNIA_M8_PURCHASE_ENABLED === '1'
      ? createPurchaseRunner({
          core,
          orders: {
            read: (target) =>
              withCredentialCause(offlineCredentials, (credentials) =>
                readShopifyOrder(target, {
                  credentials,
                  currency: { exponent: (code) => currencyExponent(code) ?? null },
                }),
              ),
            changes: (target) =>
              withCredentialCause(offlineCredentials, (credentials) =>
                readShopifyOrderChanges(target, { credentials }),
              ),
          },
          onError: (errorClass, failure) => void reportFailure(errorClass, failure),
          track,
        })
      : undefined;
  const resources = createWorkerResources({ closePool: () => usage.stop(USAGE_STOP_MS).finally(() => core.close()) });
  const running = await startWorkerProcess({
    queue,
    handlers: createDurableWorkerHandlers(
      core,
      transport,
      purchaseRunner,
      credentialUnpersistedReporter(queue.observability),
      track,
    ),
    port,
    host: healthHost,
    queueFault: { cleanup: resources.release },
  }).catch((error: unknown) =>
    exitAfterFailedStart(error, { cleanup: () => usage.stop(USAGE_STOP_MS).finally(() => core.close()) }),
  );
  console.log(JSON.stringify({ url: running.url, durableReady: running.durableReady }));
  const lifecycle = createUninstallEnrollmentReconciliation({
    core,
    credentials: offlineCredentials,
    enroll: createAutomaticUninstallEnrollment({
      core,
      appOrigin: required('APP_URL'),
      appClientId: clientId,
      appSecret: clientSecret,
    }),
    logger: queue.observability.logger,
  });
  const reconciliation = createWorkerReconciliation({
    core,
    queue,
    purchases: purchaseRunner,
    lifecycle,
    productPresence,
    leftoverProductFields,
    analyticsDeletion: createAnalyticsDeletion({ store: core.storeAnalytics, env: process.env }),
    visitorDeletion: createVisitorDeletion({
      visitors: core.siteVisitors,
      env: process.env,
      logger: queue.observability.logger,
    }),
    designerDays: createDesignerDays({
      store: core.storeAnalytics,
      track: usage.track,
      logger: queue.observability.logger,
    }),
  });
  const checkSchemaLedger = createSchemaLedgerCheck({ database: pool, logger: queue.observability.logger });
  const recoveryTimer = setInterval(() => {
    void reconciliation.runOnce();
    void checkSchemaLedger();
  }, 30_000);
  recoveryTimer.unref();
  usage.pulse();
  const pulseTimer = setInterval(usage.pulse, PULSE_MS);
  pulseTimer.unref();
  resources.attachPasses(async () => {
    clearInterval(recoveryTimer);
    clearInterval(pulseTimer);
    await reconciliation.stop();
  });
  void reconciliation.runOnce();
  void checkSchemaLedger();
  installWorkerSignalHandlers(async () => {
    // Stop intake immediately and keep the queue open for passes already using it.
    await Promise.all([running.stopWork(), resources.stopPasses()]);
    // During a fault exit, running.stop() waits for it, and release() is the one already begun.
    await running.stop();
    await resources.release();
  });
}
