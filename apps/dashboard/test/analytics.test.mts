import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Analytics } from '../src/data/analytics.ts';
import { createDashboard, type Source, type StoreFacts } from '../src/data/dashboard.ts';
import type { StoreFilter } from '../src/data/filter.ts';
import type { Finding } from '../src/data/findings.ts';
import { lastSteps, PERIODS, type Period, type StoreUse, sum, type Tally, type UseSums } from '../src/data/numbers.ts';
import type { Plan, PlanChange, Problem, StoreRef } from '../src/data/types.ts';
import { nothingText } from '../src/lib/analytics.ts';
import { addDays, chartDay } from '../src/lib/days.ts';
import { chosenHref, filterChoices } from '../src/lib/stores.ts';
import { createSampleSource, SAMPLES, type SampleName } from '../src/sample/source.ts';

const now = new Date('2026-12-28T12:00:00Z');
const ago = (days: number) => `${addDays('2026-12-28', -days)}T12:00:00Z`;
const sample = (name: SampleName, change: (source: Source) => Partial<Source> = () => ({})) => {
  const source = createSampleSource(name, () => now);
  return createDashboard({ ...source, ...change(source) }, 'live');
};
const zero: [number, number] = [0, 0];
const none: UseSums = { opened: 0, quantities: 0, price: 0, left: 0, failures: {} };

/** `orders` and `added`: in the period and in the one before. */
type Made = Partial<Omit<StoreFacts, 'orders'>> & {
  orders?: [now: number, before: number];
  firstAt?: string;
  added?: [now: number, before: number];
  shoppers?: Partial<UseSums>;
  earlier?: Partial<UseSums>;
};
const inBoth = ([now, before]: [number, number]) => ({
  [addDays('2026-12-28', -1)]: now,
  [addDays('2026-12-28', -31)]: before,
});
/** Made-up stores that are installed for long, have a live product and no plan that we know, unless they say so. */
async function read(
  made: Record<string, Made>,
  more: Partial<Source> = {},
  query: { filter?: StoreFilter; period?: Period } = {},
): Promise<Analytics> {
  const stores = Object.entries(made).map(
    ([id, { orders = zero, firstAt = null, added: _, shoppers: __, earlier: ___, ...own }]): StoreFacts => ({
      id,
      domain: `${id}.myshopify.com`,
      analyticsId: id,
      test: false,
      markedTest: false,
      developmentStore: false,
      firstInstalledAt: ago(200),
      installedAt: ago(200),
      uninstalledAt: null,
      plan: null,
      stopsAt: null,
      uninstallReason: null,
      setUpProducts: 1,
      liveProducts: 1,
      ticked: [],
      statistics: true,
      ...own,
      orders: { total: orders[0] + orders[1], firstAt, lastAt: null, perDay: inBoth(orders) },
    }),
  );
  const uses = Object.entries(made).flatMap(([analyticsId, { added = zero, shoppers, earlier }]): StoreUse[] =>
    shoppers || earlier
      ? [{ analyticsId, added: inBoth(added), now: { ...none, ...shoppers }, before: { ...none, ...earlier } }]
      : [],
  );
  const source: Source = {
    ...createSampleSource('quiet', () => now),
    stores: async () => stores,
    switches: async () => ({ audiences: {}, paused: [], exceptions: [] }),
    history: async () => [],
    groups: async () => [],
    problems: async () => [],
    erased: async () => [],
    countedSince: '2026-01-01',
    designerUse: async () => ({ state: 'read', stores: uses }),
    refusals: async () => ({ state: 'read', stores: [] }),
    planChanges: async () => [],
    ...more,
  };
  return createDashboard(source, 'live').analytics({ filter: {}, period: 30, ...query });
}
const second = ['FREE_PRODUCT_TAKEN'];
const refusedAt =
  (stores: Record<string, string[]>): Source['refusals'] =>
  async () => ({
    state: 'read',
    stores: Object.entries(stores).map(([analyticsId, codes]) => ({ analyticsId, codes })),
  });
const ids = (stores: readonly StoreRef[] = []) => stores.map(({ id }) => id);
const said = ({ findings }: Analytics) =>
  findings.map(({ rule, stores }) => [rule, ...stores.map(({ id }) => id)].join(' '));
const find = <Rule extends Finding['rule']>({ findings }: Analytics, rule: Rule) =>
  findings.find((one): one is Extract<Finding, { rule: Rule }> => one.rule === rule);
const problem = (store: string, kind: Problem['kind'], needsUs: boolean): Problem => ({
  id: `${kind} ${store}`,
  kind,
  store: { id: store, domain: `${store}.myshopify.com` },
  test: false,
  subject: null,
  since: ago(1),
  code: 'X',
  needsUs,
  retriesUntil: null,
  asked: null,
  dueAt: null,
});

