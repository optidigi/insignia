import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { grantedAccess } from '@insignia/application';
import { createDashboard, PRODUCTS, resolveFeature, type Source, type StoredException } from '../src/data/dashboard.ts';
import { AUDIENCES, FEATURES } from '../src/data/types.ts';
import { problemAction, problemAdvice } from '../src/lib/issues.ts';
import { createSampleSource } from '../src/sample/source.ts';

const now = new Date('2026-12-28T12:00:00Z');
const sample = (change: (source: Source) => Partial<Source> = () => ({})) => {
  const source = createSampleSource('busy', () => now);
  return createDashboard({ ...source, ...change(source) });
};

test('the screens say what the application decides, for every plan, setting and exception', async () => {
  const policy = JSON.parse(
    readFileSync(
      new URL('../../../deployment/m8-journey/monthly-plan-entitlement-policy-candidate.json', import.meta.url),
      'utf8',
    ),
  ) as { plans: (Parameters<typeof grantedAccess>[0] & { policyId: string })[] };
  const exceptions = [
    null,
    ...[true, false].flatMap((allowed) =>
      [null, '2026-12-28T12:00:00.000Z', '2026-12-28T12:00:00.001Z'].map((endsAt) => ({ allowed, endsAt })),
    ),
  ];
  for (const plan of ['free', 'standard', 'pro'] as const) {
    const grant = policy.plans.find(({ policyId }) => policyId === `monthly-${plan}`);
    assert.ok(grant);
    for (const feature of FEATURES)
      for (const audience of AUDIENCES)
        for (const test of [true, false])
          for (const one of exceptions) {
            const decided = grantedAccess(
              grant,
              {
                testStore: test,
                audiences: { [feature]: audience },
                exceptions: one ? { [feature]: { ...one, places: null } } : {},
              },
              now,
            );
            const stored: StoredException[] = one ? [{ ...one, storeId: 's', name: feature, places: null }] : [];
            const shown = resolveFeature(
              { plan: { plan, at: now.toISOString(), paid: plan !== 'free' }, markedTest: test },
              { audiences: { [feature]: audience }, exceptions: stored },
              feature,
              now,
            );
            assert.equal(
              shown.on,
              decided.features.includes(feature),
              JSON.stringify([plan, feature, audience, test, one]),
            );
          }
    const products = async (exception: Pick<StoredException, 'places' | 'endsAt'> | null) => {
      const dashboard = sample((source) => ({
        stores: async () =>
          (await source.stores()).map((store) => ({
            ...store,
            plan: { plan, at: now.toISOString(), paid: plan !== 'free' },
          })),
        switches: async () => ({
          audiences: {},
          exceptions: exception ? [{ ...exception, storeId: 's1', name: PRODUCTS, allowed: true }] : [],
        }),
      }));
      return (await dashboard.store('s1'))?.productLimit.limit;
    };
    for (const one of [
      null,
      { places: 5, endsAt: null },
      { places: null, endsAt: null },
      { places: 5, endsAt: '2026-12-27T12:00:00Z' },
    ])
      assert.equal(
        await products(one),
        grantedAccess(
          grant,
          { testStore: false, audiences: {}, exceptions: one ? { [PRODUCTS]: { ...one, allowed: true } } : {} },
          now,
        ).includedProducts,
      );
  }
});

test('our own test stores stay out of the Overview, and can be found elsewhere', async () => {
  const dashboard = sample();
  const [overview, problems, list] = [
    await dashboard.overview(),
    await dashboard.problems(),
    await dashboard.stores({ search: '', filter: 'test', page: 1, sort: 'name', reverse: false }),
  ];
  assert.equal(problems.filter(({ test }) => test).length, 1);
  assert.equal(overview.problems.length, problems.length - 1);
  assert.equal(list.total, 3);
  assert.equal(overview.testStores, 3);
  // The same number on every screen.
  const { features, testStores } = await dashboard.features();
  assert.equal(overview.counts.installed, list.counts.installed);
  // Only the ones we marked get a feature early.
  assert.equal(testStores.length, 2);
  for (const { has, testStores: ours } of features) {
    assert.ok(has.plan + has.everyone + has.exception + has.unknown <= overview.counts.installed);
    assert.ok(ours <= 2);
  }
});

