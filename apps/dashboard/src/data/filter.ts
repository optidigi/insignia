import { addDays, utcDay } from '../lib/days.ts';
import { shortDomain } from '../lib/format.ts';
import type { Compared, Span } from './numbers.ts';
import type { FeatureId, KnownPlan, StoreRef } from './types.ts';

export const PLAN_CHOICES = ['pro', 'standard', 'free'] as const;
/** What a view looks at, as it stands in the address. All of it has to fit; of several stores, one. */
export type StoreFilter = {
  plan?: (typeof PLAN_CHOICES)[number];
  pays?: 'yes' | 'no';
  /** For the first time, in the last 90 days or longer ago. */
  installed?: 'new' | 'older';
  /** In the chosen period. */
  orders?: 'sells' | 'none';
  feature?: FeatureId;
  /** Its ID. */
  group?: string;
  /** Names, or a part of one. */
  stores?: readonly string[];
};
/** Stores picked by hand, under one name. */
export type StoreGroup = { id: string; name: string; storeIds: readonly string[] };
export const NEW_FOR = 90;

export type Candidate = {
  id: string;
  domain: string;
  plan: KnownPlan | null;
  firstInstalledAt: string;
  uninstalledAt: string | null;
  orders: Compared;
};
/** Whether a store costs the merchant money. Null when we don't know its plan, or not yet whether it is free of charge. */
export function pays(known: KnownPlan | null): boolean | null {
  if (!known) return null;
  return known.plan === 'standard' || known.plan === 'pro' ? known.paid : false;
}
/** A store that left keeps no plan, feature or group, so nothing can be said about it then. */
const isAboutNow = ({ plan, pays, feature, group }: StoreFilter) => Boolean(plan || pays || feature || group);
/** Whether every store that removed Insignia can still be placed. */
export const knowsRemoved = (filter: StoreFilter) => !isAboutNow(filter) && !filter.orders;
/** Of an erased store only its dates are left. */
export const fitsErased = (filter: StoreFilter, firstInstalledAt: string, span: Span) =>
  knowsRemoved(filter) && !filter.stores && fitsAge(filter, firstInstalledAt, span);
const fitsAge = ({ installed }: StoreFilter, firstInstalledAt: string, { until }: Span) =>
  !installed || (installed === 'new') === utcDay(new Date(firstInstalledAt)) >= addDays(until, -NEW_FOR);

/** The one place that decides which stores a view counts and lists. `planUnknown`: left out only for that. */
export function matchStores<Store extends Candidate>(
  stores: readonly Store[],
  filter: StoreFilter,
  about: {
    span: Span;
    groups: readonly StoreGroup[];
    /** Null when it depends on a plan we don't know. */
    hasFeature: (store: Store, feature: FeatureId) => boolean | null;
  },
): { matched: Store[]; planUnknown: StoreRef[] } {
  const names = new Set(stores.map(({ domain }) => shortDomain(domain)));
  const members = new Set(about.groups.find(({ id }) => id === filter.group)?.storeIds);
  const fits = (store: Store): boolean | null => {
    const name = shortDomain(store.domain);
    if (store.uninstalledAt !== null && isAboutNow(filter)) return false;
    if (filter.stores && !filter.stores.some((asked) => (names.has(asked) ? name === asked : name.includes(asked))))
      return false;
    if (filter.group && !members.has(store.id)) return false;
    if (!fitsAge(filter, store.firstInstalledAt, about.span)) return false;
    if (filter.orders && (filter.orders === 'sells') !== store.orders.now > 0) return false;
    const ofPlan = [
      filter.plan && (store.plan ? store.plan.plan === filter.plan : null),
      filter.pays && (pays(store.plan) === null ? null : pays(store.plan) === (filter.pays === 'yes')),
      filter.feature && about.hasFeature(store, filter.feature),
    ];
    return ofPlan.includes(false) ? false : ofPlan.includes(null) ? null : true;
  };
  const answers = stores.map((store) => [store, fits(store)] as const);
  return {
    matched: answers.filter(([, fit]) => fit).map(([store]) => store),
    planUnknown: answers.flatMap(([{ id, domain }, fit]) => (fit === null ? [{ id, domain }] : [])),
  };
}