test('its numbers are those of Stores, with every filter, period and situation', async () => {
  const groups = await sample('busy').groups();
  const filters: StoreFilter[] = [{}, ...filterChoices(groups).flatMap(({ items }) => items.map(([, one]) => one))];
  for (const name of Object.keys(SAMPLES) as SampleName[]) {
    if (name === 'offline') continue;
    const board = sample(name);
    // A thousand stores take long, and are counted in the same way.
    const many = name === 'many';
    for (const period of many ? (['all'] as const) : PERIODS)
      for (const filter of many ? [{}] : filters) {
        const about: string = `${name} ${period} ${JSON.stringify(filter)}`;
        const query = { filter, period };
        const [found, stores, cart] = [
          await board.analytics(query),
          await board.stores(query),
          await board.cart(query),
        ];
        const same = ({ now, before }: Tally) => ({ now, before });
        assert.deepEqual(same(found.orders), stores.orders, about);
        assert.deepEqual(same(found.selling), stores.selling, about);
        assert.deepEqual(same(found.added), stores.added, about);
        assert.deepEqual([found.added.removed, found.installed], [stores.removed, stores.installed], about);
        assert.deepEqual(found.marks, await board.marks(query), about);
        assert.equal(found.cart.state, cart.state, about);
        if (found.cart.state === 'read' && cart.state === 'read') {
          assert.deepEqual([found.cart.added, found.cart.days], [cart.added, cart.days], about);
          const { shoppers } = found.parts;
          if (shoppers.state === 'read') {
            const { left, steps } = shoppers.now;
            assert.equal(steps.added, cart.added?.now, about);
            assert.equal(left.known + left.unknown + steps.added, steps.opened, about);
          }
          const { movement } = found.cart;
          if (movement && cart.added?.before != null)
            assert.equal(movement.change, cart.added.now - cart.added.before, about);
        }
        const { change, up, down } = found.orders.movement;
        assert.equal(change, stores.orders.now - (stores.orders.before ?? 0), about);
        assert.equal(
          sum([...up.first, ...down.first].map((one) => one.change)) + up.more.change + down.more.change,
          change,
        );
        const { selling, added, plans } = found;
        assert.equal(selling.started.length - selling.stopped.length, selling.now - (selling.before ?? 0), about);
        assert.equal(sum(added.days.map((day) => day.added.length)), added.now, about);
        if (added.removed) assert.equal(sum(added.days.map((day) => day.removed.length)), added.removed.now, about);
        assert.equal(sum(plans.stores.map((one) => one.stores.length)), found.installed, about);
        const named = found.findings.flatMap((one) => one.stores.map(({ id }) => id));
        assert.ok(found.findings.length <= 3 && new Set(named).size === named.length, about);
      }
  }
});

test('the made-up stores put a design in the cart for every order, and never less than nothing', async () => {
  const { stores } = await sample('busy').stores({ filter: {}, period: 30 });
  const source = createSampleSource('busy', () => now);
  const use = await source.designerUse({ before: '2026-10-29', from: '2026-11-28', until: '2026-12-28' });
  assert.ok(use.state === 'read');
  for (const store of stores) {
    const found: StoreUse | undefined = use.stores.find(({ analyticsId }) => analyticsId === store.id);
    if (found) assert.ok(sum(Object.values(found.added)) >= store.orders.now + store.orders.before, store.domain);
  }
  const { parts, one } = await sample('one').analytics({ filter: {}, period: 30 });
  assert.ok(one?.firstOrder && Object.values(parts).every(({ state }) => ['early', 'read'].includes(state)));
});

test('a store that sold and sells nothing now is named from 5 orders, unless To do has it already', async () => {
  assert.deepEqual(said(await read({ a: { orders: [0, 5] } })), ['stopped-selling a']);
  assert.deepEqual(said(await read({ a: { orders: [0, 4] } })), []);
  assert.deepEqual(said(await read({ a: { orders: [1, 5] } })), []);
  assert.deepEqual(said(await read({ a: { orders: [0, 5], uninstalledAt: ago(3) } })), []);
  const two = { a: { orders: [0, 9] }, b: { orders: [0, 8] } } satisfies Record<string, Made>;
  const problems = async () => [problem('a', 'connection-lost', true), problem('b', 'store-frozen', false)];
  const found = await read(two, { problems });
  assert.deepEqual(find(found, 'stopped-selling')?.stores, [
    { id: 'b', domain: 'b.myshopify.com', before: 8, cause: 'store-frozen' },
  ]);
  assert.equal(find(found, 'selling-less'), undefined, 'not by another rule either');
});

test('orders are up or down only when that is no chance, with the fewest stores that explain half', async () => {
  for (const [orders, speaks] of [
    [[29, 10], true],
    [[28, 10], false],
    [[85, 50], true],
    [[84, 50], false],
    [[10, 0], true],
    [[9, 0], false],
    // Beyond chance, but less than a fifth.
    [[1200, 1000], true],
    [[1199, 1000], false],
    [[10, 29], true],
    [[11, 29], false],
  ] as const) {
    const finding = find(await read({ a: { orders: [...orders] } }), 'orders-changed');
    assert.equal(Boolean(finding), speaks, String(orders));
    if (finding) assert.deepEqual([finding.stores, finding.spread], [[], null], 'one store is no explanation');
  }
  const changes = (all: number[]) =>
    Object.fromEntries(all.map((up, at) => [`s${at}`, { orders: [10 + up, 10] } as Made]));
  const half = find(await read(changes([30, 20, 5, 5])), 'orders-changed');
  assert.deepEqual([half?.change, half?.stores.map(({ id }) => id), half?.spread], [60, ['s0'], null]);
  assert.deepEqual(
    find(await read(changes([29, 21, 5, 5])), 'orders-changed')?.stores.map(({ id }) => id),
    ['s0', 's1'],
  );
  const spread = find(await read(changes([10, 10, 10, 10, 10, 10, 10, 0, -1])), 'orders-changed');
  assert.deepEqual([spread?.stores.length, spread?.spread?.length], [3, 7]);
});

