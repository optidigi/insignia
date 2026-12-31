import { createHash } from 'node:crypto';
import { releaseCartCapacity } from '@insignia/contracts';
import { describe, expect, it, vi } from 'vitest';
import { artworkManifest, artworkRow } from '../../test/artwork-fixtures.js';
import { config, group, now, quoteFixture, request } from '../../test/quote-fixture.js';
import { createArtworkUsabilityPort } from '../artwork/artwork.js';
import {
  type AcceptedQuote,
  acceptQuote,
  localDay,
  normalizeMarketId,
  proposeQuote,
  type QuoteAuthorityPorts,
  quoteRequestDigest,
} from './accept-quote.js';
import { materialHash } from './material.js';

describe('acceptQuote', () => {
  it('admits new Free quotes only for the chosen product and preserves an exact accepted replay', async () => {
    const { ports, saved } = quoteFixture();
    const tenant = await ports.tenant.getActive('shop', '1');
    if (!tenant) throw new Error('fixture tenant unavailable');
    const entitlement = await ports.entitlement.getFresh(tenant);
    vi.mocked(ports.entitlement.getFresh).mockResolvedValue({ ...entitlement, includedProductIds: ['product'] });
    const original = await acceptQuote(request, ports);
    vi.mocked(ports.store.findCompleted).mockImplementation(async ({ idempotencyKey }) =>
      idempotencyKey === request.idempotencyKey ? original : null,
    );
    vi.mocked(ports.entitlement.getFresh).mockResolvedValue({
      ...entitlement,
      includedProductIds: ['different-product'],
    });
    const replay = await acceptQuote(request, ports);
    expect(replay.quote).toEqual(original.quote);
    await expect(acceptQuote({ ...request, idempotencyKey: 'tier-changed-key' }, ports)).rejects.toMatchObject({
      code: 'ENTITLEMENT_DENIED',
    });
    expect(saved).toHaveLength(1);
  });
  it.each([
    ['JPY', 0, '1500.0', '300', '1800', '3600'],
    ['KWD', 3, '1.5', '0.305', '1805', '3610'],
    ['IDR', 2, '150000.0', '25000.00', '17500000', '35000000'],
  ])('prices %s exactly in its own %i decimals', async (currency, exponent, base, surcharge, unit, total) => {
    const { ports } = quoteFixture();
    const shop = await ports.shop.getContext({} as never);
    const [variant] = await ports.catalog.resolveVariantContext({} as never);
    if (!shop || !variant) throw new Error('fixture unavailable');
    ports.shop.getContext = async () => ({ ...shop, currency });
    ports.catalog.resolveVariantContext = async () => [{ ...variant, amount: base, currencyCode: currency }];
    ports.currency = { exponent: () => exponent };
    const priced = structuredClone(config);
    priced.shopCurrency = currency;
    for (const rule of priced.pricingRules) rule.rate.amount.shopDecimal = surcharge;
    ports.publication.getEffective = async () => ({ config: priced, configId: 'cfg', operationId: 'op' });
    const { economics } = await proposeQuote(request, ports).then(({ quote }) => quote);
    expect(economics.lines.map((line) => line.unitPriceMinor)).toEqual([unit]);
    expect(economics.totalMinor).toBe(total);
  });
  it('default issuance rejects advanced setup pricing without a profile switch', async () => {
    const { ports, saved } = quoteFixture();
    const rule = config.pricingRules[0];
    if (!rule) throw new Error('fixture rule missing');
    vi.mocked(ports.publication.getEffective).mockResolvedValue({
      config: {
        ...config,
        pricingRules: [{ ...rule, id: 'setup', scope: { kind: 'general' }, role: 'setup' }],
      },
      configId: 'cfg',
      operationId: 'op',
    });
    await expect(acceptQuote(request, ports)).rejects.toThrow(/Lean|lean/);
    expect(ports.authorization.issue).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
  });

  it('default issuance rejects usage billing without a profile switch', async () => {
    const { ports, saved } = quoteFixture();
    const tenant = await ports.tenant.getActive('shop', '1');
    if (!tenant) throw new Error('fixture tenant missing');
    const entitlement = await ports.entitlement.getFresh(tenant);
    vi.mocked(ports.entitlement.getFresh).mockResolvedValue({
      ...entitlement,
      qualifyingUsageDisposition: 'REQUIRES_EVENT_TIME',
    });
    await expect(acceptQuote(request, ports)).rejects.toThrow(/recurring-only entitlement required/);
    expect(ports.authorization.issue).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
  });

  it('material comparison ignores refreshed evidence but detects changed allocation at the same total', async () => {
    const { ports } = quoteFixture();
    const original = (await proposeQuote(request, ports)).quote;
    const refreshed = structuredClone(original);
    refreshed.quoteId = '44444444-4444-4444-8444-444444444444';
    refreshed.acceptedAt = '2026-11-02T05:30:00.000Z';
    refreshed.acceptedDate = '2026-11-02';
    refreshed.acceptedDay++;
    refreshed.validThroughDay++;
    refreshed.economics = {
      ...refreshed.economics,
      effectiveAt: refreshed.acceptedAt,
      groups: refreshed.economics.groups.map((entry) => ({
        ...entry,
        variants: entry.variants.map((variant) => ({ ...variant, contextId: 'new-observation' })),
      })),
    };
    refreshed.catalogSnapshots = refreshed.catalogSnapshots.map((entry) => ({
      ...entry,
      observedAt: refreshed.acceptedAt,
      freshUntil: '2026-11-02T05:35:00.000Z',
      correlation: { requestId: 'new' },
    }));
    refreshed.artworkChecks = refreshed.artworkChecks.map((entry) => ({ ...entry, observedAt: refreshed.acceptedAt }));
    refreshed.effectiveRevisions = refreshed.effectiveRevisions.map((entry) => ({
      ...entry,
      operationId: 'new-operation',
    }));
    expect(materialHash(refreshed)).toBe(materialHash(original));
    const changed = structuredClone(refreshed);
    changed.economics = {
      ...changed.economics,
      lines: changed.economics.lines.flatMap((line) => [
        { ...line, quantity: 1, unitOrdinalEnd: 1, unitPriceMinor: '1000', lineTotalMinor: '1000' },
        {
          ...line,
          lineIndex: 1,
          quantity: 1,
          unitOrdinalStart: 2,
          unitOrdinalEnd: 2,
          unitPriceMinor: '1002',
          lineTotalMinor: '1002',
        },
      ]),
    };
    expect(changed.economics.totalMinor).toBe(original.economics.totalMinor);
    expect(materialHash(changed)).not.toBe(materialHash(original));
    expect(materialHash({ ...refreshed, shopTimezone: 'Europe/Amsterdam' })).not.toBe(materialHash(original));
  });

  it('re-proposing an unchanged design minutes later yields the identical material hash', async () => {
    const first = quoteFixture();
    const original = (await proposeQuote(request, first.ports)).quote;
    const later = new Date(+now + 6 * 60_000);
    const second = quoteFixture();
    second.ports.clock = () => later;
    second.ports.ids = { quoteId: () => '55555555-5555-4555-8555-555555555555' };
    vi.mocked(second.ports.publication.getEffective).mockResolvedValue({
      config,
      configId: 'cfg',
      operationId: 'op-2',
    });
    vi.mocked(second.ports.artwork.readUsability).mockImplementation(async (input) =>
      input.choices.map((choice) => ({
        ...choice,
        shopId: input.shopId,
        installationGeneration: input.installationGeneration,
        status: 'usable' as const,
        lastFullyUsableLocalDay: 20760,
        observedAt: later.toISOString(),
      })),
    );
    const snapshot = (await first.ports.catalog.resolveVariantContext({} as never)) as Awaited<
      ReturnType<QuoteAuthorityPorts['catalog']['resolveVariantContext']>
    >;
    const freshSnapshot = snapshot.map((entry) => ({
      ...entry,
      observedAt: new Date(+later - 30_000).toISOString(),
      freshUntil: new Date(+later + 4 * 60_000).toISOString(),
      correlation: { requestId: 'second-observation' },
    }));
    vi.mocked(second.ports.catalog.resolveVariantContext).mockResolvedValue(freshSnapshot);
    const refreshed = (await proposeQuote({ ...request, idempotencyKey: 'second-proposal-key' }, second.ports)).quote;
    expect(refreshed.economics.effectiveAt).not.toBe(original.economics.effectiveAt);
    expect(materialHash(refreshed)).toBe(materialHash(original));

    const repriced = quoteFixture();
    repriced.ports.clock = () => later;
    vi.mocked(repriced.ports.artwork.readUsability).mockImplementation(second.ports.artwork.readUsability);
    vi.mocked(repriced.ports.catalog.resolveVariantContext).mockResolvedValue(
      freshSnapshot.map((entry) => ({ ...entry, amount: '10.50' })),
    );
    const changed = (await proposeQuote({ ...request, idempotencyKey: 'third-proposal-key' }, repriced.ports)).quote;
    expect(materialHash(changed)).not.toBe(materialHash(original));
  });

  it('prepares authoritative pricing without issuing or persisting an accepted offer', async () => {
    const { ports, saved } = quoteFixture();
    const candidate = await proposeQuote(request, ports);
    expect(candidate.quote.economics.totalMinor).toBe('2002');
    expect(candidate.requestDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(candidate.quote.artworkChecks).toHaveLength(1);
    expect(ports.authorization.issue).not.toHaveBeenCalled();
    expect(ports.store.accept).not.toHaveBeenCalled();
    expect(ports.store.findCompleted).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it('proposes display-only pricing without signing readiness, release or Function observation', async () => {
    const { ports, saved } = quoteFixture();
    ports.readiness.observe = vi.fn(async () => ({ assertCurrent: async () => {} }));
    const candidate = await proposeQuote(request, ports);
    expect(candidate.quote.economics.totalMinor).toBe('2002');
    expect(ports.readiness.assertReady).not.toHaveBeenCalled();
    expect(ports.readiness.observe).not.toHaveBeenCalled();
    expect(ports.authorization.issue).not.toHaveBeenCalled();
    expect(ports.store.accept).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it('cached authorization and transactional replay remain bound to verified artwork owner authority', async () => {
    const { ports } = quoteFixture();
    const scope = { shopId: 'shop', installationGeneration: '1', kind: 'guest' as const, ownerHash: 'a'.repeat(64) };
    const row = artworkRow({
      assetId: 'art',
      ownerHash: scope.ownerHash,
      state: 'USABLE',
      manifest: artworkManifest,
      expiresAt: new Date(+now + 7 * 86400000),
    });
    const store = { readUsability: async () => [row] };
    ports.artwork = createArtworkUsabilityPort(store, () => now, scope);
    let cached: Awaited<ReturnType<typeof acceptQuote>> | undefined,
      digest = '';
    vi.mocked(ports.store.accept).mockImplementation(async (input, commit) => {
      if (cached) {
        if (input.requestDigest !== digest) throw new Error('idempotency digest conflict');
        return cached;
      }
      digest = input.requestDigest;
      cached = await commit();
      return cached;
    });
    vi.mocked(ports.store.findCompleted).mockImplementation(async (input) => {
      if (!cached) return null;
      if (input.requestDigest !== digest) throw new Error('idempotency digest conflict');
      return cached;
    });
    const first = await acceptQuote(request, ports);
    expect(await acceptQuote(request, ports)).toEqual(first);
    ports.artwork = createArtworkUsabilityPort(store, () => now, { ...scope, ownerHash: 'b'.repeat(64) });
    await expect(acceptQuote(request, ports)).rejects.toThrow('idempotency digest conflict');
    ports.artwork = createArtworkUsabilityPort(store, () => now, { ...scope, kind: 'merchant' });
    vi.mocked(ports.store.findCompleted).mockResolvedValueOnce(null);
    await expect(acceptQuote(request, ports)).rejects.toThrow('idempotency digest conflict');
    ports.artwork = createArtworkUsabilityPort(store, () => now);
    const reads = vi.mocked(ports.store.findCompleted).mock.calls.length;
    await expect(acceptQuote(request, ports)).rejects.toThrow();
    expect(ports.store.findCompleted).toHaveBeenCalledTimes(reads);
  });

  it('validates actual artwork observations against a post-read clock without changing quote expiry', async () => {
    const { ports } = quoteFixture();
    let tick = +now;
    const clock = () => new Date(tick++);
    ports.clock = clock;
    ports.artwork = createArtworkUsabilityPort(
      {
        readUsability: async () => [
          artworkRow({
            assetId: 'art',
            state: 'USABLE',
            manifest: artworkManifest,
            expiresAt: new Date(+now + 7 * 86400000),
          }),
        ],
      },
      clock,
      { shopId: 'shop', installationGeneration: '1', kind: 'merchant' },
    );
    const accepted = await acceptQuote(request, ports);
    expect(accepted.quote.artworkChecks[0]?.observedAt).not.toBe(accepted.quote.acceptedAt);
    expect(accepted.quote.validThroughDay).toBe(20760);
  });

  it('post-read freshness still rejects future and stale artwork observations before signing', async () => {
    for (const observedAt of [new Date(+now + 1).toISOString(), new Date(+now - 300001).toISOString()]) {
      const { ports } = quoteFixture();
      vi.mocked(ports.artwork.readUsability).mockImplementation(async (input) =>
        input.choices.map((choice) => ({
          ...choice,
          shopId: input.shopId,
          installationGeneration: input.installationGeneration,
          status: 'usable' as const,
          lastFullyUsableLocalDay: 20760,
          observedAt,
        })),
      );
      await expect(acceptQuote(request, ports)).rejects.toThrow('artwork unavailable through complete quote window');
      expect(ports.authorization.issue).not.toHaveBeenCalled();
    }
  });

  it('admits explicit logo-later only under the effective published placement policy', async () => {
    const deferred = {
      ...group,
      design: {
        ...group.design,
        placements: group.design.placements.map((p) => ({
          ...p,
          artwork: { kind: 'deferred' as const, intentId: 'independent-design-nonce' },
        })),
      },
    };
    const { ports } = quoteFixture();
    await expect(acceptQuote({ ...request, groups: [{ group: deferred }] }, ports)).rejects.toThrow();
    expect(ports.artwork.readUsability).not.toHaveBeenCalled();
    vi.mocked(ports.publication.getEffective).mockResolvedValue({
      config: { ...config, placements: config.placements.map((p) => ({ ...p, logoLaterAllowed: true })) },
      configId: 'cfg',
      operationId: 'op',
    });
    const tenant = await ports.tenant.getActive('shop', '1');
    if (!tenant) throw new Error('fixture tenant unavailable');
    const entitlement = await ports.entitlement.getFresh(tenant);
    vi.mocked(ports.entitlement.getFresh).mockResolvedValueOnce({ ...entitlement, allowsDeferredArtwork: false });
    await expect(acceptQuote({ ...request, groups: [{ group: deferred }] }, ports)).rejects.toMatchObject({
      code: 'ENTITLEMENT_DENIED',
    });
    expect(ports.artwork.readUsability).not.toHaveBeenCalled();
    vi.mocked(ports.artwork.readUsability).mockImplementation(async (input) =>
      input.choices.map((choice) => ({
        ...choice,
        shopId: input.shopId,
        installationGeneration: input.installationGeneration,
        status: input.permittedDeferredIntentIds?.includes(choice.id) ? 'usable' : 'unavailable',
        lastFullyUsableLocalDay: 20760,
        observedAt: now.toISOString(),
      })),
    );
    const accepted = await acceptQuote({ ...request, groups: [{ group: deferred }] }, ports);
    expect(accepted.quote.artworkChecks[0]?.kind).toBe('deferred');
  });

  it('admits known country codes and rejects reserved two-letter claims before provider reads', async () => {
    for (const country of ['XX', 'ZZ', 'us']) {
      const { ports } = quoteFixture();
      await expect(acceptQuote({ ...request, country }, ports)).rejects.toThrow(
        /invalid quote request|unsupported country/,
      );
      expect(ports.tenant.getActive).not.toHaveBeenCalled();
    }
    const { ports } = quoteFixture();
    const accepted = await acceptQuote(
      { ...request, country: 'GB' },
      {
        ...ports,
        catalog: {
          resolveStoreConversions: async () => [],
          resolveVariantContext: async () => [
            {
              shopId: 'shop',
              installationGeneration: '1',
              productId: 'product',
              variantId: 'variant',
              productIdVerified: true,
              context: { country: 'GB' },
              amount: '10.00',
              currencyCode: 'USD',
              sourceApiVersion: '2026-07',
              observedAt: '2026-11-01T05:29:00.000Z',
              freshUntil: '2026-11-01T05:34:00.000Z',
              correlation: { requestId: 'synthetic' },
            },
          ],
        },
      },
    );
    expect(accepted.quote.country).toBe('GB');
  });

  it('uses civil dates across New York daylight-saving transitions', () => {
    expect(localDay(new Date('2026-03-08T06:30:00.000Z'), 'America/New_York')).toEqual({
      date: '2026-03-08',
      ordinal: 20520,
    });
    expect(localDay(new Date('2026-11-01T05:30:00.000Z'), 'America/New_York')).toEqual({
      date: '2026-11-01',
      ordinal: 20758,
    });
    expect(localDay(new Date('2026-11-01T06:30:00.000Z'), 'America/New_York')).toEqual({
      date: '2026-11-01',
      ordinal: 20758,
    });
    expect(normalizeMarketId('gid://shopify/Market/42')).toBe('42');
    expect(() => normalizeMarketId('gid://shopify/Market/42/other')).toThrow();
    expect(() => normalizeMarketId('18446744073709551616')).toThrow();
  });

  it('accepts one complete subset using contextual money and a local three-day window', async () => {
    const { ports, saved } = quoteFixture();
    const result = await acceptQuote(request, ports);
    expect(result.quote.economics.totalMinor).toBe('2002');
    expect(result.quote.economics.lines.map((line) => line.unitPriceMinor)).toEqual(['1001']);
    expect(result.quote.economics.groups[0]?.canonicalIdentitySha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.quote.economics.lines[0]?.canonicalIdentitySha256).toBe(
      result.quote.economics.groups[0]?.canonicalIdentitySha256,
    );
    expect(JSON.stringify(result.quote.economics)).not.toContain('canonicalIdentity"');
    expect(result.quote.acceptedDate).toBe('2026-11-01');
    expect(result.quote.validThroughDay - result.quote.acceptedDay).toBe(2);
    expect(result.quote.marketId).toBe('42');
    expect(result.quote.artworkChecks).toHaveLength(1);
    expect(result.quote.artworkChecks[0]?.choiceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(saved).toHaveLength(1);
  });

  it('starts independent shop and subscription reads together during preparation', async () => {
    const { ports } = quoteFixture();
    const tenant = await ports.tenant.getActive('shop', '1');
    if (!tenant) throw new Error('fixture tenant unavailable');
    const entitlement = await ports.entitlement.getFresh(tenant);
    const shop = await ports.shop.getContext(tenant);
    let startShop: () => void = () => {
      throw new Error('fixture not initialized');
    };
    const shopStarted = new Promise<void>((resolve) => {
      startShop = resolve;
    });
    vi.mocked(ports.entitlement.getFresh).mockImplementation(async () => {
      await shopStarted;
      return entitlement;
    });
    vi.mocked(ports.shop.getContext).mockImplementation(async () => {
      startShop();
      return shop;
    });
    const result = await proposeQuote(request, ports);
    expect(result.quote.economics.totalMinor).toBe('2002');
  });

  it('performs every provider read once before the signing fence and only stored/pure checks inside it', async () => {
    const { ports } = quoteFixture();
    const providerCalls = () =>
      [
        ports.shop.getContext,
        ports.catalog.resolveVariantContext,
        ports.entitlement.getFresh,
        ports.publication.getEffective,
        ports.tenant.getActive,
      ].map((port) => vi.mocked(port as () => unknown).mock.calls.length);
    const artworkReads = () => vi.mocked(ports.artwork.readUsability).mock.calls.length;
    const order: string[] = [];
    const assertCurrent = vi.fn(async () => {
      order.push('assert-current');
    });
    ports.readiness.observe = vi.fn(async () => {
      order.push('observe');
      return { assertCurrent };
    });
    let atFence: number[] = [],
      artworkAtFence = 0;
    const accept = ports.store.accept;
    ports.store.accept = async (input, commit) => {
      order.push('fence');
      atFence = providerCalls();
      artworkAtFence = artworkReads();
      return accept(input, commit);
    };
    await acceptQuote(request, ports);
    expect(atFence).toEqual([1, 1, 1, 1, 1]);
    expect(providerCalls()).toEqual(atFence);
    expect(artworkAtFence).toBe(1);
    expect(artworkReads()).toBe(2);
    expect(order).toEqual(['observe', 'fence', 'assert-current']);
    expect(ports.readiness.assertReady).not.toHaveBeenCalled();
    expect(ports.authorization.issue).toHaveBeenCalledTimes(1);
  });

  it('artwork that became unusable after the pre-fence read is expired artwork, refused before signing (#390)', async () => {
    for (const [status, lastFullyUsableLocalDay] of [
      ['unavailable', -1],
      ['usable', 20759],
    ] as const) {
      const { ports, saved } = quoteFixture();
      const accept = ports.store.accept;
      ports.store.accept = async (input, commit) => {
        vi.mocked(ports.artwork.readUsability).mockImplementationOnce(async (read) =>
          read.choices.map((choice) => ({
            ...choice,
            shopId: read.shopId,
            installationGeneration: read.installationGeneration,
            status,
            lastFullyUsableLocalDay,
            observedAt: now.toISOString(),
          })),
        );
        return accept(input, commit);
      };
      await expect(acceptQuote(request, ports)).rejects.toMatchObject({
        name: 'BuyerRejectedError',
        code: 'ARTWORK_EXPIRED',
      });
      expect(ports.authorization.issue).not.toHaveBeenCalled();
      expect(saved).toHaveLength(0);
    }
  });

  it('without a two-phase observation, runs the complete readiness check inside the signing fence', async () => {
    const { ports } = quoteFixture();
    let inside = false;
    const accept = ports.store.accept;
    ports.store.accept = (input, commit) =>
      accept(input, async () => {
        inside = true;
        try {
          return await commit();
        } finally {
          inside = false;
        }
      });
    vi.mocked(ports.readiness.assertReady).mockImplementation(async () => {
      expect(inside).toBe(true);
    });
    const accepted = await acceptQuote(request, ports);
    expect(ports.readiness.assertReady).toHaveBeenCalledTimes(1);
    expect(ports.readiness.assertReady).toHaveBeenCalledWith({ quote: accepted.quote });
  });

  it('fails closed inside the fence when the readiness observation is no longer current', async () => {
    const { ports, saved } = quoteFixture();
    ports.readiness.observe = async () => ({
      assertCurrent: async () => {
        throw new Error('Public Function config unobserved or drifted');
      },
    });
    await expect(acceptQuote(request, ports)).rejects.toThrow('Public Function config unobserved or drifted');
    expect(ports.authorization.issue).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
  });

  it('a failed pre-fence readiness observation never takes the signing fence', async () => {
    const { ports } = quoteFixture();
    ports.readiness.observe = async () => {
      throw new Error('Buyer acceptance release unavailable');
    };
    await expect(acceptQuote(request, ports)).rejects.toThrow('Buyer acceptance release unavailable');
    expect(ports.store.accept).not.toHaveBeenCalled();
    expect(ports.authorization.issue).not.toHaveBeenCalled();
  });

  it('overlaps independent subscription, shop and catalog reads', async () => {
    const { ports } = quoteFixture();
    const pending = new Set<string>();
    let overlap = 0;
    const track =
      <T>(name: string, value: () => Promise<T>) =>
      async () => {
        pending.add(name);
        overlap = Math.max(overlap, pending.size);
        await new Promise((resolve) => setTimeout(resolve, 5));
        pending.delete(name);
        return value();
      };
    const entitlement = vi.mocked(ports.entitlement.getFresh).getMockImplementation();
    const shop = vi.mocked(ports.shop.getContext).getMockImplementation();
    const catalog = vi.mocked(ports.catalog.resolveVariantContext).getMockImplementation();
    if (!entitlement || !shop || !catalog) throw new Error('fixture ports missing');
    const tenant = await ports.tenant.getActive('shop', '1');
    if (!tenant) throw new Error('fixture tenant missing');
    vi.mocked(ports.entitlement.getFresh).mockImplementation(track('entitlement', () => entitlement(tenant)));
    vi.mocked(ports.shop.getContext).mockImplementation(track('shop', () => shop(tenant)));
    vi.mocked(ports.catalog.resolveVariantContext).mockImplementation((input) =>
      track('catalog', () => catalog(input))(),
    );
    await acceptQuote(request, ports);
    expect(overlap).toBe(3);
  });

  it('replays a completed set without new provider reads or signing', async () => {
    const { ports } = quoteFixture();
    const first = await acceptQuote(request, ports);
    vi.mocked(ports.store.findCompleted).mockResolvedValueOnce(first);
    vi.mocked(ports.entitlement.getFresh).mockRejectedValueOnce(new Error('provider unavailable'));
    const again = await acceptQuote(request, ports);
    expect(again).toEqual(first);
    expect(ports.entitlement.getFresh).toHaveBeenCalledTimes(1);
    expect(ports.authorization.issue).toHaveBeenCalledTimes(1);
  });

  it('rejects artwork that expires during D+2 or belongs to another installation before signing', async () => {
    const { ports, saved } = quoteFixture();
    vi.mocked(ports.artwork.readUsability).mockImplementationOnce(async (input) =>
      input.choices.map((choice) => ({
        ...choice,
        shopId: input.shopId,
        installationGeneration: input.installationGeneration,
        status: 'usable' as const,
        lastFullyUsableLocalDay: 20759,
        observedAt: now.toISOString(),
      })),
    );
    await expect(acceptQuote(request, ports)).rejects.toThrow(/artwork unavailable/);
    vi.mocked(ports.artwork.readUsability).mockImplementationOnce(async (input) =>
      input.choices.map((choice) => ({
        ...choice,
        shopId: input.shopId,
        installationGeneration: '999',
        status: 'usable' as const,
        lastFullyUsableLocalDay: 20760,
        observedAt: now.toISOString(),
      })),
    );
    await expect(acceptQuote(request, ports)).rejects.toThrow(/artwork unavailable/);
    expect(ports.authorization.issue).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
  });

  it.each(['WAIVE_TRIAL', 'REQUIRES_EVENT_TIME'] as const)(
    'does not issue a new Lean offer under a legacy %s usage contract',
    async (qualifyingUsageDisposition) => {
      const { ports, saved } = quoteFixture();
      const tenant = await ports.tenant.getActive('shop', '1');
      if (!tenant) throw new Error('fixture tenant missing');
      const entitlement = await ports.entitlement.getFresh(tenant);
      vi.mocked(ports.entitlement.getFresh).mockResolvedValue({ ...entitlement, qualifyingUsageDisposition });
      await expect(proposeQuote(request, ports)).rejects.toThrow(/recurring-only entitlement required/);
      await expect(acceptQuote(request, ports)).rejects.toThrow(/recurring-only entitlement required/);
      expect(ports.store.accept).not.toHaveBeenCalled();
      expect(ports.authorization.issue).not.toHaveBeenCalled();
      expect(saved).toHaveLength(0);
    },
  );

  it('replays an accepted offer without extending or rewriting it', async () => {
    const { ports, saved } = quoteFixture();
    const original = await acceptQuote(request, ports);
    vi.mocked(ports.store.findCompleted).mockResolvedValue(original);
    vi.mocked(ports.entitlement.getFresh).mockClear();
    vi.mocked(ports.authorization.issue).mockClear();
    const replayed = await acceptQuote(request, ports);
    expect(replayed).toBe(original);
    expect(replayed.quote.qualifyingUsageDisposition).toBe('NOT_METERED');
    expect(ports.entitlement.getFresh).not.toHaveBeenCalled();
    expect(ports.authorization.issue).not.toHaveBeenCalled();
    expect(saved).toHaveLength(1);
  });

  it('issues a Lean recurring-only quote without marking the order as metered', async () => {
    const { ports, saved } = quoteFixture();
    const result = await acceptQuote(request, ports);
    expect(result.quote.qualifyingUsageDisposition).toBe('NOT_METERED');
    expect(result.quote.economics.totalMinor).toBe('2002');
    expect(saved).toHaveLength(1);
  });

  it('does not sign contextual prices that expire while waiting for the persistence fence', async () => {
    const { ports } = quoteFixture();
    let current = now;
    ports.clock = () => current;
    ports.store.accept = async (_input, commit) => {
      current = new Date('2026-11-01T05:35:00.000Z');
      return commit();
    };
    await expect(acceptQuote(request, ports)).rejects.toThrow(/Catalog context unavailable: stale/);
    expect(ports.authorization.issue).not.toHaveBeenCalled();
  });

  it('fails closed without an effective publication', async () => {
    const { ports } = quoteFixture();
    vi.mocked(ports.publication.getEffective).mockResolvedValueOnce(null);
    await expect(acceptQuote(request, ports)).rejects.toThrow(/effective published revision/);
    expect(ports.catalog.resolveVariantContext).not.toHaveBeenCalled();
    expect(ports.authorization.issue).not.toHaveBeenCalled();
  });

  it('rejects a shop context from another installation', async () => {
    const { ports } = quoteFixture();
    vi.mocked(ports.shop.getContext).mockResolvedValueOnce({
      shopId: 'shop',
      installationGeneration: '2',
      shopifyShopGid: 'gid://shopify/Shop/7',
      currency: 'USD',
      timezone: 'America/New_York',
    });
    await expect(acceptQuote(request, ports)).rejects.toThrow(/shop context identity/);
    expect(ports.store.accept).not.toHaveBeenCalled();
  });

  it('rejects a paid selling plan before provider reads', async () => {
    const { ports } = quoteFixture();
    await expect(acceptQuote({ ...request, groups: [{ group, sellingPlanId: 'plan' }] }, ports)).rejects.toThrow(
      /selling plan/,
    );
    expect(ports.tenant.getActive).not.toHaveBeenCalled();
  });

  it('bounds untrusted subsets before provider reads and stores only normalized physical groups', async () => {
    const { ports } = quoteFixture();
    await expect(acceptQuote({ ...request, groups: Array(65).fill({ group }) }, ports)).rejects.toThrow(
      /capacity exceeded before provider reads/,
    );
    expect(ports.tenant.getActive).not.toHaveBeenCalled();
    await expect(acceptQuote({ ...request, groups: [{ group, sellingPlanId: '' }] }, ports)).rejects.toThrow(
      /selling plan/,
    );
    expect(ports.tenant.getActive).not.toHaveBeenCalled();
    const withIgnoredPayload = {
      ...group,
      ignoredBuyerPayload: 'PII-SENTINEL-DO-NOT-PERSIST',
      design: { ...group.design, ignoredBuyerPayload: 'PII-SENTINEL-DO-NOT-PERSIST' },
    };
    const accepted = await acceptQuote({ ...request, groups: [{ group: withIgnoredPayload }] }, ports);
    expect(accepted.quote.physicalGroups).toEqual([
      expect.objectContaining({ productId: 'product', variants: [{ variantId: 'variant', quantity: 2 }] }),
    ]);
    expect(JSON.stringify(accepted.quote)).not.toContain('PII-SENTINEL-DO-NOT-PERSIST');
    expect('desiredGroups' in accepted.quote).toBe(false);
  });

  it('rejects cross-currency customization without conversion', async () => {
    const { ports, saved } = quoteFixture();
    vi.mocked(ports.catalog.resolveVariantContext).mockResolvedValueOnce([
      {
        shopId: 'shop',
        installationGeneration: '1',
        productId: 'product',
        variantId: 'variant',
        productIdVerified: true,
        context: { country: 'US' },
        amount: '10.00',
        currencyCode: 'EUR',
        sourceApiVersion: '2026-07',
        observedAt: '2026-11-01T05:29:00.000Z',
        freshUntil: '2026-11-01T05:34:00.000Z',
        correlation: { requestId: 'synthetic' },
      },
    ]);
    await expect(acceptQuote(request, ports)).rejects.toThrow(/Lean|lean|currency/);
    expect(ports.authorization.issue).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
  });

  it('rejects presentment price overrides rather than issuing an alternate-currency offer', async () => {
    const { ports, saved } = quoteFixture();
    const rule = config.pricingRules[0];
    if (!rule) throw new Error('fixture rule missing');
    vi.mocked(ports.publication.getEffective).mockResolvedValue({
      config: {
        ...config,
        pricingRules: [
          {
            ...rule,
            rate: {
              kind: 'fixed',
              amount: { shopDecimal: '0.01', presentmentOverrides: [{ currency: 'EUR', decimal: '0.02' }] },
            },
          },
        ],
      },
      configId: 'cfg',
      operationId: 'op',
    });
    await expect(acceptQuote(request, ports)).rejects.toThrow(/Lean|lean/);
    expect(ports.authorization.issue).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
  });

  it('rejects two provider currencies across products before authorization', async () => {
    const { ports } = quoteFixture();
    const second = {
      ...group,
      productId: 'product2',
      configRevisionId: 'revision2',
      variants: [{ variantId: 'variant2', quantity: 1 }],
    };
    vi.mocked(ports.publication.getEffective).mockImplementation(async (_shop, product) =>
      product === 'product2'
        ? {
            config: { ...config, productId: 'product2', revisionId: 'revision2' },
            configId: 'cfg2',
            operationId: 'op2',
          }
        : { config, configId: 'cfg', operationId: 'op' },
    );
    vi.mocked(ports.catalog.resolveVariantContext).mockImplementation(async (input) => {
      const variantId = input.variantIds[0];
      if (!variantId) throw new Error('synthetic variant missing');
      return [
        {
          shopId: 'shop',
          installationGeneration: '1',
          productId: input.productId,
          variantId,
          productIdVerified: true,
          context: { country: 'US' },
          amount: '10.00',
          currencyCode: input.productId === 'product2' ? 'EUR' : 'USD',
          sourceApiVersion: '2026-07',
          observedAt: '2026-11-01T05:29:00.000Z',
          freshUntil: '2026-11-01T05:34:00.000Z',
          correlation: { requestId: 'synthetic' },
        },
      ];
    });
    await expect(acceptQuote({ ...request, groups: [...request.groups, { group: second }] }, ports)).rejects.toThrow(
      /mixed presentment currency/,
    );
    expect(ports.authorization.issue).not.toHaveBeenCalled();
  });

  it('rejects incomplete member issuance without persisting a partial set', async () => {
    const { ports, saved } = quoteFixture();
    vi.mocked(ports.authorization.issue).mockImplementationOnce(async ({ quote }) => ({
      setId: '22222222-2222-4222-8222-222222222222',
      keyId: 7,
      publicKeyFingerprint: 'synthetic',
      firstValidDay: quote.acceptedDay,
      lastValidDay: quote.validThroughDay,
      validThroughDay: quote.validThroughDay,
      envelopeCarrier: 'envelope',
      members: [],
    }));
    await expect(acceptQuote(request, ports)).rejects.toThrow(/incomplete or invalid/);
    expect(saved).toHaveLength(0);
  });

  it('rejects a signer key that does not cover D through D+2', async () => {
    const { ports, saved } = quoteFixture();
    vi.mocked(ports.authorization.issue).mockImplementationOnce(async ({ quote }) => ({
      setId: '22222222-2222-4222-8222-222222222222',
      keyId: 7,
      publicKeyFingerprint: 'synthetic',
      firstValidDay: quote.acceptedDay,
      lastValidDay: quote.validThroughDay - 1,
      validThroughDay: quote.validThroughDay,
      envelopeCarrier: 'envelope',
      members: quote.economics.lines.map((line) => ({ lineIndex: line.lineIndex, carrier: 'member' })),
    }));
    await expect(acceptQuote(request, ports)).rejects.toThrow(/incomplete or invalid/);
    expect(saved).toHaveLength(0);
  });

  it('enforces customized quantity and relevant-line candidate bounds before signing', async () => {
    const { ports } = quoteFixture();
    await expect(
      acceptQuote({ ...request, capacity: { ordinaryLineCount: 200, inputBytes: 100 } }, ports),
    ).rejects.toThrow(/candidate capacity/);
    expect(ports.authorization.issue).not.toHaveBeenCalled();
    await expect(
      acceptQuote(
        { ...request, groups: [{ group: { ...group, variants: [{ variantId: 'variant', quantity: 500_001 }] } }] },
        ports,
      ),
    ).rejects.toThrow(/candidate capacity/);
    expect(ports.authorization.issue).not.toHaveBeenCalled();
  });

  it('tells the shopper to remove items when a cart has too much design data', async () => {
    const { ports } = quoteFixture();
    const tooMany = { name: 'BuyerRejectedError', code: 'CAPACITY_EXCEEDED', reason: 'CART_LINES' };
    const designs = (count: number, artworks: number, id = '') =>
      Array.from({ length: count }, (_, design) => ({
        group: {
          ...group,
          design: {
            ...group.design,
            placements: Array.from({ length: artworks }, (_, place) => ({
              ...group.design.placements[0]!,
              placementId: `place-${place}`,
              artwork: { kind: 'revision' as const, revisionId: `${id}${design}-${place}` },
            })),
          },
          variants: [{ variantId: 'variant', quantity: 1 }],
        },
      }));
    await expect(acceptQuote({ ...request, groups: designs(64, 5) }, ports)).rejects.toMatchObject(tooMany);
    expect(ports.artwork.readUsability).not.toHaveBeenCalled();
    // More than 128,000 bytes, and more than 8,192 values.
    for (const groups of [designs(64, 4, 'x'.repeat(500)), designs(64, 32)]) {
      vi.mocked(ports.tenant.getActive).mockClear();
      await expect(acceptQuote({ ...request, groups }, ports)).rejects.toMatchObject(tooMany);
      expect(ports.tenant.getActive).not.toHaveBeenCalled();
    }
  });

  it('bounds nested buyer JSON and Market text before provider reads', async () => {
    const { ports } = quoteFixture();
    const oversizedVariants = new Array(100_000);
    Object.defineProperty(oversizedVariants, 0, {
      enumerable: true,
      get() {
        throw new Error('oversized variants were iterated');
      },
    });
    await expect(
      acceptQuote({ ...request, groups: [{ group: { ...group, variants: oversizedVariants } }] }, ports),
    ).rejects.toThrow(/candidate capacity exceeded/);
    await expect(acceptQuote({ ...request, marketId: '9'.repeat(256) }, ports)).rejects.toThrow(
      /invalid desired Market ID/,
    );
    const oversizedDesign = { ...group.design, ignoredArtwork: 'x'.repeat(128_001) };
    await expect(
      acceptQuote({ ...request, groups: [{ group: { ...group, design: oversizedDesign } }] }, ports),
    ).rejects.toThrow(/candidate request bytes exceeded/);
    let nested: unknown = 'bottom';
    for (let depth = 0; depth < 20; depth++) nested = { next: nested };
    const nestedDesign = { ...group.design, ignoredArtwork: nested };
    await expect(
      acceptQuote({ ...request, groups: [{ group: { ...group, design: nestedDesign } }] }, ports),
    ).rejects.toThrow(/candidate request complexity exceeded/);
    expect(ports.tenant.getActive).not.toHaveBeenCalled();
  });
});

describe('buyer-actionable acceptance conditions are typed, not plain errors (#336)', () => {
  const rejected = (code: string) => ({ name: 'BuyerRejectedError', code });

  it('a country Shopify Markets do not know is an unsupported market before provider reads', async () => {
    for (const country of ['XX', 'ZZ']) {
      const { ports } = quoteFixture();
      await expect(acceptQuote({ ...request, country }, ports)).rejects.toMatchObject({
        ...rejected('UNSUPPORTED_MARKET'),
        market: { reason: 'COUNTRY_UNRECOGNISED' },
      });
      expect(ports.tenant.getActive).not.toHaveBeenCalled();
    }
    const { ports } = quoteFixture();
    await expect(acceptQuote({ ...request, country: 'us' }, ports)).rejects.toThrow(/invalid quote request/);
  });

  it.each([32, 64] as const)(
    'a cart over the capacity of a release with %i lines is refused before provider reads (#335)',
    async (maxLines) => {
      const cartCapacity = releaseCartCapacity(maxLines);
      const fixture = () => {
        const { ports } = quoteFixture();
        return Object.assign(ports, { cartCapacity });
      };
      const variants = (count: number, quantity: number) =>
        Array.from({ length: count }, (_, index) => ({ variantId: `variant-${index}`, quantity }));
      const groupsOf = (...lists: { variantId: string; quantity: number }[][]) =>
        lists.map((entries) => ({ group: { ...group, variants: entries } }));
      const tooMany = groupsOf(variants(maxLines - 16, 1), variants(17, 1));
      for (const groups of [
        tooMany,
        groupsOf(variants(1, cartCapacity.quantity + 1)),
        groupsOf(...Array.from({ length: maxLines + 1 }, () => variants(1, 1))),
        // Only the earlier release bounds the pieces of the whole cart.
        ...(maxLines === 32 ? [groupsOf(variants(2, 6000)), groupsOf(variants(1, 10_000), variants(1, 1))] : []),
      ]) {
        const ports = fixture();
        const refused = { ...rejected('CAPACITY_EXCEEDED'), reason: undefined };
        await expect(proposeQuote({ ...request, groups }, ports)).rejects.toMatchObject(refused);
        await expect(acceptQuote({ ...request, groups }, ports)).rejects.toMatchObject(refused);
        expect(ports.tenant.getActive).not.toHaveBeenCalled();
      }
      // The largest carts get past the bounds, to the first provider read.
      for (const groups of [
        groupsOf(variants(maxLines - 16, 1), variants(16, 1)),
        groupsOf(variants(1, cartCapacity.quantity)),
        ...(maxLines === 64 ? [groupsOf(variants(64, 500_000))] : []),
      ]) {
        const ports = fixture();
        vi.mocked(ports.tenant.getActive).mockRejectedValue(new Error('reached'));
        await expect(proposeQuote({ ...request, groups }, ports)).rejects.toThrow('reached');
      }
      const ports = fixture();
      for (const ordinaryLineCount of [200, 201])
        await expect(
          acceptQuote({ ...request, capacity: { ordinaryLineCount, inputBytes: 100 } }, ports),
        ).rejects.toMatchObject({ ...rejected('CAPACITY_EXCEEDED'), reason: 'CART_LINES' });
      expect(ports.authorization.issue).not.toHaveBeenCalled();
      await expect(
        acceptQuote({ ...request, capacity: { ordinaryLineCount: -1, inputBytes: 100 } }, ports),
      ).rejects.not.toMatchObject(rejected('CAPACITY_EXCEEDED'));
    },
  );

  it('a republished product configuration requires review; an unpublished product is unavailable', async () => {
    const { ports } = quoteFixture();
    vi.mocked(ports.publication.getEffective).mockResolvedValueOnce({
      config: { ...config, revisionId: 'republished' },
      configId: 'cfg',
      operationId: 'op',
    });
    await expect(acceptQuote(request, ports)).rejects.toMatchObject(rejected('REVIEW_REQUIRED'));
    vi.mocked(ports.publication.getEffective).mockResolvedValueOnce(null);
    await expect(acceptQuote(request, ports)).rejects.toMatchObject(rejected('PRODUCT_UNAVAILABLE'));
    expect(ports.authorization.issue).not.toHaveBeenCalled();
  });

  it('artwork that is unusable or ends before the quote window is expired artwork', async () => {
    for (const [status, lastFullyUsableLocalDay] of [
      ['usable', 20759],
      ['unavailable', -1],
    ] as const) {
      const { ports } = quoteFixture();
      vi.mocked(ports.artwork.readUsability).mockImplementationOnce(async (input) =>
        input.choices.map((choice) => ({
          ...choice,
          shopId: input.shopId,
          installationGeneration: input.installationGeneration,
          status,
          lastFullyUsableLocalDay,
          observedAt: now.toISOString(),
        })),
      );
      await expect(acceptQuote(request, ports)).rejects.toMatchObject(rejected('ARTWORK_EXPIRED'));
    }
  });

  it('any Market is accepted in the store currency, priced for and bound to the claimed country and Market', async () => {
    for (const [country, marketId] of [
      ['CA', '43'],
      ['XK', '44'],
    ] as const) {
      const { ports } = quoteFixture();
      const [snapshot] = await ports.catalog.resolveVariantContext({} as never);
      const price = vi
        .mocked(ports.catalog.resolveVariantContext)
        .mockResolvedValue([{ ...snapshot!, context: { country } }]);
      const { quote } = await acceptQuote({ ...request, country, marketId }, ports);
      expect(quote).toMatchObject({ country, marketId, presentmentCurrency: 'USD' });
      expect(price).toHaveBeenLastCalledWith(expect.objectContaining({ context: { country } }));
      price.mockResolvedValue([snapshot!]);
      await expect(acceptQuote({ ...request, country, marketId }, ports)).rejects.toMatchObject({
        name: 'CatalogContextUnavailable',
        reason: 'wrong_identity',
      });
      expect(ports.authorization.issue).toHaveBeenCalledTimes(1);
    }
  });

  it('prices and accepts for the claimed company location, never with a price read for another buyer', async () => {
    const { ports } = quoteFixture();
    const company = { ...request, companyLocationId: '5210341642' };
    const context = { country: request.country, companyLocationId: '5210341642' };
    const [snapshot] = await ports.catalog.resolveVariantContext({} as never);
    const price = vi.mocked(ports.catalog.resolveVariantContext);
    for (const other of [snapshot!.context, { ...context, companyLocationId: '1' }]) {
      price.mockResolvedValue([{ ...snapshot!, context: other }]);
      await expect(acceptQuote(company, ports)).rejects.toMatchObject({ reason: 'wrong_identity' });
    }
    price.mockResolvedValue([{ ...snapshot!, context }]);
    expect((await acceptQuote(company, ports)).quote).toMatchObject({ companyLocationId: '5210341642' });
    expect(price).toHaveBeenLastCalledWith(expect.objectContaining({ context }));
    expect(ports.authorization.issue).toHaveBeenCalledTimes(1);
    await expect(acceptQuote({ ...request, companyLocationId: 'x' }, ports)).rejects.toThrow('invalid quote request');
  });

  it('a store currency Insignia does not know is an unsupported market', async () => {
    const { ports } = quoteFixture();
    const [snapshot] = await ports.catalog.resolveVariantContext({} as never);
    const shop = await ports.shop.getContext({} as never);
    vi.mocked(ports.shop.getContext).mockResolvedValue({ ...shop, currency: 'XXX' });
    vi.mocked(ports.publication.getEffective).mockResolvedValue({
      config: { ...config, shopCurrency: 'XXX' },
      configId: 'cfg',
      operationId: 'op',
    });
    vi.mocked(ports.catalog.resolveVariantContext).mockResolvedValue([{ ...snapshot!, currencyCode: 'XXX' }]);
    await expect(acceptQuote(request, ports)).rejects.toMatchObject({
      ...rejected('UNSUPPORTED_MARKET'),
      market: { reason: 'CURRENCY_UNSUPPORTED' },
    });
  });

  it('a live store currency other than the published one is never priced', async () => {
    const { ports } = quoteFixture();
    const shop = await ports.shop.getContext({} as never);
    vi.mocked(ports.shop.getContext).mockResolvedValue({ ...shop, currency: 'EUR' });
    await expect(acceptQuote(request, ports)).rejects.toThrow(/published shop currency mismatch/);
    expect(ports.authorization.issue).not.toHaveBeenCalled();
  });

  it('a denied entitlement is a typed denial, distinct from a stale observation', async () => {
    const { ports } = quoteFixture();
    const tenant = await ports.tenant.getActive('shop', '1');
    const entitlement = await ports.entitlement.getFresh(tenant!);
    vi.mocked(ports.entitlement.getFresh).mockResolvedValue({ ...entitlement, active: false });
    await expect(acceptQuote(request, ports)).rejects.toMatchObject(rejected('ENTITLEMENT_DENIED'));
  });

  it('a shop-local day change inside the signing fence is a retryable day boundary', async () => {
    const { ports } = quoteFixture();
    let current = now;
    ports.clock = () => current;
    ports.store.accept = async (_input, commit) => {
      current = new Date(+now + 86_400_000);
      return commit();
    };
    await expect(acceptQuote(request, ports)).rejects.toMatchObject({ name: 'ShopDayChangedError' });
    expect(ports.authorization.issue).not.toHaveBeenCalled();
  });
});

// These pin exact bytes: stored digests and hashes are durable signing evidence.
describe('quote canonical encoding compatibility', () => {
  const sha256 = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

  it('digests the acceptance request as key-sorted canonical JSON', () => {
    const { ports } = quoteFixture();
    const edgeGroup = {
      variants: [{ quantity: 3, variantId: 'v\u00e9-\u2603' }],
      productId: 'product',
      zeta: { b: [1, -0, 1.5e-7, 1e21, null, true], a: { '\uff61': 0, '\u{1d11e}': 'say "hi"\n\u2028' } },
      alpha: 2,
      'q"\\k': 'escaped key',
      Zeta: 1,
      Alpha: [],
    } as unknown as typeof group;
    const edgeRequest = {
      groups: [{ group: edgeGroup }, { group: edgeGroup, sellingPlanId: null }],
      capacity: { inputBytes: 0, ordinaryLineCount: 7 },
      marketId: 'gid://shopify/Market/42',
      idempotencyKey: 'cl\u00e9-\u{1f600}',
      country: 'NL',
      installationGeneration: '12',
      shopId: 'shop',
    };
    const groupBytes =
      '{"Alpha":[],"Zeta":1,"alpha":2,"productId":"product","q\\"\\\\k":"escaped key",' +
      '"variants":[{"quantity":3,"variantId":"v\u00e9-\u2603"}],' +
      '"zeta":{"a":{"\u{1d11e}":"say \\"hi\\"\\n\u2028","\uff61":0},"b":[1,0,1.5e-7,1e+21,null,true]}}';
    const expectedBytes =
      '{"capacity":{"inputBytes":0,"ordinaryLineCount":7},"country":"NL",' +
      `"groups":[{"group":${groupBytes}},{"group":${groupBytes},"sellingPlanId":null}],` +
      '"idempotencyKey":"cl\u00e9-\u{1f600}","installationGeneration":"12","marketId":"42","shopId":"shop"}';
    const digest = quoteRequestDigest(edgeRequest, ports);
    expect(digest).toBe(sha256(expectedBytes));
    expect(digest).toBe('bf643ce0e649c7dc569d0f90bc5e2148ff28b1dcc2b474a6fec161025763cdff');
    expect(quoteRequestDigest(edgeRequest, ports)).toBe(digest);
  });

  it('replays the fixture request to its stored digest', async () => {
    const { ports } = quoteFixture();
    const expectedBytes =
      '{"capacity":{"inputBytes":100,"ordinaryLineCount":0},"country":"US","groups":[{"group":' +
      '{"configRevisionId":"revision","design":{"options":[],"placements":[{"artwork":{"kind":"revision","revisionId":"art"},' +
      '"methodId":"method","placementId":"front","stepId":"step"}]},"productId":"product",' +
      `"revisionContentHash":"${config.revisionContentHash}","shopId":"shop","variants":[{"quantity":2,"variantId":"variant"}],` +
      '"version":"m2-customization-group-v1"},"sellingPlanId":null}],"idempotencyKey":"key",' +
      '"installationGeneration":"1","marketId":"42","shopId":"shop"}';
    expect(quoteRequestDigest(request, ports)).toBe(sha256(expectedBytes));
    expect((await proposeQuote(request, ports)).requestDigest).toBe(
      'e20dfda79f25971418aa11a2b850362b6ea28c147737dfe03add9f1fb3104f6c',
    );
  });

  it('keeps the stored material hash of a representative accepted quote', async () => {
    const { ports } = quoteFixture();
    const quote = (await proposeQuote(request, ports)).quote;
    expect(materialHash(quote)).toBe('3724f27f2bf4ef7c3567081e115920332328541fc1d50f73b723643b68d047fa');
    const unicode = {
      ...quote,
      shopTimezone: 'Europe/Z\u00fcrich-\u{1f600}',
      policyVersion: 'p"\\',
      recognizedPolicyId: undefined,
    } as unknown as AcceptedQuote;
    expect(materialHash(unicode)).toBe('2c11351d7dfce7c1e755229a9d64c4d7f284e50407814a284604f57ab47acf31');
    // An undefined array slot encodes as an empty element today ("[1,]"), unlike null ("[1,null]").
    const holey = { ...quote, physicalGroups: [1, undefined] } as unknown as AcceptedQuote;
    expect(materialHash(holey)).toBe('8924c7e2a69ab6c5e4e04699f4d94fb71bdd5a258d17232117cca338678e13e9');
    expect(materialHash({ ...holey, physicalGroups: [1, null] } as unknown as AcceptedQuote)).not.toBe(
      materialHash(holey),
    );
  });
});
