import type { StoreOutcome, StoresAction } from '@insignia/application';
import { type DashboardData, FEATURES, type FeatureId, type StoresChange, type StoresPreview } from '../data/types.ts';
import { count, formatDay, shortDay } from './format.ts';
import { planNames, planText } from './words.ts';

/** Giving a feature to chosen stores, another end date, and taking it back: one address and one panel. */
export const ACTIONS = ['give', 'end-date', 'take-back'] as const satisfies readonly StoresAction[];

/** Each once. "Tick all" sends many in one value. */
export const readTicked = (input: URLSearchParams) => [
  ...new Set(
    input
      .getAll('store')
      .flatMap((value) => value.split(','))
      .filter(Boolean),
  ),
];
export const readGive = (input: URLSearchParams) => ({
  action: ACTIONS.find((one) => one === input.get('action')) ?? 'give',
  feature: FEATURES.find((one) => one === input.get('feature')) ?? null,
  storeIds: readTicked(input),
  groupId: input.get('group') || null,
});
/** `until`: its last day, null for no end, or left out so that the panel proposes one. */
export function giveHref(
  {
    action,
    feature,
    storeIds,
    groupId = null,
  }: { action: StoresAction; feature: FeatureId; storeIds: readonly string[]; groupId?: string | null },
  { from, until }: { from?: string; until?: string | null } = {},
): string {
  const query = new URLSearchParams({ action, feature, store: storeIds.join(',') });
  if (groupId) query.set('group', groupId);
  if (until === null) query.set('none', 'yes');
  else if (until) query.set('until', until.slice(0, 10));
  if (from) query.set('from', from);
  return `/give?${query}`;
}
/** The same day two months later, or the last of that month. */
export function twoMonthsAhead(now: Date): string {
  const [year, month, day] = [now.getUTCFullYear(), now.getUTCMonth() + 2, now.getUTCDate()];
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, last))).toISOString().slice(0, 10);
}

export const giveTitle = (action: StoresAction, stores: number) => {
  const some = count(stores, 'store');
  return {
    give: `Give a feature to ${some}`,
    'end-date': `Change the end date for ${some}`,
    'take-back': `Take a feature back from ${some}`,
  }[action];
};
export const giveButton = (action: StoresAction, stores: number) => {
  const some = count(stores, 'store');
  return {
    give: `Give it to ${some}`,
    'end-date': `Change it for ${some}`,
    'take-back': `Take it back from ${some}`,
  }[action];
};
export const nothingChanges: Record<StoresAction, string> = {
  give: 'Nothing to give: every one of these stores already has it or is skipped.',
  'end-date': 'We didn’t give it to any of these stores, so there is no end date to change.',
  'take-back': 'We didn’t give it to any of these stores, so there is nothing to take back.',
};

type Chosen = StoresPreview['stores'][number];
export type Section = {
  mark: 'check' | 'minus' | 'cross';
  says: string;
  /** They are left as they are. */
  off: boolean;
  stores: (Chosen & { note: string })[];
};
const SKIPPED = ['taken', 'not-given', 'left', 'no-plan', 'plan-unknown'] as const;
type Kind = [outcomes: readonly StoreOutcome[], mark: Section['mark'], one: string, many: string];
const kinds: Record<StoresAction, Kind[]> = {
  give: [
    [['gets'], 'check', 'gets it', 'get it'],
    [['keeps'], 'check', 'has it now, and keeps it', 'have it now, and keep it'],
    [['in-plan', 'given'], 'minus', 'already has it', 'already have it'],
    [SKIPPED, 'cross', 'is skipped', 'are skipped'],
  ],
  'end-date': [
    [['new-end'], 'check', 'gets this end date', 'get this end date'],
    [SKIPPED, 'cross', 'is skipped', 'are skipped'],
  ],
  'take-back': [
    [['loses'], 'minus', 'loses it', 'lose it'],
    [['may-lose'], 'minus', 'may lose it', 'may lose it'],
    [['keeps'], 'check', 'keeps it', 'keep it'],
    [['nothing-now'], 'minus', 'couldn’t use it anyway', 'couldn’t use it anyway'],
    [SKIPPED, 'cross', 'is skipped', 'are skipped'],
  ],
};
/** What a store that has it by us keeps or loses is only seen once the feature is resumed. */
const PAUSED: { [action in StoresAction]?: { [outcome in StoreOutcome]?: [one: string, many: string] } } = {
  give: {
    gets: ['gets it once it’s resumed', 'get it once it’s resumed'],
    keeps: ['has it once it’s resumed, and keeps it', 'have it once it’s resumed, and keep it'],
  },
  'take-back': {
    loses: ['won’t have it again when it’s resumed', 'won’t have it again when it’s resumed'],
    'may-lose': ['may not have it again when it’s resumed', 'may not have it again when it’s resumed'],
    keeps: ['still has it once it’s resumed', 'still have it once it’s resumed'],
  },
};
const until = (end: string | null) => (end ? `until ${formatDay(end)}` : 'no end date');