test('a failure stands out from 20 times, when it grew by itself and faster than the openings', async () => {
  const failing = (now: number, before: number, opened = 1000, earlier = 1000): Made => ({
    shoppers: { opened, failures: { refused_file_too_large: now } },
    earlier: { opened: earlier, failures: { refused_file_too_large: before } },
  });
  const rule = 'more-failures';
  assert.ok(find(await read({ a: failing(20, 1) }), rule));
  assert.equal(find(await read({ a: failing(19, 0) }), rule), undefined);
  assert.equal(find(await read({ a: failing(27, 10) }), rule), undefined, 'can be chance');
  assert.equal(find(await read({ a: failing(10, 80) }), rule), undefined, 'less is no problem');
  // 209 against 134 is clear, but its share of the openings has to be a fifth higher too.
  assert.ok(find(await read({ a: failing(240, 100, 2000, 1000) }), rule));
  assert.equal(find(await read({ a: failing(239, 100, 2000, 1000) }), rule), undefined);
  const two = await read({ a: failing(100, 40), b: failing(100, 40), c: failing(0, 0) });
  assert.deepEqual([find(two, rule)?.times, ids(find(two, rule)?.at)], [{ now: 200, before: 80 }, ['a', 'b']]);
  assert.deepEqual(
    find(two, rule)?.stores.map(({ id }) => id),
    ['a'],
  );
  assert.deepEqual(find(await read({ a: failing(99, 40), b: failing(50, 20), c: failing(50, 20) }), rule)?.stores, []);
  assert.deepEqual(find(await read({ a: failing(200, 80) }), rule)?.stores, []);
  const short = await read({ a: failing(200, 0) }, { countedSince: '2026-12-01' });
  assert.equal(find(short, rule), undefined, 'the period before is not complete');
  assert.ok(short.parts.failures.state === 'read' && short.parts.failures.per100.before === null);
});

test('most leave at one step only from 100, and 10 points ahead of the next', async () => {
  const leaving = (artwork: number, quantities: number, review: number): Partial<UseSums> => ({
    opened: 5000,
    quantities: quantities + review,
    price: review,
    left: artwork + quantities + review,
  });
  const rule = 'last-step';
  const first = find(await read({ a: { shoppers: leaving(45, 35, 20) } }), rule);
  assert.deepEqual(
    [first?.step, first?.share, first?.was, first?.stores],
    ['artwork', { part: 45, of: 100, percent: 45 }, null, []],
  );
  assert.equal(find(await read({ a: { shoppers: leaving(44, 35, 20) } }), rule), undefined, 'of 99');
  assert.equal(find(await read({ a: { shoppers: leaving(44, 35, 21) } }), rule), undefined, '9 points');
  const [now, before] = [leaving(380, 270, 350), leaving(310, 340, 350)];
  assert.equal(find(await read({ a: { shoppers: { ...now, opened: 1 } } }), rule), undefined);
  const clear = { shoppers: leaving(420, 300, 280), earlier: leaving(340, 340, 320) };
  assert.equal(find(await read({ a: clear }), rule)?.was?.percent, 34);
  assert.equal(find(await read({ a: clear }, { countedSince: '2026-12-01' }), rule)?.was, null);
  assert.equal(find(await read({ a: { shoppers: leaving(420, 300, 280), earlier: before } }), rule)?.was?.percent, 31);
  assert.equal(
    find(await read({ a: { shoppers: leaving(42, 30, 28), earlier: leaving(31, 34, 35) } }), rule)?.was,
    null,
  );
  // A store is named with 30 that left there or elsewhere, and 10 points above all.
  const named = await read({
    busy: { shoppers: leaving(500, 300, 200) },
    high: { shoppers: leaving(20, 5, 5) },
    few: { shoppers: leaving(29, 0, 0) },
    near: { shoppers: leaving(60, 20, 20) },
  });
  assert.equal(find(named, rule)?.share.percent, 53);
  assert.deepEqual(
    find(named, rule)?.stores.map(({ id }) => id),
    ['high'],
  );
});

test('a store that sells less than half is named from 10 orders, but not when it is the only one', async () => {
  const beside = { b: { orders: [30, 30] } } satisfies Record<string, Made>;
  const less = async (now: number, before: number) =>
    find(await read({ a: { orders: [now, before] }, ...beside }), 'selling-less')?.stores.map(({ id }) => id);
  assert.deepEqual(await less(5, 20), ['a']);
  assert.equal(await less(6, 20), undefined, 'can be chance');
  assert.equal(await less(51, 101), undefined, 'more than half');
  assert.equal(await less(1, 11), undefined, 'can be chance');
  assert.deepEqual(await less(1, 13), ['a']);
  assert.equal(find(await read({ a: { orders: [5, 20] } }), 'selling-less'), undefined);
});

test('nothing live is said of the new stores of the period, from 14 days after the first installation', async () => {
  const came = (days: number, more: Made = {}): Made => ({
    firstInstalledAt: ago(days),
    installedAt: ago(days),
    liveProducts: 0,
    ...more,
  });
  const stores = {
    a13: came(13),
    a14: came(14),
    a30: came(30),
    a31: came(31),
    a91: came(91),
    live: came(20, { liveProducts: 1 }),
    gone: came(20, { uninstalledAt: ago(2) }),
    back: came(20, { firstInstalledAt: ago(150) }),
  };
  const waiting = async (period: Period) => said(await read(stores, {}, { period }));
  assert.deepEqual(await waiting(7), []);
  assert.deepEqual(await waiting(30), ['nothing-live a30 a14']);
  assert.deepEqual(await waiting(90), ['nothing-live a31 a30 a14']);
  assert.deepEqual(await waiting('all'), ['nothing-live back a91 a31 a30 a14']);
  assert.deepEqual(said(await read({ only: came(14) })), ['nothing-live only']);
});

