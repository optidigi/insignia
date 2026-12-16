import { SHOPIFY_ADMIN_API_VERSION } from '@insignia/application';
import { graphqlThrottled, graphqlTransient, transientStatus, withAdminDeadline } from '../admin-deadline.js';
import type { AdminCredentialSource } from '../contextual-pricing.js';
import {
  VariantAvailabilityError,
  type VariantAvailabilitySnapshot,
  type VariantAvailabilityTarget,
} from './variant-availability.js';

/**
 * Market availability of selected variants (#962). `observed` is Shopify's Storefront answer in the buyer's
 * country. `unanswered` and `token_rejected` mean Shopify gave no Market answer: the caller keeps the
 * shop-wide Admin check, exactly as before the Storefront read existed. Other failures throw
 * `VariantAvailabilityError` with the Admin read's kinds, so they keep its refusal semantics.
 */
export type MarketAvailabilityRead =
  | {
      kind: 'observed';
      /** An incomplete observation contains a definite refusal and omits the unknown variants. */
      snapshot: VariantAvailabilitySnapshot;
      /** A variant had no node in the buyer's country but has one without a country: the buyer's Market does not
       * sell it, and the snapshot reports it unavailable. */
      outsideMarket: boolean;
    }
  | {
      kind: 'unanswered';
      /** `channel_locked`: a password-protected Online Store (development and review stores). `not_visible`: the
       * token sees no node for a variant even without a country (its channel does not list the product).
       * `throttled`: a THROTTLED error or HTTP 429/430, which a public token used from one server address can
       * meet for every shop at once. */
      reason: 'channel_locked' | 'not_visible' | 'throttled';
    }
  /** 401, a 403 that is not the locked store, or ACCESS_DENIED: the token is revoked or refused. */
  | { kind: 'token_rejected' };

export type StorefrontAccess = { shopDomain: string; accessToken: string };

/** The Storefront API shares the Admin API's version names; Insignia pins one version for both. */
const STOREFRONT_API_VERSION = SHOPIFY_ADMIN_API_VERSION;
/** The scope `storefrontAccessTokenCreate` delegates to the token, and the only one Insignia requests for it. */
export const STOREFRONT_PRODUCT_SCOPE = 'unauthenticated_read_product_listings';
const QUERY = `query InsigniaMarketVariantAvailability($ids: [ID!]!, $country: CountryCode!) @inContext(country: $country) {
  nodes(ids: $ids) { ... on ProductVariant { id availableForSale product { id } } }
}`;
/** The same read without a country: Shopify then answers for the shop's primary Market. */
const VISIBLE = `query InsigniaVariantVisibility($ids: [ID!]!) {
  nodes(ids: $ids) { ... on ProductVariant { id availableForSale product { id } } }
}`;
/** Every token Insignia creates carries this title, so the app's own tokens can be found and cleaned up. */
export const STOREFRONT_TOKEN_TITLE = 'Insignia Market availability';
const CREATE = `mutation InsigniaStorefrontToken($input: StorefrontAccessTokenInput!) {
  storefrontAccessTokenCreate(input: $input) {
    storefrontAccessToken { id accessToken accessScopes { handle } }
    userErrors { field message }
  }
}`;
const LIST = `query InsigniaStorefrontTokens {
  shop { storefrontAccessTokens(first: 100) { nodes { id title accessToken createdAt accessScopes { handle } } } }
}`;
const DELETE = `mutation InsigniaStorefrontTokenDelete($input: StorefrontAccessTokenDeleteInput!) {
  storefrontAccessTokenDelete(input: $input) { deletedStorefrontAccessTokenId userErrors { field message } }
}`;
/** Shopify's answer for Storefront requests to a password-protected Online Store: observed on 15 Dec 2026 as
 * "Online Store channel is locked." in `errors[].message`; the other shapes and letter cases are accepted too. */
const CHANNEL_LOCKED = /\blocked\b/i;
const tokenGid = /^gid:\/\/shopify\/StorefrontAccessToken\/[1-9][0-9]{0,19}$/;
const variantGid = /^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/;
const productGid = /^gid:\/\/shopify\/Product\/[1-9][0-9]{0,19}$/;
const shopDomain = /^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/;
const MAX_BODY = 128 * 1024;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
function usableToken(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 8192) return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 33 || code === 127) return false;
  }
  return true;
}
function errorCodes(errors: unknown): unknown[] {
  return Array.isArray(errors) ? errors.map((error) => record(record(error)?.extensions)?.code) : [];
}
function channelLocked(payload: Record<string, unknown> | null): boolean {
  const messages = [payload?.error, payload?.errors].flatMap((value) =>
    Array.isArray(value) ? value.map((error) => record(error)?.message) : [value],
  );
  return messages.some((message) => typeof message === 'string' && CHANNEL_LOCKED.test(message));
}

