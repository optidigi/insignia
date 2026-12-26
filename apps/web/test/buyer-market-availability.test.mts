import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type ListedStorefrontToken,
  type MarketAvailabilityRead,
  VariantAvailabilityError,
  type VariantAvailabilitySnapshot,
} from '@insignia/shopify';
import {
  createMarketAvailability,
  type MarketDiagnostic,
  type MarketRequestBudget,
  type StorefrontTokenStore,
} from '../src/server/buyer/market-availability.ts';

const scope = { shopId: 'tenant', installationGeneration: '1' };
const target = {
  ...scope,
  productId: 'gid://shopify/Product/111',
  variantIds: ['gid://shopify/ProductVariant/222'],
  country: 'NL',
};
const snapshot: VariantAvailabilitySnapshot = {
  ...scope,
  productId: target.productId,
  observedAt: '2026-12-15T12:00:00.000Z',
  freshUntil: '2026-12-15T12:00:30.000Z',
  variants: [{ id: target.variantIds[0] ?? '', available: false }],
};
const observed: MarketAvailabilityRead = { kind: 'observed', snapshot, outsideMarket: false };
const listed = (id: number, accessToken: string, productScope = true): ListedStorefrontToken => ({
  id: `gid://shopify/StorefrontAccessToken/${id}`,
  accessToken,
  createdAt: `2026-12-1${id}T00:00:00Z`,
  productScope,
});

type Stored = { granted: boolean; token: string | null; expected: unknown };
function harness(initial: Stored | null, options: { budgetMs?: number } = {}) {
  let stored = initial;
  let claim: 'claimed' | 'blocked' | 'changed' | 'inactive' = 'claimed';
  const claims: unknown[] = [];
  const writes: (string | null)[] = [];
  const store: StorefrontTokenStore = {
    read: async () => (stored ? { ...stored } : null),
    replace: async (_scope, input) => {
      if (!stored) return 'inactive';
      if (stored.expected !== input.expected) return 'changed';
      writes.push(input.token);
      stored = { ...stored, token: input.token, expected: `sealed:${input.token}` };
      return 'stored';
    },
    claim: async (_scope, input) => {
      claims.push(input.expected);
      return claim;
    },
  };
  const reads: string[] = [];
  const signals: AbortSignal[] = [];
  let answers: Record<string, MarketAvailabilityRead | (() => Promise<MarketAvailabilityRead>)> = {};
  let tokens: ListedStorefrontToken[] | null = [];
  const created: string[] = [];
  const removed: string[] = [];
  let next: (string | null)[] = [];
  let createGate: Promise<void> = Promise.resolve();
  const notes: MarketDiagnostic[] = [];
  const background: Promise<unknown>[] = [];
  const probes: string[] = [];
  let seesProducts: boolean | null | Promise<boolean | null> = true;
  const market = createMarketAvailability({
    probe: async (storefront) => {
      probes.push(storefront.accessToken);
      return seesProducts;
    },
    store,
    read: async (_target, storefront, signal) => {
      reads.push(storefront.accessToken);
      signals.push(signal);
      const answer = answers[storefront.accessToken];
      return typeof answer === 'function' ? answer() : (answer ?? observed);
    },
    clock: () => new Date('2026-12-15T12:00:00.000Z'),
    note: (value) => notes.push(value),
    background: (task) => background.push(task),
    ...(options.budgetMs ? { budgetMs: options.budgetMs } : {}),
  });
  let id = 100;
  const admin = {
    list: async () => tokens,
    create: async () => {
      await createGate;
      const token = next.shift() ?? null;
      if (!token) return null;
      created.push(token);
      return { id: `gid://shopify/StorefrontAccessToken/${++id}`, accessToken: token };
    },
    remove: async (tokenId: string) => {
      removed.push(tokenId);
      return true;
    },
  };
  return {
    observe: (requestBudget?: MarketRequestBudget) =>
      market.observe({ target, shopDomain: 'owned.myshopify.com', admin, ...(requestBudget && { requestBudget }) }),
    setAnswers: (value: typeof answers) => {
      answers = value;
    },
    setNext: (...value: (string | null)[]) => {
      next = value;
    },
    setListed: (value: ListedStorefrontToken[] | null) => {
      tokens = value;
    },
    setClaim: (value: typeof claim) => {
      claim = value;
    },
    setStored: (value: Stored | null) => {
      stored = value;
    },
    gateCreation: () => {
      let open = () => {};
      createGate = new Promise((resolve) => {
        open = resolve;
      });
      return () => open();
    },
    settle: () => Promise.all(background),
    setSeesProducts: (value: typeof seesProducts) => {
      seesProducts = value;
    },
    probes,
    claims,
    reads,
    signals,
    created,
    removed,
    writes,
    notes,
  };
}