test('a refused second product counts only for a store on Free now', async () => {
  const on = (plan: 'free' | 'pro'): Made => ({ plan: { plan, at: ago(0), paid: plan === 'pro' } });
  const wanted = refusedAt({ a: second, b: second, c: ['DRAFT_INVALID'], gone: second, unknown: second });
  const stores = { a: on('free'), b: on('pro'), c: on('free'), gone: { ...on('free'), uninstalledAt: ago(1) } };
  assert.deepEqual(said(await read(stores, { refusals: wanted })), ['second-product a']);
  assert.deepEqual(said(await read({ a: on('free') }, { refusals: wanted })), ['second-product a']);
  const failed = await read(stores, { refusals: async () => ({ state: 'failed' }) });
  assert.deepEqual([said(failed), failed.missing], [[], ['refusals']]);
  assert.match(nothingText(failed), /Missing: Free stores that wanted a second product\./);
});

test('what stops publishing counts each store once per reason, and a code without a name is Other', async () => {
  const refusals = refusedAt({
    a: ['NEW_CODE', 'PUBLICATION_INCOMPLETE', 'DRAFT_INVALID'],
    b: ['LEAN_PRICING_INVALID', 'PLAN_FEATURE_REQUIRED', 'FREE_PRODUCT_TAKEN'],
    c: ['PLAN_FEATURE_REQUIRED', 'GEOMETRY_INVALID'],
    unknown: ['DRAFT_INVALID'],
  });
  const { refused } = (await read({ a: {}, b: {}, c: {}, d: {} }, { refusals })).parts;
  assert.ok(refused.state === 'read');
  assert.equal(refused.stores, 3);
  assert.deepEqual(
    refused.reasons.map(({ name, stores }) => [name, ...ids(stores)]),
    [
      ['Needs a higher plan', 'b', 'c'],
      ['Setup isn’t finished', 'a'],
      ['Wrong price', 'b'],
      ['Other', 'a', 'c'],
    ],
  );
  const failed = await read({ a: {} }, { refusals: async () => ({ state: 'failed' }) });
  assert.deepEqual(failed.parts.refused, { state: 'failed' });
});

test('live products are of installed stores only, and orders of the stores and days that were counted', async () => {
  const live = Object.fromEntries([0, 1, 1, 5, 6, 21].map((liveProducts, at) => [`s${at}`, { liveProducts }]));
  const { liveProducts } = (await read({ ...live, gone: { liveProducts: 3, uninstalledAt: ago(1) } })).parts;
  assert.ok(liveProducts.state === 'read');
  assert.deepEqual(
    liveProducts.groups.map(({ name, stores }) => [name, stores.length]),
    [
      ['None', 1],
      ['1', 2],
      ['2 to 5', 1],
      ['6 to 20', 1],
      ['Over 20', 1],
    ],
  );
  const stores = {
    counted: { orders: [7, 90], added: [9, 0], shoppers: { opened: 200 } },
    off: { orders: [30, 0], statistics: false, analyticsId: null },
  } satisfies Record<string, Made>;
  const { shoppers } = (await read(stores)).parts;
  assert.ok(shoppers.state === 'read');
  assert.equal(shoppers.orders, 7);
});

test('orders after the cart stop at the last counted day of a store that turned statistics off', async () => {
  const ordersOf = async (statistics: boolean, lastCounted: number) => {
    const { shoppers } = (
      await read(
        { a: { statistics, orders: [40, 9] } },
        {
          designerUse: async () => ({
            state: 'read',
            stores: [
              {
                analyticsId: 'a',
                added: { [ago(20).slice(0, 10)]: 3, [ago(lastCounted).slice(0, 10)]: 0 },
                now: { ...none, opened: 5 },
                before: none,
              },
            ],
          }),
        },
      )
    ).parts;
    return shoppers.state === 'read' && shoppers.orders;
  };
  // All 40 are of yesterday.
  assert.deepEqual([await ordersOf(false, 10), await ordersOf(false, 1), await ordersOf(true, 10)], [0, 40, 40]);
});

test('a new store’s Designer was opened when it was counted or sold, and isn’t known from before counting', async () => {
  const came = (days: number, more: Made = {}): Made => ({
    firstInstalledAt: ago(days),
    installedAt: ago(days),
    ...more,
  });
  const stores = {
    opened: came(5, { shoppers: { opened: 1 } }),
    sold: came(6, { firstAt: ago(4) }),
    waits: came(7),
    old: { shoppers: { opened: 9 } },
  };
  const openedAt = async (more: Partial<Source> = {}) => {
    const { newStores } = (await read(stores, more)).parts;
    return newStores.state === 'read' && newStores.opened && ids(newStores.opened);
  };
  assert.deepEqual(await openedAt(), ['opened', 'sold']);
  assert.equal(await openedAt({ countedSince: ago(6).slice(0, 10) }), null);
  assert.equal(await openedAt({ designerUse: async () => ({ state: 'failed' }) }), null);
  const { newStores } = (await read({ off: came(5, { statistics: false, analyticsId: null }) })).parts;
  assert.ok(newStores.state === 'read' && newStores.opened === null);
});

