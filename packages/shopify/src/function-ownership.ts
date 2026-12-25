import { createHash } from 'node:crypto';
import { type ExpectedFunctionBuild, isAcceptedShopifyApiVersion, type StoreRelease } from '@insignia/application';
import { jsonObject } from './json-object.js';
import {
  FUNCTION_OWNERSHIP_QUERY,
  PublicationAdminError,
  type PublicationAdminTransport,
  type PublicationTenant,
} from './publication-admin.js';
import { type FunctionBuild, REQUIRED_SCOPES } from './runtime-release-profile.js';

/** `non_blocking`: exactly our deployment, enabled, but without `blockOnFailure` (a new store's first
 * deployments until Shopify runs them, spec §6.2). Never `present`, so nothing is signed or published. */
export type FunctionPresence = 'present' | 'non_blocking' | 'missing' | 'duplicate' | 'drift' | 'unknown';
/** One of our deployments as Shopify lists it; `createdAt` measures the new-store wait (spec §6.2). */
export type OwnedFunctionDeployment = Readonly<{ id: string; createdAt: string; blockOnFailure: boolean }>;
export type OwnedFunctionObjectIdentity = Readonly<{
  functionId: string;
  handle: string;
  apiType: 'cart_transform' | 'cart_checkout_validation';
  apiVersion: string;
  inputQuerySha256: string;
}>;
type NullableObjectIdentity = Readonly<
  Omit<OwnedFunctionObjectIdentity, 'inputQuerySha256'> & { inputQuerySha256: string | null }
>;
export type OwnedFunctionObjectObservation = Readonly<{
  shopId: string;
  installationGeneration: string;
  appClientId: string;
  observedAt: string;
}> &
  (
    | Readonly<{ transform: OwnedFunctionObjectIdentity | null; validation: OwnedFunctionObjectIdentity | null }>
    | Readonly<{
        schemaVersion: 2;
        transform: NullableObjectIdentity | null;
        validation: NullableObjectIdentity | null;
      }>
  );
export type FunctionOwnership = {
  transform: FunctionPresence;
  validation: FunctionPresence;
  /** Admin exposes no deployed Wasm hash or global propagation barrier. */
  runtimeIdentity: 'unverifiable';
  readiness: 'unknown';
  /** Owned objects exist independently of active Transform/Validation deployments; no Wasm claim. */
  observation: OwnedFunctionObjectObservation | null;
};
/** {@link FunctionOwnership} with the deployments behind it, for turning blocking on (spec §6.2). Kept apart
 * from `read`, whose exact keys the release verifier checks. */
export type FunctionDeploymentOwnership = FunctionOwnership & {
  /** Null when the store's deployments could not be read. */
  deployments: Readonly<{
    /** The deployment behind a `present` or `non_blocking` status, else null. */
    transform: OwnedFunctionDeployment | null;
    validation: OwnedFunctionDeployment | null;
    /** Cart transforms of any other Function; first setup and promotion leave such a store to the owner. */
    otherTransforms: number;
    /** Validations of any other app or Function; creation leaves such a store to the owner. */
    otherValidations: number;
  }> | null;
};
export type ExpectedFunctionOwnership = {
  /** The installed app's client ID, not an arbitrary merchant-supplied app key. */
  appKey: string;
  /** Query fingerprints of the trusted release record; use {@link expectedFunctionOwnership}. */
  transformInputQuerySha256: string;
  validationInputQuerySha256: string;
  /** Native identity only; v2 release authority must be independently verified by the caller. */
  observationVersion?: 2;
  /** Each Function's API version as the release build names it. Without a build (first setup, diagnostics),
   * any accepted version is (spec §6.10). */
  apiVersions?: Readonly<{ transform: string; validation: string }>;
};
/**
 * The trusted release record (Active version + module baseline, including each
 * Function's input query) is the single query authority. Deriving the expected
 * fingerprints here avoids a second, separately maintained value that drifts at
 * every Function release.
 */
