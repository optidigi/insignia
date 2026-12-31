import { createHash } from 'node:crypto';
import {
  decideFeature,
  exceptionEnded,
  type FeatureStart,
  featureStart,
  isChanged,
  type KnownStore,
  planGrant,
  type SwitchEvent,
  storeOutcome,
} from '@insignia/application';
import { DAY, shortDomain } from '../lib/format.ts';
import { errorIssue } from '../lib/issues.ts';
import { toldTo } from '../lib/messages.ts';
import { needsUsNow } from '../lib/problems.ts';
import { otherView, type View } from '../lib/view.ts';
import { problemTitle } from '../lib/words.ts';
import { fitsErased, knowsRemoved, matchStores, pays, type StoreGroup } from './filter.ts';
import {
  compareDays,
  countCart,
  countedSpan,
  countStores,
  type DesignerUse,
  type ErasedStore,
  type Span,
  type StoreQuery,
  spanOf,
} from './numbers.ts';
import {
  type Audience,
  CHANGES,
  type Change,
  type Crashes,
  type CrashGroup,
  type DashboardData,
  type DataOverview,
  type DeletionRequest,
  FEATURES,
  type FeatureDetail,
  type FeatureId,
  type FeaturePreview,
  type FeatureStore,
  type FeatureUse,
  type FoundUse,
  type KnownPlan,
  type LoggedChange,
  type Plan,
  type Problem,
  type StoreDetail,
  type StoreFeature,
  type StoreRef,
  type StoreSummary,
  type StoresChange,
  type StoresPreview,
  type SystemOverview,
} from './types.ts';

/** A store whose data isn't erased. */
export type StoreFacts = StoreRef & {
  test: boolean;
  markedTest: boolean;
  developmentStore: boolean;
  /** Of its first installation, and of this one. */
  firstInstalledAt: string;
  installedAt: string;
  uninstalledAt: string | null;
  plan: KnownPlan | null;
  /** Products with a setup, live or not. */
  setUpProducts: number;
  liveProducts: number;
  /** `perDay`: by UTC day, for at least the last 180 whole ones. */
  orders: { total: number; lastAt: string | null; perDay: { [day: string]: number } };
  /** The steps that the store ticked itself. */
  ticked: readonly string[];
  statistics: boolean;
  analyticsId: string | null;
};
export const PRODUCTS = 'included-products';
export type StoredException = {
  storeId: string;
  name: FeatureId | typeof PRODUCTS;
  allowed: boolean;
  /** Only for the number of products, where null means no limit. */
  places: number | null;
  endsAt: string | null;
};
export type Switches = {
  /** Left out: by plan. */
  audiences: { [feature in FeatureId]?: Audience };
  paused: readonly FeatureId[];
  exceptions: readonly StoredException[];
};
/** What a change is about, as the page showed it. Only what fits the change matters. */
export type Seen = {
  audience: Audience;
  paused: boolean;
  exception: StoredException | null;
  markedTest: boolean;
  statistics: boolean;
  problem: Problem | null;
  /** `told`: when its report was last passed on, also when that no longer holds. */
  error: { id: string; since: string; title: string; told: Reported | null; test: boolean } | null;
};
/** Who passed on the report of an error that PostHog has, by its ID there. */
export type Reported = { id: string; at: string; by: string };
/** `analyticsIds`: how PostHog knows the stores where it happened, the latest first. */
export type FoundCrashes =
  | Exclude<Crashes, { state: 'read' }>
  | { state: 'read'; groups: (Omit<CrashGroup, 'storeRefs' | 'asked'> & { analyticsIds: readonly string[] })[] };
