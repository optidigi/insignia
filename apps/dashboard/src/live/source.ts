import type { DashboardChange, DashboardFacts, OperatorChange, Switchboard } from '@insignia/database';
import { PRODUCTS, type Source } from '../data/dashboard.ts';
import type { Change, Crashes, LoggedChange } from '../data/types.ts';
import { readMonitor } from './monitor.ts';

type Exception = { allowed: boolean; places: number | null; endsAt: string | null } | null;

function readLogged({ id, at, by, store, reason, ...entry }: DashboardChange): LoggedChange {
  const storeId = store?.id ?? '';
  const about = entry.about ?? '';
  const change = ((): Change => {
    switch (entry.action) {
      case 'feature_setting':
        return { action: 'audience', feature: about, to: entry.to } as Change;
      case 'store_exception': {
        const to = entry.to as Exception;
        const until = to?.endsAt ?? null;
        if (about === PRODUCTS)
          return { action: 'products', storeId, to: to ? (to.places ?? 'unlimited') : 'default', until };
        return {
          action: 'feature',
          storeId,
          feature: about,
          to: !to ? 'default' : to.allowed ? 'on' : 'off',
          until,
        } as Change;
      }
      case 'test_store':
        return { action: 'test-store', storeId, to: entry.to ? 'on' : 'off' };
      case 'statistics_off':
        return { action: 'statistics', storeId, to: 'off', erase: (entry.to as { erase?: boolean })?.erase === true };
      case 'failed_work_retry':
        return { action: 'retry', problemId: about };
      case 'order_problem_handled':
        return { action: 'handled', problemId: about };
    }
  })();
  const order = /^skip:.*\/(\d+)$/.exec(about)?.[1];
  const subject = entry.order ?? (order ? `Shopify ID ${order}` : about.startsWith('files:') ? 'deleting files' : null);
  return { id, at, by, store, change, subject, reason };
}

export function createLiveSource(from: {
  facts: DashboardFacts;
  board: Switchboard;
  crashes: () => Promise<Crashes>;
  monitor: string | null;
  release: { commit: string; migrations: readonly string[] };
}): Source {
  const { facts, board } = from;
  const now = () => new Date();
  async function perform(change: Change, operator: string, reason: string | null): Promise<OperatorChange> {
    if (change.action === 'retry' || change.action === 'handled') {
      const problem = (await facts.problems()).find(({ id }) => id === change.problemId);
      if (!problem) return 'gone';
      return change.action === 'retry'
        ? facts.retry({ operator, reason }, problem)
        : facts.markHandled({ operator, reason }, problem);
    }
    if (reason === null) throw new Error('This change needs a reason');
    const by = { operator, reason };
    switch (change.action) {
      case 'audience':
        return board.setAudience(by, change.feature, change.to);
      case 'feature':
        return board.setException(by, change.storeId, {
          name: change.feature,
          exception: change.to === 'default' ? null : { allowed: change.to === 'on', endsAt: change.until },
        });
      case 'products':
        return board.setException(by, change.storeId, {
          name: PRODUCTS,
          exception:
            change.to === 'default'
              ? null
              : { places: change.to === 'unlimited' ? null : change.to, endsAt: change.until },
        });
      case 'test-store':
        return board.setTestStore(by, change.storeId, change.to === 'on');
      case 'statistics':
        return facts.turnStatisticsOff(by, change.storeId, change.erase);
    }
  }
  return {
    now,
    stores: facts.stores,
    async switches() {
      const { audiences, exceptions, testStores } = await board.list();
      return {
        audiences,
        exceptions: exceptions.map(({ shopId, name, allowed, places, endsAt }) => ({
          storeId: shopId,
          name,
          allowed,
          places,
          endsAt,
        })),
        testStores: testStores.map(({ shopId }) => shopId),
      };
    },
    async products(storeId) {
      const { total, newest } = await facts.products(storeId, 8);
      return { total, newest: newest.map((product) => ({ ...product, title: product.title ?? 'Without a title' })) };
    },
    problems: facts.problems,
    async requests() {
      const [requests, { posthog }] = await Promise.all([facts.requests(), facts.background()]);
      return { requests, posthog };
    },
    async background() {
      const [{ workerSeenAt, waiting, schema }, monitor] = await Promise.all([
        facts.background(),
        readMonitor(from.monitor, now()),
      ]);
      return {
        workerSeenAt,
        waiting,
        monitor,
        schema: {
          version: schema.at(-1) ?? 'none',
          pending: from.release.migrations.filter((version) => !schema.includes(version)).length,
        },
        commit: from.release.commit.slice(0, 9),
      };
    },
    crashes: from.crashes,
    async changes({ store, id, atMost }) {
      // An ID comes from the address bar.
      if (id !== undefined && !/^\d{1,18}$/.test(id)) return [];
      const found = await facts.changes({
        ...(store === undefined ? {} : { shopId: store }),
        ...(id === undefined ? {} : { id }),
        atMost,
      });
      return found.map(readLogged);
    },
    async write(change, by, reason) {
      const done = await perform(change, by, reason);
      if (done === 'gone') return 'gone';
      if (done === 'unchanged') return 'unchanged';
      return { id: (await facts.changes({ by, atMost: 1 }))[0]?.id ?? '' };
    },
  };
}
