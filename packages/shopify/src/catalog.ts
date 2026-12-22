import { SHOPIFY_ADMIN_API_VERSION } from '@insignia/application';
import {
  graphqlInternalError,
  graphqlThrottled,
  ShopifyAdminUnavailableError,
  transientStatus,
  withAdminDeadline,
} from './admin-deadline.js';
/** A non-transient catalog failure. An HTTP 401 requires a different credential. */
export class CatalogReadError extends Error {
  constructor(
    readonly kind:
      | 'credential_unavailable'
      | 'http_error'
      | 'missing_body'
      | 'too_large'
      | 'invalid_json'
      | 'graphql_error'
      | 'invalid_shape',
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
  get transient(): boolean {
    return false;
  }
}
/** Bounded, read-only Admin catalog projection. The caller supplies a verified online grant. */
export interface CatalogTransport {
  read<T>(operation: CatalogOperation, variables: Record<string, unknown>): Promise<T>;
}
export type CatalogOperation =
  'list' | 'detail' | 'variants' | 'currency' | 'availability' | 'identity' | 'presence' | 'rows' | 'search';
/** A product's identity and the shop's current currency, read together (#713). `product` is null when
 * this shop has no such product. */
export type CatalogProductIdentity = {
  product: { id: string; title?: string; isGiftCard?: true } | null;
  shopCurrency: string;
};

export type CatalogImage = { url: string; alt: string | null; id?: string; width?: number; height?: number };
export type CatalogProduct = {
  id: string;
  title: string;
  /** Its storefront address (`/products/<handle>`), in the detail read only. */
  handle?: string;
  status: 'ACTIVE' | 'ARCHIVED' | 'DRAFT' | 'UNLISTED';
  image: CatalogImage | null;
  variants: {
    id: string;
    title: string;
    selectedOptions: { name: string; value: string; swatch?: { color: string } }[];
    image: CatalogImage | null;
  }[];
  variantsTruncated: boolean;
  /** Shopify's whole-product variant count (row reads only); AT_LEAST means the count is a lower bound. */
  variantsCount?: { count: number; precision: 'EXACT' | 'AT_LEAST' };
  tags?: string[];
  collections?: { id: string; title: string }[];
  collectionsTruncated?: boolean;
  options?: { id: string; name: string; values: string[] }[];
  images?: { revisionId: string; image: CatalogImage }[];
  imagesTruncated?: boolean;
  /** The product's page in the store; null while shoppers can't open it there (detail reads only). */
  onlineStoreUrl?: string | null;
  /** Shopify's preview of that page, also for a draft product (detail reads only). */
  onlineStorePreviewUrl?: string | null;
  /** Shopify's cart transform leaves gift cards alone, so one can't be sold customized (detail reads only). */
  isGiftCard?: true;
};

type RawImage = {
  url: string;
  altText: string | null;
  id?: string | null;
  width?: number | null;
  height?: number | null;
} | null;
type RawProduct = {
  options?: { id: string; name: string; optionValues: { id: string; name: string }[] }[];
  media?: { nodes: { __typename: string; id?: string; image?: RawImage }[]; pageInfo: { hasNextPage: boolean } };
  id: string;
  title: string;
  handle?: string;
  status: string;
  tags?: string[];
  collections?: { nodes: { id: string; title: string }[]; pageInfo: { hasNextPage: boolean } };
  featuredMedia: { preview: { image: RawImage } | null } | null;
  variants: {
    nodes: {
      id: string;
      title: string;
      selectedOptions?: { name: string; value: string; optionValue?: { swatch?: { color?: unknown } | null } | null }[];
      image: RawImage;
    }[];
    pageInfo: { hasNextPage: boolean; endCursor?: string | null };
  };
  variantsCount?: { count: number; precision: string } | null;
  onlineStoreUrl?: string | null;
  onlineStorePreviewUrl?: string | null;
  isGiftCard?: boolean;
};

// Product.tags and Product.collections are declared by the pinned Admin 2026-10 schema.
const productFields =
  'id title status tags options { id name optionValues { id name } } featuredMedia { preview { image { id url altText width height } } }';
const detailMetadata =
  'media(first: 100) { nodes { __typename ... on MediaImage { id image { id url altText width height } } } pageInfo { hasNextPage } } collections(first: 100) { nodes { id title } pageInfo { hasNextPage } }';
// Both product reads ask for the same variant fields, so a variant costs the same in each query (#913).
const variantNode =
  'id title selectedOptions { name value optionValue { swatch { color } } } image { id url altText width height }';
// What a line in a list shows, without nested connections.
const rowFields = 'id title status featuredMedia { preview { image { id url altText width height } } }';
const listQuery = `query M5001Products($first: Int!, $after: String, $search: String) {
  products(first: $first, after: $after, query: $search, sortKey: TITLE) {
    nodes { ${rowFields} }
    pageInfo { hasNextPage endCursor }
  }
}`;
const detailQuery = `query M5001Product($id: ID!, $after: String) { product(id: $id) {
  ${productFields} handle isGiftCard onlineStoreUrl onlineStorePreviewUrl ${detailMetadata}
  variants(first: 100, after: $after) { nodes { ${variantNode} } pageInfo { hasNextPage endCursor } }
} }`;
// #913: later variant pages repeat none of the product metadata above, so they can be larger. A query that
// asked for 160 of these variant nodes plus product metadata worked, so a page of at most 150 variant nodes
// with only the product's scalar identity requests less than it, whatever Shopify charges for each node. 100 + 150
// covers the 250-variant customization capacity in two calls instead of three.
const continuationVariants = 150;
const variantsQuery = `query M5001ProductVariants($id: ID!, $after: String!, $first: Int!) { product(id: $id) { id title status variants(first: $first, after: $after) { nodes { ${variantNode} } pageInfo { hasNextPage endCursor } } } }`;
const currencyQuery = 'query M5001ShopCurrency { shop { currencyCode } }';
// Draft save and create need only the product's identity and the shop currency: one call, no variant pages (#713).
const identityQuery =
  'query M5001ProductIdentity($id: ID!) { product(id: $id) { id title isGiftCard } shop { currencyCode } }';
// #945: the worker's presence sweep asks which stored products Shopify still has, with the shop's id so the answer
// is bound to the tenant. A deleted product's node is null. The cost is about one point per id, so 100 ids stay far
// below a single query's limit.
const presenceQuery =
  'query M5945ProductPresence($ids: [ID!]!) { shop { id } nodes(ids: $ids) { ... on Product { id } } }';
// The configured-products list knows its product ids. A row also shows the whole-product
// Product.variantsCount of the pinned Admin 2026-10 schema; search asks for scalars only, in batches whose tags stay
// far below the response limit.
const rowsQuery = `query InsigniaProductRows($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { ${rowFields} variantsCount { count precision } } } }`;
const searchQuery =
  'query InsigniaProductSearch($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { id title vendor productType tags } } }';
const productGid = /^gid:\/\/shopify\/Product\/[1-9][0-9]*$/;
const variantGid = /^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]*$/;