/** The plain facts and the writing. Which of them the screens show, and what they mean, is decided here. */
export interface Source {
  now(): Date;
  stores(): Promise<readonly StoreFacts[]>;
  switches(): Promise<Switches>;
  products(storeId: string): Promise<StoreDetail['products']>;
  problems(): Promise<readonly Problem[]>;
  requests(): Promise<Omit<DeletionRequest, 'asked'>[]>;
  background(): Promise<Omit<SystemOverview, 'shopify'> & Pick<DataOverview, 'posthog'> & { installed: number }>;
  /** An error that names no store belongs to Live. */
  crashes(view: View): Promise<FoundCrashes>;
  knownCrashes(view: View): FoundCrashes;
  /** An error can be in both views, and is passed on in each. */
  passedOn(view: View): Promise<readonly Reported[]>;
  erased(): Promise<readonly ErasedStore[]>;
  /** With the stores of both views. */
  groups(): Promise<readonly StoreGroup[]>;
  /** The first UTC day that PostHog has numbers of. */
  countedSince: string;
  /** Where PostHog shows a store's events. Null without its project. */
  eventsUrl(analyticsId: string): string | null;
  designerUse(span: Span): Promise<DesignerUse>;
  /** What stores used, from one UTC day until another. */
  featureUse(period: { from: string; until: string }): Promise<FoundUse>;
  /** Newest first. `view`: what isn't about a store, such as a feature's setting, is in Live. */
  changes(about: {
    store?: string;
    feature?: FeatureId;
    ids?: readonly string[];
    view?: View;
    atMost: number;
  }): Promise<LoggedChange[]>;
  /** What the log says about who has a feature, oldest first. */
  history(): Promise<readonly SwitchEvent[]>;
  /** Of the stores of both views. */
  makeGroup: DashboardData['makeGroup'];
  renameGroup: DashboardData['renameGroup'];
  deleteGroup: DashboardData['deleteGroup'];
  changeGroup: DashboardData['changeGroup'];
  /** `seen`: every chosen store, as it was at `seenAt`. All of them are changed and logged, or none. */
  writeStores(
    change: StoresChange,
    seen: readonly KnownStore[],
    seenAt: Date,
    by: string,
    reason: string,
  ): Promise<{ ids: readonly string[] } | 'unchanged' | 'changed-meanwhile'>;
  /** Changes it and logs it in one transaction, which also checks that it is still as `seen`. */
  write(
    change: Change,
    seen: Seen,
    by: string,
    reason: string | null,
  ): Promise<{ id: string } | 'unchanged' | 'changed-meanwhile'>;
}

/** An order counts again when a later change of it is read, so its days don't say how often a store used it. */
const COUNTED_AGAIN: readonly FeatureId[] = ['m5.logo-later'];
const planLimit = (plan: Plan | undefined): number | null | undefined =>
  plan === 'free' ? 1 : plan === undefined || plan === 'none' ? undefined : null;

type Settings = Pick<Switches, 'audiences' | 'paused'>;
const grantOf = (known: KnownPlan | null) => planGrant(known?.plan ?? null);
/** A store as the application's rules take it. */
const knownStore = (store: Store, { audiences, paused }: Settings): KnownStore => ({
  shopId: store.id,
  testStore: store.markedTest,
  developmentStore: store.developmentStore,
  audiences,
  paused,
  exceptions: Object.fromEntries(store.exceptions.map((one) => [one.name, one])),
  plan: store.plan?.plan ?? null,
  uninstalled: store.uninstalledAt !== null,
});
/** What the application decides, and why. */
function resolveFeature(
  store: Store,
  settings: Settings,
  feature: FeatureId,
  now: Date,
  plan = grantOf(store.plan),
): StoreFeature {
  const { allowed, reason } = decideFeature(plan, knownStore(store, settings), feature, now);
  const stored = store.exceptions.find(({ name }) => name === feature);
  const exception = stored && { on: stored.allowed, until: stored.endsAt, ended: exceptionEnded(stored, now) };
  return { feature, on: allowed, why: reason, exception: exception ?? null };
}
const reference = ({ id, domain }: StoreRef): StoreRef => ({ id, domain });
const digest = (facts: unknown) => createHash('sha256').update(JSON.stringify(facts)).digest('hex');
const byName = (a: StoreRef, b: StoreRef) => a.domain.localeCompare(b.domain);
const withView = ({ id, domain, test }: Store) => ({ id, domain, test });

