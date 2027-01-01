import type { DashboardChange, DashboardFacts, OperatorChange, Switchboard } from '@insignia/database';
import { type FoundCrashes, PRODUCTS, type Seen, type Source } from '../data/dashboard.ts';
import type { DesignerUse, Span } from '../data/numbers.ts';
import type { Change, FoundUse, LoggedChange, ProblemKind, Refusals } from '../data/types.ts';
import type { WebsiteUse } from '../data/website.ts';
import { addDays, utcDay } from '../lib/days.ts';
import { toldTo } from '../lib/messages.ts';
import type { View } from '../lib/view.ts';
import { readMonitor } from './monitor.ts';
import { KEPT_DAYS } from './posthog.ts';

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

function readLogged({ id, at, by, store, stores, group, reason, ...entry }: DashboardChange): LoggedChange {
  const storeId = store?.id ?? '';
  const about = entry.about ?? '';
  const change = ((): Change => {
    switch (entry.action) {
      case 'feature_setting':
        return { action: 'audience', feature: about, to: entry.to } as Change;
      case 'feature_pause':
        return { action: 'pause', feature: about, to: entry.to ? 'on' : 'off' } as Change;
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
  const from = change.action === 'feature' ? (entry.from as Exception) : null;
  const was = from && { on: from.allowed, until: from.endsAt };
  const order = /^skip:.*\/(\d+)$/.exec(about)?.[1];
  const told =
    entry.action === 'store_asked' ? (entry.to as { kind: ProblemKind | 'posthog-error'; title?: string }) : null;
  const subject = told?.title
    ? `“${told.title}”`
    : (entry.order ?? (order ? `Shopify ID ${order}` : (SUBJECTS[about.split(':')[0] ?? ''] ?? null)));
  const report = told !== null && (told.kind === 'posthog-error' || toldTo(told.kind) === 'report');
  return { id, at, by, store, stores, change, was, subject, report, group, reason };
}

/** The day that the Designer's daily totals went live. */
const COUNTED_SINCE = '2026-12-29';
/** What is older than PostHog keeps isn't counted anymore. */
export const countedSince = (now: Date) => {
  const kept = addDays(utcDay(now), -KEPT_DAYS);
  return kept > COUNTED_SINCE ? kept : COUNTED_SINCE;
};

export function createLiveSource(from: {
  facts: DashboardFacts;
  board: Switchboard;
  crashes: (view: View) => Promise<FoundCrashes>;
  knownCrashes: (view: View) => FoundCrashes;
  designerUse: (span: Span) => Promise<DesignerUse>;
  featureUse: (period: { from: string; until: string }) => Promise<FoundUse>;
  refusals: (period: { from: string; until: string }) => Promise<Refusals>;
  website: (span: Span) => Promise<WebsiteUse>;
  eventsUrl: (analyticsId: string) => string | null;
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
        return board.setAudience(by, change.feature, {
          from: seen.audience,
          to: change.to,
          paused: seen.paused,
        });
      case 'pause':
        return board.setPaused(by, change.feature, {
          from: seen.paused,
          to: change.to === 'on',
          audience: seen.audience,
        });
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
    erased: facts.erased,
    get countedSince() {
      return countedSince(now());
    },
    designerUse: from.designerUse,
    featureUse: from.featureUse,
    refusals: from.refusals,
    planChanges: facts.planChanges,
    website: from.website,
    eventsUrl: from.eventsUrl,
    async switches() {
      const { audiences, paused, exceptions } = await board.list();
      return {
        audiences,
        paused,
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
    requests: facts.requests,
    async background() {
      const [{ schema, ...background }, monitor] = await Promise.all([
        facts.background(),
        readMonitor(from.monitor, now()),
      ]);
      return {
        ...background,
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
    async changes({ store, ids, view, problems = false, together = false, atMost }) {
      const found = await facts.changes({
        ...(store === undefined ? {} : { shopId: store }),
        // They come from the address bar.
        ...(ids && { ids: ids.filter((id) => /^\d{1,18}$/.test(id)) }),
        ...(view === undefined ? {} : { test: view === 'test' }),
        problems,
        together,
        atMost,
      });
      return found.map(readLogged);
    },
    history: board.history,
    groups: board.groups,
    makeGroup: board.makeGroup,
    renameGroup: board.renameGroup,
    deleteGroup: board.deleteGroup,
    changeGroup: board.changeGroup,
    async writeStores({ action, feature, until, groupId }, seen, seenAt, operator) {
      const by = { operator, reason: null };
      const done = await board.changeStores(by, { action, feature, endsAt: until, groupId, seen, seenAt });
      return done === 'gone' ? 'changed-meanwhile' : done;
    },
    async write(change, seen, by, reason) {
      const done = await perform(change, seen, by, reason);
      return done === 'gone' ? 'changed-meanwhile' : done;
    },
  };
}
