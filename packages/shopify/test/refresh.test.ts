import { describe, expect, test, vi } from 'vitest';
import { createShopifyOfflineRefreshTransport, ShopifyRefreshError } from '../src/refresh.js';
import { required } from './fixture-assertions.js';

const configuration = { clientId: 'synthetic-client-id', clientSecret: 'synthetic-client-secret' };
const request = { shopDomain: 'test-shop.myshopify.com', refreshToken: 'synthetic-refresh-old' };
const valid = {
  access_token: 'synthetic-access-new',
  refresh_token: 'synthetic-refresh-new',
  expires_in: 3100,
  refresh_token_expires_in: 86400,
  scope: 'read_products,write_products',
};

describe('Shopify expiring offline refresh transport', () => {
  test('posts only to validated shop OAuth endpoint, parses provider lifetimes and scope', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(valid));
    const transport = createShopifyOfflineRefreshTransport({
      ...configuration,
      fetchImpl,
      now: () => new Date('2026-09-29T12:00:00Z'),
    });
    const result = await transport.refresh(request);
    expect(result).toEqual({
      schemaVersion: 'm3-offline-credential-v1',
      accessToken: valid.access_token,
      refreshToken: valid.refresh_token,
      accessExpiresAt: new Date('2026-09-29T12:51:40Z'),
      refreshExpiresAt: new Date('2026-09-30T12:00:00Z'),
      scopes: valid.scope,
    });
    const [url, rawInit] = required(fetchImpl.mock.calls[0]);
    const init = required(rawInit);
    expect(url).toBe('https://test-shop.myshopify.com/admin/oauth/access_token');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'content-type': 'application/x-www-form-urlencoded' });
    const form = new URLSearchParams(init.body as string);
    expect(Object.fromEntries(form)).toEqual({
      client_id: configuration.clientId,
      client_secret: configuration.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: request.refreshToken,
    });
  });

  test('rejects endpoint host injection before network request', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const transport = createShopifyOfflineRefreshTransport({ ...configuration, fetchImpl });
    await expect(
      transport.refresh({ ...request, shopDomain: 'test-shop.myshopify.com.evil.test' }),
    ).rejects.toMatchObject({ kind: 'invalid_request' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test.each([
    [429, {}, 'rate_limited'],
    [502, {}, 'server_failure'],
    [503, { error: 'invalid_request' }, 'server_failure'],
    [401, { error: 'invalid_request' }, 'terminal_invalid_refresh'],
    [200, { ...valid, refresh_token: undefined }, 'malformed_response'],
    [200, { ...valid, expires_in: 0 }, 'malformed_response'],
    // #790: an undocumented 400/401/403 refusal is terminal only when it names an OAuth error code.
    [400, { error: 'invalid_request' }, 'terminal_refused'],
    [400, { error: 'invalid_grant' }, 'terminal_refused'],
    [401, { error: 'invalid_grant' }, 'terminal_refused'],
    [403, { error: 'invalid_grant' }, 'terminal_refused'],
    // No parsed OAuth error code: an edge, proxy or allowlist answer says nothing about this credential.
    [400, {}, 'unexpected_status'],
    [401, {}, 'unexpected_status'],
    [403, {}, 'unexpected_status'],
    [401, { error: '' }, 'unexpected_status'],
    [401, { error: 42 }, 'unexpected_status'],
    [401, { error: 'Invalid API key or access token' }, 'unexpected_status'],
    // Lowercase but with spaces: a message, not an OAuth code.
    [400, { error: 'invalid grant' }, 'unexpected_status'],
    [401, { error: 'invalid api key or access token' }, 'unexpected_status'],
    [400, [], 'unexpected_status'],
    [401, null, 'unexpected_status'],
    // Not about this credential: the app's own client credentials.
    [401, { error: 'invalid_client' }, 'unexpected_status'],
    [400, { error: 'unauthorized_client' }, 'unexpected_status'],
    [403, { error: 'invalid_client' }, 'unexpected_status'],
    [404, { error: 'invalid_request' }, 'unexpected_status'],
    [302, {}, 'unexpected_status'],
  ] as const)('classifies HTTP %i response %# as %s', async (status, data, kind) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(data, { status }));
    const transport = createShopifyOfflineRefreshTransport({ ...configuration, fetchImpl });
    // A refusal keeps Shopify's status (never its body); a malformed success has none.
    await expect(transport.refresh(request)).rejects.toMatchObject({
      kind,
      status: status === 200 ? undefined : status,
    });
  });

  test.each([
    [400, 'unexpected_status'],
    [401, 'unexpected_status'],
    [403, 'unexpected_status'],
  ] as const)('classifies a non-JSON HTTP %i refusal as %s', async (status, kind) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('<html>Bad request</html>', { status }));
    const transport = createShopifyOfflineRefreshTransport({ ...configuration, fetchImpl });
    const error = await transport.refresh(request).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ kind, status });
    expect(String(error)).not.toContain('Bad request');
  });

  test.each([400, 401, 403])('classifies an empty HTTP %i refusal as non-terminal', async (status) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status }));
    const transport = createShopifyOfflineRefreshTransport({ ...configuration, fetchImpl });
    await expect(transport.refresh(request)).rejects.toMatchObject({ kind: 'unexpected_status', status });
  });

  test('classifies an oversize OAuth refusal body as non-terminal without reading past the bound', async () => {
    const body = JSON.stringify({ error: 'invalid_grant', padding: 'x'.repeat(17 * 1024) });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body, { status: 401 }));
    const transport = createShopifyOfflineRefreshTransport({ ...configuration, fetchImpl });
    await expect(transport.refresh(request)).rejects.toMatchObject({ kind: 'unexpected_status', status: 401 });
  });

  test('classifies a refusal whose body never finishes before the deadline as non-terminal', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":"invalid_'));
          init?.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
        },
      });
      return new Response(stream, { status: 400 });
    });
    const transport = createShopifyOfflineRefreshTransport({ ...configuration, fetchImpl, timeoutMs: 100 });
    await expect(transport.refresh(request)).rejects.toMatchObject({ kind: 'unexpected_status', status: 400 });
  });

  test('network loss remains retryable and exceptions do not include token material', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error('network failure synthetic-refresh-old');
    });
    const transport = createShopifyOfflineRefreshTransport({ ...configuration, fetchImpl });
    const error = await transport.refresh(request).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ShopifyRefreshError);
    expect(error).toMatchObject({ kind: 'network_or_timeout' });
    expect(String(error)).not.toContain('synthetic-refresh-old');
  });

  test('bounds success bodies before JSON parsing', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('x'.repeat(17 * 1024), { status: 200 }));
    const transport = createShopifyOfflineRefreshTransport({ ...configuration, fetchImpl });
    await expect(transport.refresh(request)).rejects.toMatchObject({ kind: 'malformed_response' });
  });
});
