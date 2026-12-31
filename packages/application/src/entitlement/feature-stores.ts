import type { FeatureAudience, StoreException, StoreSwitches, SwitchableFeature, UsagePlan } from '@insignia/contracts';
import { decideFeature, exceptionEnded, planGrant } from './provider-policy.js';

/** What the owners' dashboard knows about a store. `plan`: the last one Shopify told, null when none was seen yet. */
export type KnownStore = StoreSwitches & { plan: UsagePlan | null; uninstalled: boolean };

/** `end-date`: another last day, or none, for stores that were given the feature. */
export type StoresAction = 'give' | 'end-date' | 'take-back';
/**
 * What a change for many stores does to one of them.
 *   * `gets`, `new-end`.
 *   * `keeps`: it has the feature without its exception too. A gift then makes it last, and taking one back takes nothing.
 *   * `loses`, `may-lose`: the second when only its plan, which we don't know, can still have it.
 *   * `nothing-now`: its gift ends, but it had nothing of it: it left or has no plan.
 * And these are left alone: `in-plan`, `given` or `taken` already, `not-given`, `left`, `no-plan`, `plan-unknown`.
 */
export type StoreOutcome =
  | 'gets'
  | 'keeps'
  | 'new-end'
  | 'loses'
  | 'may-lose'
  | 'nothing-now'
  | 'in-plan'
  | 'given'
  | 'taken'
  | 'not-given'
  | 'left'
  | 'no-plan'
  | 'plan-unknown';
const LEFT_ALONE: readonly StoreOutcome[] = [
  'in-plan',
  'given',
  'taken',
  'not-given',
  'left',
  'no-plan',
  'plan-unknown',
];
export const isChanged = (outcome: StoreOutcome) => !LEFT_ALONE.includes(outcome);

/** A pause isn't looked at: the outcome of a paused feature is what the store has once it is resumed. */
export function storeOutcome(
  action: StoresAction,
  known: KnownStore,
  feature: SwitchableFeature,
  at: Date,
): StoreOutcome {
  const { [feature]: stored, ...exceptions } = known.exceptions;
  const own = stored && !exceptionEnded(stored, at) ? (stored.allowed ? 'given' : 'taken') : null;
  const { allowed, reason } = decideFeature(
    // It has the feature by an unknown plan at most, so nothing else is asked of that plan.
    planGrant(known.plan) ?? { features: [] },
    { ...known, exceptions, paused: [] },
    feature,
    at,
  );
  const hasNothing = known.uninstalled ? 'left' : known.plan === 'none' ? 'no-plan' : null;
  if (action === 'give') {
    if (hasNothing ?? own) return (hasNothing ?? own) as StoreOutcome;
    if (known.plan === null) return 'plan-unknown';
    return reason === 'plan' ? 'in-plan' : allowed ? 'keeps' : 'gets';
  }
  if (own !== 'given') return own ?? 'not-given';
  if (action === 'end-date') return 'new-end';
  if (hasNothing) return 'nothing-now';
  return allowed ? 'keeps' : known.plan === null ? 'may-lose' : 'loses';
}

const exceptionFacts = (one: StoreException | null | undefined) =>
  one ? [one.allowed, one.places, one.endsAt && Date.parse(one.endsAt)] : null;
export const sameException = (a: StoreException | null | undefined, b: StoreException | null | undefined) =>
  JSON.stringify(exceptionFacts(a)) === JSON.stringify(exceptionFacts(b));
/** Whether nothing changed that a preview of this feature looked at. */
export function sameStore(a: KnownStore, b: KnownStore, feature: SwitchableFeature): boolean {
  const facts = (one: KnownStore) => [
    one.shopId,
    one.plan,
    one.uninstalled,
    one.testStore,
    one.developmentStore,
    one.audiences[feature] ?? 'plan',
    one.paused.includes(feature),
    exceptionFacts(one.exceptions[feature]),
  ];
  return JSON.stringify(facts(a)) === JSON.stringify(facts(b));
}