test('before the first merchant only our own test stores are there, and none of them counts', async () => {
  const dashboard = createDashboard(createSampleSource('launch', () => now));
  const { counts, orderDays, newStores, testStores } = await dashboard.overview();
  assert.deepEqual(counts, { installed: 0, live: 0, left: 0, selling: 0, ordersLastDay: 0, ordersDayBefore: 0 });
  assert.ok(orderDays.every((one) => one === 0));
  assert.deepEqual([newStores.length, testStores], [0, 25]);
  const query = { search: '', page: 1, sort: 'status', reverse: false } as const;
  assert.equal((await dashboard.stores({ ...query, filter: 'installed' })).total, 0);
  assert.equal((await dashboard.stores({ ...query, filter: 'test' })).total, 25);
});

test('the list of merchants starts with who needs us, and sorts by a number both ways', async () => {
  const list = async (sort: 'status' | 'orders', reverse = false) =>
    (await sample().stores({ search: '', filter: 'installed', page: 1, sort, reverse })).stores;
  const waiting = (await list('status')).map(({ problems }) => problems > 0);
  assert.ok(waiting[0]);
  assert.deepEqual(
    waiting,
    waiting.toSorted((a, b) => Number(b) - Number(a)),
  );
  const most = (await list('orders')).map((store) => store.ordersLast30Days);
  assert.deepEqual(
    most,
    most.toSorted((a, b) => b - a),
  );
  assert.ok((await list('orders', true))[0]!.ordersLast30Days <= (most.at(-1) ?? 0));
});

test('a change that someone else made first is not written over', async () => {
  const dashboard = () => createDashboard(source);
  const source = createSampleSource('quiet', () => now);
  const change = { action: 'products', storeId: 's1', to: 3, until: null } as const;
  const { version } = (await dashboard().changeContext(change)) ?? { version: '' };
  const first = await dashboard().apply(change, version, 'a@example.com', 'First');
  assert.ok(first !== 'changed-meanwhile' && first.saved);
  assert.equal((await dashboard().change(first.saved))?.by, 'a@example.com');
  assert.equal(await dashboard().apply({ ...change, to: 9 }, version, 'b@example.com', 'Second'), 'changed-meanwhile');
  assert.equal((await dashboard().store('s1'))?.productLimit.limit, 3);
});

test('a change that loses at the last moment shows what it is now', async () => {
  const source = createSampleSource('quiet', () => now);
  const change = { action: 'test-store', storeId: 's1', to: 'on' } as const;
  const dashboard = createDashboard({
    ...source,
    write: async (made, seen, _by, reason) => {
      assert.equal(seen.markedTest, false);
      await source.write(made, seen, 'a@example.com', reason);
      return 'changed-meanwhile';
    },
  });
  const { version } = (await dashboard.changeContext(change)) ?? { version: '' };
  assert.equal(await dashboard.apply(change, version, 'b@example.com', 'Second'), 'changed-meanwhile');
  const current = await dashboard.changeContext(change);
  assert.equal(current?.store?.markedTest, true);
  assert.notEqual(current?.version, version);
});

test('a development store that we didn’t mark is a test store without early access', async () => {
  const dashboard = sample();
  const copies = async (id: string) => {
    const store = await dashboard.store(id);
    const copy = store?.features.find(({ feature }) => feature === 'm5.copy-setup');
    return [store?.test, store?.developmentStore, store?.markedTest, copy?.on];
  };
  assert.deepEqual(await copies('t3'), [true, true, false, false]);
  assert.deepEqual(await copies('t1'), [true, false, true, true]);
});

test('a problem of an erased store asks for a report, because nothing can be tried again', async () => {
  const dashboard = sample((source) => ({
    problems: async () => (await source.problems()).map((problem) => ({ ...problem, store: null })),
  }));
  for (const problem of await dashboard.problems()) {
    assert.equal(problemAction(problem), null);
    assert.doesNotMatch(Object.values(problemAdvice(problem)).join(), /try/i);
    assert.equal(await dashboard.changeContext({ action: 'retry', problemId: problem.id }), null);
  }
  assert.ok((await sample().problems()).some((problem) => problemAction(problem) === 'retry'));
});
