import { graphqlRequest } from './fixture-assertions.js';

// Answers an aliased document by asking a per-document store once per field. As in Shopify, any failed part
// fails the whole document; mutations pass through.
const PRODUCT_PART = 'query InsigniaAvailabilityV3Product($productId:ID!) { node(id:$productId) }';
const ANCHOR_PART =
  'query InsigniaAvailabilityV3Anchor($publicationId:ID!, $productQuery:String!) { publication(id:$publicationId) }';

export type AliasedFetch = typeof fetch & { documents: { query: string; variables: Record<string, unknown> }[] };

export function aliased(serial: typeof fetch): AliasedFetch {
  const documents: AliasedFetch['documents'] = [];
  const impl = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = graphqlRequest(String(init?.body));
    if (request.query.startsWith('mutation')) return serial(url, init);
    documents.push(request);
    const parts: { key: string; body: unknown }[] = [];
    if (request.variables.productId !== undefined)
      parts.push({ key: 'node', body: { query: PRODUCT_PART, variables: { productId: request.variables.productId } } });
    for (const [key, publicationId] of Object.entries(request.variables))
      if (/^a[0-9]+$/.test(key))
        parts.push({
          key,
          body: { query: ANCHOR_PART, variables: { publicationId, productQuery: request.variables.productQuery } },
        });
    const data: Record<string, unknown> = {};
    for (const part of parts) {
      const response = await serial(url, { ...init, body: JSON.stringify(part.body) });
      const text = await response.text();
      let body: { data?: Record<string, unknown> | null; errors?: unknown } | null = null;
      try {
        body = JSON.parse(text);
      } catch {}
      if (response.status !== 200 || !body?.data || body.errors !== undefined)
        return new Response(text, { status: response.status });
      if (!('shop' in data)) {
        data.shop = body.data.shop;
        data.currentAppInstallation = body.data.currentAppInstallation;
      }
      data[part.key] = part.key === 'node' ? body.data.node : body.data.publication;
    }
    return Response.json({ data });
  }) as typeof fetch;
  return Object.assign(impl, { documents });
}
