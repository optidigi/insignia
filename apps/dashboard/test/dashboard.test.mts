import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { grantedAccess } from '@insignia/application';
import {
  createDashboard,
  PRODUCTS,
  type Seen,
  type Source,
  type StoredException,
  type StoreFacts,
  type Switches,
} from '../src/data/dashboard.ts';
import type { StoreFilter } from '../src/data/filter.ts';
import { countHelp } from '../src/data/helped.ts';
import type {
  Audience,
  Change,
  KnownPlan,
  Problem,
  ProblemKind,
  StoresChange,
  ViewedStoreRef,
} from '../src/data/types.ts';
import { ownPath } from '../src/lib/back.ts';
import { helpVerdict } from '../src/lib/helped.ts';
import { errorIssues, issueTitle, problemAction, problemIssue, problemIssues } from '../src/lib/issues.ts';
import { storeMessage, toldTo } from '../src/lib/messages.ts';
import { isPressing, needsUsNow } from '../src/lib/problems.ts';
import { readTodo } from '../src/lib/todo.ts';
import type { View } from '../src/lib/view.ts';
import { changeText, featureNames, featureReason, markText, reportReturns } from '../src/lib/words.ts';
import { createSampleSource } from '../src/sample/source.ts';

const now = new Date('2026-12-28T12:00:00Z');
const sample = (change: (source: Source) => Partial<Source> = () => ({}), view: View = 'live') => {
  const source = createSampleSource('busy', () => now);
  return createDashboard({ ...source, ...change(source) }, view);
};

const installed = async (view: View) => (await sample(undefined, view).stores({ filter: {}, period: 30 })).installed;

