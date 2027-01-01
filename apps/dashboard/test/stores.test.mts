import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDashboard, type Source, type StoreFacts } from '../src/data/dashboard.ts';
import type { StoreFilter } from '../src/data/filter.ts';
import { type ErasedStore, PERIODS, type Period, type StoreUse, spanOf } from '../src/data/numbers.ts';
import { FEATURES } from '../src/data/types.ts';
import { partsOf } from '../src/lib/chart.ts';
import { daysBetween, daysFrom } from '../src/lib/days.ts';
import { shortDomain } from '../src/lib/format.ts';
import { filterChips, filterChoices, readStores, sortStores, storesQuery } from '../src/lib/stores.ts';
import type { View } from '../src/lib/view.ts';
import { createSampleSource, SAMPLES, type SampleName } from '../src/sample/source.ts';

const now = new Date('2026-12-28T12:00:00Z');
const dashboard = (name: SampleName, change: (source: Source) => Partial<Source> = () => ({}), view: View = 'live') => {
  const source = createSampleSource(name, () => now);
  return createDashboard({ ...source, ...change(source) }, view);
};
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

test('the list adds up to the four numbers and their charts, with every filter, period, view and situation', async () => {
  const groups = await dashboard('busy').groups();
  assert.equal(groups.length, 2);
  const single = filterChoices(groups).flatMap(({ items }) => items.map(([, filter]) => filter));
  const filters: StoreFilter[] = [{}, ...single, { plan: 'pro', installed: 'new', orders: 'sells' }];
  for (const name of Object.keys(SAMPLES) as SampleName[]) {
    // A thousand stores take long, and `analytics.test.mts` has them.
    if (name === 'offline' || name === 'many') continue;
    for (const view of ['live', 'test'] as const) {
      const board = dashboard(name, undefined, view);
      const erased: ErasedStore[] = (await createSampleSource(name, () => now).erased()).filter(
        (one) => one.test === (view === 'test'),
      );
      for (const period of PERIODS)
        for (const filter of filters) {
          const about: string = `${name} ${view} ${period} ${JSON.stringify(filter)}`;
          const found = await board.stores({ filter, period });
          const { stores, orders, selling, added, removed, days, span } = found;
          const within = (time: string | null) => time !== null && time >= span.from && time < span.until;
          const here = stores.filter(({ uninstalledAt }) => !uninstalledAt);
          assert.equal(found.installed, here.length, about);
          const compared = period !== 'all';
          for (const when of ['now', 'before'] as const) {
            assert.equal(sum(stores.map((store) => store.orders[when])), orders[when] ?? 0, about);
            assert.equal(sum(days.map((day) => day[when])), orders[when] ?? 0, about);
          }
          for (const one of [orders, selling, added]) assert.equal(one.before !== null, compared, about);
          if (compared) assert.equal(days.length, period);
          assert.equal(here.filter((store) => store.orders.now).length, selling.now, about);
          assert.equal(stores.filter((store) => store.orders.before).length, selling.before ?? 0, about);
          // All that is erased in the sample came and left within 30 days, and has only its dates.
          const gone = ['{}', '{"installed":"new"}'].includes(JSON.stringify(filter)) ? erased : [];
          const everyone = [...stores, ...gone];
          assert.equal(everyone.filter((one) => within(one.firstInstalledAt)).length, added.now, about);
          if (removed) assert.equal(everyone.filter((one) => within(one.uninstalledAt)).length, removed.now, about);
          assert.ok(stores.every((store) => store.test === (view === 'test')));
          const cart = await board.cart({ filter, period });
          if (cart.state === 'read' && cart.added)
            assert.equal(sum(cart.days.map((day) => day.now)), cart.added.now, about);
        }
    }
  }
});

test('store by store gives the same numbers as all of them together', async () => {
  const board = dashboard('busy');
  const all = { filter: {}, period: 30 } as const;
  const [whole, cart] = [await board.stores(all), await board.cart(all)];
  const each = await Promise.all(
    whole.stores.map(async ({ domain }) => {
      const query = { filter: { stores: [shortDomain(domain)] }, period: 30 } as const;
      const [{ orders, stores }, one] = await Promise.all([board.stores(query), board.cart(query)]);
      assert.equal(stores.length, 1);
      return { orders: orders.now, cart: one.state === 'read' ? (one.added?.now ?? 0) : 0 };
    }),
  );
  assert.equal(sum(each.map(({ orders }) => orders)), whole.orders.now);
  assert.ok(cart.state === 'read' && cart.added);
  assert.equal(sum(each.map((one) => one.cart)), cart.added.now);
});