/** Reads a JSON body of at most 128 KiB; anything else is `invalid_provider_shape`. */
async function boundedJson(response: Response, track: (reader: ReadableStreamDefaultReader<Uint8Array>) => void) {
  const reader = response.body?.getReader();
  if (!reader) throw new VariantAvailabilityError('invalid_provider_shape');
  track(reader);
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_BODY) throw new VariantAvailabilityError('invalid_provider_shape');
      chunks.push(part.value);
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  try {
    return record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
  } catch {
    throw new VariantAvailabilityError('invalid_provider_shape');
  }
}

/**
 * The selected variants' `availableForSale` in the buyer's country (`@inContext(country:)`): Shopify's own answer
 * for that country's Market, which accounts for the Market's catalog and the locations that can fulfil there.
 * It is not a quantity check, and with a country it can be true when only local pickup can fulfil. Native cart
 * mutation and checkout remain authoritative.
 * `@inContext(country:)` filters out products not published for the country, so a variant without a node is
 * read once more without a country unless the country response already denies the selection. A node there
 * means the buyer's Market does not sell it (unavailable). If no variant is definitely unavailable and one
 * remains unknown, the caller keeps the Admin check.
 * Sources: https://shopify.dev/docs/api/storefront/2026-10/objects/ProductVariant#field-ProductVariant.fields.availableForSale
 * and https://shopify.dev/docs/storefronts/headless/building-with-the-storefront-api/markets/international-pricing
 * The token is a public Storefront token (`storefrontAccessTokenCreate`); Shopify documents the
 * `Shopify-Storefront-Buyer-IP` header only for private tokens, so it is not sent. `signal` is the caller's
 * budget: aborting it stops the read.
 */
export async function readMarketVariantAvailability(
  target: VariantAvailabilityTarget & { country: string },
  dependencies: { storefront: StorefrontAccess; fetchImpl?: typeof fetch; clock?: () => Date; signal?: AbortSignal },
): Promise<MarketAvailabilityRead> {
  const storefront = dependencies?.storefront;
  if (
    !target?.shopId ||
    !/^[1-9][0-9]*$/.test(target.installationGeneration) ||
    !productGid.test(target.productId) ||
    !/^[A-Z]{2}$/.test(target.country) ||
    !Array.isArray(target.variantIds) ||
    target.variantIds.length < 1 ||
    target.variantIds.length > 250 ||
    target.variantIds.some((id) => !variantGid.test(id)) ||
    new Set(target.variantIds).size !== target.variantIds.length ||
    !shopDomain.test(storefront?.shopDomain ?? '') ||
    !usableToken(storefront?.accessToken)
  )
    throw new VariantAvailabilityError('invalid_request');
  const clock = dependencies.clock ?? (() => new Date());
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    return await withAdminDeadline(
      async (deadline): Promise<MarketAvailabilityRead> => {
        const signal = dependencies.signal ? AbortSignal.any([deadline, dependencies.signal]) : deadline;
        type Nodes = { kind: 'nodes'; nodes: Map<string, boolean | null> };
        const read = async (
          query: string,
          variables: Record<string, unknown>,
        ): Promise<Nodes | MarketAvailabilityRead> => {
          const response = await (dependencies.fetchImpl ?? fetch)(
            `https://${storefront.shopDomain}/api/${STOREFRONT_API_VERSION}/graphql.json`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Shopify-Storefront-Access-Token': storefront.accessToken,
              },
              body: JSON.stringify({ query, variables }),
              redirect: 'error',
              signal,
            },
          );
          // 200 is the answer; 400, 401 and 403 may be the locked-channel answer. Any other body is cancelled.
          const readable = [200, 400, 401, 403].includes(response.status);
          if (!readable) await response.body?.cancel().catch(() => {});
          if (response.status === 429 || response.status === 430) return { kind: 'unanswered', reason: 'throttled' };
          if (transientStatus(response.status)) throw new VariantAvailabilityError('provider_unavailable');
          if (!readable) throw new VariantAvailabilityError('provider_error');
          const payload = await boundedJson(response, (value) => {
            reader = value;
          }).catch((error: unknown) => {
            if (response.status === 200) throw error;
            return null;
          });
          if (channelLocked(payload)) return { kind: 'unanswered', reason: 'channel_locked' };
          if (response.status === 401 || response.status === 403) return { kind: 'token_rejected' };
          if (response.status !== 200) throw new VariantAvailabilityError('provider_error');
          if (graphqlThrottled(payload?.errors)) return { kind: 'unanswered', reason: 'throttled' };
          if (graphqlTransient(payload?.errors)) throw new VariantAvailabilityError('provider_unavailable');
          if (errorCodes(payload?.errors).includes('ACCESS_DENIED')) return { kind: 'token_rejected' };
          if (payload?.errors !== undefined) throw new VariantAvailabilityError('provider_error');
          const ids = variables.ids as readonly string[];
          const nodes = record(payload?.data)?.nodes;
          if (!Array.isArray(nodes) || nodes.length !== ids.length)
            throw new VariantAvailabilityError('invalid_provider_shape');
          const byId = new Map<string, boolean | null>();
          nodes.forEach((raw, index) => {
            if (raw === null) {
              byId.set(ids[index] as string, null);
              return;
            }
            const node = record(raw);
            if (
              !node ||
              typeof node.id !== 'string' ||
              !ids.includes(node.id) ||
              byId.has(node.id) ||
              record(node.product)?.id !== target.productId
            )
              throw new VariantAvailabilityError('wrong_identity');
            if (typeof node.availableForSale !== 'boolean')
              throw new VariantAvailabilityError('invalid_provider_shape');
            byId.set(node.id, node.availableForSale);
          });
          if (byId.size !== ids.length) throw new VariantAvailabilityError('wrong_identity');
          return { kind: 'nodes', nodes: byId };
        };
        const inMarket = await read(QUERY, { ids: target.variantIds, country: target.country });
        if (inMarket.kind !== 'nodes') return inMarket;
        const hidden = target.variantIds.filter((id) => inMarket.nodes.get(id) === null);
        let outsideMarket = false;
        if (hidden.length && ![...inMarket.nodes.values()].includes(false)) {
          const anywhere = await read(VISIBLE, { ids: hidden });
          if (anywhere.kind !== 'nodes') return anywhere;
          for (const id of hidden) {
            if (typeof anywhere.nodes.get(id) !== 'boolean') continue;
            inMarket.nodes.set(id, false);
            outsideMarket = true;
          }
          if (!outsideMarket) return { kind: 'unanswered', reason: 'not_visible' };
        }
        const observed = clock();
        if (!Number.isFinite(+observed)) throw new VariantAvailabilityError('invalid_request');
        return {
          kind: 'observed',
          snapshot: {
            shopId: target.shopId,
            installationGeneration: target.installationGeneration,
            productId: target.productId,
            observedAt: observed.toISOString(),
            freshUntil: new Date(+observed + 30000).toISOString(),
            variants: target.variantIds.flatMap((id) => {
              const available = inMarket.nodes.get(id);
              return typeof available === 'boolean' ? [{ id, available }] : [];
            }),
          },
          outsideMarket,
        };
      },
      'Market variant availability',
      () => {
        void reader?.cancel().catch(() => {});
      },
    );
  } catch (error) {
    if (error instanceof VariantAvailabilityError) throw error;
    throw new VariantAvailabilityError('provider_unavailable');
  }
}