test('uses the stored token for one Market read', async () => {
  const h = harness({ granted: true, token: 'stored-token', expected: 'sealed' });
  assert.deepEqual(await h.observe(), snapshot);
  assert.deepEqual(h.reads, ['stored-token']);
  assert.deepEqual(h.claims, []);
  assert.deepEqual(h.notes, [{ market: 'answered', token: 'stored' }]);
});

test('keeps the Admin check, creating nothing, without the grant, a credential row or a readable store', async () => {
  for (const initial of [
    null,
    { granted: false, token: null, expected: null },
    { granted: false, token: 'x', expected: 'x' },
  ]) {
    const h = harness(initial);
    h.setNext('never');
    assert.equal(await h.observe(), null);
    assert.deepEqual([h.reads, h.claims, h.created], [[], [], []]);
    assert.deepEqual(h.notes, [{ market: 'no_scope' }]);
  }
  const notes: MarketDiagnostic[] = [];
  const market = createMarketAvailability({
    store: {
      read: async () => {
        throw new Error('database unavailable');
      },
      replace: async () => 'stored',
      claim: async () => 'claimed',
    },
    read: async () => observed,
    note: (value) => notes.push(value),
  });
  const admin = { list: async () => [], create: async () => null, remove: async () => true };
  assert.equal(await market.observe({ target, shopDomain: 'owned.myshopify.com', admin }), null);
  assert.deepEqual(notes, [{ market: 'store_unavailable' }]);
});

test('creates and stores a token on first need under the creation lease, then reads with it', async () => {
  const h = harness({ granted: true, token: null, expected: null });
  h.setNext('first-token');
  assert.deepEqual(await h.observe(), snapshot);
  assert.deepEqual(h.claims, [null]);
  assert.deepEqual(h.writes, ['first-token']);
  assert.deepEqual(h.reads, ['first-token']);
  assert.deepEqual(h.probes, ['first-token']);
  assert.deepEqual(h.notes, [{ market: 'answered', token: 'created', seesProducts: true }]);
  assert.deepEqual(await h.observe(), snapshot);
  assert.deepEqual(h.created, ['first-token']);
  assert.deepEqual(h.probes, ['first-token']);
});

test("reuses the newest of the app's listed tokens and deletes the others instead of creating one", async () => {
  const h = harness({ granted: true, token: null, expected: 'sealed-under-retired-key' });
  h.setListed([listed(1, 'older'), listed(3, 'newest'), listed(2, 'no-scope', false)]);
  h.setNext('never');
  assert.deepEqual(await h.observe(), snapshot);
  await h.settle();
  assert.deepEqual(h.claims, ['sealed-under-retired-key']);
  assert.deepEqual(h.created, []);
  assert.deepEqual(h.writes, ['newest']);
  assert.deepEqual(h.reads, ['newest']);
  assert.deepEqual(h.removed.sort(), [listed(1, '').id, listed(2, '').id]);
  assert.deepEqual(h.notes, [{ market: 'answered', token: 'reused', seesProducts: true }]);
});

test('concurrent first needs in one process take one lease and create one token', async () => {
  const h = harness({ granted: true, token: null, expected: null });
  h.setNext('only-token', 'second-token');
  const results = await Promise.all([h.observe(), h.observe(), h.observe()]);
  assert.deepEqual(results, [snapshot, snapshot, snapshot]);
  assert.deepEqual(h.claims, [null]);
  assert.deepEqual(h.created, ['only-token']);
});

test('without the lease (another process holds it, or the daily cap is reached) the Admin check decides', async () => {
  const h = harness({ granted: true, token: null, expected: null });
  h.setClaim('blocked');
  h.setNext('never');
  assert.equal(await h.observe(), null);
  assert.deepEqual([h.created, h.reads], [[], []]);
  assert.deepEqual(h.notes, [{ market: 'no_token', token: 'blocked' }]);
});

