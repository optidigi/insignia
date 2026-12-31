import type { StoreException } from '@insignia/contracts';
import { expect, test } from 'vitest';
import {
  featureStart,
  isChanged,
  type KnownStore,
  type StoreOutcome,
  type StoresAction,
  type SwitchEvent,
  sharePlace,
  storeOutcome,
} from '../src/index.js';

const feature = 'm5.logo-later';
const at = new Date('2026-12-28T12:00:00.000Z');
const day = (of: number) => `2026-12-${String(of).padStart(2, '0')}T09:00:00.000Z`;
const own = (allowed: boolean, endsAt: string | null = null): StoreException => ({ allowed, places: null, endsAt });
const store = (over: Partial<KnownStore> = {}, exception?: StoreException): KnownStore => ({
  shopId: 'store-36',
  testStore: false,
  developmentStore: false,
  audiences: {},
  paused: [],
  exceptions: exception ? { [feature]: exception } : {},
  plan: 'free',
  uninstalled: false,
  ...over,
});
const everyone = { audiences: { [feature]: 'everyone' as const } };

test.each<[string, StoresAction, KnownStore, StoreOutcome, boolean]>([
  ['without it', 'give', store(), 'gets', true],
  ['with an exception that ended', 'give', store({}, own(false, day(1))), 'gets', true],
  ['that has it with everyone', 'give', store(everyone), 'keeps', true],
  ['with it in the plan', 'give', store({ plan: 'pro' }), 'in-plan', false],
  ['given it before', 'give', store({}, own(true, day(30))), 'given', false],
  ['it was taken from', 'give', store({ plan: 'pro' }, own(false)), 'taken', false],
  ['without a plan', 'give', store({ plan: 'none' }), 'no-plan', false],
  ['whose plan we don’t know', 'give', store({ plan: null }), 'plan-unknown', false],
  ['that left', 'give', store({ uninstalled: true }), 'left', false],
  ['while it is paused', 'give', store({ paused: [feature] }), 'gets', true],
  ['that was given it', 'take-back', store({}, own(true)), 'loses', true],
  ['that was given it, paused', 'take-back', store({ paused: [feature] }, own(true)), 'loses', true],
  ['that went to Pro since', 'take-back', store({ plan: 'pro' }, own(true)), 'keeps', true],
  ['whose plan can have it', 'take-back', store({ plan: null }, own(true)), 'may-lose', true],
  ['that has it with everyone too', 'take-back', store({ ...everyone, plan: null }, own(true)), 'keeps', true],
  ['that left, with its gift', 'take-back', store({ uninstalled: true }, own(true)), 'nothing-now', true],
  ['that never got it', 'take-back', store(everyone), 'not-given', false],
  ['whose gift ended', 'take-back', store({}, own(true, day(1))), 'not-given', false],
  // Ending this one would give the feature.
  ['it was taken from', 'take-back', store({ plan: 'pro' }, own(false)), 'taken', false],
  ['that was given it', 'end-date', store({}, own(true)), 'new-end', true],
  ['it was taken from', 'end-date', store({}, own(false)), 'taken', false],
])('a store %s, %s', (_, action, known, outcome, changed) => {
  expect(storeOutcome(action, known, feature, at)).toBe(outcome);
  expect(isChanged(outcome)).toBe(changed);
});

const exception = (of: number, to: StoreException | null, group: string | null = null): SwitchEvent => ({
  at: day(of),
  kind: 'exception',
  feature,
  storeId: 'store-36',
  to: to && { allowed: to.allowed, endsAt: to.endsAt },
  group,
});
const audience = (of: number, to: 'plan' | 'everyone' | 'test_stores' | number): SwitchEvent => ({
  at: day(of),
  kind: 'audience',
  feature,
  to,
});
const pause = (of: number, to: boolean): SwitchEvent => ({ at: day(of), kind: 'paused', feature, to });
const place = sharePlace(feature, 'store-36');
const partners = 'Launch partners';

test.each<[string, KnownStore, SwitchEvent[], ReturnType<typeof featureStart>]>([
  [
    'another end date, or none, goes on with the same gift',
    store({}, own(true)),
    [exception(3, own(true, day(20)), partners), exception(9, own(true, day(25))), exception(12, own(true))],
    { since: day(3), group: partners, resumedAt: null },
  ],
  [
    'given again after it had ended is a new start',
    store({}, own(true, day(31))),
    [exception(3, own(true, day(10)), partners), exception(15, own(true, day(31)))],
    { since: day(15), group: null, resumedAt: null },
  ],
  ['a gift that ended', store({}, own(true, day(10))), [exception(3, own(true, day(10)))], null],
  [
    'a pause in between doesn’t move the start',
    store({}, own(true)),
    [exception(3, own(true), partners), pause(8, true), pause(11, false)],
    { since: day(3), group: partners, resumedAt: day(11) },
  ],
  [
    'paused now',
    store({ paused: [feature] }, own(true)),
    [exception(3, own(true), partners), pause(8, true)],
    { since: day(3), group: partners, resumedAt: null },
  ],
  [
    'a pause from before',
    store({}, own(true)),
    [pause(1, true), pause(2, false), exception(3, own(true))],
    { since: day(3), group: null, resumedAt: null },
  ],
  [
    'a larger share keeps it, one that didn’t reach it doesn’t count',
    store({ audiences: { [feature]: 50 } }),
    [audience(2, place), audience(5, place + 1), audience(9, 50)],
    { since: day(5), group: null, resumedAt: null },
  ],
  [
    'with everyone, from before it installed',
    store(everyone),
    [{ ...audience(2, 'everyone'), at: '2026-11-02T09:00:00.000Z' }],
    { since: day(1), group: null, resumedAt: null },
  ],
  [
    'a gift that took over from the share, and the share again',
    store({ audiences: { [feature]: 50 } }, own(true, day(20))),
    [audience(2, 50), exception(5, own(true, day(20)), partners)],
    { since: day(2), group: null, resumedAt: null },
  ],
  [
    'our test store, since its mark',
    store({ testStore: true, audiences: { [feature]: 'test_stores' } }),
    [audience(2, 'test_stores'), { at: day(6), kind: 'test-store', storeId: 'store-36', to: true }],
    { since: day(6), group: null, resumedAt: null },
  ],
  [
    'taken from it',
    store({ plan: 'pro' }, own(false)),
    [exception(4, own(false))],
    { since: day(4), group: null, resumedAt: null },
  ],
  ['in its plan', store({ ...everyone, plan: 'pro' }), [audience(2, 'everyone')], null],
  ['on a plan we don’t know', store({ plan: null }, own(true)), [exception(3, own(true))], null],
  ['given by something the log doesn’t know', store({}, own(true)), [], null],
  ['a log that ends elsewhere', store(everyone), [audience(2, 'everyone'), audience(4, 20)], null],
])('since when: %s', (_, known, events, start) => {
  const others: SwitchEvent[] = [
    { at: day(1), kind: 'paused', feature: 'm5.copy-setup', to: true },
    { at: day(1), kind: 'test-store', storeId: 'other', to: true },
  ];
  expect(featureStart(known, feature, day(1), [...others, ...events], at)).toEqual(start);
});
