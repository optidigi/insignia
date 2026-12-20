import { describe, expect, it, vi } from 'vitest';
import { now, quoteFixture, request } from '../../test/quote-fixture.js';
import { acceptQuote, type QuoteAuthorityPorts } from './accept-quote.js';
import { type QuoteRenewalStore, renewQuote } from './renew-quote.js';

async function renewalFixture() {
  const { ports } = quoteFixture();
  ports.artwork.replayBinding = () => 'b'.repeat(64);
  const accepted = await acceptQuote(request, ports);
  const original = structuredClone(accepted.quote);
  const later = new Date(+now + 3 * 86400000);
  ports.clock = () => later;
  vi.mocked(ports.catalog.resolveVariantContext).mockImplementation(async () =>
    original.catalogSnapshots.map((row) => ({
      ...row,
      observedAt: later.toISOString(),
      freshUntil: new Date(+later + 300000).toISOString(),
    })),
  );
  vi.mocked(ports.artwork.readUsability).mockImplementation(async (input) =>
    input.choices.map((choice) => ({
      ...choice,
      shopId: input.shopId,
      installationGeneration: input.installationGeneration,
      status: 'usable',
      lastFullyUsableLocalDay: 20770,
      observedAt: later.toISOString(),
    })),
  );
  const renewalStore = {
    getOwned: vi.fn<QuoteRenewalStore['getOwned']>(async () => original),
    findCompleted: vi.fn<QuoteRenewalStore['findCompleted']>(async () => null),
    renew: vi.fn<QuoteRenewalStore['renew']>(async (_input, commit) => commit()),
  };
  return {
    ports,
    original,
    renewalStore,
    later,
    initialSetId: accepted.authorization.setId,
  };
}
describe('immutable quote renewal', () => {
  it('rejects renewal after entitlement changes to a usage contract', async () => {
    const { ports, original, renewalStore } = await renewalFixture();
    const tenant = await ports.tenant.getActive('shop', '1');
    if (!tenant) throw new Error('fixture tenant missing');
    const entitlement = await ports.entitlement.getFresh(tenant);
    vi.mocked(ports.entitlement.getFresh).mockResolvedValue({
      ...entitlement,
      qualifyingUsageDisposition: 'REQUIRES_EVENT_TIME',
    });
    vi.mocked(ports.authorization.issue).mockClear();
    await expect(
      renewQuote(
        { quoteId: original.quoteId, desired: request },
        {
          ...ports,
          renewalStore,
        },
      ),
    ).rejects.toThrow(/recurring-only entitlement required/);
    expect(ports.authorization.issue).not.toHaveBeenCalled();
    expect(renewalStore.renew).not.toHaveBeenCalled();
  });

  it('rejects a renewal when contextual currency differs from shop currency', async () => {
    const { ports, original, renewalStore, later } = await renewalFixture();
    vi.mocked(ports.authorization.issue).mockClear();
    vi.mocked(ports.catalog.resolveVariantContext).mockResolvedValue(
      original.catalogSnapshots.map((row) => ({
        ...row,
        currencyCode: 'EUR',
        observedAt: later.toISOString(),
        freshUntil: new Date(+later + 300000).toISOString(),
      })),
    );
    await expect(
      renewQuote({ quoteId: original.quoteId, desired: request }, { ...ports, renewalStore }),
    ).rejects.toThrow(/Lean|lean|currency/);
    expect(ports.authorization.issue).not.toHaveBeenCalled();
    expect(renewalStore.renew).not.toHaveBeenCalled();
  });

  it('issues a new window for unchanged facts without changing original acceptance', async () => {
    const { ports, original, renewalStore, later } = await renewalFixture();
    const result = await renewQuote(
      { quoteId: original.quoteId, desired: { ...request, idempotencyKey: 'renew' } },
      {
        ...ports,
        renewalStore,
      },
    );
    expect(result.quote).toEqual(original);
    expect(result.authorization.validThroughDay).toBe(original.validThroughDay + 3);
    expect(result.issuance.issuedDay).toBe(original.acceptedDay + 3);
    expect(ports.authorization.issue).toHaveBeenLastCalledWith({ quote: original, window: result.issuance });
    vi.mocked(ports.catalog.resolveVariantContext).mockImplementation(async () =>
      original.catalogSnapshots.map((row) => ({
        ...row,
        amount: '11.00',
        observedAt: later.toISOString(),
        freshUntil: new Date(+later + 300000).toISOString(),
      })),
    );
    await expect(
      renewQuote(
        { quoteId: original.quoteId, desired: { ...request, idempotencyKey: 'changed' } },
        {
          ...ports,
          renewalStore,
        },
      ),
    ).rejects.toThrow('REVIEW_REQUIRED');
  });
  it('reads providers and observes readiness once before the fence; inside it only stored checks, freshness and signing run (#386)', async () => {
    const { ports, original, renewalStore } = await renewalFixture();
    vi.mocked(ports.readiness.assertReady).mockClear();
    let fenced = false;
    const inFence: string[] = [];
    const watch =
      <A extends unknown[], R>(name: string, read: (...args: A) => R) =>
      (...args: A): R => {
        if (fenced) inFence.push(name);
        return read(...args);
      };
    const watched: QuoteAuthorityPorts = {
      ...ports,
      tenant: { getActive: watch('tenant', ports.tenant.getActive) },
      shop: { getContext: watch('shop', ports.shop.getContext) },
      entitlement: { getFresh: watch('entitlement', ports.entitlement.getFresh) },
      publication: { getEffective: watch('publication', ports.publication.getEffective) },
      catalog: { resolveVariantContext: watch('catalog', ports.catalog.resolveVariantContext) },
      artwork: { ...ports.artwork, readUsability: watch('artwork', ports.artwork.readUsability) },
    };
    const assertCurrent = vi.fn(async () => {
      expect(fenced).toBe(true);
    });
    watched.readiness = {
      ...ports.readiness,
      observe: vi.fn(async () => {
        expect(fenced).toBe(false);
        return { assertCurrent };
      }),
    };
    renewalStore.renew.mockImplementation(async (_input, commit) => {
      fenced = true;
      try {
        return await commit();
      } finally {
        fenced = false;
      }
    });
    const result = await renewQuote(
      { quoteId: original.quoteId, desired: { ...request, idempotencyKey: 'split' } },
      { ...watched, renewalStore },
    );
    expect(result.quote).toEqual(original);
    // Only the stored artwork usability is re-read at signing (#390); no provider port runs there.
    expect(inFence).toEqual(['artwork']);
    expect(watched.readiness.observe).toHaveBeenCalledTimes(1);
    expect(ports.readiness.assertReady).not.toHaveBeenCalled();
    expect(assertCurrent).toHaveBeenCalledTimes(1);
    // The store fences on the revisions the renewal priced against.
    expect(renewalStore.renew.mock.calls[0]?.[0].effectiveRevisions).toEqual(original.effectiveRevisions);
  });

  it('refuses to sign when a contextual price observed before the fence has lapsed at signing', async () => {
    const { ports, original, renewalStore, later } = await renewalFixture();
    vi.mocked(ports.authorization.issue).mockClear();
    let current = later;
    ports.clock = () => current;
    renewalStore.renew.mockImplementation(async (_input, commit) => {
      // The fence wait outlasts the contextual price observation (fresh for 5 minutes), within the same day.
      current = new Date(+later + 300_001);
      return commit();
    });
    await expect(
      renewQuote(
        { quoteId: original.quoteId, desired: { ...request, idempotencyKey: 'lapsed' } },
        { ...ports, renewalStore },
      ),
    ).rejects.toMatchObject({ name: 'CatalogContextUnavailable', reason: 'stale' });
    expect(ports.authorization.issue).not.toHaveBeenCalled();
  });

  it('refuses to sign when the artwork became unusable after the pre-fence read (#390)', async () => {
    const { ports, original, renewalStore, later } = await renewalFixture();
    vi.mocked(ports.authorization.issue).mockClear();
    renewalStore.renew.mockImplementation(async (_input, commit) => {
      // An erasure committed between the pre-fence read and the fence.
      vi.mocked(ports.artwork.readUsability).mockImplementationOnce(async (read) =>
        read.choices.map((choice) => ({
          ...choice,
          shopId: read.shopId,
          installationGeneration: read.installationGeneration,
          status: 'unavailable',
          lastFullyUsableLocalDay: -1,
          observedAt: later.toISOString(),
        })),
      );
      return commit();
    });
    await expect(
      renewQuote(
        { quoteId: original.quoteId, desired: { ...request, idempotencyKey: 'erased' } },
        { ...ports, renewalStore },
      ),
    ).rejects.toMatchObject({ name: 'BuyerRejectedError', code: 'ARTWORK_EXPIRED' });
    expect(ports.authorization.issue).not.toHaveBeenCalled();
  });

  it('denies foreign ownership', async () => {
    const { ports, original, renewalStore } = await renewalFixture();
    renewalStore.getOwned.mockResolvedValue(null);
    await expect(
      renewQuote({ quoteId: original.quoteId, desired: request }, { ...ports, renewalStore }),
    ).rejects.toThrow('ownership');
  });

  it('returns the exact completed renewal without new issuance or repricing', async () => {
    const { ports, original, renewalStore } = await renewalFixture();
    const result = await renewQuote(
      { quoteId: original.quoteId, desired: { ...request, idempotencyKey: 'cached' } },
      {
        ...ports,
        renewalStore,
      },
    );
    renewalStore.findCompleted.mockResolvedValue(result);
    vi.mocked(ports.authorization.issue).mockClear();
    vi.mocked(ports.entitlement.getFresh).mockClear();
    expect(
      await renewQuote(
        { quoteId: original.quoteId, desired: { ...request, idempotencyKey: 'cached' } },
        {
          ...ports,
          renewalStore,
        },
      ),
    ).toEqual(result);
    expect(ports.authorization.issue).not.toHaveBeenCalled();
    expect(ports.entitlement.getFresh).not.toHaveBeenCalled();
  });
  it('bounds hostile request complexity before any tenant or quote lookup', async () => {
    const { ports, original, renewalStore } = await renewalFixture();
    vi.mocked(ports.tenant.getActive).mockClear();
    await expect(
      renewQuote(
        { quoteId: original.quoteId, desired: { ...request, groups: Array(4097).fill(null) } },
        {
          ...ports,
          renewalStore,
        },
      ),
    ).rejects.toThrow('invalid renewal request');
    expect(ports.tenant.getActive).not.toHaveBeenCalled();
    expect(renewalStore.getOwned).not.toHaveBeenCalled();
  });
});

