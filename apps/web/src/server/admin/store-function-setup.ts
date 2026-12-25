import type { FunctionBlockingStage, Observability } from '@insignia/observability';
import { createPublicationAdminHttpTransport } from '@insignia/shopify';
import type { AdminActor } from './contracts.js';
import type { AutomaticFunctionResult } from './function-automatic.js';
import type { PublicationAuthority } from './publication-authority.ts';
import type { StaffSessions } from './staff-session.ts';
import {
  createStorePreparation,
  draftCheckSettled,
  runStoreFunctions,
  type StoreFunctions,
  storeFunctionsStatus,
  trackStorePreparation,
} from './store-functions.ts';

/** The publish-path Function states worth a log line (spec §6.2); present and unread stores log nothing. */
const FUNCTION_BLOCKING_LOG: Partial<Record<AutomaticFunctionResult['state'], FunctionBlockingStage>> = {
  CREATED: 'CREATED_NON_BLOCKING',
  WAITING: 'WAITING',
  PROMOTED: 'PROMOTED',
  STOPPED: 'STOPPED',
  OWNER_ACTION_REQUIRED: 'OWNER_ACTION_REQUIRED',
};

/** The reviewed input-query fingerprints of this source's Functions, used where no release record applies. */
export const LEGACY_TRANSFORM_QUERY_SHA256 = 'ea82c73f6d7471e7f509774786e06ce5eda11b6448ea3a8d6fdf77070e6e9471';
export const LEGACY_VALIDATION_QUERY_SHA256 = 'ea207f0d01972648defc43053150516e455a46653f1f5df005c9821f6baf7c74';

/** `repair`: a publish that already started was stopped by these Functions, so a fresh release record proves nothing. */
type FunctionSetupMode = 'draft' | 'publish' | 'repair';
/** After a check that stopped or could not read the store, only a publish checks it again within this time: Home and
 * the editor ask on every view, and each attempt may write to Shopify. */
const EARLY_CHECK_PAUSE_MS = 60_000;
const storeKey = (actor: AdminActor) => `${actor.tenantShopId}:${actor.installationGeneration}`;

/** Sets up a store's checkout Functions from its draft writes and publishes, with each store's state kept per process. */
export function createStoreFunctionSetup({
  app,
  sessions,
  storedRelease,
  logger,
}: {
  /** The app whose Functions to deploy; null leaves every store to owner setup. */
  app: { id: string; clientId: string } | null;
  sessions: Pick<StaffSessions, 'active' | 'grant' | 'call' | 'authenticateFresh' | 'correlationId'>;
  storedRelease: PublicationAuthority['stored'];
  logger: Observability['logger'];
}) {
  const functionSetups = new Map<string, { mode: FunctionSetupMode; result: Promise<StoreFunctions> }>();
  /** Stores whose draft writes need not check their Functions again in this process: found, created or left to the owner. */
  const draftFunctionsStarted = new Set<string>();
  const earlyChecksPausedUntil = new Map<string, number>();
  /** Until when each store is preparing, from these checks: shown on Home and in the editor before a publish. */
  const storePreparation = createStorePreparation();
  /** One Functions check per store at a time, so concurrent draft writes and publishes never write twice. A
   * publish that finds a draft write's check running waits for it, then checks for itself. */
  function check(actor: AdminActor, mode: FunctionSetupMode): Promise<StoreFunctions> {
    const key = storeKey(actor);
    const current = functionSetups.get(key);
    if (current && (current.mode === mode || mode === 'draft')) return current.result;
    const entry = {
      mode,
      result: (async () => {
        await current?.result.catch(() => undefined);
        return checkOnce(actor, mode);
      })().finally(() => {
        if (functionSetups.get(key) === entry) functionSetups.delete(key);
      }),
    };
    functionSetups.set(key, entry);
    return entry.result;
  }
  async function checkOnce(actor: AdminActor, mode: FunctionSetupMode): Promise<StoreFunctions> {
    const key = storeKey(actor);
    if (!app || !actor.canEdit) return { status: 'ready' };
    if (mode === 'draft' && (draftFunctionsStarted.has(key) || (earlyChecksPausedUntil.get(key) ?? 0) > Date.now()))
      return { status: 'ready' };
    await sessions.active(actor);
    sessions.grant(actor);
    if (mode !== 'repair' && (await storedRelease(actor))) {
      draftFunctionsStarted.add(key);
      storePreparation.clear(key);
      return { status: 'ready' };
    }
    try {
      const result = await trackStorePreparation(storePreparation, key, (onCreating) =>
        runStoreFunctions({
          actor,
          mode: mode === 'draft' ? 'draft' : 'publish',
          tenant: {
            shopId: actor.tenantShopId,
            installationGeneration: actor.installationGeneration,
            appId: app.id,
            shopifyShopId: actor.shopId,
          },
          // Live Admin does not return input queries (observation v2); the release record stays the gate.
          expected: {
            appKey: app.clientId,
            observationVersion: 2,
            transformInputQuerySha256: LEGACY_TRANSFORM_QUERY_SHA256,
            validationInputQuerySha256: LEGACY_VALIDATION_QUERY_SHA256,
          },
          active: sessions.active,
          grant: sessions.grant,
          transportFor: (credentials) => {
            const { execute } = createPublicationAdminHttpTransport({ credentials });
            return { execute: (request, beforeSend) => sessions.call(actor, () => execute(request, beforeSend)) };
          },
          onCreating,
          authenticateFresh: () => sessions.authenticateFresh(actor),
        }),
      );
      if (draftCheckSettled(result)) {
        draftFunctionsStarted.add(key);
        earlyChecksPausedUntil.delete(key);
      } else earlyChecksPausedUntil.set(key, Date.now() + EARLY_CHECK_PAUSE_MS);
      const stage = FUNCTION_BLOCKING_LOG[result.state];
      if (stage) {
        try {
          logger[result.state === 'PROMOTED' || result.state === 'CREATED' ? 'info' : 'warn'](
            'store_functions_blocking',
            { functionBlockingStage: stage, correlationId: sessions.correlationId(actor) },
          );
        } catch {
          /* Logging never changes the publish or draft outcome. */
        }
      }
      return storeFunctionsStatus(result);
    } catch {
      earlyChecksPausedUntil.set(key, Date.now() + EARLY_CHECK_PAUSE_MS);
      return { status: 'unavailable' };
    }
  }
  return {
    /** `ready` when the store's cart transform and validation block, deploying both without blocking if it has
     * neither and turning blocking on once the new-store wait has passed (spec §6.2); `preparing` until then,
     * with the time a publish can turn blocking on. A fresh release record already attests them, so it costs
     * no provider read then. */
    check,
    /** Until when a new store is preparing, from the checks above; null when not known. */
    preparingUntil: (actor: AdminActor) => storePreparation.readyAt(storeKey(actor)),
  };
}
export type StoreFunctionSetup = ReturnType<typeof createStoreFunctionSetup>;
