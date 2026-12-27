import { describe, expect, it, vi } from 'vitest';
import { createAdminOnlineIdentity, MIN_INSTALLATION_ATTEMPT_MS } from '../src/admin-online-identity.js';
import { createCatalogTransport } from '../src/catalog.js';
import { createOrderPresentationTransport } from '../src/orders/order-presentation.js';
import { readMarketVariantAvailability } from '../src/storefront/market-availability.js';
import { readVariantAvailability } from '../src/storefront/variant-availability.js';

const shop = 'synthetic.myshopify.com';
const accessToken = 'synthetic-token';
const target = {
  shopId: 'tenant',
  installationGeneration: '1',
  productId: 'gid://shopify/Product/111',
  variantIds: ['gid://shopify/ProductVariant/222'],
};
const clock = () => new Date('2026-12-15T12:00:00Z');
const credentials = {
  acquire: async () => ({
    kind: 'usable' as const,
    shopDomain: shop,
    accessToken,
    accessExpiresAt: new Date(+clock() + 60_000),
  }),
};
const bytes = Buffer.from(
  `\uFEFF${JSON.stringify({
    data: {
      label: 'Blå',
      shop: { id: 'gid://shopify/Shop/7', myshopifyDomain: shop, ianaTimezone: 'UTC' },
      currentAppInstallation: { id: 'gid://shopify/AppInstallation/9', accessScopes: [] },
      nodes: [
        { id: target.variantIds[0], availableForSale: true, product: { id: target.productId, status: 'ACTIVE' } },
      ],
    },
  })}`,
);
const split = bytes.indexOf('å') + 1;
const installed = { installationId: 'gid://shopify/AppInstallation/9' };
const available = { variants: [{ id: target.variantIds[0], available: true }] };
const badShape = { kind: 'invalid_provider_shape' };
const unavailable = { kind: 'provider_unavailable' };
const timeout = { reason: 'timeout' };
const label = { label: 'Blå' };

const clients = [
  {
    name: 'catalog',
    read: (fetchImpl: typeof fetch) => createCatalogTransport({ shop, accessToken, fetchImpl }).read('list', {}),
    limit: 1_000_000,
    value: label,
    invalidJson: { kind: 'invalid_json' },
    oversize: { kind: 'too_large' },
    deadline: timeout,
  },
  {
    name: 'order presentation',
    read: (fetchImpl: typeof fetch) => createOrderPresentationTransport({ shop, accessToken, fetchImpl }).read({}),
    limit: 1_000_000,
    value: label,
    invalidJson: { message: 'Order presentation JSON response invalid' },
    oversize: { message: 'Order presentation response too large' },
    deadline: timeout,
    awaitsCancel: true,
  },
  {
    name: 'installation lookup',
    read: (fetchImpl: typeof fetch) =>
      createAdminOnlineIdentity({
        apiKey: 'key',
        apiSecret: 'secret',
        hostName: 'example.test',
        fetchImpl,
      }).readInstallation({ shop, accessToken }, MIN_INSTALLATION_ATTEMPT_MS),
    limit: 32_000,
    value: installed,
    invalidJson: { stage: 'INSTALLATION_PROVIDER_SHAPE_OR_IDENTITY_MISMATCH' },
    oversize: { stage: 'INSTALLATION_PROVIDER_READ_FAILED', transient: false },
    deadline: { providerCode: 'TIMEOUT', transient: true },
    deadlineMs: MIN_INSTALLATION_ATTEMPT_MS,
    awaitsCancel: true,
  },
  {
    name: 'Admin variant availability',
    read: (fetchImpl: typeof fetch) => readVariantAvailability(target, { credentials, fetchImpl, clock }),
    limit: 128 * 1024,
    value: available,
    invalidJson: badShape,
    oversize: badShape,
    deadline: unavailable,
  },
  {
    name: 'Storefront Market availability',
    read: (fetchImpl: typeof fetch) =>
      readMarketVariantAvailability(
        { ...target, country: 'NL' },
        { storefront: { shopDomain: shop, accessToken }, fetchImpl, clock },
      ),
    limit: 128 * 1024,
    value: { kind: 'observed', snapshot: available },
    invalidJson: badShape,
    oversize: badShape,
    deadline: unavailable,
  },
];

function responseStream(chunks: Uint8Array[], cancel?: () => Promise<void> | void) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (!cancel) controller.close();
    },
    cancel,
  });
}

function stalledCancellation() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { cancel: vi.fn(() => pending), release };
}

describe.each(clients)('$name response stream', (client) => {
  it('accepts the exact byte cap with a BOM and UTF-8 split across chunks', async () => {
    const stream = responseStream([
      bytes.subarray(0, split),
      bytes.subarray(split),
      Buffer.alloc(client.limit - bytes.length, 32),
    ]);
    await expect(client.read(async () => new Response(stream))).resolves.toMatchObject(client.value);
    expect(stream.locked).toBe(false);
  });

  it('rejects invalid UTF-8 even when replacement characters would make valid JSON', async () => {
    const invalid = Buffer.from(bytes);
    invalid[split] = 0xff;
    const stream = responseStream([invalid]);
    await expect(client.read(async () => new Response(stream))).rejects.toMatchObject(client.invalidJson);
    expect(stream.locked).toBe(false);
  });

  it('cancels a stream one byte over its cap with the transport’s cancellation timing', async () => {
    vi.useFakeTimers();
    const { cancel, release } = stalledCancellation();
    const stream = responseStream([Buffer.alloc(client.limit, 32), Buffer.from(' ')], cancel);
    try {
      const failure = vi.fn((error: unknown) => error);
      const outcome = client.read(async () => new Response(stream)).catch(failure);
      await vi.advanceTimersByTimeAsync(0);
      expect(cancel).toHaveBeenCalledOnce();
      expect(failure.mock.calls).toHaveLength(client.awaitsCancel ? 0 : 1);
      release();
      await expect(outcome).resolves.toMatchObject(client.oversize);
      expect(stream.locked).toBe(false);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it('releases an unfinished body on deadline even when the stream stalls on cancellation', async () => {
    vi.useFakeTimers();
    const { cancel, release } = stalledCancellation();
    const stream = responseStream([bytes.subarray(0, split)], cancel);
    try {
      const assertion = expect(client.read(async () => new Response(stream))).rejects.toMatchObject(client.deadline);
      const deadlineMs = client.deadlineMs ?? 10_000;
      await vi.advanceTimersByTimeAsync(deadlineMs - 1);
      expect(stream.locked).toBe(true);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await assertion;
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBe(false);
    } finally {
      release();
      vi.useRealTimers();
    }
  });
});