test('one store with 40% of all orders stands out from 5 stores and 50 orders', async () => {
  const selling = (all: number[]) =>
    Object.fromEntries(all.map((now, at) => [`s${at}`, { orders: [now, now] } as Made]));
  const rule = 'biggest-store';
  const found = find(await read(selling([20, 8, 8, 7, 7])), rule);
  assert.deepEqual([found?.share.percent, found?.others], [40, { now: 30, before: 30 }]);
  assert.equal(find(await read(selling([20, 9, 8, 7, 7])), rule), undefined, 'under 40%');
  assert.equal(find(await read(selling([20, 8, 7, 7, 7])), rule), undefined, '49 orders');
  assert.equal(find(await read(selling([20, 15, 8, 7])), rule), undefined, '4 stores');
  assert.equal(find(await read(selling([60])), rule), undefined, 'one store');
});

test('at most three findings in a fixed order, and no store in two of them', async () => {
  const free: Made = { plan: { plan: 'free', at: ago(0), paid: false } };
  const found = await read(
    {
      stopped: { orders: [0, 60], ...free },
      half: { orders: [10, 40] },
      waits: { firstInstalledAt: ago(20), installedAt: ago(20), liveProducts: 0, ...free },
      other: { orders: [10, 10] },
    },
    { refusals: refusedAt({ stopped: second, waits: second }) },
  );
  // Most of the fall is at the store that is named already, so the second one names nobody.
  assert.deepEqual(said(found), ['stopped-selling stopped', 'orders-changed', 'selling-less half']);
  assert.deepEqual(said(await read({ a: { orders: [10, 10] } })), []);
});

test('with all time nothing is said that takes a period before', async () => {
  const found = await sample('busy').analytics({ filter: {}, period: 'all' });
  const { findings, parts, cart } = found;
  assert.deepEqual(
    findings.map(({ rule }) => rule),
    ['last-step', 'nothing-live', 'second-product'],
  );
  assert.equal(parts.kept.state, 'alone');
  assert.ok(!found.early.some(({ part }) => part === 'kept'));
  assert.ok(parts.shoppers.state === 'read' && parts.shoppers.before === null);
  assert.ok(cart.state === 'read' && cart.movement === null && cart.added?.before === null && cart.since);
});

test('the last step before leaving is never negative, however odd the numbers', () => {
  const at = (opened: number, quantities: number, price: number, left: number, added: number) =>
    lastSteps({ opened, quantities, price, left, failures: {} }, added);
  assert.deepEqual(at(100, 60, 40, 70, 20), { artwork: 30, quantities: 20, review: 20 });
  assert.deepEqual(at(100, 60, 40, 10, 20), { artwork: 0, quantities: 20, review: 20 });
  assert.deepEqual(at(0, 0, 0, 0, 5), { artwork: 0, quantities: 0, review: 0 });
  assert.deepEqual(at(5, 2, 9, 3, 4), { artwork: 3, quantities: 0, review: 5 });
});

test('without the period before, or without an answer, the rest is still there', async () => {
  const shoppers = { opened: 200, quantities: 100, price: 60, left: 150, failures: { error_crashed: 30 } };
  const stores = { a: { orders: [20, 20], added: [40, 9], shoppers, earlier: shoppers } } satisfies Record<
    string,
    Made
  >;
  const whole = await read(stores);
  assert.ok(whole.cart.state === 'read' && whole.parts.shoppers.state === 'read');
  assert.deepEqual([whole.cart.movement?.change, whole.parts.shoppers.before?.ended.part], [31, 9]);
  assert.deepEqual(whole.parts.shoppers.now.ended, { part: 40, of: 200, percent: 20 });
  const short = await read(stores, { countedSince: '2026-11-28' });
  assert.ok(
    short.cart.state === 'read' && short.parts.shoppers.state === 'read' && short.parts.failures.state === 'read',
  );
  assert.deepEqual(short.cart.added, { now: 40, before: null });
  assert.deepEqual(
    [short.cart.movement, short.parts.shoppers.before, short.parts.failures.most],
    [
      null,
      null,
      [{ failure: 'error_crashed', now: 30, before: null, stores: [{ id: 'a', domain: 'a.myshopify.com' }] }],
    ],
  );
  const failed = await read(stores, { designerUse: async () => ({ state: 'failed' }) });
  assert.deepEqual(
    [failed.missing, failed.cart, failed.parts.shoppers],
    [['shoppers'], { state: 'failed' }, { state: 'failed' }],
  );
  assert.equal(failed.orders.now, 20);
});

