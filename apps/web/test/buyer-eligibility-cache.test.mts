import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createArtworkGuestAuthority } from '../src/server/artwork/guest.ts';
import { createEligibilityCache, ELIGIBILITY_CACHE_MS } from '../src/server/buyer/eligibility-cache.ts';
import { handleBuyerRequest } from '../src/server/buyer/http.ts';
import { createBuyerServices } from '../src/server/buyer/service.ts';
import { coreFixture, effectiveRevision } from './http-fixtures.mts';

const START = Date.parse('2026-12-14T12:00:00Z');

function readGate() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait: () => held, release };
}

/** The real guest authority and buyer service over counted repository reads and a fixed clock. */
function storefront(waitForEffectiveRead?: () => Promise<void>) {
  const state = {
    now: START,
    active: true,
    generation: '1',
    /** productId → effective revision id; a missing product is ordinary. */
    published: new Map<string, string>(),
    /** Revision ids whose geometry is in required mode. */
    required: new Set<string>(),
    /** Products whose effective publication read throws (a broken row, a lost connection). */
    failing: new Set<string>(),
  };
  /** What the service logged about products left out of a batch. */
  const recorded: unknown[] = [];
  const reads = { proxy: 0, shop: 0, installation: 0, effective: 0, geometry: 0 };
  /** Effective publication reads in flight, and the most at once. */
  const flight = { open: 0, peak: 0 };
  const core = coreFixture({
    tenants: {
      getShopByDomain: async (shopDomain: string) => {
        reads.shop++;
        return shopDomain === 'alpha.myshopify.com'
          ? { shopId: 'tenant', shopDomain, shopifyShopId: null, currentGeneration: state.generation }
          : null;
      },
      getCurrentAdminInstallation: async () => {
        reads.installation++;
        return { active: state.active, generation: state.generation, externalInstallationId: null };
      },
    },
    acceptedQuotes: {
      getEffective: async (shopId: string, productId: string) => {
        reads.effective++;
        flight.peak = Math.max(flight.peak, ++flight.open);
        try {
          if (waitForEffectiveRead) await waitForEffectiveRead();
        } finally {
          flight.open--;
        }
        if (state.failing.has(productId)) throw new TypeError(`effective read failed for ${productId}`);
        assert.equal(shopId, 'tenant');
        const revisionId = state.active ? state.published.get(productId) : undefined;
        if (!revisionId) return null;
        const revision = effectiveRevision();
        return { ...revision, config: { ...revision.config, productId, revisionId } };
      },
    },
    configs: {
      getRevisionGeometry: async (_shopId: string, revisionId: string) => {
        reads.geometry++;
        return {
          version: 'm5-geometry-v1',
          contentHash: 'b'.repeat(64),
          mode: state.required.has(revisionId) ? 'required' : 'optional',
          value: {},
        };
      },
    },
  });
  const guest = createArtworkGuestAuthority({
    clock: () => state.now,
    secret: 'synthetic-eligibility-cache',
    verifyProxy: async (url) => {
      reads.proxy++;
      return url.searchParams.get('signature') === 'valid' ? { shop: url.searchParams.get('shop') ?? '' } : null;
    },
    core,
  });
  const service = createBuyerServices({
    storeConversions: async () => [],
    core,
    guest,
    ports: () => {
      throw new Error('Eligibility cannot authorize a quote');
    },
    catalog: async () => {
      throw new Error('Eligibility makes no catalogue read');
    },
    clock: () => new Date(state.now),
    recordEligibilityFailure: (failure) => recorded.push(failure),
  });
  const eligibility = (productId: string, extra = '', shop = 'alpha.myshopify.com', signature = 'valid') =>
    service.eligibility(
      new Request(
        `https://app.invalid/v1/eligibility?productId=${productId}&shop=${shop}&signature=${signature}${extra}`,
      ),
    );
  /** One batched request for a page's products (`productIds`, comma-separated); `query` replaces the list. */
  const batch = async (
    productIds: string[],
    extra = '',
    shop = 'alpha.myshopify.com',
    signature = 'valid',
    signal?: AbortSignal,
  ) =>
    (await service.eligibility(
      new Request(
        `https://app.invalid/v1/eligibility?productIds=${productIds.join(',')}&shop=${shop}&signature=${signature}${extra}`,
        signal ? { signal } : {},
      ),
    )) as { products: { productId: string; configured: boolean }[] };
  const query = (search: string) =>
    service.eligibility(
      new Request(`https://app.invalid/v1/eligibility?${search}&shop=alpha.myshopify.com&signature=valid`),
    );
  const publish = (productId: string, revisionId: string) => {
    state.published.set(productId, revisionId);
    state.required.add(revisionId);
  };
  return { state, reads, flight, recorded, service, eligibility, batch, query, publish };
}