const june = '2026-06-01T12:00:00Z';
/** One installed store of an unknown age, plan and so on, and what is different about others. */
async function few(facts: Record<string, Partial<StoreFacts>>, more: Partial<Source> = {}) {
  const [any] = await createSampleSource('quiet', () => now).stores();
  assert.ok(any);
  const plain = { ...any, uninstalledAt: null, firstInstalledAt: june, installedAt: june, plan: null };
  const stores = Object.entries(facts).map(([name, own]) => ({
    ...plain,
    id: name,
    domain: `${name}.myshopify.com`,
    analyticsId: name,
    orders: { total: 0, firstAt: null, lastAt: null, perDay: {} },
    ...own,
  }));
  return dashboard('quiet', () => ({
    stores: async () => stores,
    switches: async () => ({ audiences: {}, paused: [], exceptions: [] }),
    ...more,
  }));
}
const names = async (board: Awaited<ReturnType<typeof few>>, filter: StoreFilter) =>
  (await board.stores({ filter, period: 30 })).stores.map(({ id }) => id).join(' ');

test('a filter leaves out what we don’t know, and says of how many stores', async () => {
  const known = (plan: 'pro' | 'free', paid: boolean | null = plan === 'pro') => ({ plan, paid, at: '2026-12-01' });
  const board = await few(
    {
      pays: { plan: known('pro') },
      gift: { plan: known('pro', false) },
      unsure: { plan: known('pro', null) },
      free: { plan: known('free') },
      secret: {},
      left: { plan: known('pro'), uninstalledAt: '2026-12-20T12:00:00Z' },
    },
    { groups: async () => [{ id: 'g', name: 'Some', storeIds: ['free', 'left'] }] },
  );
  const unknown = async (filter: StoreFilter) => (await board.stores({ filter, period: 30 })).planUnknown.length;
  for (const [filter, found, planUnknown] of [
    [{}, 'pays gift unsure free secret left', 0],
    [{ plan: 'pro' }, 'pays gift unsure', 1],
    [{ pays: 'yes' }, 'pays', 2],
    [{ pays: 'no' }, 'gift free', 2],
    [{ feature: 'm5.production-tools' }, 'pays gift unsure', 1],
    [{ group: 'g' }, 'free', 0],
    [{ group: 'gone' }, '', 0],
    [{ plan: 'pro', pays: 'no' }, 'gift', 2],
    [{ plan: 'free', stores: ['pays'] }, '', 0],
    [{ stores: ['left', 'free'] }, 'free left', 0],
    // A part of a name finds stores as long as no store has just that name.
    [{ stores: ['re'] }, 'unsure free secret', 0],
  ] satisfies [StoreFilter, string, number][])
    assert.deepEqual([await names(board, filter), await unknown(filter)], [found, planUnknown], JSON.stringify(filter));
  assert.equal((await board.stores({ filter: { plan: 'pro' }, period: 30 })).removed, null);
});

test('a filter on a group or a feature follows a change of the group and a pause', async () => {
  const board = dashboard('busy');
  const found = async (filter: StoreFilter) =>
    (await board.stores({ filter, period: 30 })).stores.map(({ domain, plan }) => [shortDomain(domain), plan?.plan]);
  const id = (await board.groups()).find(({ name }) => name === 'Launch partners')?.id ?? '';
  const before = await found({ group: id });
  const [first] = (await board.stores({ filter: { group: id }, period: 30 })).stores;
  assert.equal(await board.changeGroup(id, { add: [], remove: [first?.id ?? ''] }), 'saved');
  assert.deepEqual(await found({ group: id }), before.slice(1));

  const feature = 'm5.production-tools';
  const had = await found({ feature });
  assert.ok(had.some(([, plan]) => plan === 'free'));
  const change = { action: 'pause', feature, to: 'on' } as const;
  const { version = '' } = (await board.changeContext(change)) ?? {};
  assert.ok((await board.apply(change, version, 'a@example.com', 'It fails')) !== 'changed-meanwhile');
  assert.deepEqual(
    await found({ feature }),
    had.filter(([, plan]) => plan === 'pro'),
  );
});

