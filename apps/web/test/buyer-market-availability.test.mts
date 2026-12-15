import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MarketAvailabilityRead, VariantAvailabilitySnapshot } from '@insignia/shopify';
import { createMarketAvailability, type StorefrontTokenStore } from '../src/server/buyer/market-availability.ts';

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

function harness(initial: { granted: boolean; token: string | null } | null) {
  let stored = initial ? { granted: initial.granted, token: initial.token, expected: initial.token } : null;
  let now = Date.parse('2026-12-15T12:00:00.000Z');
  const writes: (string | null)[] = [];
  const store: StorefrontTokenStore = {
    read: async () => (stored ? { ...stored } : null),
    replace: async (_scope, input) => {
      if (!stored) return 'inactive';
      if (stored.expected !== input.expected) return 'changed';
      writes.push(input.token);
      stored = { ...stored, token: input.token, expected: input.token };
      return 'stored';
    },
  };
  const reads: string[] = [];
  let answers: Record<string, MarketAvailabilityRead> = {};
  const created: string[] = [];
  let next: (string | null)[] = [];
  const market = createMarketAvailability({
    store,
    read: async (_target, storefront) => {
      reads.push(storefront.accessToken);
      return answers[storefront.accessToken] ?? { kind: 'observed', snapshot };
    },
    clock: () => new Date(now),
  });
  const createToken = async () => {
    const token = next.shift() ?? null;
    if (token) created.push(token);
    return token;
  };
  return {
    observe: () => market.observe({ target, shopDomain: 'owned.myshopify.com', createToken }),
    setAnswers: (value: Record<string, MarketAvailabilityRead>) => {
      answers = value;
    },
    setNext: (...tokens: (string | null)[]) => {
      next = tokens;
    },
    advance: (ms: number) => {
      now += ms;
    },
    setStored: (value: typeof stored) => {
      stored = value;
    },
    reads,
    created,
    writes,
  };
}

test('uses the stored token for one Market read', async () => {
  const h = harness({ granted: true, token: 'stored-token' });
  assert.deepEqual(await h.observe(), snapshot);
  assert.deepEqual(h.reads, ['stored-token']);
  assert.deepEqual(h.created, []);
});

test('keeps the Admin check when the shop has not granted the scope or has no credential, creating nothing', async () => {
  for (const initial of [null, { granted: false, token: null }, { granted: false, token: 'stale' }]) {
    const h = harness(initial);
    h.setNext('never');
    assert.equal(await h.observe(), null);
    assert.deepEqual(h.reads, []);
    assert.deepEqual(h.created, []);
  }
});

test('creates and stores a token on first need, then reads with it', async () => {
  const h = harness({ granted: true, token: null });
  h.setNext('first-token');
  assert.deepEqual(await h.observe(), snapshot);
  assert.deepEqual(h.writes, ['first-token']);
  assert.deepEqual(h.reads, ['first-token']);
  assert.deepEqual(await h.observe(), snapshot);
  assert.deepEqual(h.created, ['first-token']);
});

test('concurrent first needs create one token', async () => {
  const h = harness({ granted: true, token: null });
  h.setNext('only-token', 'second-token');
  const results = await Promise.all([h.observe(), h.observe(), h.observe()]);
  assert.deepEqual(results, [snapshot, snapshot, snapshot]);
  assert.deepEqual(h.created, ['only-token']);
});

test("uses another process's token when its own store loses the compare-and-set", async () => {
  const h = harness({ granted: true, token: null });
  h.setNext('mine');
  const original = h.observe;
  // Another process stores its token between this read and this store.
  h.setStored({ granted: true, token: null, expected: null });
  const pending = original();
  h.setStored({ granted: true, token: 'theirs', expected: 'theirs' });
  assert.deepEqual(await pending, snapshot);
  assert.deepEqual(h.reads, ['theirs']);
});

test('replaces a rejected token once and reads again; a second rejection keeps the Admin check', async () => {
  const h = harness({ granted: true, token: 'revoked' });
  h.setAnswers({ revoked: { kind: 'token_rejected' } });
  h.setNext('replacement');
  assert.deepEqual(await h.observe(), snapshot);
  assert.deepEqual(h.reads, ['revoked', 'replacement']);
  assert.deepEqual(h.writes, ['replacement']);

  const twice = harness({ granted: true, token: 'revoked' });
  twice.setAnswers({ revoked: { kind: 'token_rejected' }, fresh: { kind: 'token_rejected' } });
  twice.setNext('fresh', 'another');
  assert.equal(await twice.observe(), null);
  assert.deepEqual(twice.reads, ['revoked', 'fresh']);
  assert.deepEqual(twice.created, ['fresh']);
});

test('keeps the Admin check when Shopify gives no Market answer', async () => {
  for (const reason of ['channel_locked', 'not_visible', 'throttled'] as const) {
    const h = harness({ granted: true, token: 'token' });
    h.setAnswers({ token: { kind: 'unanswered', reason } });
    assert.equal(await h.observe(), null);
  }
});

test('a failed creation keeps the Admin check and is not retried for ten minutes', async () => {
  const h = harness({ granted: true, token: null });
  h.setNext(null);
  assert.equal(await h.observe(), null);
  h.setNext('later');
  assert.equal(await h.observe(), null);
  assert.deepEqual(h.created, []);
  h.advance(600_001);
  assert.deepEqual(await h.observe(), snapshot);
  assert.deepEqual(h.created, ['later']);
});

test('an unreadable token store keeps the Admin check', async () => {
  const market = createMarketAvailability({
    store: {
      read: async () => {
        throw new Error('database unavailable');
      },
      replace: async () => 'stored',
    },
    read: async () => ({ kind: 'observed', snapshot }),
  });
  assert.equal(
    await market.observe({ target, shopDomain: 'owned.myshopify.com', createToken: async () => 'unused' }),
    null,
  );
});

test('other Storefront failures keep their refusal', async () => {
  const h = harness({ granted: true, token: 'token' });
  const failure = new Error('provider unavailable');
  const market = createMarketAvailability({
    store: { read: async () => ({ granted: true, token: 'token', expected: 'token' }), replace: async () => 'stored' },
    read: async () => {
      throw failure;
    },
  });
  await assert.rejects(
    market.observe({ target, shopDomain: 'owned.myshopify.com', createToken: async () => null }),
    (error) => error === failure,
  );
  assert.deepEqual(h.reads, []);
});