const dbReads = (reads: ReturnType<typeof storefront>['reads']) =>
  reads.shop + reads.installation + reads.effective + reads.geometry;

test('a 24-card collection page reads the shop once and each product once; a repeat view reads nothing', async () => {
  const s = storefront();
  const products = Array.from({ length: 24 }, (_, i) => String(1001 + i));
  // Three of the 24 products have a required publication.
  s.publish('1001', 'rev-a');
  s.publish('1005', 'rev-b');
  s.publish('1010', 'rev-c');
  const page = () => Promise.all(products.map((productId) => s.eligibility(productId)));
  const first = await page();
  assert.deepEqual(
    first.filter((answer) => answer.configured).map((answer) => answer.productId),
    ['1001', '1005', '1010'],
  );
  // Uncached, the same page costs 24 × (shop + installation + effective) + 3 geometry = 75 reads.
  assert.deepEqual(s.reads, { proxy: 24, shop: 1, installation: 1, effective: 24, geometry: 3 });
  assert.equal(dbReads(s.reads), 29);
  // Another visitor (or a reload) within 5 s: every signature is still verified, no database read.
  s.state.now += ELIGIBILITY_CACHE_MS - 1;
  assert.deepEqual(await page(), first);
  assert.deepEqual(s.reads, { proxy: 48, shop: 1, installation: 1, effective: 24, geometry: 3 });
});

test('a 24-card collection page asks once: one request, the shop read once and each product once', async () => {
  const s = storefront();
  const products = Array.from({ length: 24 }, (_, i) => String(1001 + i));
  s.publish('1001', 'rev-a');
  s.publish('1005', 'rev-b');
  s.publish('1010', 'rev-c');
  const first = await s.batch(products);
  assert.deepEqual(
    first,
    {
      products: products.map((productId) => ({
        productId,
        configured: ['1001', '1005', '1010'].includes(productId),
      })),
    },
    'every product, in the order asked',
  );
  assert.deepEqual(s.reads, { proxy: 1, shop: 1, installation: 1, effective: 24, geometry: 3 });
  // Another visitor within 5 s: one signature check, no database read.
  s.state.now += ELIGIBILITY_CACHE_MS - 1;
  assert.deepEqual(await s.batch(products), first);
  assert.deepEqual(s.reads, { proxy: 2, shop: 1, installation: 1, effective: 24, geometry: 3 });
  // A single-product request (an older theme entry) shares the same answers.
  assert.deepEqual(await s.eligibility('1005'), { productId: '1005', configured: true });
  assert.equal(s.reads.effective, 24);
  // After 5 s a batch reads again, so a publish or unpublish reaches it as it reaches a single request.
  s.state.published.delete('1001');
  s.state.now += 1;
  assert.equal((await s.batch(['1001'])).products[0]?.configured, false);
});