test("uses another process's token when it stored one first", async () => {
  const before = harness({ granted: true, token: null, expected: null });
  before.setClaim('changed');
  before.setStored({ granted: true, token: null, expected: null });
  const pending = before.observe();
  before.setStored({ granted: true, token: 'theirs', expected: 'sealed:theirs' });
  assert.deepEqual(await pending, snapshot);
  assert.deepEqual(before.reads, ['theirs']);
  assert.deepEqual(before.notes, [{ market: 'answered', token: 'lost_race' }]);

  const during = harness({ granted: true, token: null, expected: null });
  during.setNext('mine');
  const open = during.gateCreation();
  const racing = during.observe();
  await new Promise((resolve) => setImmediate(resolve));
  during.setStored({ granted: true, token: 'theirs', expected: 'sealed:theirs' });
  open();
  assert.deepEqual(await racing, snapshot);
  await during.settle();
  assert.deepEqual(during.reads, ['theirs']);
  assert.deepEqual(during.removed, ['gid://shopify/StorefrontAccessToken/101']);

  const cleared = harness({ granted: true, token: null, expected: null });
  cleared.setListed([listed(1, 'scope-less', false)]);
  cleared.setNext('mine');
  const reopen = cleared.gateCreation();
  const pending2 = cleared.observe();
  await new Promise((resolve) => setImmediate(resolve));
  cleared.setStored({ granted: true, token: null, expected: 'sealed:cleared' });
  reopen();
  assert.equal(await pending2, null);
  await cleared.settle();
  assert.deepEqual(cleared.removed, []);
  assert.deepEqual(cleared.notes, [{ market: 'no_token', token: 'blocked' }]);
});

test('replaces a rejected stored token once, deleting it, and reads again', async () => {
  const h = harness({ granted: true, token: 'revoked', expected: 'sealed:revoked' });
  h.setAnswers({ revoked: { kind: 'token_rejected' } });
  h.setListed([listed(1, 'revoked')]);
  h.setNext('replacement');
  assert.deepEqual(await h.observe(), snapshot);
  await h.settle();
  assert.deepEqual(h.reads, ['revoked', 'replacement']);
  assert.deepEqual(h.claims, ['sealed:revoked']);
  assert.deepEqual(h.writes, ['replacement']);
  assert.deepEqual(h.removed, [listed(1, '').id]);
  assert.deepEqual(h.notes, [{ market: 'answered', token: 'created', seesProducts: true }]);
});

test('a token rejected right after it was created keeps the Admin check, with no second creation', async () => {
  const h = harness({ granted: true, token: 'revoked', expected: 'sealed:revoked' });
  h.setAnswers({ revoked: { kind: 'token_rejected' }, fresh: { kind: 'token_rejected' } });
  h.setNext('fresh', 'another');
  assert.equal(await h.observe(), null);
  assert.deepEqual(h.reads, ['revoked', 'fresh']);
  assert.deepEqual(h.created, ['fresh']);
  assert.deepEqual(h.notes, [{ market: 'token_rejected', token: 'created', seesProducts: true }]);
});

test('a failed creation keeps the Admin check', async () => {
  const h = harness({ granted: true, token: null, expected: null });
  h.setNext(null);
  assert.equal(await h.observe(), null);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.notes, [{ market: 'no_token', token: 'create_failed' }]);
});

test('records why Shopify gave no Market answer, and a denial outside the Market', async () => {
  for (const reason of ['channel_locked', 'not_visible', 'throttled'] as const) {
    const h = harness({ granted: true, token: 'token', expected: 'sealed' });
    h.setAnswers({ token: { kind: 'unanswered', reason } });
    assert.equal(await h.observe(), null);
    assert.deepEqual(h.notes, [{ market: reason, token: 'stored' }]);
  }
  const h = harness({ granted: true, token: 'token', expected: 'sealed' });
  h.setAnswers({ token: { kind: 'observed', snapshot, outsideMarket: true } });
  assert.deepEqual(await h.observe(), snapshot);
  assert.deepEqual(h.notes, [{ market: 'outside_market', token: 'stored' }]);
});

test('one budget bounds the whole branch: past it the Admin check decides and the read is aborted', async () => {
  const h = harness({ granted: true, token: 'token', expected: 'sealed' }, { budgetMs: 20 });
  h.setAnswers({ token: () => new Promise<MarketAvailabilityRead>(() => {}) });
  const started = performance.now();
  assert.equal(await h.observe(), null);
  assert.ok(performance.now() - started < 1000);
  assert.equal(h.signals[0]?.aborted, true);
  assert.deepEqual(h.notes, [{ market: 'budget', token: 'stored' }]);
});