/** One line of our own log about who has a feature. `group`: the group's name of now, when it went by a group that still exists. */
export type SwitchEvent = { at: string } & (
  | { kind: 'audience'; feature: SwitchableFeature; to: FeatureAudience }
  | { kind: 'paused'; feature: SwitchableFeature; to: boolean }
  | {
      kind: 'exception';
      feature: SwitchableFeature;
      storeId: string;
      to: Pick<StoreException, 'allowed' | 'endsAt'> | null;
      group: string | null;
    }
  | { kind: 'test-store'; storeId: string; to: boolean }
);
/**
 * Since when a store has a feature by us without a break, or since when its own exception takes it away.
 *   * group: the one it was given with, also when only its end date changed later.
 *   * resumedAt: the feature was paused in between, for the last time until then. A pause doesn't move `since`.
 */
export type FeatureStart = { since: string; group: string | null; resumedAt: string | null };
/**
 * Replays the log with the plan of now, because earlier plans aren't kept. Null when the store has the feature by its
 * plan or not at all, or when the log doesn't lead to what is stored now: then nobody knows.
 *   * events: oldest first; those of other stores and features don't count.
 */
export function featureStart(
  known: KnownStore,
  feature: SwitchableFeature,
  installedAt: string,
  events: readonly SwitchEvent[],
  at: Date,
): FeatureStart | null {
  const plan = planGrant(known.plan);
  let testStore = false;
  let audience: FeatureAudience = 'plan';
  let paused = false;
  let resumedAt: string | null = null;
  let own = null as { exception: StoreException; group: string | null } | null;
  let run = null as { by: 'us' | 'taken'; since: string } | null;
  const look = (time: string) => {
    const { allowed, reason } = decideFeature(
      plan,
      {
        ...known,
        testStore,
        audiences: { [feature]: audience },
        exceptions: own ? { [feature]: own.exception } : {},
        paused: [],
      },
      feature,
      new Date(time),
    );
    const by = reason === 'taken' ? reason : allowed && reason !== 'plan' ? 'us' : null;
    if (by !== run?.by) run = by && { by, since: time };
  };
  /** What an exception's end did, before looking at anything later. */
  const passEnd = (time: string) => {
    const end = own?.exception.endsAt;
    if (end && exceptionEnded({ endsAt: end }, new Date(time))) look(end);
  };
  for (const event of events) {
    if ('feature' in event && event.feature !== feature) continue;
    if ('storeId' in event && event.storeId !== known.shopId) continue;
    passEnd(event.at);
    if (event.kind === 'audience') audience = event.to;
    else if (event.kind === 'test-store') testStore = event.to;
    else if (event.kind === 'paused') {
      paused = event.to;
      if (!paused) resumedAt = event.at;
    } else {
      const given = own?.exception.allowed && !exceptionEnded(own.exception, new Date(event.at)) ? own : null;
      own = event.to && {
        exception: { allowed: event.to.allowed, places: null, endsAt: event.to.endsAt },
        // Another end date goes on with the same gift.
        group: given && event.to.allowed ? given.group : event.group,
      };
    }
    look(event.at);
  }
  passEnd(at.toISOString());
  const logged: KnownStore = {
    ...known,
    testStore,
    audiences: { [feature]: audience },
    exceptions: own ? { [feature]: own.exception } : {},
    paused: paused ? [feature] : [],
  };
  if (!run || !sameStore(logged, known, feature)) return null;
  const since = Date.parse(run.since) < Date.parse(installedAt) ? installedAt : run.since;
  return {
    since,
    group: own?.exception.allowed && !exceptionEnded(own.exception, at) ? own.group : null,
    resumedAt: !paused && resumedAt && Date.parse(resumedAt) > Date.parse(since) ? resumedAt : null,
  };
}