test('a batch is answered only as a whole, under the same checks as one product', async () => {
  const s = storefront();
  s.publish('123', 'rev-1');
  const fifty = Array.from({ length: 50 }, (_, i) => String(i + 1));
  assert.equal((await s.batch(fifty)).products.length, 50, '50 products is the bound');
  const shopReads = s.reads.shop;
  for (const search of [
    `productIds=${[...fifty, '51'].join(',')}`,
    'productIds=',
    'productIds=123,',
    'productIds=123,abc',
    'productIds=0',
    'productIds=123,123',
    'productIds=123&productIds=456',
    'productIds=123&productId=123',
    'productIds=123%2B1',
  ])
    await assert.rejects(s.query(search), /NOT_FOUND/, search);
  assert.equal(s.reads.shop, shopReads, 'a malformed list costs no shop read');
  await assert.rejects(s.batch(['123'], '', 'alpha.myshopify.com', 'forged'), /NOT_FOUND/, 'unsigned');
  await assert.rejects(s.batch(['123'], '', 'beta.myshopify.com'), /NOT_FOUND/, 'unknown shop');
  s.state.active = false;
  s.state.now += ELIGIBILITY_CACHE_MS;
  await assert.rejects(s.batch(['123']), /NOT_FOUND/, 'inactive installation');
  await assert.rejects(
    s.service.eligibility(
      new Request('https://app.invalid/v1/eligibility?productIds=123&shop=alpha.myshopify.com&signature=valid', {
        method: 'POST',
      }),
    ),
    /NOT_FOUND/,
  );
});

test('eligibility reads run at most four at a time across all requests, so pages cannot take the pool', async () => {
  const s = storefront(setImmediate);
  const answer = await s.batch(Array.from({ length: 12 }, (_, i) => String(i + 1)));
  assert.equal(answer.products.length, 12);
  assert.equal(s.flight.peak, 4);
  // Three pages at once and a version 9 theme asking product by product share the same four reads.
  s.flight.peak = 0;
  const pages = await Promise.all([
    ...[100, 200, 300].map((base) => s.batch(Array.from({ length: 12 }, (_, i) => String(base + i)))),
    ...Array.from({ length: 8 }, (_, i) => s.eligibility(String(400 + i))),
  ]);
  assert.equal(pages.length, 11);
  assert.equal(s.flight.peak, 4);
});

test('a product whose read fails is left out of the batch; the others still answer', async () => {
  const s = storefront();
  s.publish('1001', 'rev-a');
  s.publish('1004', 'rev-b');
  s.state.failing.add('1003');
  const products = ['1001', '1002', '1003', '1004', '1005'];
  assert.deepEqual((await s.batch(products)).products, [
    { productId: '1001', configured: true },
    { productId: '1002', configured: false },
    { productId: '1004', configured: true },
    { productId: '1005', configured: false },
  ]);
  // Logged once for the request, with the error class and counts only: no shop or product id.
  assert.equal(s.recorded.length, 1);
  const [failure] = s.recorded as Record<string, unknown>[];
  assert.equal(failure?.errorClass, 'TypeError');
  assert.equal(failure?.failedProducts, 1);
  assert.equal(failure?.products, 5);
  assert.doesNotMatch(JSON.stringify(s.recorded), /1003|tenant|alpha/);
  // A failure is never cached: the next page view reads that product again, and only that product.
  s.state.failing.clear();
  const effective = s.reads.effective;
  assert.equal((await s.batch(products)).products.length, 5);
  assert.equal(s.reads.effective, effective + 1);
  assert.equal(s.recorded.length, 1);
});

test('a batch fails only when every product fails', async () => {
  const s = storefront();
  for (const id of ['1', '2', '3']) s.state.failing.add(id);
  await assert.rejects(s.batch(['1', '2', '3']), TypeError);
  assert.equal(s.recorded.length, 0, 'the request failure is logged by the route, not as left-out products');
});

test('a batch starts no further reads once the buyer has gone', async () => {
  const gate = readGate();
  const s = storefront(gate.wait);
  const gone = new AbortController();
  const answer = s.batch(
    Array.from({ length: 12 }, (_, i) => String(i + 1)),
    '',
    'alpha.myshopify.com',
    'valid',
    gone.signal,
  );
  // Let the promise-only shop lookup and request setup finish while the product reads are held.
  await setImmediate();
  const openAtAbort = s.flight.open;
  gone.abort();
  gate.release();
  const result = await answer;
  assert.equal(openAtAbort, 4);
  assert.equal(result.products.length, 4, 'reads already under way still answer');
  assert.equal(s.reads.effective, 4);
});