test('how far new stores are, how fast they sell, who stays and how much hangs on a few', async () => {
  const came = (days: number, more: Made = {}): Made => ({
    firstInstalledAt: ago(days),
    installedAt: ago(days),
    ...more,
  });
  const old = Object.fromEntries(
    Array.from({ length: 10 }, (_, at) => [
      `old${at}`,
      // Installed on 10 to 19 August. The last one never sold.
      came(140 - at, at === 9 ? {} : { orders: [10 - at, at ? 1 : 0], firstAt: ago(140 - at - (at < 8 ? at : 40)) }),
    ]),
  );
  const stores = {
    ...old,
    fresh1: came(5, { orders: [2, 0], firstAt: ago(4) }),
    fresh2: came(6, { liveProducts: 0 }),
    fresh3: came(7, { liveProducts: 0, setUpProducts: 0 }),
    left: came(8, { uninstalledAt: ago(1) }),
    back: came(3, { firstInstalledAt: ago(150), firstAt: ago(2), uninstalledAt: null }),
    old0: { ...old.old0, uninstalledAt: ago(2) },
  };
  const erased = async () => [
    { firstInstalledAt: ago(20), installedAt: ago(20), uninstalledAt: ago(12), uninstallReason: null, test: false },
    { firstInstalledAt: ago(20), installedAt: ago(20), uninstalledAt: ago(12), uninstallReason: null, test: true },
  ];
  const found = await read(stores, { erased });
  const { newStores, firstOrder, staying, kept, biggest } = found.parts;
  assert.ok(newStores.state === 'read');
  assert.deepEqual([newStores.installed, newStores.left], [5, 2]);
  assert.deepEqual([newStores.setUp, newStores.live, newStores.sold].map(ids), [
    ['fresh1', 'fresh2'],
    ['fresh1'],
    ['fresh1'],
  ]);
  assert.ok(firstOrder.state === 'read');
  assert.deepEqual(
    firstOrder.days.map(({ days }) => days),
    [0, 1, 2, 3, 4, 5, 6, 7, 40],
  );
  assert.deepEqual([firstOrder.of, firstOrder.median], [10, 4]);
  assert.ok(staying.state === 'read');
  assert.deepEqual(
    staying.months.map(({ month, here, stores: all, gone }) => [
      month,
      here.part,
      here.of,
      all.length,
      gone.map((one) => one?.id ?? null),
    ]),
    [
      ['2026-07', 1, 1, 1, []],
      ['2026-08', 9, 10, 10, ['old0']],
      ['2026-12', 3, 5, 4, ['left', null]],
    ],
  );
  assert.ok(kept.state === 'read');
  assert.deepEqual([kept.again, kept.stopped.length, kept.erased], [{ part: 8, of: 8, percent: null }, 0, 1]);
  assert.ok(biggest.state === 'read');
  assert.deepEqual([biggest.five.part, biggest.five.of], [35, 56]);

  const pro = await read(stores, { erased }, { filter: { group: 'none' } });
  assert.deepEqual([pro.parts.staying, pro.installed], [{ state: 'filter' }, 0]);
  // Stores that left don't fit these, so "all sold again" would say nothing.
  for (const filter of [
    { plan: 'pro' },
    { pays: 'no' },
    { feature: 'm5.copy-setup' },
    { group: 'g' },
    { orders: 'sells' },
  ] as const)
    assert.deepEqual((await read(stores, {}, { filter })).parts.kept, { state: 'filter' });
});

test('what is too early says what it needs, and one store shows its own steps', async () => {
  const shoppers = { opened: 14, quantities: 8, price: 5, left: 6, failures: { refused_file_too_large: 1 } };
  const found = await read({ a: { orders: [12, 7], firstAt: ago(194), shoppers } });
  assert.deepEqual(
    found.early.map(({ part, needs, has }) => [part, needs, has]),
    [
      ['newStores', 1, 0],
      ['left', 1, 0],
      ['firstOrder', 10, 1],
      ['kept', 5, 1],
      ['staying', 10, 1],
      ['biggest', 5, 1],
      ['liveProducts', 5, 1],
    ],
  );
  assert.ok(found.parts.shoppers.state === 'read' && found.parts.failures.state === 'read');
  assert.deepEqual(found.parts.shoppers.now.ended, { part: 0, of: 14, percent: null });
  assert.deepEqual([found.parts.failures.times, found.parts.failures.per100.now], [1, null]);
  assert.deepEqual(found.parts.refused, { state: 'read', stores: 0, reasons: [] });
  const quiet = await read({ a: {} });
  assert.deepEqual(
    quiet.early.slice(0, 2).map(({ part, needs, has }) => [part, needs, has]),
    [
      ['shoppers', 1, 0],
      ['newStores', 1, 0],
    ],
  );
  assert.deepEqual(found.one?.firstOrder, { at: ago(194), days: 6 });
  assert.equal((await read({ a: {}, b: {} })).one, null);
});

test('income is the list price of who pays, and says of how many we don’t know it', async () => {
  const on = (plan: 'free' | 'standard' | 'pro', paid: boolean | null = plan !== 'free', more: Made = {}): Made => ({
    plan: { plan, at: ago(0), paid },
    ...more,
  });
  const stores = {
    a: on('pro'),
    b: on('pro', false),
    c: on('pro', null),
    d: on('standard'),
    e: on('standard'),
    f: on('free'),
    g: {},
    h: on('pro', true, { uninstalledAt: ago(1) }),
  };
  const { income, plans } = await read(stores);
  assert.deepEqual(
    [income.total, income.paying.part, income.paying.of, ids(income.unknown)],
    [169.97, 3, 7, ['c', 'g']],
  );
  assert.deepEqual(
    plans.stores.map((one) => [one.plan, ...ids(one.stores)]),
    [['pro', 'a', 'b', 'c'], ['standard', 'd', 'e'], ['free', 'f'], ['none'], ['unknown', 'g']],
  );
  assert.deepEqual(ids(plans.free), ['b']);
});