function image(value: RawImage): CatalogImage | null {
  if (value === null) return null;
  if (
    !value ||
    typeof value.url !== 'string' ||
    !/^https:\/\/(?:cdn\.shopify\.com|[a-z0-9.-]+\.shopifycdn\.net)\//.test(value.url)
  )
    throw new Error('Invalid catalog image');
  if (
    (value.width != null && (!Number.isSafeInteger(value.width) || value.width <= 0)) ||
    (value.height != null && (!Number.isSafeInteger(value.height) || value.height <= 0))
  )
    throw new Error('Invalid catalog image dimensions');
  if (value.id != null && !/^gid:\/\/shopify\/(?:ProductImage|Image|ImageSource)\/[1-9][0-9]*$/.test(value.id))
    throw new Error('Invalid catalog image identity');
  return {
    url: value.url,
    alt: value.altText === null ? null : String(value.altText),
    ...(value.id ? { id: value.id } : {}),
    ...(value.width != null && value.height != null ? { width: value.width, height: value.height } : {}),
  };
}

/** A page in the store that a browser tab may be sent to. Anything else counts as no page. */
function storePage(value: string | null): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const url = URL.parse(value);
  return url?.protocol === 'https:' && !url.username && !url.password ? url.href : null;
}

function project(value: RawProduct, maxVariants: number): CatalogProduct {
  if (
    !value ||
    !productGid.test(value.id) ||
    typeof value.title !== 'string' ||
    !['ACTIVE', 'ARCHIVED', 'DRAFT', 'UNLISTED'].includes(value.status) ||
    !value.variants ||
    !Array.isArray(value.variants.nodes) ||
    value.variants.nodes.length > maxVariants ||
    typeof value.variants.pageInfo?.hasNextPage !== 'boolean'
  )
    throw new Error('Invalid catalog product');
  if (new Set(value.variants.nodes.map((item) => item.id)).size !== value.variants.nodes.length)
    throw new Error('Duplicate catalog variant identity');
  if (
    (value.tags !== undefined &&
      (!Array.isArray(value.tags) ||
        value.tags.length > 250 ||
        value.tags.some((tag) => typeof tag !== 'string' || !tag || tag.length > 255) ||
        new Set(value.tags).size !== value.tags.length)) ||
    (value.collections !== undefined &&
      (!Array.isArray(value.collections.nodes) ||
        value.collections.nodes.length > 100 ||
        typeof value.collections.pageInfo?.hasNextPage !== 'boolean' ||
        value.collections.nodes.some(
          (item) =>
            !/^gid:\/\/shopify\/Collection\/[1-9][0-9]*$/.test(item.id) ||
            typeof item.title !== 'string' ||
            item.title.length > 500,
        ) ||
        new Set(value.collections.nodes.map((item) => item.id)).size !== value.collections.nodes.length))
  )
    throw new Error('Invalid catalog assignment metadata');
  if (
    value.options !== undefined &&
    (!Array.isArray(value.options) ||
      value.options.length > 10 ||
      value.options.some(
        (option) =>
          !/^gid:\/\/shopify\/ProductOption\/[1-9][0-9]*$/.test(option.id) ||
          typeof option.name !== 'string' ||
          option.name.length > 200 ||
          !Array.isArray(option.optionValues) ||
          option.optionValues.length > 500 ||
          option.optionValues.some((item) => typeof item.name !== 'string' || item.name.length > 200),
      ))
  )
    throw new Error('Invalid catalog option axes');
  const variantsCount = value.variantsCount ?? undefined;
  if (
    variantsCount !== undefined &&
    (!Number.isSafeInteger(variantsCount.count) ||
      variantsCount.count < value.variants.nodes.length ||
      (variantsCount.precision !== 'EXACT' && variantsCount.precision !== 'AT_LEAST'))
  )
    throw new Error('Invalid catalog variant count');
  const images: { revisionId: string; image: CatalogImage }[] = [];
  if (value.media !== undefined) {
    if (
      !Array.isArray(value.media.nodes) ||
      value.media.nodes.length > 100 ||
      typeof value.media.pageInfo?.hasNextPage !== 'boolean'
    )
      throw new Error('Invalid catalog media connection');
    for (const media of value.media.nodes) {
      if (typeof media.__typename !== 'string') throw new Error('Invalid catalog media kind');
      if (media.__typename !== 'MediaImage') continue;
      const projected = image(media.image ?? null);
      if (!projected?.id) continue;
      const number = projected.id.split('/').at(-1);
      const revisionId = `image_${number}`;
      if (images.some((item) => item.revisionId === revisionId)) throw new Error('Duplicate catalog image identity');
      images.push({ revisionId, image: projected });
    }
  }
  return {
    id: value.id,
    title: value.title,
    ...(value.handle === undefined ? {} : { handle: String(value.handle) }),
    status: value.status as CatalogProduct['status'],
    ...(value.isGiftCard === true ? { isGiftCard: true as const } : {}),
    image: image(value.featuredMedia?.preview?.image ?? null),
    variants: value.variants.nodes.map((variant) => {
      if (!variantGid.test(variant.id) || typeof variant.title !== 'string') throw new Error('Invalid catalog variant');
      const selectedOptions = variant.selectedOptions ?? [];
      if (
        !Array.isArray(selectedOptions) ||
        selectedOptions.length > 10 ||
        selectedOptions.some(
          (item) =>
            !item ||
            typeof item.name !== 'string' ||
            typeof item.value !== 'string' ||
            item.name.length > 200 ||
            item.value.length > 200,
        )
      )
        throw new Error('Invalid catalog variant options');
      return {
        id: variant.id,
        title: variant.title,
        selectedOptions: selectedOptions.map(({ name, value, optionValue }) => {
          const color = optionValue?.swatch?.color;
          return {
            name,
            value,
            ...(typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color) ? { swatch: { color } } : {}),
          };
        }),
        image: image(variant.image),
      };
    }),
    variantsTruncated: value.variants.pageInfo.hasNextPage,
    ...(variantsCount === undefined
      ? {}
      : {
          variantsCount: {
            count: variantsCount.count,
            precision: variantsCount.precision as 'EXACT' | 'AT_LEAST',
          },
        }),
    ...(value.options === undefined
      ? {}
      : {
          options: value.options.map((option) => ({
            id: option.id,
            name: option.name,
            values: option.optionValues.map((item) => item.name),
          })),
        }),
    ...(value.media === undefined ? {} : { images, imagesTruncated: value.media.pageInfo.hasNextPage }),
    ...(value.onlineStoreUrl === undefined ? {} : { onlineStoreUrl: storePage(value.onlineStoreUrl) }),
    ...(value.onlineStorePreviewUrl === undefined
      ? {}
      : { onlineStorePreviewUrl: storePage(value.onlineStorePreviewUrl) }),
    ...(value.tags === undefined ? {} : { tags: [...value.tags] }),
    ...(value.collections === undefined
      ? {}
      : {
          collections: value.collections.nodes.map((item) => ({ ...item })),
          collectionsTruncated: value.collections.pageInfo.hasNextPage,
        }),
  };
}