/** Still seen so long after it was passed on, an error needs us again. */
const REPORT_HOLDS = 7 * DAY;
function complete(crashes: FoundCrashes, stores: readonly StoreFacts[], passedOn: readonly Reported[]): Crashes {
  if (crashes.state !== 'read') return crashes;
  const holding = ({ id, lastSeenAt }: Pick<CrashGroup, 'id' | 'lastSeenAt'>) => {
    const told = passedOn.find((one) => one.id === id);
    return told && Date.parse(lastSeenAt) <= Date.parse(told.at) + REPORT_HOLDS ? { at: told.at, by: told.by } : null;
  };
  const known = new Map(
    stores
      .filter(({ uninstalledAt }) => uninstalledAt === null)
      .map((store) => [store.analyticsId, reference(store)] as const),
  );
  return {
    state: 'read',
    groups: crashes.groups.map(({ analyticsIds, ...group }) => ({
      ...group,
      storeRefs: analyticsIds.flatMap((id) => known.get(id) ?? []).slice(0, 10),
      asked: holding(group),
    })),
  };
}

type Store = StoreFacts & { exceptions: StoredException[] };

/** Everything here is about the stores of one view, except what is named `every`, and Features and System. */
export function createDashboard(source: Source, view: View): DashboardData {
  const { now } = source;
  const here = ({ test }: { test: boolean }) => test === (view === 'test');
  // One request asks for the same facts several times: the menu, the page, and what is saved.
  const forget: (() => void)[] = [];
  const once = <Facts>(read: () => Promise<Facts>) => {
    let found: Promise<Facts> | undefined;
    forget.push(() => {
      found = undefined;
    });
    return () => (found ??= read());
  };
  const background = once(source.background);
  const switches = once(source.switches);
  const history = once(source.history);
  const everyGroup = once(source.groups);
  const everyStore = once(async (): Promise<Store[]> => {
    const [found, { exceptions }] = await Promise.all([source.stores(), switches()]);
    return found.map((store) => ({
      ...store,
      exceptions: exceptions.filter(({ storeId }) => storeId === store.id),
    }));
  });
  const stores = async () => (await everyStore()).filter(here);
  const everyProblem = once(async () => [...(await source.problems())].sort((a, b) => a.since.localeCompare(b.since)));
  const problems = async () => (await everyProblem()).filter(here);
  const everyInstalled = async () => (await everyStore()).filter(({ uninstalledAt }) => uninstalledAt === null);
  const changes = once(() => source.changes({ view, atMost: 200 }));

  const problemKinds = once(async () => {
    const [open, waiting] = [new Map<string, Set<string>>(), new Map<string, Set<string>>()];
    for (const problem of await everyProblem()) {
      const kinds = needsUsNow(problem) ? open : problem.asked && toldTo(problem.kind) === 'store' ? waiting : null;
      const id = problem.store?.id;
      if (id && kinds) kinds.set(id, (kinds.get(id) ?? new Set()).add(problem.kind));
    }
    return { open, waiting };
  });
  const summarizer = async () => {
    const { open, waiting } = await problemKinds();
    return (store: Store): StoreSummary => ({
      ...withView(store),
      firstInstalledAt: store.firstInstalledAt,
      installedAt: store.installedAt,
      uninstalledAt: store.uninstalledAt,
      plan: store.plan,
      setUpProducts: store.setUpProducts,
      liveProducts: store.liveProducts,
      lastOrderAt: store.orders.lastAt,
      problems: open.get(store.id)?.size ?? 0,
      waiting: waiting.get(store.id)?.size ?? 0,
    });
  };
  /** A group without stores belongs to both views. */
  const groups = once(async () => {
    const own = new Set((await stores()).map(({ id }) => id));
    return (await everyGroup()).flatMap((group) => {
      const storeIds = group.storeIds.filter((id) => own.has(id));
      const elsewhere = group.storeIds.length - storeIds.length;
      return storeIds.length || !elsewhere ? [{ ...group, storeIds, elsewhere }] : [];
    });
  });
  /** The stores that a filter chooses, before anything is counted. */
  async function match({ filter, period }: StoreQuery) {
    const [own, settings, summarize, known] = await Promise.all([stores(), switches(), summarizer(), groups()]);
    const span = spanOf(now(), period);
    const every = own.map((store) => {
      const { perDay } = store.orders;
      return { ...summarize(store), orders: compareDays(perDay, span), perDay, store };
    });
    const hasFeature = ({ store }: { store: Store }, feature: FeatureId) =>
      resolveFeature(store, settings, feature, now()).on;
    return { span, every, ...matchStores(every, filter, { span, groups: known, hasFeature }) };
  }
  /** Stores with this in their address, and how many the other view has. */
  const search = async (words: string) => {
    const term = words.trim().toLowerCase();
    const every = (await everyStore()).filter(({ domain }) => domain.includes(term));
    const found = every.filter(here).map(await summarizer());
    return term
      ? { found, elsewhere: every.length - found.length }
      : { found: found.filter(({ problems }) => problems), elsewhere: 0 };
  };
  const findProblems = async (words: string) => {
    const term = shortDomain(words.trim().toLowerCase());
    if (!term) return [];
    return (await problems())
      .filter((problem) =>
        [problemTitle(problem), problem.subject, problem.store && shortDomain(problem.store.domain)].some((text) =>
          text?.toLowerCase().includes(term),
        ),
      )
      .sort((a, b) => Number(needsUsNow(b)) - Number(needsUsNow(a)))
      .slice(0, 4);
  };
  const setup = (store: Store): StoreDetail['setup'] => [
    { step: 'product', done: store.liveProducts > 0 },
    { step: 'theme', done: store.ticked.includes('storefront') },
    { step: 'test', done: store.orders.total > 0 || store.ticked.includes('test') },
    { step: 'order-card', done: store.ticked.includes('order-card') },
  ];
  const limitException = (store: Store) => {
    const stored = store.exceptions.find(({ name }) => name === PRODUCTS);
    return stored ? { limit: stored.places, until: stored.endsAt, ended: exceptionEnded(stored, now()) } : null;
  };
  const startOf = async (store: Store, feature: FeatureId): Promise<FeatureStart | null> =>
    featureStart(knownStore(store, await switches()), feature, store.installedAt, await history(), now());
  async function detail(id: string): Promise<StoreDetail | null> {
    const store = (await everyStore()).find((one) => one.id === id);
    if (!store) return null;
    const summary = (await summarizer())(store);
    const settings = await switches();
    const limit = limitException(store);
    const features = FEATURES.map(async (feature) => ({
      ...resolveFeature(store, settings, feature, now()),
      start: await startOf(store, feature),
    }));
    return {
      ...summary,
      markedTest: store.markedTest,
      developmentStore: store.developmentStore,
      setup: setup(store),
      features: await Promise.all(features),
      productLimit: { limit: limit && !limit.ended ? limit.limit : planLimit(store.plan?.plan), exception: limit },
      products: await source.products(id),
      orders: store.orders.total,
      statistics: store.statistics,
      eventsUrl: store.statistics && store.analyticsId ? source.eventsUrl(store.analyticsId) : null,
      openProblems: (await everyProblem()).filter((problem) => problem.store?.id === id),
      changes: await source.changes({ store: id, atMost: 50 }),
    };
  }
  const merchants = async () => (await everyInstalled()).filter(({ test }) => !test);
  const period = () => countedSpan(now(), 30, source.countedSince);
  const featureUse = once(() => {
    const { from, until } = period();
    return source.featureUse({ from, until });
  });
  /** What merchants used, by the store's ID. Null when it can't be read. */
  async function countedAt(feature: FeatureId) {
    const found = await featureUse();
    if (found.state !== 'read') return null;
    const known = new Map(
      (await everyStore()).filter(({ test }) => !test).map(({ analyticsId, id }) => [analyticsId, id]),
    );
    return new Map(
      (found.features[feature] ?? []).flatMap((one) => {
        const id = known.get(one.analyticsId);
        return id ? [[id, one] as const] : [];
      }),
    );
  }
  async function use(feature: FeatureId): Promise<FeatureUse> {
    const settings = await switches();
    const by: FeatureUse['by'] = {
      plan: 0,
      share: 0,
      test_stores: 0,
      everyone: 0,
      given: 0,
      taken: 0,
      paused: 0,
      'plan-unknown': 0,
      none: 0,
    };
    let has = 0;
    let testStores = 0;
    const exceptions: FeatureUse['exceptions'] = [];
    for (const store of await everyInstalled()) {
      const { on, why, exception } = resolveFeature(store, settings, feature, now());
      if (exception) exceptions.push({ store: withView(store), exception });
      if (store.test) {
        if (on) testStores++;
        continue;
      }
      by[why]++;
      if (on) has++;
    }
    const [counted, { state }] = await Promise.all([countedAt(feature), featureUse()]);
    const uses = [...(counted?.values() ?? [])];
    const known =
      uses.length > 0 || (await merchants()).some(({ statistics, analyticsId }) => statistics && analyticsId);
    const onMoreDays = COUNTED_AGAIN.includes(feature) ? null : uses.filter(({ days }) => days > 1).length;
    return {
      feature,
      audience: settings.audiences[feature] ?? 'plan',
      paused: settings.paused.includes(feature),
      has,
      by,
      used:
        state === 'read'
          ? { state, ...(known ? { stores: uses.length, onMoreDays } : { stores: null, onMoreDays: null }) }
          : { state },
      testStores,
      exceptions,
    };
  }
  const countedStores = async () => ({
    merchants: (await merchants()).length,
    plansUnknown: (await merchants()).filter(({ plan }) => !plan).length,
    statisticsOff: (await merchants()).filter(({ statistics }) => !statistics).length,
    usedSince: period().from > spanOf(now(), 30).from ? source.countedSince : null,
  });
  async function featureDetail(feature: FeatureId): Promise<FeatureDetail> {
    const settings = await switches();
    const [counted, events] = [await countedAt(feature), await history()];
    const stores = (await everyStore())
      .filter(({ test }) => !test)
      .sort(byName)
      .map((store) => {
        const { on, why, exception } = resolveFeature(store, settings, feature, now());
        const { plan, statistics, uninstalledAt } = store;
        const shown: FeatureStore = {
          ...withView(store),
          plan,
          statistics,
          uninstalledAt,
          why,
          lastUsed: counted?.get(store.id)?.lastDay ?? null,
          start: featureStart(knownStore(store, settings), feature, store.installedAt, events, now()),
          until: exception && !exception.ended ? exception.until : null,
        };
        const left = uninstalledAt !== null;
        return { has: on && !left, hasNot: left || on === false, shown };
      });
    const because = (reason: FeatureStore['why']) =>
      stores.flatMap(({ shown }) => (shown.why === reason && shown.uninstalledAt === null ? [shown] : []));
    const lastPause = events.filter((event) => event.kind === 'paused' && event.feature === feature).at(-1);
    return {
      ...(await use(feature)),
      ...(await countedStores()),
      now: stores.filter(({ has }) => has).map(({ shown }) => shown),
      before: stores.filter(({ hasNot, shown }) => hasNot && shown.lastUsed).map(({ shown }) => shown),
      taken: because('taken'),
      pause: settings.paused.includes(feature)
        ? { since: lastPause?.to === true ? lastPause.at : null, stores: because('paused') }
        : null,
      changes: await source.changes({ feature, atMost: 50 }),
    };
  }
  async function preview(change: Extract<Change, { action: 'audience' | 'pause' }>): Promise<FeaturePreview> {
    const { feature } = change;
    const settings = await switches();
    const next: Settings =
      change.action === 'audience'
        ? { ...settings, audiences: { ...settings.audiences, [feature]: change.to } }
        : { ...settings, paused: change.to === 'on' ? [feature] : [] };
    const found: FeaturePreview = {
      now: settings.audiences[feature] ?? 'plan',
      paused: settings.paused.includes(feature),
      gain: [],
      lose: [],
      mayGain: [],
      mayLose: [],
      unknown: 0,
      chosen: 0,
      mayBeChosen: 0,
    };
    for (const store of (await everyInstalled()).sort(byName)) {
      // Without a known plan: what it would be on one without the feature.
      const plan = grantOf(store.plan) ?? { features: [] };
      const before = resolveFeature(store, settings, feature, now(), plan);
      const after = resolveFeature(store, next, feature, now(), plan);
      if (after.why === 'share') found[store.plan ? 'chosen' : 'mayBeChosen']++;
      if (before.on === after.on) found.unknown += store.plan ? 0 : 1;
      else if (store.plan) found[after.on ? 'gain' : 'lose'].push(withView(store));
      else found[after.on ? 'mayGain' : 'mayLose'].push(withView(store));
    }
    return found;
  }
  const passedOn = once(() => source.passedOn(view));
  async function crashes(): Promise<Crashes> {
    const found = await source.crashes(view);
    if (found.state !== 'read' || !found.groups.length) return complete(found, [], []);
    return complete(found, ...(await Promise.all([stores(), passedOn()])));
  }
  /** One that needs us, or whose report was passed on. */
  async function findError(id: string) {
    const found = await crashes();
    const error = found.state === 'read' ? found.groups.find((one) => one.id === id) : undefined;
    const issue = error && errorIssue(error, now());
    if (!error || !issue || issue.state === 'wait') return null;
    const told = (await passedOn()).find((one) => one.id === id) ?? null;
    return { group: error, seen: { id, since: error.firstSeenAt, title: issue.title, told, test: view === 'test' } };
  }
  async function changeContext(change: Change) {
    const own =
      'problemId' in change ? ((await everyProblem()).find(({ id }) => id === change.problemId) ?? undefined) : null;
    const error = own === undefined && change.action === 'asked' ? await findError(change.problemId) : null;
    const problem = error ? null : own;
    const store = 'storeId' in change ? ((await detail(change.storeId)) ?? undefined) : null;
    if (problem === undefined || store === undefined) return null;
    // An erased store has nothing left to change, but a report can still be passed on.
    const whom = problem && change.action === 'asked' ? toldTo(problem.kind) : 'store';
    if (!whom || (whom === 'store' && problem && !problem.store)) return null;
    const effect = change.action === 'audience' || change.action === 'pause' ? await preview(change) : null;
    const { exceptions } = await switches();
    const name = change.action === 'products' ? PRODUCTS : change.action === 'feature' ? change.feature : null;
    const seen: Seen = {
      audience: effect?.now ?? 'plan',
      paused: effect?.paused ?? false,
      exception: exceptions.find((one) => one.storeId === store?.id && one.name === name) ?? null,
      markedTest: store?.markedTest ?? false,
      statistics: store?.statistics ?? false,
      problem,
      error: error?.seen ?? null,
    };
    return {
      seen,
      store,
      problem,
      error: error?.group ?? null,
      preview: effect,
      version: digest(
        store
          ? [
              store.features.map(({ exception }) => exception),
              store.productLimit.exception,
              store.markedTest,
              store.statistics,
            ]
          : [
              effect && [
                effect.now,
                effect.paused,
                ...[effect.gain, effect.lose, effect.mayGain, effect.mayLose].map((some) => some.map(({ id }) => id)),
              ],
              problem && [problem.kind, problem.since, problem.asked?.at],
              error && [error.seen.id, error.seen.told?.at, error.group.asked !== null],
            ],
      ),
    };
  }
  /** What `previewStores` shows, and the facts that it saw. */
  async function storesContext({ action, feature, storeIds, groupId }: StoresChange) {
    const [all, settings, every] = await Promise.all([everyStore(), switches(), everyGroup()]);
    const chosen = [...new Set(storeIds)].map((id) => all.find((store) => store.id === id));
    const found = chosen.filter((store) => store !== undefined).sort(byName);
    const group = every.find(({ id }) => id === groupId) ?? null;
    if (found.length < chosen.length || (groupId !== null && !found.every(({ id }) => group?.storeIds.includes(id))))
      return null;
    const seenAt = now();
    const seen = found.map((store) => knownStore(store, settings));
    const stores = found.map((store, index): StoresPreview['stores'][number] => ({
      ...withView(store),
      plan: store.plan,
      outcome: storeOutcome(action, seen[index] as KnownStore, feature, seenAt),
      until: resolveFeature(store, settings, feature, seenAt).exception?.until ?? null,
    }));
    const paused = settings.paused.includes(feature);
    const preview: StoresPreview = {
      stores,
      changes: stores.filter(({ outcome }) => isChanged(outcome)).length,
      paused,
      group: group && { id: group.id, name: group.name },
      version: digest([
        action,
        settings.audiences[feature],
        paused,
        group?.name,
        stores.map(({ id, plan, outcome, until }) => [id, plan?.plan, outcome, until]),
      ]),
    };
    return { preview, seen, seenAt };
  }
  /** After a change, also a refused one, the page shows what it is now. */
  const thenForget = async <Answer>(change: Promise<Answer>) => {
    const answer = await change;
    for (const each of forget) each();
    return answer;
  };
  return {
    now,
    async previewStores(change) {
      return (await storesContext(change))?.preview ?? null;
    },
    async applyStores(change, version, by, reason) {
      const before = await storesContext(change);
      if (before?.preview.version !== version) return 'changed-meanwhile';
      const written = await thenForget(source.writeStores(change, before.seen, before.seenAt, by, reason));
      if (written === 'changed-meanwhile') return written;
      return { saved: written === 'unchanged' ? null : written.ids.join(',') };
    },
    makeGroup: (name, storeIds) => thenForget(source.makeGroup(name, storeIds)),
    renameGroup: (id, name) => thenForget(source.renameGroup(id, name)),
    deleteGroup: (id) => thenForget(source.deleteGroup(id)),
    changeGroup: (id, stores) => thenForget(source.changeGroup(id, stores)),
    async stores(query) {
      const [{ span, every, matched, planUnknown }, erased] = await Promise.all([match(query), source.erased()]);
      const { filter } = query;
      const gone = erased.filter(here);
      const paying = matched.filter(({ plan, uninstalledAt }) => pays(plan) && uninstalledAt === null);
      const numbers = countStores(
        matched,
        gone.filter(({ installedAt }) => fitsErased(filter, installedAt, span)),
        span,
      );
      const installed = every.filter(({ uninstalledAt }) => uninstalledAt === null).length;
      return {
        ...numbers,
        span,
        stores: matched.map(({ store: _, perDay: __, ...row }) => row),
        all: { installed, removed: every.length - installed, ever: every.length + gone.length > 0 },
        planUnknown,
        removed: knowsRemoved(filter) ? numbers.removed : null,
        paying: {
          standard: paying.filter(({ plan }) => plan?.plan === 'standard').length,
          pro: paying.filter(({ plan }) => plan?.plan === 'pro').length,
        },
      };
    },
    async cart(query) {
      const { countedSince } = source;
      const span = countedSpan(now(), query.period, countedSince);
      const { before, from, until } = span;
      const [{ matched }, use] = await Promise.all([
        match(query),
        from < until ? source.designerUse({ before, from, until }) : ({ state: 'read', stores: [] } as const),
      ]);
      if (use.state !== 'read') return use;
      const stores = matched.map(({ store }) => store);
      return { state: 'read', ...countCart(use.stores, stores, span, countedSince) };
    },
    groups,
    async store(id) {
      const store = await detail(id);
      return store && here(store) ? store : null;
    },
    async find(words) {
      const [{ found, elsewhere }, about] = await Promise.all([search(words), findProblems(words)]);
      const left = ({ uninstalledAt }: StoreSummary) => Number(uninstalledAt !== null);
      const sorted = found.sort((a, b) => left(a) - left(b) || a.domain.localeCompare(b.domain));
      return { stores: sorted.slice(0, 6), elsewhere, problems: about };
    },
    async named(name, everywhere) {
      const every = await everyStore();
      const exact = every.find(({ domain }) => domain === (name.includes('.') ? name : `${name}.myshopify.com`));
      const all = exact
        ? [exact]
        : every.filter(({ domain, uninstalledAt }) => uninstalledAt === null && domain.includes(name));
      const found = everywhere ? all : all.filter(here);
      return { stores: found.map(reference), elsewhere: all.length - found.length };
    },
    async elsewhere({ store, problem }) {
      const other = otherView(view);
      const every = store ? await everyStore() : await everyProblem();
      const found = every.find(({ id }) => id === (store ?? problem));
      if (found) return here(found) ? null : other;
      const crashes = problem ? await source.crashes(other) : null;
      return crashes?.state === 'read' && crashes.groups.some(({ id }) => id === problem) ? other : null;
    },
    async features() {
      return {
        ...(await countedStores()),
        features: await Promise.all(FEATURES.map(use)),
      };
    },
    async productLimits() {
      return (await everyInstalled()).flatMap((store) => {
        const exception = limitException(store);
        return exception ? [{ store: withView(store), exception }] : [];
      });
    },
    feature: featureDetail,
    audience: async (feature) => (await switches()).audiences[feature] ?? 'plan',
    problems,
    async handled() {
      return (await changes()).filter(({ change }) => 'problemId' in change).slice(0, 50);
    },
    everyChange: () => source.changes({ atMost: CHANGES }),
    async data() {
      const [requests, { posthog }, found, all] = await Promise.all([
        source.requests(),
        background(),
        problems(),
        stores(),
      ]);
      return {
        requests: requests.filter(here).map((request) => ({
          ...request,
          asked: found.find(({ id }) => [`erasure:${request.id}`, `message:${request.id}`].includes(id))?.asked ?? null,
        })),
        // Nothing says anymore whose they were.
        posthog: view === 'live' ? posthog : { waiting: 0, oldestAt: null },
        problems: found.filter(({ kind }) => kind === 'erasure-held'),
        statisticsOff: all
          .filter(({ statistics, uninstalledAt }) => !statistics && uninstalledAt === null)
          .map(reference),
      };
    },
    crashes,
    knownCrashes: async () => complete(source.knownCrashes(view), [], await passedOn()),
    async system() {
      const [{ installed: stores, posthog: _, ...rest }, found] = await Promise.all([background(), everyProblem()]);
      const unreachable = found.filter(({ kind }) => kind === 'shopify-unreachable');
      return {
        ...rest,
        shopify: { stores, unreachable: unreachable.length, since: unreachable[0]?.since ?? null },
      };
    },
    changeContext,
    async apply(change, version, by, reason) {
      const before = await changeContext(change);
      if (before?.version !== version) return 'changed-meanwhile';
      const written = await thenForget(source.write(change, before.seen, by, reason));
      if (written === 'changed-meanwhile') return written;
      return { saved: written === 'unchanged' ? null : written.id };
    },
    saved: (ids) => source.changes({ ids, atMost: ids.length }),
  };
}