const PROBE = `query InsigniaStorefrontProbe { products(first: 1) { nodes { id } } }`;

/**
 * Whether the token sees any product at all (#962 diagnostics): true or false, or null when Shopify gave no
 * usable answer. It reads one product id without a country and returns nothing about it. A token from an app
 * that owns no sales channel may see none; this records which, without reading any shop data.
 */
export async function probeStorefrontProducts(
  storefront: StorefrontAccess,
  dependencies: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<boolean | null> {
  if (!shopDomain.test(storefront?.shopDomain ?? '') || !usableToken(storefront?.accessToken)) return null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    return await withAdminDeadline(
      async (deadline) => {
        const signal = dependencies.signal ? AbortSignal.any([deadline, dependencies.signal]) : deadline;
        const response = await (dependencies.fetchImpl ?? fetch)(
          `https://${storefront.shopDomain}/api/${STOREFRONT_API_VERSION}/graphql.json`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Shopify-Storefront-Access-Token': storefront.accessToken,
            },
            body: JSON.stringify({ query: PROBE, variables: {} }),
            redirect: 'error',
            signal,
          },
        );
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => {});
          return null;
        }
        const payload = await boundedJson(response, (value) => {
          reader = value;
        });
        if (payload?.errors !== undefined) return null;
        const nodes = record(record(payload?.data)?.products)?.nodes;
        return Array.isArray(nodes) ? nodes.length > 0 : null;
      },
      'Storefront product probe',
      () => {
        void reader?.cancel().catch(() => {});
      },
    );
  } catch {
    return null;
  }
}

type AdminDependencies = { credentials: AdminCredentialSource; fetchImpl?: typeof fetch; clock?: () => Date };