test('the screens say how many products the application gives, for every plan and exception', async () => {
  const policy = JSON.parse(
    readFileSync(
      new URL('../../../deployment/m8-journey/monthly-plan-entitlement-policy-candidate.json', import.meta.url),
      'utf8',
    ),
  ) as { plans: (Parameters<typeof grantedAccess>[0] & { policyId: string })[] };
  for (const plan of ['free', 'standard', 'pro'] as const) {
    const grant = policy.plans.find(({ policyId }) => policyId === `monthly-${plan}`);
    assert.ok(grant);
    const products = async (exception: Pick<StoredException, 'places' | 'endsAt'> | null) => {
      const dashboard = sample((source) => ({
        stores: async () =>
          (await source.stores()).map((store) => ({
            ...store,
            plan: { plan, at: now.toISOString(), paid: plan !== 'free' },
          })),
        switches: async () => ({
          audiences: {},
          paused: [],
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
          {
            shopId: 's1',
            testStore: false,
            developmentStore: false,
            audiences: {},
            paused: [],
            exceptions: one ? { [PRODUCTS]: { ...one, allowed: true } } : {},
          },
          now,
        ).includedProducts,
      );
  }
});

test('a store says what it may use and why, and an unknown plan is never shown as on', async () => {
  const facts = (over: Partial<StoreFacts>, switches: Partial<Switches> = {}) =>
    sample((source) => ({
      stores: async () => (await source.stores()).map((store) => (store.id === 's1' ? { ...store, ...over } : store)),
      switches: async () => ({ audiences: { 'm5.copy-setup': 'everyone' }, paused: [], exceptions: [], ...switches }),
    }));
  const said = async (dashboard: ReturnType<typeof facts>) => {
    const store = await dashboard.store('s1');
    const found = store?.features.find(({ feature }) => feature === 'm5.copy-setup');
    return found && [found.on, featureReason(found, store?.plan ?? null)];
  };
  const on = (plan: 'none' | 'free' | 'pro') => ({ plan: { plan, at: now.toISOString(), paid: plan === 'pro' } });
  const own = (allowed: boolean) => ({
    exceptions: [{ storeId: 's1', name: 'm5.copy-setup', allowed, places: null, endsAt: null } as const],
  });
  assert.deepEqual(await said(facts(on('pro'))), [true, 'part of Pro']);
  assert.deepEqual(await said(facts(on('free'))), [true, 'every store has it']);
  assert.deepEqual(await said(facts(on('free'), { audiences: {} })), [false, 'not in Free']);
  assert.deepEqual(await said(facts(on('free'), own(false))), [false, 'turned off by us']);
  assert.deepEqual(await said(facts(on('none'), own(true))), [false, 'no active plan']);
  assert.deepEqual(await said(facts({ plan: null })), [null, 'plan unknown']);
  assert.deepEqual(await said(facts({ plan: null }, own(true))), [null, 'given by us, plan unknown']);
  assert.deepEqual(await said(facts({ plan: null }, own(false))), [false, 'turned off by us']);
  const uses = async (plan: KnownPlan | null) => {
    const dashboard = sample((source) => ({
      stores: async () => (await source.stores()).map((store) => ({ ...store, plan })),
      switches: async () => ({ audiences: { 'm5.copy-setup': 'everyone' }, paused: [], exceptions: [] }),
    }));
    const { features } = await dashboard.features();
    const all = await installed('live');
    const { has, by } = features.find(({ feature }) => feature === 'm5.copy-setup') ?? {};
    return [has === all && by?.everyone === all, has === 0 && by?.['plan-unknown'] === all];
  };
  assert.deepEqual(await uses(on('free').plan), [true, false]);
  assert.deepEqual(await uses(null), [false, true]);
});

test('the log tells a share, and what this dashboard doesn’t know in readable words', () => {
  const said = (feature: string, to: unknown) =>
    changeText({
      at: '',
      store: null,
      change: { action: 'audience', feature, to } as Change,
      was: null,
      subject: null,
      report: false,
    });
  assert.equal(said('m5.copy-setup', 'test_stores'), 'set “Copy a setup” to: Pro and test stores');
  assert.equal(said('m5.copy-setup', 10), 'set “Copy a setup” to: Pro and 10% of other stores');
  assert.equal(said('m5.copy-setup', 'nobody'), 'set “Copy a setup” to: Unknown setting ("nobody")');
  assert.match(said('m5.gone', null), /^set “m5\.gone” to: Unknown setting/);
});

test('the log says gave, took back and turned off by what it was before', () => {
  const until = '2027-02-28T21:59:59.999Z';
  const said = (
    to: 'on' | 'off' | 'default',
    was: { on: boolean; until: string | null } | null,
    end = '',
    whom?: string,
  ) =>
    changeText(
      {
        at: now.toISOString(),
        store: { id: 's1', domain: 'one.myshopify.com' },
        change: { action: 'feature', storeId: 's1', feature: 'm5.copy-setup', to, until: end || null },
        was,
        subject: null,
        report: false,
      },
      whom,
    );
  const [given, over, off] = [
    { on: true, until: null },
    { on: true, until: '2026-01-01T00:00:00.000Z' },
    { on: false, until: null },
  ];
  assert.equal(said('on', null, until), 'gave “Copy a setup” to one, until 28 Feb 2027');
  assert.equal(said('on', over, until, '2 stores'), 'gave “Copy a setup” to 2 stores, until 28 Feb 2027');
  assert.equal(said('on', given, until), 'changed the end date of “Copy a setup” for one to 28 Feb 2027');
  assert.equal(said('default', given), 'took back “Copy a setup” from one');
  assert.equal(said('off', given), 'turned off “Copy a setup”');
  assert.equal(said('default', off), 'reset “Copy a setup” to the plan');
});

test('every fact is in one view: merchants in Live, test stores in Test', async () => {
  const source = createSampleSource('busy', () => now);
  const facts = async (view: View) => {
    const dashboard = createDashboard(source, view);
    const { stores } = await dashboard.stores({ filter: {}, period: 90 });
    const { requests, problems: held, statisticsOff } = await dashboard.data();
    const named = [
      ...(await dashboard.problems()),
      ...held,
      ...requests,
      ...(await dashboard.handled()),
      ...stores.map((store) => ({ store })),
      ...statisticsOff.map((store) => ({ store })),
    ];
    for (const { store } of named) assert.ok(!store || store.id.startsWith(view === 'test' ? 't' : 's'), store?.id);
    return {
      stores: stores.length,
      problems: (await dashboard.problems()).length,
      requests: requests.length,
      erased: requests.filter(({ store }) => !store).length,
    };
  };
  const [live, own] = [await facts('live'), await facts('test')];
  assert.equal(live.stores + own.stores, (await source.stores()).length);
  assert.equal(live.problems + own.problems, (await source.problems()).length);
  assert.equal(live.requests + own.requests, (await source.requests()).length);
  assert.ok(own.stores && own.problems && own.requests);
  assert.deepEqual([live.erased, own.erased], [2, 1]);
});

test('many other changes, in either view, don’t push out what was handled', async () => {
  const source = createSampleSource('busy', () => now);
  const read = () => createDashboard(source, 'live').handled();
  const before = await read();
  assert.ok(before.length);
  for (const storeId of ['t1', 's1']) {
    const change = { action: 'statistics', storeId, to: 'off', erase: false } as const;
    for (let index = 0; index < 250; index++) await source.write(change, {} as Seen, 'a@example.com', 'Again');
  }
  assert.deepEqual(await read(), before);
});

test('System says the same in both views, and Features counts the stores of its own', async () => {
  const [live, own] = [sample(), sample(undefined, 'test')];
  assert.deepEqual(await live.system(), await own.system());
  assert.deepEqual(await live.everyChange(), await own.everyChange());
  for (const [view, data] of [
    ['live', live],
    ['test', own],
  ] as const) {
    const { features } = await data.features();
    for (const { by } of features)
      assert.equal(
        Object.values(by).reduce((sum, stores) => sum + stores),
        await installed(view),
      );
    assert.equal(features.map(({ audience }) => String(audience)).join(), 'plan,test_stores,10');
  }
});

test('the search finds stores of its own view, and counts those of the other', async () => {
  const [live, own] = [sample(), sample(undefined, 'test')];
  assert.deepEqual(await live.find('insignia-demo'), { stores: [], elsewhere: 1, problems: [] });
  const { stores, elsewhere } = await own.find(' Insignia-Demo ');
  assert.deepEqual([stores.map(({ id }) => id), elsewhere], [['t3'], 0]);
  assert.deepEqual([await live.elsewhere({ store: 't3' }), await own.elsewhere({ store: 't3' })], ['test', null]);
  assert.deepEqual([await live.elsewhere({ problem: 'x2' }), await own.elsewhere({ problem: 'e2' })], ['test', 'live']);
  assert.equal(await live.elsewhere({ problem: 'nothing' }), null);
  const asked: View[] = [];
  const crashes = async (view: View) => {
    asked.push(view);
    return { state: 'failed' } as const;
  };
  assert.equal(await sample(() => ({ crashes })).elsewhere({ problem: 'nothing' }), null);
  assert.deepEqual(asked, ['live'], 'waits twice while PostHog hangs');
});

test('the search finds open problems by title, subject and store', async () => {
  const found = async (words: string) => (await sample().find(words)).problems;
  assert.deepEqual(
    (await found(' #10467 ')).map(({ subject }) => subject),
    ['#10467'],
  );
  assert.deepEqual(
    (await found('Connection')).map(({ kind }) => kind),
    ['connection-lost'],
  );
  assert.deepEqual(
    (await found('ink-and-ivory-sample.myshopify.com')).map(({ kind }) => kind),
    ['email-uncertain', 'shopify-unreachable'],
  );
  assert.equal((await found('shopify')).length, 4);
  for (const words of ['', ' ', 'myshopify', '#1007']) assert.deepEqual(await found(words), [], words);
});

test('a problem that the store was told about needs us no more, until that is taken back', async () => {
  const source = createSampleSource('busy', () => now);
  const dashboard = () => createDashboard(source, 'live');
  const problem = (await dashboard().problems()).find(({ kind }) => kind === 'connection-lost');
  assert.ok(problem?.store);
  const { id, store } = problem;
  const read = async () => {
    const { problems, waiting } = (await dashboard().store(store.id)) ?? {};
    const listed = (await dashboard().find(store.domain)).stores[0]?.problems;
    const now = (await dashboard().problems()).find((one) => one.id === id);
    return [problems, waiting, listed, now && needsUsNow(now), now?.asked?.by];
  };
  const press = async (to: 'sent' | 'again', by: string, version?: string) => {
    const change = { action: 'asked', problemId: id, to } as const;
    const seen = version ?? (await dashboard().changeContext(change))?.version ?? '';
    return { seen, answer: await dashboard().apply(change, seen, by, null) };
  };
  const before = [1, 0, 1, true, undefined];
  assert.deepEqual(await read(), before);
  const { seen } = await press('sent', 'a@example.com');
  assert.deepEqual(await read(), [0, 1, 0, false, 'a@example.com']);
  assert.equal((await press('sent', 'b@example.com', seen)).answer, 'changed-meanwhile');
  await press('again', 'b@example.com');
  assert.deepEqual(await read(), before);
});

test('a report that was passed on holds a week, unless the error is still seen after it', async () => {
  let [time, lastSeenAt] = [now, now.toISOString()];
  const base = createSampleSource('busy', () => time);
  const source: Source = {
    ...base,
    crashes: async (view) => {
      const found = await base.crashes(view);
      if (found.state !== 'read') return found;
      return { ...found, groups: found.groups.map((group) => ({ ...group, lastSeenAt })) };
    },
  };
  const dashboard = () => createDashboard(source, 'live');
  const change = { action: 'asked', problemId: 'e1', to: 'sent' } as const;
  const press = async (to: 'sent' | 'again', version?: string) => {
    const seen = version ?? (await dashboard().changeContext({ ...change, to }))?.version ?? '';
    return { seen, answer: await dashboard().apply({ ...change, to }, seen, 'a@example.com', null) };
  };
  const state = async () => {
    const found = errorIssues(await dashboard().crashes(), time).find(({ id }) => id === 'e1');
    return found?.state;
  };
  assert.equal(await state(), 'bug');
  const { seen, answer } = await press('sent');
  assert.equal(await state(), 'passed');
  assert.equal((await press('sent', seen)).answer, 'changed-meanwhile');
  assert.ok(answer !== 'changed-meanwhile' && answer.saved);
  const [logged] = await dashboard().saved([answer.saved]);
  assert.equal(logged && changeText(logged), 'marked the report about “Crash in the Designer” as sent');
  assert.equal((await dashboard().handled())[0]?.id, answer.saved);
  const week = 7 * 24 * 60 * 60_000;
  lastSeenAt = new Date(+now + week).toISOString();
  time = new Date(+now + 2 * week);
  assert.equal(await state(), 'passed');
  lastSeenAt = new Date(+now + week + 1).toISOString();
  assert.equal(await state(), 'bug');
  await press('sent');
  assert.equal(await state(), 'passed');
  await press('again');
  assert.equal(await state(), 'bug');
  for (const problemId of ['nothing', 'x2'])
    assert.equal(await dashboard().changeContext({ ...change, problemId }), null, problemId);
  // An outage solves itself.
  assert.equal(await dashboard().changeContext({ ...change, problemId: 'e3' }), null);
});

test('an error that is passed on in Test is not passed on, listed or counted in Live', async () => {
  const source = createSampleSource('busy', () => now);
  const [live, own] = [createDashboard(source, 'live'), createDashboard(source, 'test')];
  // It is at merchants too.
  const change = { action: 'asked', problemId: 'e1', to: 'sent' } as const;
  await own.apply(change, (await own.changeContext(change))?.version ?? '', 'a@example.com', null);
  const read = async (view: View) => {
    const dashboard = createDashboard(source, view);
    const found = errorIssues(await dashboard.crashes(), now).find(({ id }) => id === 'e1');
    const listed = (await dashboard.handled()).filter(
      (entry) => 'problemId' in entry.change && entry.change.problemId === 'e1',
    );
    return [found?.state, listed.length];
  };
  assert.deepEqual(await read('test'), ['passed', 1]);
  assert.deepEqual(await read('live'), ['bug', 0]);
  assert.ok(await live.changeContext(change));
});

test('a report about a deadline says when it needs us again, and near it not everything is fine', () => {
  const days = (count: number) => ({ dueAt: new Date(+now + count * 24 * 60 * 60_000).toISOString() });
  assert.deepEqual(
    [days(7), days(6.9), days(-1), { dueAt: null }].map((problem) => isPressing(problem, now)),
    [false, true, true, false],
  );
  assert.match(reportReturns(days(8), now), /7 days before the deadline/);
  assert.match(reportReturns(days(-1), now), /after 7 days if not solved/);
  assert.match(reportReturns({ dueAt: null }, now), /Goes away when solved/);
  assert.match(reportReturns(null, now), /still happens after 7 days/);
});

test('worst first: what grows or is nearly too late, then what stops a store, then the rest', async () => {
  const day = 24 * 60 * 60_000;
  const found = await sample().problems();
  const first = (kind: ProblemKind) => found.find((problem) => problem.kind === kind) as Problem;
  const due = (days: number) => ({
    ...first('erasure-held'),
    id: `due-${days}`,
    dueAt: new Date(+now + days * day).toISOString(),
  });
  const crashes = await sample().crashes();
  assert.ok(crashes.state === 'read' && crashes.groups[0]);
  const crash = (id: string, days: number[], age = 0) => ({
    ...(crashes.groups[0] as (typeof crashes.groups)[0]),
    id,
    days: [...Array(30 - days.length).fill(0), ...days],
    lastSeenAt: new Date(+now - age * day).toISOString(),
  });
  const groups = [crash('old', [1], 9), crash('steady', [5, 5, 5, 4]), crash('growing', [1, 0, 3, 4])];
  const problems = [first('order-unread'), first('connection-lost'), due(20)];
  const read = (more: Problem[]) =>
    readTodo({ problems: [...problems, ...more], crashes: { state: 'read', groups }, system: null }, now).needs;
  assert.deepEqual(
    read([]).map(({ id }) => id),
    ['growing', first('connection-lost').id, 'steady', 'due-20', first('order-unread').id, 'old'],
  );
  // Deadlines at one store stand together, under the closest.
  assert.deepEqual(
    read([{ ...due(3), store: { id: 's2', domain: 'two.myshopify.com' } }])
      .map(({ id }) => id)
      .slice(0, 2),
    ['growing', 'due-3'],
  );
});

test('a stuck privacy request is counted once, and no more after its report was passed on', async () => {
  const [found] = (await sample().problems()).filter(({ kind }) => kind === 'erasure-held');
  assert.ok(found?.dueAt);
  const todo = (asked: Problem['asked']) =>
    readTodo({ problems: [{ ...found, asked }], crashes: { state: 'read', groups: [] }, system: null }, now);
  const open = todo(null);
  assert.deepEqual([open.count, open.open, open.passed.length], [1, 1, 0]);
  assert.equal(open.needs[0] && issueTitle(open.needs[0], now), '19 days left to delete a store’s data');
  const passed = todo({ at: now.toISOString(), by: 'a@example.com' });
  assert.deepEqual([passed.count, passed.open, passed.passed.length], [0, 0, 1]);
});

test('there is a message for the store only where it can do something', async () => {
  const problems = [...(await sample().problems()), ...(await sample(undefined, 'test').problems())];
  for (const { id, kind, subject } of problems) {
    const context = await sample().changeContext({ action: 'asked', problemId: id, to: 'sent' });
    assert.equal(context !== null, toldTo(kind) !== null, kind);
    assert.equal(storeMessage(kind, [subject]) !== null, toldTo(kind) === 'store', kind);
  }
  assert.equal(storeMessage('order-unread', ['Shopify ID 1']), null);
  assert.equal(storeMessage('shopify-unreachable', [null]), null);
  const orders = (...subjects: (string | null)[]) => storeMessage('order-unmatched', subjects);
  assert.match(orders('#1') ?? '', /^Hi! Order #1 has no design in Insignia\. Could you look at it/);
  assert.match(orders('#1', '#2', null) ?? '', /^Hi! 3 of your orders \(#1, #2 and 1 more\) have .* them/);
  assert.match(orders(null) ?? '', /^Hi! One of your orders has .*“Needs review”/);
  assert.match(orders(null, null) ?? '', /^Hi! 2 of your orders have /);
  assert.match(storeMessage('email-uncertain', [null]) ?? '', /email for one of your orders may/);
  assert.match(storeMessage('publish-conflict', ['Cap', 'Mug']) ?? '', /“Cap” and “Mug” .* open each product/);
});

test('an error names only installed stores of its own view', async () => {
  const groups = async (view: View) => {
    const crashes = await sample(
      (source) => ({
        crashes: async () => {
          const found = await source.crashes('live');
          if (found.state !== 'read') return found;
          // As PostHog may still know one that is erased.
          const analyticsIds = ['erased', ...(await source.stores()).map(({ analyticsId }) => analyticsId ?? '')];
          return { ...found, groups: found.groups.slice(0, 1).map((group) => ({ ...group, analyticsIds })) };
        },
      }),
      view,
    ).crashes();
    return crashes.state === 'read' ? (crashes.groups[0]?.storeRefs ?? []) : [];
  };
  const own = await groups('test');
  assert.equal(own.length, await installed('test'));
  assert.ok(own.every(({ id }) => id.startsWith('t')));
  const live = await groups('live');
  assert.equal(live.length, 10);
  assert.ok(live.every(({ id }) => id.startsWith('s')));
  assert.deepEqual(Object.keys(live[0] ?? {}), ['id', 'domain']);
});

test('every problem that needs us is one job on Home, and none once the store was told', async () => {
  const problems = [...(await sample().problems()), ...(await sample(undefined, 'test').problems())];
  const jobs = {
    'connection-lost': 'write',
    'order-unmatched': 'write',
    'order-changed': 'write',
    'publish-stopped': 'write',
    'publish-conflict': 'write',
    'email-uncertain': 'write',
    'store-blocked': 'write',
    'order-unread': 'retry',
    'file-cleanup': 'retry',
    'message-failed': 'report',
    'erasure-held': 'report',
  } as Partial<Record<ProblemKind, string>>;
  const kinds = new Set(problems.filter(needsUsNow).map(({ kind }) => kind));
  assert.ok(kinds.size > 5);
  for (const problem of problems) {
    const { job } = problemIssue({ first: problem, all: [problem] });
    assert.equal(job, needsUsNow(problem) ? jobs[problem.kind] : null, problem.kind);
  }
  const count = (some: Problem[]) => readTodo({ problems: some, crashes: { state: 'off' }, system: null }, now).count;
  assert.equal(count(problems), problemIssues(problems.filter(needsUsNow)).length);
  const told = problems.map((problem) => ({ ...problem, asked: { at: now.toISOString(), by: 'a@example.com' } }));
  assert.equal(count(told), 0);
});

test('Home never says that all is fine while a part of the monitor is unknown', async () => {
  const unread = async (monitor: { backupAt: string; overdue: number | null } | null, view: View = 'live') => {
    const dashboard = sample(
      (source) => ({ background: async () => ({ ...(await source.background()), monitor }) }),
      view,
    );
    return readTodo({ problems: [], crashes: { state: 'off' }, system: await dashboard.system() }, now).unread.checks;
  };
  const backupAt = now.toISOString();
  assert.deepEqual(await unread({ backupAt, overdue: 0 }), []);
  assert.deepEqual(await unread({ backupAt, overdue: null }), ['Deleting old data']);
  assert.deepEqual(await unread(null), ['Backup', 'Deleting old data']);
});

test('one request reads the background once', async () => {
  let times = 0;
  const dashboard = sample((source) => ({
    background: () => {
      times++;
      return source.background();
    },
  }));
  await Promise.all([dashboard.system(), dashboard.system(), dashboard.data()]);
  assert.equal(times, 1);
});

test('a way back is always a path of ours', () => {
  for (const path of ['/', '/stores/s1?days=7', '/test/errors?show=bug']) assert.equal(ownPath(path), path);
  for (const path of [null, '', '//', '//evil.example', '/.//evil.example', '/\\evil.example', 'https://evil.example/'])
    assert.equal(ownPath(path), null, String(path));
});

test('a change that someone else made first is not written over', async () => {
  const dashboard = () => createDashboard(source, 'live');
  const source = createSampleSource('quiet', () => now);
  const change = { action: 'products', storeId: 's1', to: 3, until: null } as const;
  const { version } = (await dashboard().changeContext(change)) ?? { version: '' };
  const first = await dashboard().apply(change, version, 'a@example.com', 'First');
  assert.ok(first !== 'changed-meanwhile' && first.saved);
  assert.equal((await dashboard().saved([first.saved]))[0]?.by, 'a@example.com');
  assert.equal(await dashboard().apply({ ...change, to: 9 }, version, 'b@example.com', 'Second'), 'changed-meanwhile');
  assert.equal((await dashboard().store('s1'))?.productLimit.limit, 3);
});

test('a change that loses at the last moment shows what it is now', async () => {
  const source = createSampleSource('quiet', () => now);
  const change = { action: 'test-store', storeId: 's1', to: 'on' } as const;
  const dashboard = createDashboard(
    {
      ...source,
      write: async (made, seen, _by, reason) => {
        assert.equal(seen.markedTest, false);
        await source.write(made, seen, 'a@example.com', reason);
        return 'changed-meanwhile';
      },
    },
    'live',
  );
  const { version } = (await dashboard.changeContext(change)) ?? { version: '' };
  assert.equal(await dashboard.apply(change, version, 'b@example.com', 'Second'), 'changed-meanwhile');
  const current = await dashboard.changeContext(change);
  assert.equal(current?.store?.markedTest, true);
  assert.notEqual(current?.version, version);
});

test('a development store that we didn’t mark is a test store without early access', async () => {
  const dashboard = sample(undefined, 'test');
  const copies = async (id: string) => {
    const store = await dashboard.store(id);
    const copy = store?.features.find(({ feature }) => feature === 'm5.copy-setup');
    return [store?.test, store?.developmentStore, store?.markedTest, copy?.on];
  };
  assert.deepEqual(await copies('t7'), [true, true, false, false]);
  assert.deepEqual(await copies('t1'), [true, false, true, true]);
});

test('a problem of an erased store asks for a report, because nothing can be tried again', async () => {
  const dashboard = sample((source) => ({
    problems: async () => (await source.problems()).map((problem) => ({ ...problem, store: null })),
  }));
  for (const problem of await dashboard.problems()) {
    assert.equal(problemAction(problem), null);
    const { job, next, todo } = problemIssue({ first: problem, all: [problem] });
    if (job) assert.doesNotMatch([job, next, todo].join(), /try|write/i);
    assert.equal(await dashboard.changeContext({ action: 'retry', problemId: problem.id }), null);
  }
  assert.ok((await sample().problems()).some((problem) => problemAction(problem) === 'retry'));
});

test('no link to PostHog without an ID, with statistics off or without a project', async () => {
  const link = async (facts: { analyticsId?: null; statistics?: boolean }, project = true) =>
    (
      await sample((source) => ({
        stores: async () => (await source.stores()).map((store) => ({ ...store, ...facts })),
        ...(!project && { eventsUrl: () => null }),
      })).store('s1')
    )?.eventsUrl;
  assert.ok(await link({}));
  assert.equal(await link({ analyticsId: null }), null);
  assert.equal(await link({ statistics: false }), null);
  assert.equal(await link({}, false), null);
});

const TOOLS = 'm5.production-tools';
type Few = { audience?: Audience; exceptions?: Pick<StoredException, 'storeId' | 'allowed' | 'endsAt'>[] };
/** Some stores, named after their plan and their place for this feature, and a way to read and change who has it. */
function few({ audience = 'plan', exceptions = [] }: Few = {}, more: Partial<Source> = {}) {
  const plan = (name: 'free' | 'pro') => ({ plan: name, at: now.toISOString(), paid: name === 'pro' });
  const people: [name: string, id: string, facts: Partial<StoreFacts>][] = [
    ['free-3', 'shop-46', { plan: plan('free') }],
    ['free-15', 'shop-5', { plan: plan('free') }],
    ['free-90', 'shop-66', { plan: plan('free') }],
    ['pro-40', 'shop-97', { plan: plan('pro') }],
    ['unknown-8', 'shop-41', { plan: null }],
    ['ours-8', 'shop-55', { plan: plan('free'), test: true, markedTest: true }],
    ['theirs-8', 'shop-315', { plan: plan('free'), test: true, developmentStore: true }],
  ];
  const state = { audience, people };
  const read = () =>
    sample((source) => ({
      stores: async () => {
        const [any] = await source.stores();
        assert.ok(any);
        return state.people.map(([domain, id, facts]) => ({
          ...any,
          id,
          domain,
          analyticsId: `a-${domain}`,
          ...facts,
        }));
      },
      switches: async () => ({
        audiences: { [TOOLS]: state.audience },
        paused: [],
        exceptions: exceptions.map((one) => ({ ...one, name: TOOLS, places: null })),
      }),
      write: async (change, seen) => {
        if (change.action !== 'audience' || seen.audience !== state.audience) return 'changed-meanwhile';
        state.audience = change.to;
        return { id: '1' };
      },
      ...more,
    }));
  const change = (to: Audience) => ({ action: 'audience', feature: TOOLS, to }) as const;
  const preview = async (to: Audience) => {
    const context = await read().changeContext(change(to));
    assert.ok(context?.preview);
    const { gain, lose, mayGain, mayLose, ...rest } = context.preview;
    const names = (stores: ViewedStoreRef[]) => stores.map(({ domain }) => domain).join(' ');
    return { ...rest, gain: names(gain), lose: names(lose), mayGain: names(mayGain), mayLose: names(mayLose) };
  };
  return { state, read, change, preview };
}

test('who gets a feature is previewed by name, with the decision that the application makes', async () => {
  const none = { paused: false, gain: '', lose: '', mayGain: '', mayLose: '', unknown: 0, chosen: 0, mayBeChosen: 0 };
  assert.deepEqual(await few().preview('plan'), { ...none, now: 'plan', unknown: 1 });
  assert.deepEqual(await few().preview(10), {
    ...none,
    now: 'plan',
    gain: 'free-3 ours-8',
    mayGain: 'unknown-8',
    chosen: 1,
    mayBeChosen: 1,
  });
  // A store keeps its place, so a larger share only adds stores.
  const next = { ...none, now: 10, gain: 'free-15', unknown: 1, chosen: 2, mayBeChosen: 1 };
  assert.deepEqual(await few({ audience: 10 }).preview(25), next);
  assert.deepEqual(await few({ audience: 10 }).preview(1), {
    ...none,
    now: 10,
    lose: 'free-3',
    mayLose: 'unknown-8',
  });
  assert.deepEqual(await few({ audience: 10 }).preview('everyone'), {
    ...none,
    now: 10,
    gain: 'free-15 free-90 theirs-8',
    unknown: 1,
  });
  const exceptions = [
    { storeId: 'shop-46', allowed: false, endsAt: null },
    { storeId: 'shop-5', allowed: true, endsAt: null },
    { storeId: 'shop-55', allowed: false, endsAt: '2026-12-27T12:00:00Z' },
  ];
  assert.deepEqual(await few({ exceptions }).preview(25), {
    ...none,
    now: 'plan',
    gain: 'ours-8',
    mayGain: 'unknown-8',
    mayBeChosen: 1,
  });
});

test('who gets a feature is saved only over the setting and the stores that were shown', async () => {
  const save = async (during: (state: ReturnType<typeof few>['state']) => void = () => {}) => {
    const { state, read, change } = few({ audience: 10 });
    const { version = '' } = (await read().changeContext(change(25))) ?? {};
    during(state);
    return [await read().apply(change(25), version, 'a@example.com', 'Next step'), state.audience];
  };
  assert.deepEqual(await save(), [{ saved: '1' }, 25]);
  assert.deepEqual(
    await save((state) => {
      state.audience = 11;
    }),
    ['changed-meanwhile', 11],
  );
  assert.deepEqual(
    await save((state) => {
      state.people.push(['unknown-20', 'shop-91', { plan: null }]);
    }),
    ['changed-meanwhile', 10],
  );
});

test('use is counted for real stores only, and never shown as none when it can’t be known', async () => {
  const used = (domain: string, ...days: string[]) => ({ analyticsId: `a-${domain}`, days });
  const rows = [
    used('free-3', '2026-12-02', '2026-12-27'),
    used('free-90', '2026-12-20'),
    used('ours-8', '2026-12-26'),
  ];
  const asked: unknown[] = [];
  const board = few(
    { audience: 10 },
    {
      featureUse: async (period) => {
        asked.push(period);
        return { state: 'read', features: { [TOOLS]: rows } };
      },
    },
  );
  const tools = await board.read().feature(TOOLS);
  assert.partialDeepStrictEqual(asked[0], { from: '2026-11-28', until: '2026-12-28' });
  assert.deepEqual([tools.has, tools.by['plan-unknown'], tools.testStores], [2, 1, 1]);
  assert.deepEqual(tools.used, { state: 'read', stores: 2 });
  const now = ({ now }: typeof tools) => now.map(({ domain, why, used }) => [domain, why, used?.at(-1) ?? used]);
  assert.deepEqual(now(tools), [
    ['free-3', 'share', '2026-12-27'],
    ['pro-40', 'plan', []],
  ]);
  for (const [, , facts] of board.state.people) Object.assign(facts, { statistics: false });
  const off = await board.read().feature(TOOLS);
  assert.deepEqual([off.used, now(off)[1]], [{ state: 'read', stores: 2 }, ['pro-40', 'plan', null]]);
  for (const state of ['off', 'failed'] as const) {
    const unread = await few({ audience: 10 }, { featureUse: async () => ({ state }) })
      .read()
      .feature(TOOLS);
    assert.deepEqual([unread.has, unread.used, now(unread)[0]], [2, { state }, ['free-3', 'share', null]]);
  }
});

const LATER = 'm5.logo-later';
const partners = async (view: View = 'live') => {
  const data = sample(undefined, view);
  const group = (await data.groups()).find(({ name }) => name === 'Launch partners');
  assert.ok(group);
  const change = (action: StoresChange['action'], until: string | null = null): StoresChange => ({
    action,
    feature: TOOLS,
    storeIds: group.storeIds,
    groupId: group.id,
    until,
  });
  const outcomes = async (action: StoresChange['action']) => {
    const preview = await data.previewStores(change(action));
    assert.ok(preview);
    return {
      preview,
      says: Object.fromEntries(preview.stores.map(({ domain, outcome }) => [domain.split('-sample')[0], outcome])),
    };
  };
  return { data, group, change, outcomes };
};

test('giving a feature to a group says what it does to each store, and does just that', async () => {
  const { data, change, outcomes } = await partners();
  const until = '2027-02-28T21:59:59.999Z';
  const { preview, says } = await outcomes('give');
  assert.deepEqual(says, {
    'boomgaard-shirts': 'in-plan',
    'copperline-goods': 'left',
    'greenhouse-totes': 'gets',
    'kaap-noord': 'gets',
    'oak-street-aprons': 'taken',
  });
  assert.deepEqual([preview.changes, preview.paused, preview.group?.name], [2, false, 'Launch partners']);
  const saved = await data.applyStores(change('give', until), preview.version, 'a@example.com');
  assert.ok(saved !== 'changed-meanwhile' && saved.saved);
  const lines = await data.saved(saved.saved.split(','));
  assert.deepEqual(
    lines.map(({ group }) => group),
    ['Launch partners', 'Launch partners'],
  );
  const totes = async () => {
    const id = preview.stores.find(({ domain }) => domain.startsWith('greenhouse'))?.id ?? '';
    return (await data.store(id))?.features.find(({ feature }) => feature === TOOLS);
  };
  assert.partialDeepStrictEqual(await totes(), {
    why: 'given',
    exception: { until },
    start: { since: now.toISOString(), group: 'Launch partners' },
  });
  assert.equal(
    await data.applyStores(change('give'), preview.version, 'a@example.com'),
    'changed-meanwhile',
    'the stores aren’t as that page showed them',
  );
  const back = await outcomes('take-back');
  assert.deepEqual([back.says['greenhouse-totes'], back.preview.changes], ['loses', 2]);
  await data.applyStores(change('take-back'), back.preview.version, 'a@example.com');
  assert.partialDeepStrictEqual(await totes(), { on: false, exception: null, start: null });
});

test('only stores of the group go by group, and a group shows the stores of one view', async () => {
  const { data, group, change } = await partners();
  assert.equal(await data.previewStores({ ...change('give'), storeIds: ['s1'] }), null);
  assert.equal(await data.previewStores({ ...change('give'), storeIds: ['nobody'], groupId: null }), null);
  assert.equal(await data.changeGroup(group.id, { add: ['t1'], remove: [group.storeIds[0] ?? ''] }), 'saved');
  const [after] = await data.groups();
  assert.deepEqual([after?.storeIds.length, after?.elsewhere], [4, 1]);
});

test('a pause names who loses the feature, keeps who had it, and gives it back to them', async () => {
  const data = sample();
  const run = async (to: 'on' | 'off') => {
    const change = { action: 'pause', feature: LATER, to } as const;
    const context = await data.changeContext(change);
    assert.ok(context?.preview);
    const done = await data.apply(change, context.version, 'a@example.com', 'Uploads fail');
    assert.ok(done !== 'changed-meanwhile' && done.saved);
    return context.preview;
  };
  // The sample has it paused.
  await run('off');
  const before = await data.feature(LATER);
  assert.equal(before.pause, null);
  const lost = await run('on');
  assert.deepEqual(
    [lost.paused, lost.lose.map(({ domain }) => domain), lost.gain],
    [false, ['canal-street-caps-sample.myshopify.com'], []],
  );
  const paused = await data.feature(LATER);
  assert.deepEqual(
    [paused.paused, paused.has, paused.by.paused, paused.pause?.since, paused.pause?.stores.map(({ id }) => id)],
    [true, before.has - 1, 1, now.toISOString(), lost.lose.map(({ id }) => id)],
  );
  assert.equal(paused.pause?.stores[0]?.start?.since, before.now.find(({ why }) => why === 'given')?.start?.since);
  const back = await run('off');
  assert.deepEqual([back.paused, back.gain, back.lose], [true, lost.lose, []]);
  const after = await data.feature(LATER);
  assert.deepEqual([after.has, after.by, after.pause], [before.has, before.by, null]);
  assert.deepEqual(
    (await data.everyChange()).map((change) => changeText(change)).slice(0, 3),
    ['resumed', 'paused', 'resumed'].map((what) => `${what} “${featureNames[LATER].name}”`),
  );
});

test('orders before and since a gift are about as many whole UTC days, and only where that is fair', () => {
  const at = new Date('2026-12-30T01:00:00Z');
  const orders = {
    '2026-11-09': 100,
    '2026-11-17': 1,
    '2026-12-07': 2,
    // The day itself is in neither.
    '2026-12-08': 100,
    '2026-12-09': 4,
    '2026-12-29': 8,
    // Today isn't over.
    '2026-12-30': 100,
  };
  const help = (since: string, installedAt = '2026-01-01T00:00:00Z', perDay: typeof orders | object = orders) =>
    countHelp({ start: { since, group: null, resumedAt: null }, installedAt, orders: { ...perDay } }, at);
  const early = { given: '2026-12-08', days: 21, before: 3, since: 12, tooNew: false, enoughOn: '2027-01-06' };
  assert.deepEqual(help('2026-12-08T23:30:00Z'), { ...early, resumedAt: null });
  assert.partialDeepStrictEqual(help('2026-12-08T23:30:00Z', '2026-11-17T09:00:00Z'), { before: 3, tooNew: false });
  assert.partialDeepStrictEqual(help('2026-12-08T23:30:00Z', '2026-11-18T09:00:00Z'), {
    before: null,
    since: 12,
    tooNew: true,
  });
  // Never more than the first 28 days, and an earlier number stays what it was.
  const later = { '2026-10-02': 9, '2026-10-03': 1, '2026-11-28': 2, '2026-11-29': 9 };
  assert.partialDeepStrictEqual(help('2026-10-31T12:00:00Z', undefined, later), { days: 28, before: 1, since: 2 });
  for (const today of ['2026-12-29T09:00:00Z', '2026-12-30T00:30:00Z'])
    assert.partialDeepStrictEqual(help(today), { days: 0, before: null, since: null });
  // Orders are read back 180 days.
  assert.partialDeepStrictEqual(help('2026-07-10T09:00:00Z'), { days: 28, before: null, since: 0 });
});

test('only stores that got a feature from us and have it now are compared, when we know since when', async () => {
  const day = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const exceptions = ['shop-46', 'shop-5'].map((storeId) => ({ storeId, allowed: true, endsAt: null }));
  const gift = { kind: 'exception', feature: TOOLS, to: { allowed: true, endsAt: null }, group: null } as const;
  const history = async () => [{ ...gift, at: day(11), storeId: 'shop-46' }];
  const { helped, startUnknown, ...detail } = await few({ exceptions }, { history }).read().feature(TOOLS);
  assert.deepEqual(
    helped.map(({ store, help }) => [store.domain, help.days]),
    [['free-3', 10]],
  );
  assert.equal(startUnknown, 1);
  const verdict = (used: string[] | null, given: number, usedFrom = detail.usedFrom) =>
    helpVerdict({
      ...detail,
      usedFrom,
      helped: helped.map(({ store, help }) => ({
        store: { ...store, used },
        help: { ...help, days: given, given: day(given + 1).slice(0, 10) },
      })),
    })?.title;
  assert.equal(verdict(['2026-12-20'], 10), 'Used by 1 of 1 store. Too early to compare orders.');
  assert.equal(verdict(['2026-12-20'], 28), 'Used by 1 of 1 store.');
  assert.equal(verdict([], 10), 'Not used yet. Too early to compare orders.');
  assert.equal(verdict([], 10, '2026-12-26'), 'Not used since 26 December 2026. Too early to compare orders.');
  assert.equal(verdict(null, 28), 'Use not counted.');
  // Used before it was given, such as in an earlier plan, isn't use of the gift.
  assert.equal(verdict(['2026-12-01'], 10), 'Not used yet. Too early to compare orders.');
});

test('a mark on the chart is a change that touched these stores, and one act for many stores is one', async () => {
  const data = sample();
  const says = async (filter: StoreFilter, own = false) =>
    (await data.marks({ filter, period: 30 })).map(
      ({ day, changes }) => `${day}: ${changes.map((change) => markText(change, own)).join(', ')}`,
    );
  assert.deepEqual(await says({ group: 'g2' }), [
    '2026-12-06: Many orders at once: Asked for bulk downloads',
    '2026-12-22: Artwork after the order: canal-street-caps-sample',
    '2026-12-25: Artwork after the order: paused',
  ]);
  assert.deepEqual(await says({ stores: ['oak-street-aprons-sample'] }, true), [
    '2026-12-19: Many orders at once: off for this store',
  ]);
  // Its plan has them all, so what we set for others doesn't touch it.
  assert.deepEqual(await says({ stores: ['ink-and-ivory-sample'] }), []);
  assert.ok((await says({})).length > 3);
  assert.deepEqual(
    await sample(undefined, 'test').marks({ filter: { stores: ['oak-street-aprons'] }, period: 30 }),
    [],
  );
});