describe('renewal outcomes are typed for the buyer API (#336)', () => {
  it('a changed offer is a typed review requirement', async () => {
    const { ports, original, renewalStore, later } = await renewalFixture();
    vi.mocked(ports.catalog.resolveVariantContext).mockImplementation(async () =>
      original.catalogSnapshots.map((row) => ({
        ...row,
        amount: '11.00',
        observedAt: later.toISOString(),
        freshUntil: new Date(+later + 300000).toISOString(),
      })),
    );
    await expect(
      renewQuote(
        { quoteId: original.quoteId, desired: { ...request, idempotencyKey: 'typed' } },
        {
          ...ports,
          renewalStore,
        },
      ),
    ).rejects.toMatchObject({ name: 'BuyerRejectedError', code: 'REVIEW_REQUIRED' });
  });
  it('a shop-local day change during signing is a retryable day boundary', async () => {
    const { ports, original, renewalStore, later } = await renewalFixture();
    let current = later;
    ports.clock = () => current;
    const issue = ports.authorization.issue;
    ports.authorization.issue = async (input) => {
      const result = await issue(input);
      current = new Date(+later + 86_400_000);
      return result;
    };
    await expect(
      renewQuote(
        { quoteId: original.quoteId, desired: { ...request, idempotencyKey: 'midnight' } },
        {
          ...ports,
          renewalStore,
        },
      ),
    ).rejects.toMatchObject({ name: 'ShopDayChangedError' });
  });
});