/** One Admin GraphQL request with the installation's offline credential; null on any failure. */
async function adminRequest(
  target: { shopId: string; installationGeneration: string },
  dependencies: AdminDependencies,
  label: string,
  query: string,
  variables?: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const clock = dependencies.clock ?? (() => new Date());
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    return await withAdminDeadline(
      async (signal) => {
        const credential = await dependencies.credentials.acquire({
          shopId: target.shopId,
          installationGeneration: target.installationGeneration,
        });
        if (
          credential.kind !== 'usable' ||
          !shopDomain.test(credential.shopDomain) ||
          !usableToken(credential.accessToken) ||
          !(credential.accessExpiresAt instanceof Date) ||
          +credential.accessExpiresAt <= +clock() + 30000
        )
          return null;
        const response = await (dependencies.fetchImpl ?? fetch)(
          `https://${credential.shopDomain}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': credential.accessToken },
            body: JSON.stringify({ query, variables: variables ?? {} }),
            redirect: 'error',
            signal,
          },
        );
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => {});
          return null;
        }
        const payload = await boundedJson(response, (value) => {
          reader = value;
        });
        return payload?.errors === undefined ? record(payload?.data) : null;
      },
      label,
      () => {
        void reader?.cancel().catch(() => {});
      },
    );
  } catch {
    return null;
  }
}

function hasProductScope(scopes: unknown): boolean {
  return Array.isArray(scopes) && scopes.some((scope) => record(scope)?.handle === STOREFRONT_PRODUCT_SCOPE);
}

/**
 * Creates one public Storefront access token with the installation's offline Admin credential
 * (`storefrontAccessTokenCreate`, which needs the app's `unauthenticated_read_product_listings` grant).
 * Returns the token only when it carries that scope; every failure returns null and the caller keeps the
 * Admin check. Shopify allows 100 active tokens per shop, so callers reuse a listed token first.
 * Source: https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/storefrontAccessTokenCreate
 */
export async function createStorefrontAccessToken(
  target: { shopId: string; installationGeneration: string },
  dependencies: AdminDependencies,
): Promise<{ id: string; accessToken: string } | null> {
  const data = await adminRequest(target, dependencies, 'Storefront token creation', CREATE, {
    input: { title: STOREFRONT_TOKEN_TITLE },
  });
  const result = record(data?.storefrontAccessTokenCreate);
  const token = record(result?.storefrontAccessToken);
  if (
    !Array.isArray(result?.userErrors) ||
    result.userErrors.length > 0 ||
    typeof token?.id !== 'string' ||
    !tokenGid.test(token.id) ||
    !usableToken(token.accessToken) ||
    !hasProductScope(token.accessScopes)
  )
    return null;
  return { id: token.id, accessToken: token.accessToken };
}

/** One of the app's Storefront tokens titled `STOREFRONT_TOKEN_TITLE`. */
export type ListedStorefrontToken = { id: string; accessToken: string; createdAt: string; productScope: boolean };

/**
 * The app's own Storefront tokens titled `STOREFRONT_TOKEN_TITLE` (Shopify scopes the list per app), or null
 * when they cannot be read. Insignia never creates more than a few, so the first 100 are all of them.
 * Source: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Shop#field-Shop.fields.storefrontAccessTokens
 */
export async function listStorefrontAccessTokens(
  target: { shopId: string; installationGeneration: string },
  dependencies: AdminDependencies,
): Promise<ListedStorefrontToken[] | null> {
  const data = await adminRequest(target, dependencies, 'Storefront token list', LIST);
  const nodes = record(record(data?.shop)?.storefrontAccessTokens)?.nodes;
  if (!Array.isArray(nodes)) return null;
  const listed: ListedStorefrontToken[] = [];
  for (const raw of nodes) {
    const node = record(raw);
    if (
      typeof node?.id !== 'string' ||
      !tokenGid.test(node.id) ||
      typeof node.title !== 'string' ||
      !usableToken(node.accessToken) ||
      typeof node.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(node.createdAt))
    )
      return null;
    if (node.title === STOREFRONT_TOKEN_TITLE)
      listed.push({
        id: node.id,
        accessToken: node.accessToken,
        createdAt: node.createdAt,
        productScope: hasProductScope(node.accessScopes),
      });
  }
  return listed;
}

/**
 * Deletes one of the app's Storefront tokens. True when it is gone, including when it no longer existed.
 * Source: https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/storefrontAccessTokenDelete
 */
export async function deleteStorefrontAccessToken(
  target: { shopId: string; installationGeneration: string },
  id: string,
  dependencies: AdminDependencies,
): Promise<boolean> {
  if (!tokenGid.test(id)) return false;
  const data = await adminRequest(target, dependencies, 'Storefront token deletion', DELETE, { input: { id } });
  const result = record(data?.storefrontAccessTokenDelete);
  if (!result || !Array.isArray(result.userErrors)) return false;
  if (result.deletedStorefrontAccessTokenId === id && result.userErrors.length === 0) return true;
  return result.userErrors.some((error) => /does not exist/i.test(String(record(error)?.message ?? '')));
}
