import type { FunctionBlockingStage, Observability } from '@insignia/observability';
import { expectedReleaseFunctions, type FunctionBuild } from '@insignia/shopify';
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
import { type ShopCredentials, storeTransport } from './store-transport.ts';

const FUNCTION_BLOCKING_LOG: Partial<Record<AutomaticFunctionResult['state'], FunctionBlockingStage>> = {
  CREATED: 'CREATED_NON_BLOCKING',
  WAITING: 'WAITING',
  PROMOTED: 'PROMOTED',
  STOPPED: 'STOPPED',
  STAFF_REFUSED: 'STAFF_REFUSED',
  OWNER_ACTION_REQUIRED: 'OWNER_ACTION_REQUIRED',
};

type FunctionSetupMode = 'draft' | 'publish';
/**
 * Home and the editor ask on every view and each attempt may write to Shopify; a publish ignores
 * this pause.
 */
const EARLY_CHECK_PAUSE_MS = 60_000;
const storeKey = (actor: AdminActor) => `${actor.tenantShopId}:${actor.installationGeneration}`;

export function createStoreFunctionSetup({
  app,
  sessions,
  shop,
  functions,
  authority,
  logger,
}: {
  app: { id: string; clientId: string } | null;
  sessions: Pick<StaffSessions, 'active' | 'grant' | 'call' | 'authenticateFresh' | 'correlationId'>;
  shop: ShopCredentials | null;
  functions: FunctionBuild;
  authority: Pick<PublicationAuthority, 'verify'>;
  logger: Observability['logger'];
}) {
  const functionSetups = new Map<string, { mode: FunctionSetupMode; result: Promise<StoreFunctions> }>();
  const draftFunctionsStarted = new Set<string>();
  const earlyChecksPausedUntil = new Map<string, number>();
  const storePreparation = createStorePreparation();
  /** One check per store at a time, so concurrent draft writes and publishes never write twice. */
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
    if (mode === 'publish' && (await authority.verify(actor))) {
      draftFunctionsStarted.add(key);
      storePreparation.clear(key);
      return { status: 'ready' };
    }
    try {
      const result = await trackStorePreparation(storePreparation, key, (onCreating) =>
        runStoreFunctions({
          actor,
          mode,
          tenant: {
            shopId: actor.tenantShopId,
            installationGeneration: actor.installationGeneration,
            appId: app.id,
            shopifyShopId: actor.shopId,
          },
          expected: expectedReleaseFunctions(app.clientId, functions),
          active: sessions.active,
          grant: sessions.grant,
          transportFor: (staff) =>
            storeTransport({
              staff,
              owner: actor.isAccountOwner === true,
              shop,
              call: (run) => sessions.call(actor, run),
            }),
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
          logger[['PROMOTED', 'CREATED', 'STAFF_REFUSED'].includes(result.state) ? 'info' : 'warn'](
            'store_functions_blocking',
            { functionBlockingStage: stage, correlationId: sessions.correlationId(actor) },
          );
        } catch {}
      }
      return storeFunctionsStatus(result);
    } catch {
      earlyChecksPausedUntil.set(key, Date.now() + EARLY_CHECK_PAUSE_MS);
      return { status: 'unavailable' };
    }
  }
  return {
    check,
    preparingUntil: (actor: AdminActor) => storePreparation.readyAt(storeKey(actor)),
  };
}
export type StoreFunctionSetup = ReturnType<typeof createStoreFunctionSetup>;