/** What the change does to each store, in plain words. */
export function giveSections(action: StoresAction, { stores, paused }: StoresPreview, now: Date): Section[] {
  const note = ({ plan, outcome, until: end, takenAt }: Chosen): string => {
    const onPlan = plan ? `now on ${planText(plan).name}` : 'plan not known';
    switch (outcome) {
      case 'gets':
      case 'loses':
        return onPlan;
      case 'keeps':
        return action === 'give' ? 'also if we change who gets it' : 'has it without our gift too';
      case 'new-end':
        return end ? `now ${until(end)}` : 'has no end date now';
      case 'may-lose':
      case 'plan-unknown':
        return 'we don’t know its plan';
      case 'nothing-now':
        return 'removed Insignia or has no plan';
      case 'in-plan':
        return `in its ${plan ? planNames[plan.plan] : ''} plan`;
      case 'given':
        return `given by us, ${until(end)}`;
      case 'taken':
        return `we turned it off${takenAt ? ` on ${shortDay(takenAt, now)}` : ''}${end ? `, ${until(end)}` : ''}`;
      case 'not-given':
        return 'we didn’t give it';
      case 'left':
        return 'removed Insignia';
      case 'no-plan':
        return 'has no active plan';
    }
  };
  return kinds[action].flatMap(([outcomes, mark, one, many]) => {
    const found = stores.filter(({ outcome }) => outcomes.includes(outcome));
    if (!found.length) return [];
    const [says, all] = (paused && PAUSED[action]?.[outcomes[0] as StoreOutcome]) || [one, many];
    return {
      mark,
      says: `${count(found.length, 'store')} ${found.length === 1 ? says : all}`,
      off: outcomes.includes('in-plan') || outcomes === SKIPPED,
      stores: found.map((store) => ({ ...store, note: note(store) })),
    };
  });
}

/** What the other stores of a group were given and still have, when these new ones would get something by it too.
 * `until`: their end date when they all have the same one, null for no end. */
export async function groupGifts(data: DashboardData, others: readonly string[], added: readonly string[]) {
  const about = (action: StoresAction, feature: FeatureId, storeIds: readonly string[]) =>
    data.previewStores({ action, feature, storeIds, groupId: null, until: null } satisfies StoresChange);
  const found = FEATURES.map(async (feature) => {
    const [had, next] = await Promise.all([about('take-back', feature, others), about('give', feature, added)]);
    const given = had?.stores.filter(({ outcome }) => ['loses', 'may-lose', 'keeps'].includes(outcome)) ?? [];
    if (!given.length || !next?.changes) return [];
    const ends = new Set(given.map((store) => store.until));
    return [{ feature, stores: given.length, until: ends.size === 1 ? given[0]?.until : undefined }];
  });
  return (await Promise.all(found)).flat();
}
