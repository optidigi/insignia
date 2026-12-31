import { decideFeature, exceptionEnded, type KnownStore, planGrant, type SwitchEvent } from '@insignia/application';
import { utcDay } from '../lib/days.ts';
import type { Span } from './numbers.ts';
import type { Audience, FeatureId, StoreRef } from './types.ts';

/** One change of who gets a feature. What was done for several stores at once is one change. */
export type MarkedChange = { feature: FeatureId } & (
  | { what: 'audience'; to: Audience }
  | { what: 'paused' | 'resumed' }
  /** `free`: it was turned off for them, and isn't anymore. */
  | { what: 'given' | 'off' | 'ended' | 'free'; group: string | null; stores: StoreRef[] }
);
export type Mark = { day: string; changes: MarkedChange[] };
export type MarkedStore = StoreRef & { installedAt: string; uninstalledAt: string | null; known: KnownStore };

type State = Pick<KnownStore, 'audiences' | 'paused' | 'exceptions' | 'testStore'>;
const START: State = { audiences: {}, paused: [], exceptions: {}, testStore: false };

/**
 * The changes from our own log, on the days of a period, that touched one of these stores: its own exception, or a
 * setting that changed whether it has the feature. Judged with the plan of now, because earlier ones aren't kept.
 *   * events: oldest first.
 */
export function featureMarks(
  stores: readonly MarkedStore[],
  events: readonly SwitchEvent[],
  { from, until }: Pick<Span, 'from' | 'until'>,
): Mark[] {
  const found = new Map<string, Map<string, MarkedChange>>();
  for (const store of stores) {
    const { known, installedAt, uninstalledAt, id, domain } = store;
    const plan = planGrant(known.plan) ?? { features: [] };
    let state = START;
    for (const event of events) {
      if ('storeId' in event && event.storeId !== id) continue;
      const before = state;
      state = after(before, event);
      const day = utcDay(new Date(event.at));
      if (event.kind === 'test-store' || day < from || day >= until) continue;
      const at = new Date(event.at);
      if (at < new Date(installedAt) || (uninstalledAt && at > new Date(uninstalledAt))) continue;
      const { feature } = event;
      const has = (one: State) => decideFeature(plan, { ...known, ...one }, feature, at).allowed;
      const changes = found.get(day) ?? new Map<string, MarkedChange>();
      if (event.kind !== 'exception') {
        if (has(before) === has(state)) continue;
        const change: MarkedChange =
          event.kind === 'audience'
            ? { feature, what: 'audience', to: event.to }
            : { feature, what: event.to ? 'paused' : 'resumed' };
        changes.set(`${event.at} ${JSON.stringify(change)}`, change);
      } else {
        const old = before.exceptions[feature];
        const was = old && !exceptionEnded(old, at) ? old.allowed : null;
        const is = event.to?.allowed ?? null;
        // Another end date changes nothing on that day.
        if (was === is) continue;
        const what = is === null ? (was ? 'ended' : 'free') : is ? 'given' : 'off';
        const key = [feature, what, event.group].join(' ');
        const change = changes.get(key) ?? { feature, what, group: event.group, stores: [] };
        if ('stores' in change && !change.stores.some((one) => one.id === id)) change.stores.push({ id, domain });
        changes.set(key, change);
      }
      found.set(day, changes);
    }
  }
  return [...found]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, changes]) => ({ day, changes: [...changes.values()] }));
}

function after(state: State, event: SwitchEvent): State {
  switch (event.kind) {
    case 'audience':
      return { ...state, audiences: { ...state.audiences, [event.feature]: event.to } };
    case 'paused': {
      const others = state.paused.filter((one) => one !== event.feature);
      return { ...state, paused: event.to ? [...others, event.feature] : others };
    }
    case 'test-store':
      return { ...state, testStore: event.to };
    case 'exception': {
      const { [event.feature]: _, ...others } = state.exceptions;
      return {
        ...state,
        exceptions: event.to ? { ...others, [event.feature]: { ...event.to, places: null } } : others,
      };
    }
  }
}
