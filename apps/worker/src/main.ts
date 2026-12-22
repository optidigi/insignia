import { createAdminReadCredentialSource } from '@insignia/application';
import { currencyExponent } from '@insignia/cart-authorization';
import {
  assertSelectedRuntimeAppIdentity,
  createReleaseVerificationClient,
  createShopifyOfflineRefreshTransport,
  readShopifyOrder,
  readShopifyOrderChanges,
  resolveRuntimeReleaseProfile,
} from '@insignia/shopify';
import { loadCredentialKeys, resolveWorkerHealthHost } from './config.js';
import { createWorkerDatabase } from './database.js';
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
import { createWorkerResources, exitAfterFailedStart, startWorkerProcess } from './process.js';
import { createWorkerProductPresence } from './product-presence.js';
import { createWorkerPublicationAbandonment } from './publication-abandonment.js';
import { createProductionPurchaseAdmission, resolveNativePurchaseQualification } from './purchase-admission.js';
import { createPurchaseReleasePreparation } from './purchase-release.js';
import { createPurchaseRunner } from './purchase-runner.js';
import { createWorkerReconciliation } from './reconciliation.js';
import { createSchemaLedgerCheck } from './schema-ledger.js';
import { createAutomaticUninstallEnrollment, createUninstallEnrollmentReconciliation } from './uninstall-enrollment.js';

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
  // A deployment whose Shopify app is not its release profile's app never starts.
  assertSelectedRuntimeAppIdentity(process.env);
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
  // The shop's offline token (the app's granted scopes) through M3's fenced refresh lifecycle.
  // Purchase and lifecycle reads use it; so does #466's abandoned-hold restore, for exactly one
  // status-only product write (spec §6.1 offline-token exception).
  const offlineCredentials = createAdminReadCredentialSource({
    tenants: core.tenants,
    credentials: credentialLifecycle(core),
    refresh: transport,
    onReauthRequired: credentialReauthReporter(queue.observability),
    onRefusalHeld: credentialRefusalHeldReporter(queue.observability),
    onRefreshUnpersisted: credentialUnpersistedReporter(queue.observability),
  });
  // #466 B. Validated before the worker starts: a bound outside its range is a startup error.
  const publicationAbandonment = createWorkerPublicationAbandonment({
    core,
    env: process.env,
    appClientId: clientId,
    credentials: offlineCredentials,
    observability: queue.observability,
  });
  const releaseProfile =
    process.env.INSIGNIA_M8_PURCHASE_ENABLED === '1'
      ? resolveRuntimeReleaseProfile(process.env.INSIGNIA_RELEASE_PROFILE)
      : undefined;
  const qualification = releaseProfile
    ? resolveNativePurchaseQualification({
        appId: required('INSIGNIA_SHOPIFY_APP_ID'),
        appClientId: clientId,
        releaseProfile,
      })
    : null;
  const checkout = releaseProfile
    ? createProductionPurchaseAdmission({
        core,
        credentials: offlineCredentials,
        qualification,
        releaseProfile: releaseProfile.name,
      })
    : undefined;
  const prepareRelease =
    checkout && releaseProfile
      ? createPurchaseReleasePreparation({
          core,
          collector: createReleaseVerificationClient(undefined, releaseProfile.activeVersionRef),
          qualification,
          releaseProfile: releaseProfile.name,
        })
      : undefined;
  const reportFailure = createWorkerFailureReporter({ core, logger: queue.observability.logger });
  // #945: on unless INSIGNIA_PRODUCT_PRESENCE_SWEEP=off; an unknown value is a startup error. One ordinary
  // read-only presence query per shop with the shop's offline token (spec §6.5.1).
  const productPresence = createWorkerProductPresence({
    core,
    env: process.env,
    credentials: offlineCredentials,
    observability: queue.observability,
    onFailure: (failure) => void reportFailure('PRODUCT_PRESENCE_UNAVAILABLE', failure),
  });
  // On unless INSIGNIA_LEFTOVER_PRODUCT_FIELDS=off: after a reinstall, the earlier installation's product fields go.
  const leftoverProductFields = createWorkerLeftoverProductFields({
    core,
    env: process.env,
    credentials: offlineCredentials,
    observability: queue.observability,
    onFailure: (failure) => void reportFailure('LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE', failure),
  });
  const purchaseRunner =
    process.env.INSIGNIA_M8_PURCHASE_ENABLED === '1'
      ? createPurchaseRunner({
          core,
          checkout,
          prepareRelease,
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
        })
      : undefined;
  const resources = createWorkerResources({ closePool: () => core.close() });
  const running = await startWorkerProcess({
    queue,
    handlers: createDurableWorkerHandlers(
      core,
      transport,
      purchaseRunner,
      credentialUnpersistedReporter(queue.observability),
    ),
    port,
    host: healthHost,
    queueFault: { cleanup: resources.release },
  }).catch((error: unknown) => exitAfterFailedStart(error, { cleanup: () => core.close() }));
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
    publicationAbandonment,
    productPresence,
    leftoverProductFields,
  });
  const checkSchemaLedger = createSchemaLedgerCheck({ database: pool, logger: queue.observability.logger });
  const recoveryTimer = setInterval(() => {
    void reconciliation.runOnce();
    void checkSchemaLedger();
  }, 30_000);
  recoveryTimer.unref();
  resources.attachPasses(async () => {
    clearInterval(recoveryTimer);
    await reconciliation.stop();
  });
  void reconciliation.runOnce();
  void checkSchemaLedger();
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      // During a fault exit, running.stop() waits for it, and release() is the one it already began.
      void (async () => {
        await resources.stopPasses();
        await running.stop();
        await resources.release();
      })().catch((error: unknown) => {
        console.error(error);
        process.exitCode = 1;
      });
    });
  }
}
