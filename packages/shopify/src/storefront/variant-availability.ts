import { isUsableCredential, SHOPIFY_ADMIN_API_VERSION } from '@insignia/application';
import {
  graphqlTransient,
  ShopifyAdminUnavailableError,
  transientStatus,
  withAdminDeadline,
} from '../admin-deadline.js';
import { createBoundedJsonReader } from '../bounded-json.js';
import type { AdminCredentialSource } from '../contextual-pricing.js';
import { jsonObject } from '../json-object.js';

export type VariantAvailabilityTarget = {
  shopId: string;
  installationGeneration: string;
  productId: string;
  variantIds: readonly string[];
};
export type VariantAvailabilitySnapshot = {
  shopId: string;
  installationGeneration: string;
  productId: string;
  observedAt: string;
  freshUntil: string;
  variants: readonly { id: string; available: boolean }[];
};
export class VariantAvailabilityError extends Error {
  constructor(
    readonly kind:
      | 'invalid_request'
      | 'credential_unavailable'
      | 'provider_unavailable'
      | 'access_denied'
      | 'provider_error'
      | 'invalid_provider_shape'
      | 'wrong_identity',
  ) {
    super(`Variant availability unavailable: ${kind}`);
    this.name = 'VariantAvailabilityError';
  }
  get transient(): boolean {
    return this.kind === 'provider_unavailable';
  }
}
const QUERY = `query InsigniaVariantAvailability($ids: [ID!]!) {
  nodes(ids: $ids) { ... on ProductVariant { id availableForSale product { id status } } }
}`;
const variantGid = /^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/;
const productGid = /^gid:\/\/shopify\/Product\/[1-9][0-9]{0,19}$/;
const MAX_BODY = 128 * 1024;

/** Selection availability, not a Market, quantity or order promise; native cart and checkout are authoritative. */
export async function readVariantAvailability(
  target: VariantAvailabilityTarget,
  dependencies: {
    credentials: AdminCredentialSource;
    fetchImpl?: typeof fetch;
    clock?: () => Date;
  },
): Promise<VariantAvailabilitySnapshot> {
  if (
    !target?.shopId ||
    !/^[1-9][0-9]*$/.test(target.installationGeneration) ||
    !productGid.test(target.productId) ||
    !Array.isArray(target.variantIds) ||
    target.variantIds.length < 1 ||
    target.variantIds.length > 250 ||
    target.variantIds.some((id) => !variantGid.test(id)) ||
    new Set(target.variantIds).size !== target.variantIds.length ||
    typeof dependencies?.credentials?.acquire !== 'function'
  )
    throw new VariantAvailabilityError('invalid_request');
  const clock = dependencies.clock ?? (() => new Date());
  const responseBody = createBoundedJsonReader(MAX_BODY, () => new VariantAvailabilityError('invalid_provider_shape'));
  try {
    return await withAdminDeadline(
      async (signal) => {
        const credential = await dependencies.credentials
          .acquire({ shopId: target.shopId, installationGeneration: target.installationGeneration })
          .catch((error: unknown) => {
            if (error instanceof ShopifyAdminUnavailableError) throw error;
            throw new VariantAvailabilityError('credential_unavailable');
          });
        if (!Number.isFinite(+clock()) || !isUsableCredential(credential, +clock()))
          throw new VariantAvailabilityError('credential_unavailable');
        if (signal.aborted) throw new VariantAvailabilityError('provider_unavailable');
        const response = await (dependencies.fetchImpl ?? fetch)(
          `https://${credential.shopDomain}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': credential.accessToken },
            body: JSON.stringify({ query: QUERY, variables: { ids: target.variantIds } }),
            redirect: 'error',
            signal,
          },
        );
        if (response.status !== 200) await response.body?.cancel().catch(() => {});
        if (transientStatus(response.status)) throw new VariantAvailabilityError('provider_unavailable');
        if (response.status === 401 || response.status === 403) throw new VariantAvailabilityError('access_denied');
        if (response.status !== 200) throw new VariantAvailabilityError('provider_error');
        const payload = jsonObject(await responseBody.read(response));
        if (graphqlTransient(payload?.errors)) throw new VariantAvailabilityError('provider_unavailable');
        if (payload?.errors !== undefined) throw new VariantAvailabilityError('provider_error');
        const nodes = jsonObject(payload?.data)?.nodes;
        if (
          !payload ||
          payload.errors !== undefined ||
          !Array.isArray(nodes) ||
          nodes.length !== target.variantIds.length
        )
          throw new VariantAvailabilityError('invalid_provider_shape');
        const byId = new Map<string, boolean>();
        for (const raw of nodes) {
          const node = jsonObject(raw),
            product = jsonObject(node?.product);
          if (
            !node ||
            typeof node.id !== 'string' ||
            !target.variantIds.includes(node.id) ||
            byId.has(node.id) ||
            !product ||
            product.id !== target.productId ||
            product.status !== 'ACTIVE'
          )
            throw new VariantAvailabilityError('wrong_identity');
          if (typeof node.availableForSale !== 'boolean') throw new VariantAvailabilityError('invalid_provider_shape');
          byId.set(node.id, node.availableForSale);
        }
        const observed = clock();
        if (!Number.isFinite(+observed)) throw new VariantAvailabilityError('invalid_request');
        return {
          shopId: target.shopId,
          installationGeneration: target.installationGeneration,
          productId: target.productId,
          observedAt: observed.toISOString(),
          freshUntil: new Date(+observed + 30000).toISOString(),
          variants: target.variantIds.map((id) => ({ id, available: byId.get(id) === true })),
        };
      },
      'Variant availability',
      responseBody.cancel,
    );
  } catch (error) {
    if (error instanceof VariantAvailabilityError) throw error;
    throw new VariantAvailabilityError('provider_unavailable');
  }
}