test('periods are whole UTC days up to yesterday', async () => {
  assert.deepEqual(spanOf(now, 7), { before: '2026-12-14', from: '2026-12-21', until: '2026-12-28' });
  const perDay = {
    '2026-12-28': 100,
    '2026-12-27': 1,
    '2026-12-21': 2,
    '2026-12-20': 4,
    '2026-12-14': 8,
    '2026-12-13': 16,
  };
  const board = await few({
    sold: { orders: { total: 131, firstAt: null, lastAt: null, perDay }, firstInstalledAt: '2026-12-21T00:00:00Z' },
    today: { firstInstalledAt: '2026-12-28T00:00:00Z', installedAt: '2026-12-28T00:00:00Z' },
    earlier: { firstInstalledAt: '2026-12-20T23:59:59Z', uninstalledAt: '2026-12-27T23:59:59Z' },
    quarter: { firstInstalledAt: '2026-09-29T00:00:00Z' },
    older: { firstInstalledAt: '2026-09-28T23:59:59Z' },
    back: { installedAt: '2026-12-10T00:00:00Z' },
  });
  const { orders, added, removed, days } = await board.stores({ filter: {}, period: 7 });
  assert.deepEqual(
    [orders, added, removed],
    [
      { now: 3, before: 12 },
      { now: 1, before: 1 },
      { now: 1, before: 0 },
    ],
  );
  assert.deepEqual(days[0], { day: '2026-12-21', now: 2, before: 8 });
  assert.equal(await names(board, { installed: 'new' }), 'sold today earlier quarter');
  assert.equal(await names(board, { orders: 'sells' }), 'sold');
});

test('all time begins where the chosen stores do, without a period before', async () => {
  const perDay = { '2026-12-28': 100, '2026-12-27': 1, '2025-01-05': 2 };
  const day = (firstInstalledAt: string) => ({ firstInstalledAt, installedAt: firstInstalledAt });
  const board = await few({
    old: { ...day('2025-01-03T23:00:00Z'), orders: { total: 103, firstAt: null, lastAt: null, perDay } },
    fresh: day('2026-12-20T00:00:00Z'),
  });
  const read = async (stores?: string[]) => {
    const { span, days, orders, added } = await board.stores({ filter: stores ? { stores } : {}, period: 'all' });
    return [span.from, days.length, orders, added.now];
  };
  assert.deepEqual(await read(), ['2025-01-03', 724, { now: 3, before: null }, 2]);
  assert.deepEqual(await read(['fresh']), ['2026-12-20', 8, { now: 0, before: null }, 1]);
});

test('with all time designs in the cart begin where the chosen stores do, when that is after counting began', async () => {
  const at = '2027-05-20T10:00:00Z';
  const source = createSampleSource('busy', () => new Date('2027-06-15T12:00:00Z'));
  const stores = (await source.stores()).slice(0, 1).map((store) => ({ ...store, firstInstalledAt: at }));
  const board = createDashboard({ ...source, countedSince: '2026-12-29', stores: async () => stores }, 'live');
  const query = { filter: { stores: [shortDomain(stores[0]?.domain ?? '')] }, period: 'all' } as const;
  for (const cart of [await board.cart(query), (await board.analytics(query)).cart]) {
    assert.ok(cart.state === 'read');
    assert.deepEqual([cart.since, cart.days.length], ['2027-05-20', 26]);
  }
});

test('a chart has a bar per day, week or month, and says when the last month isn’t over', () => {
  const bars = (first: string, until: string, single?: number) => {
    const { per, parts } = partsOf(
      daysFrom(first, daysBetween(first, until)).map((day) => ({ day })),
      single,
    );
    const last = parts.at(-1);
    return [per, parts.length, parts[0]?.name, last?.name, last?.open];
  };
  assert.deepEqual(bars('2026-11-28', '2026-12-28'), ['day', 30, '28 Nov', '27 Dec', false]);
  assert.deepEqual(bars('2026-09-29', '2026-12-28'), ['week', 13, '29 Sept to 4 Oct', '21 Dec to 27 Dec', false]);
  assert.deepEqual(bars('2026-09-29', '2026-12-28', 90).slice(0, 2), ['day', 90]);
  assert.deepEqual(bars('2025-01-03', '2026-12-28'), ['month', 24, 'Jan 2025', 'Dec 2026 so far', true]);
  assert.deepEqual(bars('2025-01-03', '2027-01-01').slice(3), ['Dec 2026', false]);
});

