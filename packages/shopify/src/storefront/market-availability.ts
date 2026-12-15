import { SHOPIFY_ADMIN_API_VERSION } from '@insignia/application';
import { graphqlTransient, transientStatus, withAdminDeadline } from '../admin-deadline.js';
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
  | { kind: 'observed'; snapshot: VariantAvailabilitySnapshot }
  | {
      kind: 'unanswered';
      /** `channel_locked`: a password-protected Online Store (development and review stores). `not_visible`: the
       * token's channel or the Market's catalog returns no node for a variant. `throttled`: 429/430, which a
       * public token used from one server address can meet for every shop at once. */
      reason: 'channel_locked' | 'not_visible' | 'throttled';
    }
  /** 401/403 or ACCESS_DENIED: the stored token is revoked or lacks the scope. */
  | { kind: 'token_rejected' };

export type StorefrontAccess = { shopDomain: string; accessToken: string };

/** The Storefront API shares the Admin API's version names; Insignia pins one version for both. */
const STOREFRONT_API_VERSION = SHOPIFY_ADMIN_API_VERSION;
/** The scope `storefrontAccessTokenCreate` delegates to the token, and the only one Insignia requests for it. */
export const STOREFRONT_PRODUCT_SCOPE = 'unauthenticated_read_product_listings';
const QUERY = `query InsigniaMarketVariantAvailability($ids: [ID!]!, $country: CountryCode!) @inContext(country: $country) {
  nodes(ids: $ids) { ... on ProductVariant { id availableForSale product { id } } }
}`;
const CREATE = `mutation InsigniaStorefrontToken($input: StorefrontAccessTokenInput!) {
  storefrontAccessTokenCreate(input: $input) {
    storefrontAccessToken { accessToken accessScopes { handle } }
    userErrors { field message }
  }
}`;
/** Shopify's answer for Storefront requests to a password-protected Online Store (observed 15 Dec 2026). */
const CHANNEL_LOCKED = 'Online Store channel is locked.';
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
  return Array.isArray(payload?.errors) && payload.errors.some((error) => record(error)?.message === CHANNEL_LOCKED);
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
 * One Storefront API read of the selected variants' `availableForSale` with `@inContext(country:)`: Shopify's
 * own answer for that country's Market, which accounts for the Market's catalog and the locations that can
 * fulfil there. It is not a quantity check, and with a country it can be true when only local pickup can
 * fulfil. Native cart mutation and checkout remain authoritative.
 * Source: https://shopify.dev/docs/api/storefront/2026-10/objects/ProductVariant#field-ProductVariant.fields.availableForSale
 * The token is a public Storefront token (`storefrontAccessTokenCreate`); Shopify documents the
 * `Shopify-Storefront-Buyer-IP` header only for private tokens, so it is not sent.
 */
export async function readMarketVariantAvailability(
  target: VariantAvailabilityTarget & { country: string },
  dependencies: { storefront: StorefrontAccess; fetchImpl?: typeof fetch; clock?: () => Date },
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
      async (signal): Promise<MarketAvailabilityRead> => {
        const response = await (dependencies.fetchImpl ?? fetch)(
          `https://${storefront.shopDomain}/api/${STOREFRONT_API_VERSION}/graphql.json`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Shopify-Storefront-Access-Token': storefront.accessToken,
            },
            body: JSON.stringify({ query: QUERY, variables: { ids: target.variantIds, country: target.country } }),
            redirect: 'error',
            signal,
          },
        );
        // Only 200 and 400 bodies are read (a 400 may be the locked-channel answer); any other body is cancelled.
        if (response.status !== 200 && response.status !== 400) await response.body?.cancel().catch(() => {});
        if (response.status === 429 || response.status === 430) return { kind: 'unanswered', reason: 'throttled' };
        if (response.status === 401 || response.status === 403) return { kind: 'token_rejected' };
        if (transientStatus(response.status)) throw new VariantAvailabilityError('provider_unavailable');
        if (response.status !== 200 && response.status !== 400) throw new VariantAvailabilityError('provider_error');
        const payload = await boundedJson(response, (value) => {
          reader = value;
        }).catch((error: unknown) => {
          // A 400 that is not the locked-channel answer is a provider refusal whatever its body.
          throw response.status === 400 ? new VariantAvailabilityError('provider_error') : error;
        });
        if (channelLocked(payload)) return { kind: 'unanswered', reason: 'channel_locked' };
        if (response.status !== 200) throw new VariantAvailabilityError('provider_error');
        if (graphqlTransient(payload?.errors)) throw new VariantAvailabilityError('provider_unavailable');
        if (errorCodes(payload?.errors).includes('ACCESS_DENIED')) return { kind: 'token_rejected' };
        if (payload?.errors !== undefined) throw new VariantAvailabilityError('provider_error');
        const nodes = record(payload?.data)?.nodes;
        if (!Array.isArray(nodes) || nodes.length !== target.variantIds.length)
          throw new VariantAvailabilityError('invalid_provider_shape');
        if (nodes.some((node) => node === null)) return { kind: 'unanswered', reason: 'not_visible' };
        const byId = new Map<string, boolean>();
        for (const raw of nodes) {
          const node = record(raw);
          if (
            !node ||
            typeof node.id !== 'string' ||
            !target.variantIds.includes(node.id) ||
            byId.has(node.id) ||
            record(node.product)?.id !== target.productId
          )
            throw new VariantAvailabilityError('wrong_identity');
          if (typeof node.availableForSale !== 'boolean') throw new VariantAvailabilityError('invalid_provider_shape');
          byId.set(node.id, node.availableForSale);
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
            variants: target.variantIds.map((id) => ({ id, available: byId.get(id) === true })),
          },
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

/**
 * Creates one public Storefront access token with the installation's offline Admin credential
 * (`storefrontAccessTokenCreate`, which needs the app's `unauthenticated_read_product_listings` grant).
 * Returns the token only when it carries that scope; every failure returns null and the caller keeps the
 * Admin check. Shopify allows 100 active tokens per app and shop, so callers create one only when none is
 * stored or the stored one was rejected.
 * Source: https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/storefrontAccessTokenCreate
 */
export async function createStorefrontAccessToken(
  target: { shopId: string; installationGeneration: string },
  dependencies: { credentials: AdminCredentialSource; fetchImpl?: typeof fetch; clock?: () => Date },
): Promise<string | null> {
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
            body: JSON.stringify({ query: CREATE, variables: { input: { title: 'Insignia Market availability' } } }),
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
        const result = record(record(payload?.data)?.storefrontAccessTokenCreate);
        const token = record(result?.storefrontAccessToken);
        const scopes = token?.accessScopes;
        if (
          !Array.isArray(result?.userErrors) ||
          result.userErrors.length > 0 ||
          !usableToken(token?.accessToken) ||
          !Array.isArray(scopes) ||
          !scopes.some((scope) => record(scope)?.handle === STOREFRONT_PRODUCT_SCOPE)
        )
          return null;
        return token.accessToken;
      },
      'Storefront token creation',
      () => {
        void reader?.cancel().catch(() => {});
      },
    );
  } catch {
    return null;
  }
}