test('a product that outlasts its budget leaves no Market time for the next one in the same stock check', async () => {
  const h = harness({ granted: true, token: 'token', expected: 'sealed' }, { budgetMs: 20 });
  h.setAnswers({ token: () => new Promise<MarketAvailabilityRead>(() => {}) });
  const stockCheck = { remainingMs: 60_000 };
  assert.equal(await h.observe(stockCheck), null);
  assert.equal(stockCheck.remainingMs, 0);
  h.setAnswers({});
  assert.equal(await h.observe(stockCheck), null);
  assert.equal(stockCheck.remainingMs, 0);
  assert.deepEqual(h.reads, ['token'], 'no second Storefront read');
  assert.deepEqual(h.notes, [{ market: 'budget', token: 'stored' }, { market: 'budget' }]);
  assert.deepEqual(await h.observe({ remainingMs: 60_000 }), snapshot, 'another stock check is unaffected');
});

test('slow answers count together and fast ones keep the Market check for every product', async () => {
  const h = harness({ granted: true, token: 'token', expected: 'sealed' });
  const slow = { remainingMs: 100 };
  h.setAnswers({ token: () => new Promise((resolve) => setTimeout(() => resolve(observed), 70)) });
  assert.deepEqual(await h.observe(slow), snapshot);
  assert.equal(await h.observe(slow), null, 'the second read had only what the first one left');
  h.setAnswers({});
  const fast = { remainingMs: 5000 };
  for (let product = 0; product < 32; product++) assert.deepEqual(await h.observe(fast), snapshot);
});

test('a definite stock refusal survives a slow token diagnostics probe', async () => {
  const h = harness({ granted: true, token: null, expected: null }, { budgetMs: 20 });
  h.setNext('new-token');
  h.setSeesProducts(new Promise<boolean>(() => {}));
  assert.deepEqual(await h.observe(), snapshot);
  assert.deepEqual(h.notes, [{ market: 'answered', token: 'created' }]);
});

test('a positive Market answer returns while the token diagnostics probe is pending', async () => {
  const h = harness({ granted: true, token: null, expected: null }, { budgetMs: 20 });
  let resolveProbe = () => {};
  const probe = new Promise<boolean>((resolve) => {
    resolveProbe = () => resolve(true);
  });
  const available = { ...snapshot, variants: snapshot.variants.map((variant) => ({ ...variant, available: true })) };
  h.setNext('new-token');
  h.setSeesProducts(probe);
  h.setAnswers({ 'new-token': { ...observed, snapshot: available } });

  assert.deepEqual(await h.observe(), available);
  assert.deepEqual(h.probes, ['new-token']);
  const expectedNotes = [{ market: 'answered', token: 'created' }];
  assert.deepEqual(h.notes, expectedNotes);

  resolveProbe();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.notes, expectedNotes);
});

test('a creation that outlasts the budget still stores its token for the next request', async () => {
  const h = harness({ granted: true, token: null, expected: null }, { budgetMs: 20 });
  h.setNext('slow-token');
  const open = h.gateCreation();
  assert.equal(await h.observe(), null);
  assert.deepEqual(h.notes, [{ market: 'budget' }]);
  open();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(h.writes, ['slow-token']);
  assert.deepEqual(await h.observe(), snapshot);
  assert.deepEqual(h.reads, ['slow-token']);
});

test('records when a new token sees no products, or leaves it out when the probe has no answer', async () => {
  for (const [value, expected] of [
    [false, { market: 'not_visible', token: 'created', seesProducts: false }],
    [null, { market: 'not_visible', token: 'created' }],
  ] as const) {
    const h = harness({ granted: true, token: null, expected: null });
    h.setNext('new-token');
    h.setSeesProducts(value);
    h.setAnswers({ 'new-token': { kind: 'unanswered', reason: 'not_visible' } });
    assert.equal(await h.observe(), null);
    assert.deepEqual(h.notes, [expected]);
  }
});

test('a Storefront outage keeps the Admin check, as before the Market read existed', async () => {
  const h = harness({ granted: true, token: 'token', expected: 'sealed' });
  h.setAnswers({
    token: async () => {
      throw new VariantAvailabilityError('provider_unavailable');
    },
  });
  assert.equal(await h.observe(), null);
  assert.deepEqual(h.notes, [{ market: 'provider_unavailable', token: 'stored' }]);
});

test('other Storefront failures keep their refusal', async () => {
  const failure = new Error('provider unavailable');
  const h = harness({ granted: true, token: 'token', expected: 'sealed' });
  h.setAnswers({
    token: async () => {
      throw failure;
    },
  });
  await assert.rejects(h.observe(), (error) => error === failure);
  assert.deepEqual(h.notes, [{ market: 'failed', token: 'stored' }]);
});
