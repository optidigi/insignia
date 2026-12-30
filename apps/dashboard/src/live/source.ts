import type { DashboardChange, DashboardFacts, OperatorChange, Switchboard } from '@insignia/database';
import type { DesignerUse } from '../data/analytics.ts';
import { type FoundCrashes, PRODUCTS, type Seen, type Source } from '../data/dashboard.ts';
import type { Change, LoggedChange, ProblemKind } from '../data/types.ts';
import { toldTo } from '../lib/messages.ts';
import type { View } from '../lib/view.ts';
import { readMonitor } from './monitor.ts';

type Exception = { allowed: boolean; places: number | null; endsAt: string | null } | null;

/** Of a problem that has no name of its own, by the start of its ID. */
const SUBJECTS: Record<string, string> = {
  files: 'deleting files',
  connection: 'the connection',
  shopify: 'Shopify’s block',
  publish: 'publishing',
  erasure: 'deleting a store’s data',
  message: 'a message from Shopify',
};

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
      case 'store_asked':
        return { action: 'asked', problemId: about, to: (entry.to as { to: 'sent' | 'again' }).to };
    }
  })();
  const order = /^skip:.*\/(\d+)$/.exec(about)?.[1];
  const told =
    entry.action === 'store_asked' ? (entry.to as { kind: ProblemKind | 'posthog-error'; title?: string }) : null;
  const subject = told?.title
    ? `“${told.title}”`
    : (entry.order ?? (order ? `Shopify ID ${order}` : (SUBJECTS[about.split(':')[0] ?? ''] ?? null)));
  const report = told !== null && (told.kind === 'posthog-error' || toldTo(told.kind) === 'report');
  return { id, at, by, store, change, subject, report, reason };
}

/** The day that the Designer's daily totals went live. */
const COUNTED_SINCE = '2026-12-29';

export function createLiveSource(from: {
  facts: DashboardFacts;
  board: Switchboard;
  crashes: (view: View) => Promise<FoundCrashes>;
  knownCrashes: (view: View) => FoundCrashes;
  designerUse: (period: { from: string; until: string }) => Promise<DesignerUse>;
  monitor: string | null;
  release: { commit: string; migrations: readonly string[] };
}): Source {
  const { facts, board } = from;
  const now = () => new Date();
  async function perform(change: Change, seen: Seen, operator: string, reason: string | null): Promise<OperatorChange> {
    if ('problemId' in change) {
      const by = { operator, reason };
      if (change.action === 'asked' && seen.error) return facts.passOnError(by, seen.error, change.to);
      if (!seen.problem) return 'gone';
      if (change.action === 'retry') return facts.retry(by, seen.problem);
      if (change.action === 'handled') return facts.markHandled(by, seen.problem);
      return facts.markAsked(by, seen.problem, change.to);
    }
    if (reason === null) throw new Error('This change needs a reason');
    const by = { operator, reason };
    switch (change.action) {
      case 'audience':
        return board.setAudience(by, change.feature, { from: seen.audience, to: change.to });
      case 'feature':
        return board.setException(by, change.storeId, {
          name: change.feature,
          from: seen.exception,
          to: change.to === 'default' ? null : { allowed: change.to === 'on', endsAt: change.until },
        });
      case 'products':
        return board.setException(by, change.storeId, {
          name: PRODUCTS,
          from: seen.exception,
          to:
            change.to === 'default'
              ? null
              : { places: change.to === 'unlimited' ? null : change.to, endsAt: change.until },
        });
      case 'test-store':
        return board.setTestStore(by, change.storeId, { from: seen.markedTest, to: change.to === 'on' });
      case 'statistics':
        return facts.turnStatisticsOff(by, change.storeId, { from: seen.statistics, erase: change.erase });
    }
  }
  return {
    now,
    stores: facts.stores,
    installations: facts.installations,
    countedSince: COUNTED_SINCE,
    designerUse: from.designerUse,
    async switches() {
      const { audiences, exceptions } = await board.list();
      return {
        audiences,
        exceptions: exceptions.map(({ shopId, name, allowed, places, endsAt }) => ({
          storeId: shopId,
          name,
          allowed,
          places,
          endsAt,
        })),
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
      const [{ installed, workerSeenAt, waiting, schema }, monitor] = await Promise.all([
        facts.background(),
        readMonitor(from.monitor, now()),
      ]);
      return {
        installed,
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
    knownCrashes: from.knownCrashes,
    passedOn: (view) => facts.passedOn({ test: view === 'test' }),
    async changes({ store, id, view, atMost }) {
      // An ID comes from the address bar.
      if (id !== undefined && !/^\d{1,18}$/.test(id)) return [];
      const found = await facts.changes({
        ...(store === undefined ? {} : { shopId: store }),
        ...(id === undefined ? {} : { id }),
        ...(view === undefined ? {} : { test: view === 'test' }),
        atMost,
      });
      return found.map(readLogged);
    },
    async write(change, seen, by, reason) {
      const done = await perform(change, seen, by, reason);
      if (done === 'gone') return 'changed-meanwhile';
      if (done !== 'changed') return done;
      return { id: (await facts.changes({ by, atMost: 1 }))[0]?.id ?? '' };
    },
  };
}