test('a queued read is skipped once every request asking for it has gone, and kept while one still asks', async () => {
  const gate = readGate();
  const s = storefront(gate.wait);
  const page = (from: number, signal?: AbortSignal) =>
    s.batch(
      Array.from({ length: 4 }, (_, i) => String(from + i)),
      '',
      'alpha.myshopify.com',
      'valid',
      signal,
    );
  // A first page holds all four read slots; a second page's four reads wait for them.
  const first = page(100);
  const gone = new AbortController();
  const second = page(200, gone.signal);
  // A third page shares one of the second page's products and stays.
  const third = s.batch(['203'], '', 'alpha.myshopify.com', 'valid');
  // Drain the promise-only request setup so both pages join the queued read for 203.
  // The first page keeps all four slots until the test releases them.
  await setImmediate();
  const openAtAbort = s.flight.open;
  gone.abort();
  gate.release();
  const [firstResult, secondResult, thirdResult] = await Promise.all([first, second, third]);
  assert.equal(openAtAbort, 4);
  assert.equal(firstResult.products.length, 4);
  // The gone page answers only what a staying request still read for it.
  assert.deepEqual(secondResult.products, [{ productId: '203', configured: false }]);
  assert.deepEqual(thirdResult.products, [{ productId: '203', configured: false }]);
  // The first page's four reads and the shared 203; 200, 201 and 202 were skipped.
  assert.equal(s.reads.effective, 5);
  // The next page reads the three abandoned products afresh and reuses the answer for 203.
  for (const productId of ['200', '201', '202']) s.publish(productId, `rev-${productId}`);
  assert.deepEqual((await page(200)).products, [
    { productId: '200', configured: true },
    { productId: '201', configured: true },
    { productId: '202', configured: true },
    { productId: '203', configured: false },
  ]);
  assert.equal(s.reads.effective, 8);
});

test('a batch whose buyer has gone before any answer ends as cancelled, and is not logged', async () => {
  const s = storefront();
  const logged: string[] = [];
  const gone = new AbortController();
  gone.abort();
  const response = await handleBuyerRequest(
    new Request('https://app.invalid/v1/eligibility?productIds=1,2&shop=alpha.myshopify.com&signature=valid', {
      signal: gone.signal,
    }),
    s.service,
    'eligibility',
    (_value, level) => logged.push(level),
  );
  assert.equal(response.status, 499);
  assert.deepEqual(logged, []);
  assert.equal(s.reads.effective, 0, 'no product read starts');
});

test('a publish clears a cached "not configured" within 5 s, and an unpublish a cached "configured"', async () => {
  const s = storefront();
  assert.deepEqual(await s.eligibility('123'), { productId: '123', configured: false });
  s.publish('123', 'rev-1');
  s.state.now += ELIGIBILITY_CACHE_MS - 1;
  assert.deepEqual(await s.eligibility('123'), { productId: '123', configured: false }, 'still within 5 s');
  s.state.now += 1;
  assert.deepEqual(await s.eligibility('123'), { productId: '123', configured: true });
  s.state.published.delete('123');
  s.state.now += ELIGIBILITY_CACHE_MS - 1;
  assert.deepEqual(await s.eligibility('123'), { productId: '123', configured: true }, 'still within 5 s');
  s.state.now += 1;
  assert.deepEqual(await s.eligibility('123'), { productId: '123', configured: false });
  // A republish with optional geometry is not configured either.
  s.state.published.set('123', 'rev-optional');
  s.state.now += ELIGIBILITY_CACHE_MS;
  assert.deepEqual(await s.eligibility('123'), { productId: '123', configured: false });
});

