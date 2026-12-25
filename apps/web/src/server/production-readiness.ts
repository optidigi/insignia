import {
  type AcceptedQuote,
  assertQuoteIssuanceReady,
  type QuoteReadinessObservation,
  SigningKeyLifecycle,
  type SigningKeyStore,
} from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import { createObservability } from '@insignia/observability';
import {
  createFunctionOwnershipReconciler,
  createPublicationAdminAdapter,
  expectedReleaseFunctions,
  type FunctionBuild,
  type PublicationAdminTransport,
} from '@insignia/shopify';

/**
 * Quote issuance fails closed while the published Function config differs from the expected
 * projection. That failure is otherwise only a generic shopper error, so persistent drift (five
 * minutes or more since first seen) logs `public_config_drift` for the shop, at most every five
 * minutes, until a readiness check passes again.
 */
export function createPublicConfigDriftTracker(
  log: (shopId: string, persistedMs: number) => void,
  thresholdMs = 300_000,
) {
  const state = new Map<string, { since: number; loggedAt?: number }>();
  return {
    observe(shopId: string, at: Date) {
      const t = at.getTime();
      const entry = state.get(shopId) ?? { since: t };
      state.set(shopId, entry);
      if (t - entry.since >= thresholdMs && (entry.loggedAt === undefined || t - entry.loggedAt >= thresholdMs)) {
        entry.loggedAt = t;
        log(shopId, t - entry.since);
      }
    },
    clear(shopId: string) {
      state.delete(shopId);
    },
  };
}
let driftLogger: ReturnType<typeof createObservability>['logger'] | undefined;
const publicConfigDrift = createPublicConfigDriftTracker((shopId, persistedMs) => {
  try {
    driftLogger ??= createObservability().logger;
    driftLogger.error('public_config_drift', {
      shopId,
      errorClass: 'PUBLIC_CONFIG_DRIFT',
      count: Math.floor(persistedMs / 60_000),
    });
  } catch {}
});

/** Every read finishes before the first failure is reported. */
async function allSettled<T extends readonly unknown[]>(reads: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const settled = await Promise.allSettled(reads);
  for (const result of settled) if (result.status === 'rejected') throw result.reason;
  return settled.map((result) => (result as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/** Configuration readiness uses actual scope/day/publication facts without manufacturing a quote. */
export type QuoteReadinessTarget = Pick<
  AcceptedQuote,
  | 'shopId'
  | 'installationGeneration'
  | 'authorizationGeneration'
  | 'authorizationEpoch'
  | 'acceptedDay'
  | 'effectiveRevisions'
>;

export function createProductionQuoteReadiness(input: {
  core: {
    tenants: Pick<DurableCore['tenants'], 'getActiveAuthorizationScope' | 'getActiveProviderScope'>;
    signingKeys: SigningKeyStore;
    acceptedQuotes: {
      getEffective(
        shopId: string,
        productId: string,
      ): Promise<{
        configId: string;
        operationId: string;
        config: { revisionId: string; revisionContentHash: string };
      } | null>;
    };
  };
  selectedKeyId: number;
  appId: string;
  appClientId: string;
  /** The running release's Function build. */
  functions: FunctionBuild;
  transport: PublicationAdminTransport;
  maxObservationAgeMs: number;
  clock?: () => Date;
  /** Names a provider read in the caller's request timing (buyer `proposalStage`). */
  stage?<T>(name: 'public-config' | 'function-ownership', run: () => Promise<T>): Promise<T>;
}): {
  observe(input: { quote: QuoteReadinessTarget }): Promise<QuoteReadinessObservation>;
  assertReady(input: { quote: QuoteReadinessTarget }): Promise<void>;
} {
  const keys = new SigningKeyLifecycle(input.core.signingKeys);
  const admin = createPublicationAdminAdapter({ transport: input.transport });
  const now = input.clock ?? (() => new Date());
  const functions = createFunctionOwnershipReconciler({ transport: input.transport, clock: now });
  const stage = input.stage ?? ((_name, run) => run());
  /** Provider reads before the signing fence; nothing here is retained beyond the returned single check. */
  async function observe(quote: QuoteReadinessTarget): Promise<QuoteReadinessObservation> {
    const scope = {
      shopId: quote.shopId,
      installationGeneration: quote.installationGeneration,
      authorizationGeneration: quote.authorizationGeneration,
      authorizationEpoch: quote.authorizationEpoch,
    };
    const target = { shopId: quote.shopId, installationGeneration: quote.installationGeneration };
    const [active, provider] = await Promise.all([
      input.core.tenants.getActiveAuthorizationScope(target),
      input.core.tenants.getActiveProviderScope(target),
    ]);
    if (
      !active ||
      !provider ||
      active.authorizationGeneration !== scope.authorizationGeneration ||
      active.authorizationEpoch !== scope.authorizationEpoch
    )
      throw new Error('Quote installation authorization changed');
    const tenant = {
      shopId: quote.shopId,
      installationGeneration: quote.installationGeneration,
      shopifyShopId: `gid://shopify/Shop/${active.shopifyShopId}`,
      appId: input.appId,
    };
    const [observed, release, effective] = await allSettled([
      stage('public-config', () => admin.read({ ...tenant, field: 'public_config' })).then((value) => {
        if (!value) throw new Error('Public Function config missing');
        // Timestamp the completed observation, not the later end of unrelated IO.
        return { value: value.value, observedAt: now() };
      }),
      stage('function-ownership', () =>
        functions.readRelease(tenant, expectedReleaseFunctions(input.appClientId, input.functions)),
      ),
      Promise.all(
        quote.effectiveRevisions.map((revision) =>
          input.core.acceptedQuotes.getEffective(quote.shopId, revision.productId),
        ),
      ),
    ]);
    const effectiveRevision =
      quote.effectiveRevisions.length > 0 &&
      effective.every((row, index) => {
        const revision = quote.effectiveRevisions[index];
        return Boolean(
          row &&
            revision &&
            row.configId === revision.configId &&
            row.operationId === revision.operationId &&
            row.config.revisionId === revision.revisionId &&
            row.config.revisionContentHash === revision.contentHash,
        );
      });
    return {
      // Inside the fence: stored signing-key configuration only. Every observation's freshness
      // (public config and the store's app, scopes and Functions) is applied at this instant.
      async assertCurrent() {
        const desired = await keys.desiredPublicConfig(scope, now());
        try {
          assertQuoteIssuanceReady({
            scope,
            selectedKeyId: input.selectedKeyId,
            acceptedDay: quote.acceptedDay,
            desired,
            observed,
            now: now(),
            maxObservationAgeMs: input.maxObservationAgeMs,
            release,
            externalInstallationId: provider.externalInstallationId,
            effectiveRevision,
          });
          publicConfigDrift.clear(scope.shopId);
        } catch (error) {
          if (error instanceof Error && error.name === 'PublicConfigDriftError')
            publicConfigDrift.observe(scope.shopId, now());
          throw error;
        }
      },
    };
  }
  return {
    observe: ({ quote }) => observe(quote),
    async assertReady({ quote }) {
      await (await observe(quote)).assertCurrent();
    },
  };
}