/** "pro" costs money, "pro free of charge" doesn't. Null, as `from`: where counting began. */
const changed = (at: string, storeId: string | null, from: string | null, to: string, test = false): PlanChange => {
  const planOf = (said: string) => said.split(' ')[0] as Plan;
  const isPaid = (said: string) => said === 'pro' || said === 'standard';
  const before = from === null ? { from, fromPaid: null } : { from: planOf(from), fromPaid: isPaid(from) };
  return { at, storeId, ...before, to: planOf(to), toPaid: isPaid(to), test };
};
const costs = (plan: Plan, more: Made = {}): Made => ({
  plan: { plan, at: ago(0), paid: plan === 'pro' || plan === 'standard' },
  ...more,
});
const historyOf = ({ income: { history } }: Analytics) => {
  assert.ok(history.state === 'read');
  return history;
};

test('the income of each day and its causes add up to the income of now', async () => {
  const stores = {
    kept: costs('pro'),
    edge: costs('standard'),
    twice: costs('standard'),
    back: costs('pro'),
    given: costs('pro'),
    today: costs('standard'),
    unknown: {},
  };
  const planChanges = async () => [
    changed('2026-11-01T09:00:00.000Z', 'kept', null, 'standard'),
    changed('2026-11-05T00:00:00.000Z', null, 'none', 'standard'),
    changed('2026-11-10T08:00:00.000Z', 'back', 'none', 'pro'),
    changed('2026-11-27T23:59:59.999Z', 'kept', 'standard', 'pro'),
    changed('2026-11-28T00:00:00.000Z', 'edge', 'none', 'standard'),
    changed('2026-12-01T08:00:00.000Z', 'back', 'pro', 'none'),
    changed('2026-12-02T08:00:00.000Z', 'ours', 'none', 'pro', true),
    changed('2026-12-05T08:00:00.000Z', 'twice', 'none', 'standard'),
    changed('2026-12-09T00:00:00.000Z', null, 'standard', 'none'),
    changed('2026-12-10T08:00:00.000Z', 'twice', 'standard', 'pro'),
    changed('2026-12-12T08:00:00.000Z', 'given', 'none', 'pro free of charge'),
    changed('2026-12-14T08:00:00.000Z', 'given', 'pro free of charge', 'pro'),
    changed('2026-12-15T08:00:00.000Z', 'back', 'none', 'pro'),
    changed('2026-12-20T08:00:00.000Z', 'twice', 'pro', 'standard'),
    changed('2026-12-28T09:00:00.000Z', 'today', 'free', 'standard'),
  ];
  const found = await read(stores, { planChanges });
  const history = historyOf(found);
  assert.deepEqual([history.since, history.before, found.income.total], [null, 189.97, 359.94]);
  assert.deepEqual(
    [history.days.length, history.days[0], history.days.at(-2), history.days.at(-1)],
    [
      31,
      { day: '2026-11-28', total: 239.96 },
      { day: '2026-12-27', total: 309.95 },
      { day: '2026-12-28', total: 359.94 },
    ],
  );
  assert.deepEqual(
    history.causes.map(({ cause, stores, named, amount }) => [cause, stores, amount, ...ids(named)]),
    [
      ['started', 5, 289.95, 'edge', 'twice', 'given', 'back', 'today'],
      ['up', 1, 20, 'twice'],
      ['down', 1, -20, 'twice'],
      // An erased store has no name.
      ['stopped', 2, -119.98, 'back'],
    ],
  );
  const one = historyOf(await read(stores, { planChanges }, { filter: { stores: ['back'] } }));
  assert.deepEqual([one.before, one.days[3]?.total, one.days.at(-1)?.total], [69.99, 0, 69.99]);
  for (const filter of [{ plan: 'pro' }, { installed: 'new' }, { orders: 'sells' }, { group: 'g' }] as const)
    assert.deepEqual((await read(stores, { planChanges }, { filter })).income.history, { state: 'filter' });
});

test('the income of before is known once its counting began before the period', async () => {
  const from = async (...changes: PlanChange[]) =>
    historyOf(await read({ a: costs('pro') }, { planChanges: async () => changes }));
  const today = await from(changed('2026-12-28T10:00:00.000Z', 'a', null, 'pro'));
  assert.deepEqual(
    [today.since, today.before, today.days],
    ['2026-12-28', null, [{ day: '2026-12-28', total: 69.99 }]],
  );
  assert.ok(today.causes.every(({ stores, amount }) => stores === 0 && amount === 0));
  const onEdge = await from(changed('2026-11-28T10:00:00.000Z', 'a', null, 'pro'));
  assert.deepEqual([onEdge.since, onEdge.before, onEdge.days.length], ['2026-11-28', null, 31]);
  const before = await from(changed('2026-11-27T10:00:00.000Z', 'a', null, 'pro'));
  assert.deepEqual([before.since, before.before], [null, 69.99]);
  // Counting began for both views at once.
  const other = await from(
    changed('2026-11-27T10:00:00.000Z', 'ours', null, 'pro', true),
    changed('2026-12-20T10:00:00.000Z', 'a', 'none', 'pro'),
  );
  assert.deepEqual([other.since, other.before, other.days.at(-1)?.total], [null, 0, 69.99]);
  // There is nothing before all time, also when counting began before the first store.
  const all = async (day: string) => {
    const planChanges = async () => [changed(`${day}T10:00:00.000Z`, 'ours', null, 'pro', true)];
    const store = { ...costs('pro'), firstInstalledAt: ago(10), installedAt: ago(10) };
    const { since, before: was, days } = historyOf(await read({ a: store }, { planChanges }, { period: 'all' }));
    return [since, was, days.length];
  };
  assert.deepEqual(await all('2026-12-25'), ['2026-12-25', null, 4]);
  assert.deepEqual(await all('2026-11-01'), ['2026-12-18', null, 11]);
  assert.deepEqual([(await from()).since, (await from()).days], ['2026-12-28', [{ day: '2026-12-28', total: 0 }]]);
});

