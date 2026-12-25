import {
  createAdminReadCredentialSource,
  type EntitlementPolicyConfig,
  validEntitlementPolicy,
} from '@insignia/application';
import {
  type CredentialKeyRing,
  createDurableCore,
  type DurableCore,
  reportPoolClientErrors,
} from '@insignia/database';
import { databasePoolErrorReporter } from '@insignia/observability';
import {
  createActiveSubscriptionClient,
  createPartnerGraphqlTransport,
  createShopifyOfflineRefreshTransport,
  resolveRuntimeReleaseProfile,
} from '@insignia/shopify';
import { Pool, type PoolConfig } from 'pg';
import { loadCredentialKeys } from '../../../../worker/src/config.ts';
import {
  credentialLifecycle,
  credentialReauthReporter,
  credentialRefusalHeldReporter,
  credentialUnpersistedReporter,
} from '../../../../worker/src/handlers.ts';
import { webObservability } from '../observability.ts';
import { createSignerClient, type SignerClient } from '../signer-client.ts';
import { createProductionBuyerServices, type ProductionBuyerInputs } from './production.ts';
import type { BuyerServices } from './service.ts';
import { fenceGuardedFetch } from './signing-fence.ts';
import { createSubscriptionCache } from './subscription-cache.ts';

type BootstrapSeam = {
  createCore?(options: PoolConfig, config: { credentialKeys: CredentialKeyRing }): DurableCore;
  createServices?(input: ProductionBuyerInputs): BuyerServices;
  signer?: SignerClient;
  fetchImpl?: typeof fetch;
  clock?: () => Date;
};
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Buyer configuration unavailable');
  return value as Record<string, unknown>;
}
function nonempty(value: unknown, maximum = 128): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maximum &&
    [...value].every((character) => {
      const code = character.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
  );
}
function exact(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []) {
  if (
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw new Error('Buyer configuration unavailable');
}
function policy(text: string): EntitlementPolicyConfig {
  if (text.length > 16384) throw new Error('Buyer configuration unavailable');
  const value = record(JSON.parse(text));
  exact(value, ['policyVersion', 'maxAgeMs', 'plans']);
  if (
    !nonempty(value.policyVersion) ||
    !Number.isSafeInteger(value.maxAgeMs) ||
    Number(value.maxAgeMs) < 1 ||
    Number(value.maxAgeMs) > 300000 ||
    !Array.isArray(value.plans) ||
    value.plans.length < 1 ||
    value.plans.length > 8
  )
    throw new Error('Buyer configuration unavailable');
  const handles = new Set<string>(),
    ids = new Set<string>();
  for (const raw of value.plans) {
    const plan = record(raw);
    exact(plan, ['billing', 'planHandle', 'policyId', 'features'], ['includedProducts', 'name', 'monthlyAmount']);
    if (
      plan.billing !== 'recurring-only' ||
      !nonempty(plan.planHandle) ||
      !nonempty(plan.policyId) ||
      handles.has(plan.planHandle) ||
      ids.has(plan.policyId) ||
      !Array.isArray(plan.features) ||
      plan.features.length > 32 ||
      plan.features.some((feature) => !nonempty(feature))
    )
      throw new Error('Buyer configuration unavailable');
    handles.add(plan.planHandle);
    ids.add(plan.policyId);
  }
  const config = value as unknown as EntitlementPolicyConfig;
  if (!validEntitlementPolicy(config)) throw new Error('Buyer configuration unavailable');
  return config;
}
/** Explicit runtime enable gate; no provisioning.
 * The caller owns one cached bootstrap promise, including an unavailable result. */
export async function createBuyerBootstrap(
  env: NodeJS.ProcessEnv = process.env,
  seam: BootstrapSeam = {},
): Promise<BuyerServices | undefined> {
  if (env.INSIGNIA_M7_BUYER_ENABLED !== '1') return undefined;
  let core: DurableCore | undefined;
  let pool: Pool | undefined;
  let credentialKeys: CredentialKeyRing | undefined;
  try {
    const releaseProfile = resolveRuntimeReleaseProfile(env.INSIGNIA_RELEASE_PROFILE);
    const required = (key: string, maximum = 8192) => {
      const value = env[key];
      if (!nonempty(value, maximum)) throw new Error('Buyer configuration unavailable');
      return value;
    };
    // Structured JSON permits its normal whitespace; identifiers and credentials
    // still use the stricter single-line reader above. The parsers below retain
    // their exact schemas and document-size bounds before allocating resources.
    const jsonConfiguration = (key: string, maximum: number) => {
      const value = env[key];
      if (typeof value !== 'string' || value.length === 0 || value.length > maximum)
        throw new Error('Buyer configuration unavailable');
      return value;
    };
    const connectionString = required('DATABASE_URL');
    const databaseUrl = new URL(connectionString);
    if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol) || !databaseUrl.hostname)
      throw new Error('Buyer configuration unavailable');
    const clientId = required('SHOPIFY_CLIENT_ID', 128),
      clientSecret = required('SHOPIFY_CLIENT_SECRET');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(clientId)) throw new Error('Buyer configuration unavailable');
    const appOrigin = new URL(required('APP_URL'));
    if (appOrigin.protocol !== 'https:' || appOrigin.username || appOrigin.password)
      throw new Error('Buyer configuration unavailable');
    if (
      !/^\/apps\/[a-z0-9-]{1,64}$/.test(required('ARTWORK_PROXY_PATH_PREFIX')) ||
      !/^[1-9][0-9]*$/.test(required('INSIGNIA_SHOPIFY_APP_ID'))
    )
      throw new Error('Buyer configuration unavailable');
    const entitlementPolicy = policy(jsonConfiguration('INSIGNIA_M5_ENTITLEMENT_POLICY_JSON', 16384));
    const organizationId = required('INSIGNIA_PARTNER_ORGANIZATION_ID', 128),
      accessToken = required('INSIGNIA_PARTNER_ACCESS_TOKEN');
    if (!/^[1-9][0-9]*$/.test(organizationId) || (env.INSIGNIA_CREDENTIAL_PREVIOUS_KEYS_JSON?.length ?? 0) > 8192)
      throw new Error('Buyer configuration unavailable');
    credentialKeys = loadCredentialKeys(env);
    // Fail closed instead of starting with a wrapping key: signing belongs to the signer process.
    if (env.INSIGNIA_SIGNING_WRAP_KEY_BASE64 || env.INSIGNIA_SIGNING_WRAP_KEY_ID)
      throw new Error('Buyer configuration unavailable');
    const signer = seam.signer ?? createSignerClient();
    const clock = seam.clock ?? (() => new Date());
    // Token refresh and Partner reads are provider IO too: refused inside a signing fence (#390).
    const providerFetch = fenceGuardedFetch(seam.fetchImpl ?? fetch);
    const refresh = createShopifyOfflineRefreshTransport({
      clientId,
      clientSecret,
      fetchImpl: providerFetch,
      now: clock,
    });
    const partner = createActiveSubscriptionClient({
      transport: createPartnerGraphqlTransport({ organizationId, accessToken, fetchImpl: providerFetch }),
      now: clock,
    });
    // All configuration and actual adapter constructors qualify before allocating a pool/core.
    // Ten connections: an acceptance's or renewal's fence holder reads only on its own fence connection (#381, #386),
    // beside concurrent buyer requests. Postgres keeps its default max_connections
    // (100); the web process's other pools (runtime/admin 10 each, purchase 4, notification 2) and
    // the worker's pools stay well below it.
    const poolOptions = {
      connectionString,
      max: 10,
      connectionTimeoutMillis: 5000,
      query_timeout: 10000,
      statement_timeout: 10000,
    };
    if (seam.createCore) core = seam.createCore(poolOptions, { credentialKeys });
    else {
      pool = reportPoolClientErrors(
        new Pool(poolOptions),
        databasePoolErrorReporter(webObservability.logger, 'web-buyer'),
      );
      core = createDurableCore(pool, { credentialKeys });
    }
    const credentials = createAdminReadCredentialSource({
      tenants: core.tenants,
      credentials: credentialLifecycle(core),
      refresh,
      now: clock,
      onReauthRequired: credentialReauthReporter(webObservability),
      onRefusalHeld: credentialRefusalHeldReporter(webObservability),
      onRefreshUnpersisted: credentialUnpersistedReporter(webObservability),
    });
    return (seam.createServices ?? createProductionBuyerServices)({
      core,
      env,
      signer,
      entitlementPolicy,
      credentials,
      readSubscription: createSubscriptionCache(
        ({ appId, shopId }) => partner.read({ appId, shopId }),
        entitlementPolicy.maxAgeMs,
        () => +clock(),
        ({ tenantShopId, installationGeneration }) =>
          webObservability.logger.warn('buyer_last_subscription_used', {
            shopId: tenantShopId,
            installationGeneration,
          }),
      ),
      maxObservationAgeMs: 30000,
      releaseProfile,
      clock,
      fetchImpl: seam.fetchImpl,
    });
  } catch {
    if (core) await core.close().catch(() => {});
    else await pool?.end().catch(() => {});
    for (const key of Object.values(credentialKeys?.keys ?? {})) key.fill(0);
    return undefined;
  }
}