/** A product read without its variants. */
const projectRow = (value: Omit<RawProduct, 'variants'>) =>
  project({ ...value, variants: { nodes: [], pageInfo: { hasNextPage: true } } }, 0);

/** Case and accents do not matter in a search. */
const searchable = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

// Admin 2026-10 Product.variants is a connection; 250 plus hasNextPage bounds support.
// https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Product
const availabilityQuery = `query InsigniaAvailabilityProduct($id: ID!) {
  product(id: $id) { id status variants(first: 250) { nodes { id } pageInfo { hasNextPage } } }
}`;
export function createCatalogReader(transport: CatalogTransport) {
  /** One node per product number, in order; null for a product this shop does not have. */
  async function byNumber<T extends { id: string }>(
    operation: 'rows' | 'search',
    productNumbers: readonly string[],
    max: number,
  ): Promise<(T | null)[]> {
    if (
      productNumbers.length > max ||
      productNumbers.some((number) => !/^[1-9][0-9]{0,19}$/.test(number)) ||
      new Set(productNumbers).size !== productNumbers.length
    )
      throw new Error('Invalid product numbers');
    if (!productNumbers.length) return [];
    const ids = productNumbers.map((number) => `gid://shopify/Product/${number}`);
    const nodes = (await transport.read<{ nodes: (T | null)[] }>(operation, { ids }))?.nodes;
    if (
      !Array.isArray(nodes) ||
      nodes.length !== ids.length ||
      nodes.some((node, index) => node !== null && node?.id !== ids[index])
    )
      throw new CatalogReadError('invalid_shape', 'Invalid catalog products');
    return nodes;
  }
  return {
    /** Table rows for up to 20 product numbers, in order, without variants. A deleted product is left out. */
    async rows(productNumbers: readonly string[]): Promise<CatalogProduct[]> {
      const nodes = await byNumber<Omit<RawProduct, 'variants'>>('rows', productNumbers, 20);
      return nodes.flatMap((node) => (node ? [projectRow(node)] : []));
    },
    /** Which of up to 50 product numbers have every word in their title, vendor, type or tags. */
    async matching(productNumbers: readonly string[], query: string): Promise<Set<string>> {
      const words = searchable(query).split(/\s+/).filter(Boolean);
      const nodes = await byNumber<{ id: string; title: string; vendor: string; productType: string; tags: string[] }>(
        'search',
        productNumbers,
        50,
      );
      return new Set(
        productNumbers.filter((_, index) => {
          const node = nodes[index];
          if (!node) return false;
          const text = searchable([node.title, node.vendor, node.productType, ...node.tags].join('\n'));
          return words.every((word) => text.includes(word));
        }),
      );
    },
    async availabilityProduct(
      productId: string,
    ): Promise<{ id: string; status: CatalogProduct['status']; variantIds: string[] } | null> {
      if (!/^gid:\/\/shopify\/Product\/[1-9][0-9]{0,19}$/.test(productId)) throw new Error('Invalid product ID');
      const response = await transport.read<{
        product: {
          id: string;
          status: string;
          variants: { nodes: { id: string }[]; pageInfo: { hasNextPage: boolean } };
        } | null;
      }>('availability', { id: productId });
      if (!response || !Object.hasOwn(response, 'product'))
        throw new CatalogReadError('invalid_shape', 'Invalid availability product');
      if (response.product === null) return null;
      const product = response.product;
      if (
        !product ||
        product.id !== productId ||
        !['ACTIVE', 'DRAFT', 'ARCHIVED', 'UNLISTED'].includes(product.status) ||
        !Array.isArray(product.variants?.nodes) ||
        product.variants.nodes.length > 250 ||
        product.variants.pageInfo?.hasNextPage !== false ||
        product.variants.nodes.some(
          (variant) =>
            !variant ||
            typeof variant.id !== 'string' ||
            !/^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/.test(variant.id),
        ) ||
        new Set(product.variants.nodes.map((variant) => variant.id)).size !== product.variants.nodes.length
      )
        throw new CatalogReadError('invalid_shape', 'Invalid or incomplete availability product');
      return {
        id: product.id,
        status: product.status as CatalogProduct['status'],
        variantIds: product.variants.nodes.map((variant) => variant.id),
      };
    },
    async productIdentity(productId: string): Promise<CatalogProductIdentity> {
      if (!productGid.test(productId)) throw new Error('Invalid product ID');
      const response = await transport.read<{
        product: { id: string; title?: unknown; isGiftCard?: unknown } | null;
        shop: { currencyCode: string };
      }>('identity', { id: productId });
      if (!response || !Object.hasOwn(response, 'product')) throw new Error('Invalid catalog response');
      if (!/^[A-Z]{3}$/.test(response.shop?.currencyCode ?? '')) throw new Error('Invalid shop currency');
      const product = response.product;
      if (product !== null && (!product || typeof product.id !== 'string' || !productGid.test(product.id)))
        throw new Error('Invalid catalog product');
      return {
        product:
          product === null
            ? null
            : {
                id: product.id,
                ...(typeof product.title === 'string' ? { title: product.title } : {}),
                ...(product.isGiftCard === true ? { isGiftCard: true as const } : {}),
              },
        shopCurrency: response.shop.currencyCode,
      };
    },
    /**
     * #945: which of these product numbers the shop still has. Only a null node is a deleted product. The answer
     * must name `shopGid` and list exactly one node per id, in order; anything else is a failed read.
     */
    async productPresence(
      shopGid: string,
      productNumbers: readonly string[],
    ): Promise<{ deleted: string[]; present: string[] }> {
      if (
        !/^gid:\/\/shopify\/Shop\/[1-9][0-9]{0,19}$/.test(shopGid) ||
        productNumbers.length < 1 ||
        productNumbers.length > 100 ||
        productNumbers.some((number) => !/^[1-9][0-9]{0,19}$/.test(number)) ||
        new Set(productNumbers).size !== productNumbers.length
      )
        throw new Error('Invalid product presence request');
      const ids = productNumbers.map((number) => `gid://shopify/Product/${number}`);
      const response = await transport.read<{ shop: { id: string } | null; nodes: ({ id?: string } | null)[] }>(
        'presence',
        { ids },
      );
      if (response?.shop?.id !== shopGid) throw new CatalogReadError('invalid_shape', 'Product presence shop mismatch');
      const nodes = response.nodes;
      if (
        !Array.isArray(nodes) ||
        nodes.length !== ids.length ||
        nodes.some((node, index) => node !== null && node?.id !== ids[index])
      )
        throw new CatalogReadError('invalid_shape', 'Invalid product presence');
      const deleted: string[] = [];
      const present: string[] = [];
      nodes.forEach((node, index) => {
        (node === null ? deleted : present).push(productNumbers[index] as string);
      });
      return { deleted, present };
    },
    async shopCurrency(): Promise<string> {
      const response = await transport.read<{ shop: { currencyCode: string } }>('currency', {});
      if (!/^[A-Z]{3}$/.test(response?.shop?.currencyCode ?? '')) throw new Error('Invalid shop currency');
      return response.shop.currencyCode;
    },
    /** The store's whole catalog by title, without variants. */
    async list(input: { after?: string; search?: string; first?: number } = {}) {
      const first = input.first ?? 20;
      if (
        !Number.isSafeInteger(first) ||
        first < 1 ||
        first > 20 ||
        (input.after !== undefined && input.after.length > 512) ||
        (input.search !== undefined && input.search.length > 128)
      )
        throw new Error('Invalid catalog pagination');
      const response = await transport.read<{
        products: {
          nodes: Omit<RawProduct, 'variants'>[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      }>('list', { first, after: input.after ?? null, search: input.search ?? null });
      if (
        !response?.products ||
        !Array.isArray(response.products.nodes) ||
        response.products.nodes.length > first ||
        typeof response.products.pageInfo?.hasNextPage !== 'boolean' ||
        (response.products.pageInfo.hasNextPage &&
          (typeof response.products.pageInfo.endCursor !== 'string' ||
            response.products.pageInfo.endCursor.length === 0 ||
            response.products.pageInfo.endCursor.length > 512))
      )
        throw new Error('Invalid catalog response');
      const products = response.products.nodes.map((item) => projectRow(item));
      if (new Set(products.map((item) => item.id)).size !== products.length)
        throw new Error('Duplicate catalog product identity');
      return {
        products,
        nextCursor: response.products.pageInfo.hasNextPage ? response.products.pageInfo.endCursor : null,
      };
    },
    async get(productId: string): Promise<CatalogProduct | null> {
      if (!productGid.test(productId)) throw new Error('Invalid product ID');
      let after: string | null = null;
      let product: CatalogProduct | null = null;
      const seenVariants = new Set<string>();
      const seenCursors = new Set<string>();
      // At most 500 variants, as before: pages of 100, 150, 150 and 100, and never more than four calls.
      for (let page = 0; page < 4; page++) {
        const first = Math.min(continuationVariants, 500 - seenVariants.size);
        const response: { product: RawProduct | null } = await transport.read<{ product: RawProduct | null }>(
          after === null ? 'detail' : 'variants',
          after === null ? { id: productId, after } : { id: productId, after, first },
        );
        if (!response || !Object.hasOwn(response, 'product')) throw new Error('Invalid catalog response');
        if (!response.product) {
          if (product) throw new Error('Catalog product disappeared during pagination');
          return null;
        }
        const slice = project(response.product, after === null ? 100 : first);
        if (slice.id !== productId || (product && (slice.title !== product.title || slice.status !== product.status)))
          throw new Error('Catalog product identity mismatch');
        if (!product) product = { ...slice, variants: [] };
        for (const variant of slice.variants) {
          if (seenVariants.has(variant.id)) throw new Error('Duplicate catalog variant identity');
          seenVariants.add(variant.id);
          product.variants.push(variant);
        }
        if (!slice.variantsTruncated) {
          product.variantsTruncated = false;
          return product;
        }
        const cursor: string | null | undefined = response.product.variants.pageInfo.endCursor;
        if (!cursor || cursor.length > 512 || seenCursors.has(cursor)) throw new Error('Invalid variant pagination');
        seenCursors.add(cursor);
        after = cursor;
      }
      if (!product) throw new Error('Catalog product missing');
      product.variantsTruncated = true;
      return product;
    },
  };
}

/** The admin constructs it after online staff authorization and active-installation binding. The worker's presence
 * sweep (#945) constructs it with the shop's offline token for its read-only `presence` query, as the worker's
 * other Admin reads use that token. */
export function createCatalogTransport(input: {
  shop: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
}): CatalogTransport {
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(input.shop) || !input.accessToken)
    throw new Error('Invalid catalog transport scope');
  return {
    async read<T>(operation: CatalogOperation, variables: Record<string, unknown>): Promise<T> {
      const query =
        operation === 'availability'
          ? availabilityQuery
          : operation === 'list'
            ? listQuery
            : operation === 'detail'
              ? detailQuery
              : operation === 'variants'
                ? variantsQuery
                : operation === 'identity'
                  ? identityQuery
                  : operation === 'presence'
                    ? presenceQuery
                    : operation === 'rows'
                      ? rowsQuery
                      : operation === 'search'
                        ? searchQuery
                        : currencyQuery;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      return withAdminDeadline(
        async (signal) => {
          const body = JSON.stringify({ query, variables });
          let response: Response;
          try {
            response = await (input.fetchImpl ?? fetch)(
              `https://${input.shop}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': input.accessToken },
                body,
                signal,
              },
            );
          } catch (error) {
            if (signal.aborted) throw error;
            throw new ShopifyAdminUnavailableError('Catalog read failed', 'network');
          }
          if (!response.ok) await response.body?.cancel().catch(() => {});
          if (transientStatus(response.status))
            throw new ShopifyAdminUnavailableError(
              'Catalog read failed',
              response.status === 429 ? 'throttled' : 'http_5xx',
            );
          if (!response.ok) throw new CatalogReadError('http_error', 'Catalog read failed', response.status);
          reader = response.body?.getReader();
          if (!reader) throw new CatalogReadError('missing_body', 'Catalog response body missing');
          const chunks: Uint8Array[] = [];
          let bytes = 0;
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              bytes += part.value.byteLength;
              if (bytes > 1_000_000) throw new CatalogReadError('too_large', 'Catalog response too large');
              chunks.push(part.value);
            }
          } catch (error) {
            void reader.cancel().catch(() => {});
            if (error instanceof CatalogReadError || signal.aborted) throw error;
            throw new ShopifyAdminUnavailableError('Catalog read failed', 'network');
          } finally {
            reader.releaseLock();
          }
          const buffer = new Uint8Array(bytes);
          let offset = 0;
          for (const chunk of chunks) {
            buffer.set(chunk, offset);
            offset += chunk.byteLength;
          }
          let payload: unknown;
          try {
            payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
          } catch {
            throw new CatalogReadError('invalid_json', 'Catalog JSON response invalid');
          }
          const errors = (payload as { errors?: unknown } | null)?.errors;
          if (graphqlThrottled(errors)) throw new ShopifyAdminUnavailableError('Catalog read throttled', 'throttled');
          if (graphqlInternalError(errors))
            throw new ShopifyAdminUnavailableError('Catalog read failed', 'internal_server_error');
          if (errors !== undefined) throw new CatalogReadError('graphql_error', 'Catalog GraphQL response invalid');
          if (!payload || typeof payload !== 'object' || (payload as { data?: unknown }).data === undefined)
            throw new CatalogReadError('invalid_shape', 'Catalog GraphQL response invalid');
          return (payload as { data: T }).data;
        },
        'Catalog read',
        () => {
          void reader?.cancel().catch(() => {});
        },
      );
    },
  };
}
