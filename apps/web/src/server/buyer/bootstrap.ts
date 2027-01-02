import { parseEntitlementPolicy } from '@insignia/application';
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
  resolveRuntimeReleaseProfile,
} from '@insignia/shopify';
import { Pool, type PoolConfig } from 'pg';
import { loadCredentialKeys } from '../../../../worker/src/config.ts';
import { webObservability } from '../observability.ts';
import { createShopCredentials } from '../shop-credentials.ts';
import { createSignerClient, type SignerClient } from '../signer-client.ts';
import { keepStorePlan } from '../store-plan.ts';
import { webUsage } from '../usage.ts';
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
    const entitlementPolicy = parseEntitlementPolicy(env.INSIGNIA_M5_ENTITLEMENT_POLICY_JSON ?? '');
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
    // Token refresh and Partner reads are provider IO too, refused inside a signing fence.
    const providerFetch = fenceGuardedFetch(seam.fetchImpl ?? fetch);
    const partner = createActiveSubscriptionClient({
      transport: createPartnerGraphqlTransport({ organizationId, accessToken, fetchImpl: providerFetch }),
      now: clock,
    });
    // Ten connections: a fence holder reads only on its own connection. All web and worker pools
    // stay well below Postgres's default max_connections (100).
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
    const buyerCore = core;
    const credentials = createShopCredentials({
      core,
      clientId,
      clientSecret,
      fetchImpl: providerFetch,
      now: clock,
    });
    return (seam.createServices ?? createProductionBuyerServices)({
      core,
      env,
      signer,
      entitlementPolicy,
      credentials,
      readSubscription: createSubscriptionCache(
        async ({ appId, shopId, tenantShopId }) => {
          const answer = await partner.read({ appId, shopId });
          void keepStorePlan(buyerCore, webUsage.track, tenantShopId, answer);
          return answer;
        },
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
