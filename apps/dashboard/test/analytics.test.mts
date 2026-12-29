import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StoreUse } from '../src/data/analytics.ts';
import { createDashboard, type Source } from '../src/data/dashboard.ts';
import type { View } from '../src/lib/view.ts';
import { createSampleSource, SAMPLES, type SampleName } from '../src/sample/source.ts';

const now = new Date('2026-12-28T12:00:00Z');
const dashboard = (name: SampleName, change: (source: Source) => Partial<Source> = () => ({}), view: View = 'live') => {
  const source = createSampleSource(name, () => now);
  return createDashboard({ ...source, ...change(source) }, view);
};

test('the bars add up to the numbers beside them, for every period and situation', async () => {
  for (const name of Object.keys(SAMPLES) as SampleName[]) {
    if (name === 'offline') continue;
    for (const period of [7, 30, 90] as const)
      for (const view of ['live', 'test'] as const) {
        const { stores, started, shoppers } = await dashboard(name, undefined, view).analytics(period);
        const sum = (of: 'installed' | 'removed') => stores.bars.reduce((total, bar) => total + bar[of], 0);
        assert.equal(sum('installed'), stores.added.now + stores.returned);
        assert.equal(sum('removed'), stores.removed.now);
        assert.equal(stores.bars.flatMap(({ days }) => days).length, period);
        assert.equal(started.installed + started.gaveUp + started.erased, stores.added.now);
        if (shoppers.state !== 'read') continue;
        // The sample counts since 60 days ago.
        assert.deepEqual([shoppers.days.length, shoppers.days.at(-1)?.day], [Math.min(period, 60), '2026-12-27']);
        assert.equal(
          shoppers.days.reduce((total, { opened }) => total + opened, 0),
          shoppers.steps.opened,
        );
      }
  }
});

test('shoppers of test stores and of stores we don’t know never count as those of merchants', async () => {
  const use = (analyticsId: string, opened: number, crashed: number): StoreUse => ({
    analyticsId,
    days: [{ day: '2026-12-27', opened, added: 1 }],
    quantities: 1,
    price: 1,
    failures: { error_crashed: crashed },
  });
  const stores = [use('s1', 5, 0), use('t1', 70, 3), use('unknown', 900, 9)];
  const read = async (view: View) => {
    const board = dashboard('busy', () => ({ designerUse: async () => ({ state: 'read', stores }) }), view);
    const { shoppers } = await board.analytics(30);
    assert.ok(shoppers.state === 'read');
    return [shoppers.steps.opened, shoppers.failures, shoppers.busiest.map(({ store }) => store.id)];
  };
  assert.deepEqual(await read('live'), [5, [], ['s1']]);
  assert.deepEqual(await read('test'), [70, [{ failure: 'error_crashed', times: 3 }], ['t1']]);
});

test('days before counting began are left out, not shown as zero', async () => {
  const asked: string[] = [];
  const read = async (since: string) => {
    const { countedSince, shoppers } = await dashboard('busy', () => ({
      countedSince: since,
      designerUse: async ({ from, until }) => {
        asked.push(`${from} ${until}`);
        return { state: 'read', stores: [] };
      },
    })).analytics(7);
    return [countedSince, shoppers.state === 'read' && shoppers.days.map(({ day }) => day)];
  };
  assert.deepEqual(await read('2026-12-26'), ['2026-12-26', ['2026-12-26', '2026-12-27']]);
  assert.equal((await read('2026-12-21'))[0], null);
  assert.deepEqual(asked, ['2026-12-26 2026-12-28', '2026-12-21 2026-12-28']);
  // The first day itself isn't over.
  assert.deepEqual(await read('2026-12-28'), ['2026-12-28', []]);
  assert.equal(asked.length, 2);
});

test('an erased store still counts, as a merchant or as a test store', async () => {
  const gone = { storeId: 'x', first: true, erased: true, installedAt: '2026-12-10T12:00:00Z' };
  const read = async (test: boolean, view: View) => {
    const { ever, stores, started } = await dashboard(
      'launch',
      () => ({ installations: async () => [{ ...gone, test, uninstalledAt: '2026-12-15T12:00:00Z' }] }),
      view,
    ).analytics(30);
    return [ever, stores.added.now, stores.removed.now, started.erased];
  };
  for (const [test, its, other] of [
    [true, 'test', 'live'],
    [false, 'live', 'test'],
  ] as const) {
    assert.deepEqual(await read(test, its), [true, 1, 1, 1]);
    assert.deepEqual(await read(test, other), [false, 0, 0, 0]);
  }
  assert.equal((await dashboard('launch').analytics(30)).ever, false);
});

test('stuck longest names the first step that an installed merchant lacks', async () => {
  const { stuck } = await dashboard('busy').analytics(7);
  assert.ok(stuck.length > 1 && stuck.length <= 5);
  assert.deepEqual(
    stuck.map(({ days }) => days),
    stuck.map(({ days }) => days).toSorted((a, b) => b - a),
  );
  for (const { store, lacks } of stuck) {
    const found = await dashboard('busy').store(store.id);
    assert.ok(found && !found.test && !found.uninstalledAt && !found.orders.total);
    assert.equal(lacks, found.liveProducts ? 'order' : found.products.total ? 'live' : 'setup');
  }
});