export function expectedFunctionOwnership(appKey: string, build: ExpectedFunctionBuild): ExpectedFunctionOwnership {
  return {
    appKey,
    ...(build.schemaVersion === 2 ? { observationVersion: 2 as const } : {}),
    transformInputQuerySha256: build.transform.inputQuerySha256,
    validationInputQuerySha256: build.validation.inputQuerySha256,
    apiVersions: { transform: build.transform.apiVersion, validation: build.validation.apiVersion },
  };
}
/** What a store running this release's Functions must show. */
export function expectedReleaseFunctions(appKey: string, build: FunctionBuild): ExpectedFunctionOwnership {
  return {
    appKey,
    observationVersion: 2,
    transformInputQuerySha256: build.transform.inputQuerySha256,
    validationInputQuerySha256: build.validation.inputQuerySha256,
    apiVersions: { transform: build.apiVersion, validation: build.apiVersion },
  };
}
/** The store's installation of exactly this app, with the required scopes it lacks. */
function installationOf(value: unknown, appId: string, appKey: string): StoreRelease['installation'] {
  const installation = jsonObject(value);
  const app = jsonObject(installation?.app);
  if (
    typeof installation?.id !== 'string' ||
    app?.id !== `gid://shopify/App/${appId}` ||
    app.apiKey !== appKey ||
    !Array.isArray(installation.accessScopes)
  )
    return null;
  const granted = new Set(installation.accessScopes.map((scope: unknown) => jsonObject(scope)?.handle));
  return Object.freeze({
    id: installation.id,
    missingScopes: Object.freeze(REQUIRED_SCOPES.filter((scope) => !granted.has(scope))),
  });
}
const unknown: FunctionOwnership = {
  transform: 'unknown',
  validation: 'unknown',
  runtimeIdentity: 'unverifiable',
  readiness: 'unknown',
  observation: null,
};
const handles = {
  transform: 'insignia-experimental-v2-transform',
  validation: 'insignia-experimental-v2-validation',
} as const;
function nodes(value: unknown): Record<string, unknown>[] | null {
  const connection = jsonObject(value);
  const entries = connection?.nodes;
  if (
    !Array.isArray(entries) ||
    jsonObject(connection?.pageInfo)?.hasNextPage !== false ||
    entries.length > 25 ||
    !entries.every((entry: unknown) => jsonObject(entry))
  )
    return null;
  return entries as Record<string, unknown>[];
}
function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
/**
 * Live Shopify Admin currently returns `inputQuery: null` for owned Functions.
 * Observation v2 records that as `unobservable` instead of inventing a digest:
 * the live query is then not compared here, and the trusted release record is
 * the query gate (enforced by the artifact readiness check). A legacy (v1)
 * observation still requires an observable query. Anything else is invalid.
 */
function liveQuery(found: Record<string, unknown>, expected: ExpectedFunctionOwnership) {
  if (typeof found.inputQuery === 'string') return { kind: 'observed' as const, sha256: hash(found.inputQuery) };
  if (expected.observationVersion === 2 && found.inputQuery === null) return { kind: 'unobservable' as const };
  return null;
}

