import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StoreUse } from '../src/data/analytics.ts';
import { createDashboard, type Source } from '../src/data/dashboard.ts';
import { createSampleSource, SAMPLES, type SampleName } from '../src/sample/source.ts';

const now = new Date('2026-12-28T12:00:00Z');
const dashboard = (name: SampleName, change: (source: Source) => Partial<Source> = () => ({})) => {
  const source = createSampleSource(name, () => now);
  return createDashboard({ ...source, ...change(source) });
};

test('the bars add up to the numbers beside them, for every period and situation', async () => {
  for (const name of Object.keys(SAMPLES) as SampleName[]) {
    if (name === 'offline') continue;
    for (const period of [7, 30, 90] as const)
      for (const own of [false, true]) {
        const { stores, started, shoppers } = await dashboard(name).analytics(period, own);
        const sum = (of: 'installed' | 'removed') => stores.bars.reduce((total, bar) => total + bar[of], 0);
        assert.equal(sum('installed'), stores.added.now + stores.returned);
        assert.equal(sum('removed'), stores.removed.now);
        assert.equal(stores.bars.flatMap(({ days }) => days).length, period);
        assert.equal(started.installed + started.erased, stores.added.now);
        if (shoppers.state !== 'read') continue;
        assert.deepEqual([shoppers.days.length, shoppers.days.at(-1)?.day], [period, '2026-12-27']);
        assert.equal(
          shoppers.days.reduce((total, { opened }) => total + opened, 0),
          shoppers.steps.opened,
        );
      }
  }
});

test('shoppers of our own test stores and of stores we don’t know never count as those of merchants', async () => {
  const use = (analyticsId: string, opened: number, crashed: number): StoreUse => ({
    analyticsId,
    days: [{ day: '2026-12-27', opened, added: 1 }],
    quantities: 1,
    price: 1,
    failures: { error_crashed: crashed },
  });
  const board = dashboard('busy', () => ({
    designerUse: async () => ({ state: 'read', stores: [use('s1', 5, 0), use('t1', 70, 3), use('unknown', 900, 9)] }),
  }));
  const read = async (own: boolean) => {
    const { shoppers } = await board.analytics(30, own);
    assert.ok(shoppers.state === 'read');
    return [shoppers.steps.opened, shoppers.failures, shoppers.busiest.map(({ store }) => store.id)];
  };
  assert.deepEqual(await read(false), [5, [], ['s1']]);
  assert.deepEqual(await read(true), [70, [{ failure: 'error_crashed', times: 3 }], ['t1']]);
});

test('stuck longest names the first step that an installed merchant lacks', async () => {
  const { stuck } = await dashboard('busy').analytics(7, false);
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