test('designs in the cart count only for stores of the view, and only since they are counted', async () => {
  const use = (analyticsId: string, crashed: number): StoreUse => ({
    analyticsId,
    added: { '2026-12-27': 2, '2026-12-20': 3 },
    now: { opened: 5, quantities: 4, price: 3, left: 2, failures: { error_crashed: crashed } },
    before: { opened: 9, quantities: 9, price: 9, left: 0, failures: { error_unknown: 9 } },
  });
  const asked: string[] = [];
  const read = async (since: string, view: View = 'live', filter: StoreFilter = {}, period: Period = 7) => {
    const board = dashboard(
      'busy',
      () => ({
        countedSince: since,
        designerUse: async ({ before, from, until }) => {
          asked.push(`${before} ${from} ${until}`);
          return { state: 'read', stores: [use('s1', 0), use('t1', 3), use('unknown', 9)] };
        },
      }),
      view,
    );
    const cart = await board.cart({ filter, period });
    assert.ok(cart.state === 'read');
    return cart;
  };
  const live = await read('2026-12-14');
  assert.deepEqual([live.added, live.since], [{ now: 2, before: 3 }, null]);
  assert.deepEqual((await read('2026-12-14', 'test')).added, { now: 2, before: 3 });
  const later = await read('2026-12-26');
  assert.deepEqual([later.added, later.since], [{ now: 2, before: null }, '2026-12-26']);
  assert.deepEqual(
    later.days.map(({ day }) => day),
    ['2026-12-26', '2026-12-27'],
  );
  assert.deepEqual(asked.slice(-1), ['2026-12-26 2026-12-26 2026-12-28']);
  const all = await read('2026-12-14', 'live', {}, 'all');
  assert.deepEqual([all.added, all.since], [{ now: 5, before: null }, '2026-12-14']);
  assert.deepEqual(asked.splice(-1), ['2026-12-14 2026-12-14 2026-12-28']);
  // The first day itself isn't over.
  assert.deepEqual((await read('2026-12-28')).days, []);
  assert.equal(asked.length, 3);
  // Its statistics are off, so it isn't zero.
  assert.equal((await read('2026-12-14', 'live', { stores: ['quarry-climbing-sample'] })).added, null);
});

test('an erased store still counts as new and removed, as a merchant or as a test store', async () => {
  const at = { firstInstalledAt: '2026-12-10T12:00:00Z', installedAt: '2026-12-10T12:00:00Z' };
  for (const [test, its, other] of [
    [true, 'test', 'live'],
    [false, 'live', 'test'],
  ] as const) {
    const read = async (view: View, filter: StoreFilter = {}) => {
      const gone = async () => [{ ...at, uninstalledAt: '2026-12-15T12:00:00Z', uninstallReason: null, test }];
      const empty = dashboard('launch', () => ({ stores: async () => [], erased: gone }), view);
      const { all, added, removed, erased } = await empty.stores({ filter, period: 30 });
      return [all.ever, added.now, removed?.now, erased];
    };
    assert.deepEqual(await read(its), [true, 1, 1, 1]);
    assert.deepEqual(await read(its, { plan: 'pro' }), [true, 0, undefined, 0]);
    assert.deepEqual(await read(other), [false, 0, 0, 0]);
  }
});

test('the address keeps the filter, the period, the open chart and the order', () => {
  const filter = {
    plan: 'pro',
    pays: 'yes',
    installed: 'new',
    orders: 'none',
    feature: FEATURES[0],
    group: 'g1',
    stores: ['ink-and-ivory', 'kaap-noord'],
  } as const;
  const view = {
    filter,
    period: 7,
    part: 'growth',
    show: 'cart',
    sort: 'change',
    turned: true,
    whole: true,
    give: 'm5.copy-setup',
  } as const;
  for (const period of PERIODS) assert.deepEqual(readStores(storesQuery({ ...view, period })), { ...view, period });
  assert.equal(String(storesQuery(readStores(new URLSearchParams('plan=gold&days=8&sort=x&store=')))), '');
  assert.deepEqual(readStores(new URLSearchParams('store= Ink-And-Ivory.myshopify.com ')).filter, {
    stores: ['ink-and-ivory'],
  });
  const chips = filterChips(filter, [{ id: 'g1', name: 'Launch partners', storeIds: [] }]);
  assert.equal(chips.length, 8);
  assert.deepEqual(chips.at(-1)?.rest.stores, ['ink-and-ivory']);
  assert.ok(!chips.some(({ rest }) => Object.keys(rest).length < 6));
});

test('the list sorts both ways', async () => {
  const { stores } = await dashboard('busy').stores({ filter: {}, period: 30 });
  const change = (turned: boolean) =>
    sortStores(stores, { sort: 'change', turned }).map(({ orders }) => orders.now - orders.before);
  const falling = change(false).toSorted((a, b) => b - a);
  assert.deepEqual(change(false), falling);
  assert.deepEqual(change(true), falling.toReversed());
  assert.ok((falling[0] ?? 0) > 0 && (falling.at(-1) ?? 0) < 0);
});