/** Read-only: an absent/partial/provider-uncertain observation never becomes READY. */
export function createFunctionOwnershipReconciler(config: {
  transport: PublicationAdminTransport;
  clock?: () => Date;
}) {
  async function observe(
    tenant: PublicationTenant,
    expected: ExpectedFunctionOwnership,
    onInstallation?: (installation: StoreRelease['installation']) => void,
  ): Promise<FunctionDeploymentOwnership> {
    {
      if (
        !config?.transport ||
        !tenant ||
        !/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(tenant.shopifyShopId) ||
        !expected ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(expected.appKey) ||
        !/^[a-f0-9]{64}$/.test(expected.transformInputQuerySha256) ||
        !/^[a-f0-9]{64}$/.test(expected.validationInputQuerySha256) ||
        (expected.apiVersions !== undefined &&
          (!isAcceptedShopifyApiVersion(expected.apiVersions.transform) ||
            !isAcceptedShopifyApiVersion(expected.apiVersions.validation)))
      )
        throw new PublicationAdminError('invalid_request');
      let response: Awaited<ReturnType<PublicationAdminTransport['execute']>>;
      try {
        response = await config.transport.execute({
          operation: 'function_ownership',
          tenant,
          query: FUNCTION_OWNERSHIP_QUERY,
          variables: {},
        });
      } catch (error) {
        if (error instanceof PublicationAdminError) throw error;
        throw new PublicationAdminError('network_or_timeout');
      }
      if (response.status === 401) throw new PublicationAdminError('unauthorized');
      if (response.status === 403) throw new PublicationAdminError('forbidden');
      if (response.status === 429) throw new PublicationAdminError('throttled');
      if (response.status >= 500) throw new PublicationAdminError('provider_unavailable');
      if (response.status !== 200) throw new PublicationAdminError('graphql_error');
      const envelope = jsonObject(response.body);
      if (!envelope) throw new PublicationAdminError('provider_shape');
      if (envelope.errors !== undefined) throw new PublicationAdminError('graphql_error');
      const data = jsonObject(envelope.data);
      if (!data || jsonObject(data.shop)?.id !== tenant.shopifyShopId) return { ...unknown, deployments: null };
      onInstallation?.(installationOf(data.currentAppInstallation, tenant.appId, expected.appKey));
      const functions = nodes(data.shopifyFunctions);
      const transforms = nodes(data.cartTransforms);
      const validations = nodes(data.validations);
      if (!functions) return { ...unknown, deployments: null };
      const owned = (handle: string) => functions.filter((item) => item.handle === handle);
      const objectIdentity = (kind: 'transform' | 'validation'): NullableObjectIdentity | null => {
        const matches = owned(handles[kind]);
        const found = matches[0];
        const query = found ? liveQuery(found, expected) : null;
        if (
          matches.length !== 1 ||
          !found ||
          found.appKey !== expected.appKey ||
          typeof found.id !== 'string' ||
          !found.id ||
          typeof found.apiVersion !== 'string' ||
          !query ||
          (found.apiType !== 'cart_transform' && found.apiType !== 'cart_checkout_validation')
        )
          return null;
        return Object.freeze({
          functionId: found.id,
          handle: handles[kind],
          apiType: found.apiType,
          apiVersion: found.apiVersion,
          inputQuerySha256: query.kind === 'observed' ? query.sha256 : null,
        });
      };
      const observation = Object.freeze({
        ...(expected.observationVersion === 2 ? { schemaVersion: 2 as const } : {}),
        shopId: tenant.shopId,
        installationGeneration: tenant.installationGeneration,
        appClientId: expected.appKey,
        observedAt: (config.clock ?? (() => new Date()))().toISOString(),
        transform: objectIdentity('transform'),
        validation: objectIdentity('validation'),
      }) as OwnedFunctionObjectObservation;
      if (!transforms || !validations) return { ...unknown, observation, deployments: null };
      const found: Record<'transform' | 'validation', OwnedFunctionDeployment | null> = {
        transform: null,
        validation: null,
      };
      const settle = (
        kind: 'transform' | 'validation',
        deployment: Record<string, unknown>,
        blocking: boolean,
      ): FunctionPresence => {
        const id = deployment.id;
        const createdAt = deployment.createdAt;
        if (
          typeof id !== 'string' ||
          !new RegExp(`^gid://shopify/${kind === 'transform' ? 'CartTransform' : 'Validation'}/[1-9][0-9]*$`).test(
            id,
          ) ||
          typeof createdAt !== 'string' ||
          !Number.isFinite(Date.parse(createdAt))
        )
          return blocking ? 'present' : 'drift';
        found[kind] = Object.freeze({ id, createdAt, blockOnFailure: blocking });
        return blocking ? 'present' : 'non_blocking';
      };
      const status = (kind: 'transform' | 'validation'): FunctionPresence => {
        const matches = owned(handles[kind]);
        if (matches.length > 1) return 'duplicate';
        const found = matches[0];
        if (!found) return 'missing';
        if (
          found.appKey !== expected.appKey ||
          !(expected.apiVersions
            ? found.apiVersion === expected.apiVersions[kind]
            : isAcceptedShopifyApiVersion(found.apiVersion)) ||
          typeof found.id !== 'string' ||
          !found.id
        )
          return 'unknown';
        if (found.apiType !== (kind === 'transform' ? 'cart_transform' : 'cart_checkout_validation')) return 'drift';
        const deployments =
          kind === 'transform'
            ? transforms.filter((item) => item.functionId === found.id)
            : validations.filter((item) => jsonObject(item.shopifyFunction)?.id === found.id);
        // Complete deployment absence is independently known even when the
        // nullable legacy query cannot establish artifact identity. Never
        // manufacture an observed query digest from the expected build.
        const query = liveQuery(found, expected);
        if (!query) return deployments.length === 0 ? 'missing' : 'unknown';
        const expectedHash =
          kind === 'transform' ? expected.transformInputQuerySha256 : expected.validationInputQuerySha256;
        // An unobservable query is not a match; the release record remains the gate.
        if (query.kind === 'observed' && query.sha256 !== expectedHash) return 'drift';
        if (deployments.length > 1) return 'duplicate';
        const deployment = deployments[0];
        if (!deployment) return 'missing';
        if (kind === 'validation') {
          const functionRef = jsonObject(deployment.shopifyFunction);
          if (
            functionRef?.appKey !== expected.appKey ||
            functionRef.handle !== handles.validation ||
            deployment.enabled !== true
          )
            return 'drift';
        }
        if (deployment.blockOnFailure === true) return settle(kind, deployment, true);
        if (deployment.blockOnFailure === false) return settle(kind, deployment, false);
        return 'drift';
      };
      const transform = status('transform');
      const validation = status('validation');
      return {
        transform,
        validation,
        runtimeIdentity: 'unverifiable',
        readiness: 'unknown',
        observation,
        deployments: Object.freeze({
          ...found,
          otherTransforms: transforms.filter(
            (item) => !owned(handles.transform).some((fn) => fn.id === item.functionId),
          ).length,
          otherValidations: validations.filter(
            (item) => !owned(handles.validation).some((fn) => fn.id === jsonObject(item.shopifyFunction)?.id),
          ).length,
        }),
      };
    }
  }
  return {
    async read(tenant: PublicationTenant, expected: ExpectedFunctionOwnership): Promise<FunctionOwnership> {
      const { deployments: _deployments, ...ownership } = await observe(tenant, expected);
      return ownership;
    },
    /** The same read, with each owned deployment's ID, creation time and blocking flag. */
    readDeployments: (tenant: PublicationTenant, expected: ExpectedFunctionOwnership) => observe(tenant, expected),
    /** The same read, for `assertStoreRelease`. */
    async readRelease(tenant: PublicationTenant, expected: ExpectedFunctionOwnership): Promise<StoreRelease> {
      let installation: StoreRelease['installation'] = null;
      const { transform, validation } = await observe(tenant, expected, (value) => {
        installation = value;
      });
      return Object.freeze({
        shopId: tenant.shopId,
        installationGeneration: tenant.installationGeneration,
        observedAt: (config.clock ?? (() => new Date()))().toISOString(),
        transform,
        validation,
        installation,
      });
    },
  };
}