test('an uninstall answers NOT_FOUND within 5 s, and a reinstall never reuses the old generation answer', async () => {
  const s = storefront();
  s.publish('123', 'rev-1');
  assert.deepEqual(await s.eligibility('123'), { productId: '123', configured: true });
  s.state.active = false;
  s.state.now += ELIGIBILITY_CACHE_MS;
  await assert.rejects(s.eligibility('123'), /NOT_FOUND/);
  // An unknown or inactive shop is not kept, so the reinstall is answered at once.
  s.state.active = true;
  s.state.generation = '2';
  assert.deepEqual(await s.eligibility('123'), { productId: '123', configured: true });

  // Generation 2's shop read is cached at t; product 123's generation-2 answer at t + 3 s outlives it.
  s.state.now += ELIGIBILITY_CACHE_MS;
  await s.eligibility('999');
  s.state.now += 3_000;
  assert.deepEqual(await s.eligibility('123'), { productId: '123', configured: true });
  // Reinstall as generation 3 with nothing published. Once the shop read expires the answer is read
  // again under the new generation, although generation 2's answer for 123 is still within its 5 s.
  s.state.generation = '3';
  s.state.published.clear();
  s.state.now += 2_000;
  const effective = s.reads.effective;
  assert.deepEqual(await s.eligibility('123'), { productId: '123', configured: false });
  assert.equal(s.reads.effective, effective + 1);
});

test('buyer, Market, country and currency share one answer because the answer depends on none of them', async () => {
  const s = storefront();
  s.publish('123', 'rev-1');
  const contexts = [
    '',
    '&country=DE&currency=EUR',
    '&country=US&currency=USD&marketId=gid://shopify/Market/2',
    '&logged_in_customer_id=42&path_prefix=/apps/insignia&locale=nl',
  ];
  for (const context of contexts)
    assert.deepEqual(await s.eligibility('123', context), { productId: '123', configured: true });
  assert.equal(s.reads.effective, 1);
  assert.equal(s.reads.proxy, contexts.length, 'every request is still signature-checked');
});

test('signatures, unknown shops and failed reads are never answered from the cache', async () => {
  const s = storefront();
  s.publish('123', 'rev-1');
  assert.deepEqual(await s.eligibility('123'), { productId: '123', configured: true });
  await assert.rejects(s.eligibility('123', '', 'alpha.myshopify.com', 'forged'), /NOT_FOUND/);
  // Another shop with the same product ID gets nothing from the first shop's entries.
  await assert.rejects(s.eligibility('123', '', 'beta.myshopify.com'), /NOT_FOUND/);
  await assert.rejects(s.eligibility('123', '', 'beta.myshopify.com'), /NOT_FOUND/);
  assert.equal(s.reads.shop, 3, 'an unknown shop is read every time');
  // A failed read is not kept: the next request reads again.
  const published = s.state.published;
  s.state.published = new Map(published);
  s.state.published.get = () => {
    throw new Error('database unavailable');
  };
  await assert.rejects(s.eligibility('500'), /database unavailable/);
  s.state.published = published;
  s.publish('500', 'rev-x');
  assert.deepEqual(await s.eligibility('500'), { productId: '500', configured: true });
  assert.equal(s.reads.effective, 3);
});

test('the cache is bounded: past 8192 answers the oldest are dropped, expired ones first', async () => {
  let now = START;
  const cache = createEligibilityCache<{ shopId: string }>(() => now);
  let loads = 0;
  const read = (productId: string) =>
    cache.configured({ shopId: 'tenant', installationGeneration: '1', productId }, async () => {
      loads++;
      return false;
    });
  for (let i = 0; i < 9000; i++) await read(String(i + 1));
  assert.equal(cache.size.answers, 8192);
  assert.equal(loads, 9000);
  await read('9000');
  assert.equal(loads, 9000, 'the newest is kept');
  await read('1');
  assert.equal(loads, 9001, 'the oldest was dropped');
  // Once they expire, a new entry sweeps every expired entry ahead of it.
  now += ELIGIBILITY_CACHE_MS;
  await read('new');
  assert.equal(cache.size.answers, 1);
  for (let i = 0; i < 1100; i++) await cache.shop(`shop-${i}.myshopify.com`, async () => ({ shopId: String(i) }));
  assert.equal(cache.size.shops, 1024);
});