test('in every situation the made-up changes of plan lead to the plans of now', async () => {
  for (const name of Object.keys(SAMPLES) as SampleName[]) {
    if (name === 'offline') continue;
    for (const view of ['live', 'test'] as const)
      for (const period of PERIODS) {
        const { income } = await createDashboard(
          createSampleSource(name, () => now),
          view,
        ).analytics({
          filter: {},
          period,
        });
        assert.ok(income.history.state === 'read');
        assert.equal(income.history.days.at(-1)?.total, income.total, `${name} ${view} ${period}`);
      }
  }
});

test('who cancelled stops paying on its last day, until it is there', async () => {
  const soon = (days: number) => `${addDays('2026-12-28', days)}T12:00:00.000Z`;
  const { stopping } = (
    await read({
      later: costs('standard', { stopsAt: soon(9) }),
      first: costs('pro', { stopsAt: soon(2) }),
      goesOn: costs('pro'),
      passed: costs('pro', { stopsAt: '2026-12-28T11:59:59.000Z' }),
      left: costs('pro', { stopsAt: soon(2), uninstalledAt: ago(1) }),
      given: { plan: { plan: 'pro', at: ago(0), paid: false }, stopsAt: soon(2) },
    })
  ).income;
  assert.deepEqual(
    stopping.map(({ store, plan, at, price }) => [store.id, plan, at, price]),
    [
      ['first', 'pro', soon(2), 69.99],
      ['later', 'standard', soon(9), 49.99],
    ],
  );
});

test('why stores left is about those that are gone, with erased ones and unknown reasons', async () => {
  const stores = {
    here: {},
    // It left for a reason too, and came back.
    back: { installedAt: ago(3) },
    dear: { installedAt: ago(20), uninstalledAt: ago(9), uninstallReason: 'too_expensive' },
    silent: { uninstalledAt: ago(2) },
    today: { uninstalledAt: ago(0), uninstallReason: 'other' },
    long: { uninstalledAt: ago(31), uninstallReason: 'other' },
  } satisfies Record<string, Made>;
  const at = { firstInstalledAt: ago(90), installedAt: ago(10), uninstalledAt: ago(4) };
  const erased = async () => [
    { ...at, uninstallReason: 'features' as const, test: false },
    { ...at, uninstallReason: 'support' as const, test: true },
  ];
  const found = await read(stores, { erased });
  const { left } = found.parts;
  assert.ok(left.state === 'read');
  assert.deepEqual(
    left.stores.map(({ store, reason, days }) => [store?.id, reason, days]),
    [
      ['silent', null, 198],
      [undefined, 'features', 6],
      ['dear', 'too_expensive', 11],
    ],
  );
  assert.equal(found.added.removed?.now, left.stores.length);
  assert.deepEqual((await read(stores, { erased }, { filter: { plan: 'pro' } })).parts.left, { state: 'filter' });
  assert.deepEqual((await read({ here: {} })).parts.left, {
    state: 'early',
    needs: 1,
    of: 'removed stores',
    has: 0,
  });
});

test('a store with statistics off has orders but no shoppers, and is counted as such', async () => {
  const found = await read({ off: { statistics: false, analyticsId: null, orders: [30, 5] }, on: { orders: [1, 1] } });
  assert.ok(found.cart.state === 'read');
  assert.deepEqual(
    [ids(found.cart.statisticsOff), found.orders.now, found.cart.added],
    [['off'], 31, { now: 0, before: 0 }],
  );
  const only = await read({ off: { statistics: false, analyticsId: null } });
  assert.ok(only.cart.state === 'read' && only.cart.added === null);
});

test('a link names up to 50 stores, and above that opens all of them in that order', () => {
  const stores = Array.from({ length: 51 }, (_, at) => ({ id: `s${at}`, domain: `s${at}.myshopify.com` }));
  const query = { filter: { plan: 'pro' }, period: 7 } as const;
  assert.equal(chosenHref(query, stores.slice(0, 2), 'change'), '/stores?store=s0&store=s1&days=7');
  assert.equal(
    new URLSearchParams(chosenHref(query, stores.slice(0, 50), 'change').split('?')[1]).getAll('store').length,
    50,
  );
  assert.equal(chosenHref(query, stores, 'change'), '/stores?plan=pro&days=7&sort=change');
  assert.equal(chosenHref(query, stores, '-change'), '/stores?plan=pro&days=7&sort=-change');
});

test('a moment late in the evening is on the day of the charts, not on that of Amsterdam', () => {
  assert.equal(chartDay('2026-12-20T23:30:00Z', now), '20 Dec');
  assert.equal(chartDay('2026-12-21T00:00:00Z', now), '21 Dec');
  assert.equal(chartDay('2025-12-20T23:30:00Z', now), '20 Dec 2025');
});
