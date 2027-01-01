import {
  SITE_SECTIONS,
  type SITE_SOURCES,
  type SiteEventContext,
  type SiteEventName,
  type SiteProperties,
} from '@insignia/contracts';
import { type Compared, countedSpan, type Span, sum, type Tally } from './numbers.ts';

/** A part of Home, from top to bottom. */
export type Part = (typeof SITE_SECTIONS)[number];
export type Source = Exclude<(typeof SITE_SOURCES)[number], 'own'>;
/** Pressing or copying our plain email address. */
export const NO_REQUEST = ['email', 'email_copied'] as const;
/** With its code as name, or null when it isn't known. */
export type Named<Name = string> = { name: Name; value: number };

/** What everyone's browser reports, without saying who: the only source of totals. */
export type VisitGroup = Compared & { source: Source } & Pick<SiteEventContext, 'country' | 'device' | 'language'>;
export type EventCount = Compared & { event: SiteEventName; code: string };
/** One visit with statistics allowed: where on Home it ended, if it came there, and its seconds on each part and in all. */
export type Stay = { last: Part | null; parts: { [part in Part]?: number }; seconds: number };
/** Someone who allowed statistics. What the browser or the address doesn't tell is null. */
export type Visitor = {
  /** This person in PostHog, with every visit. */
  url: string;
  country: string | null;
  city: string | null;
  device: SiteEventContext['device'] | null;
  /** Of the first visit. Known only with marketing allowed. */
  source: Source | null;
  /** In the last 12 months. */
  visits: number;
  lastAt: string;
  /** The furthest in the period. */
  step: 'visited' | 'demo' | 'prices' | 'clicked';
};
type NotRead = { state: 'off' | 'failed' };
/** From a project of its own in PostHog, so each of the two can be missing. `full`: there are more visits or visitors
 * than we read. */
export type AllowedUse =
  | NotRead
  | {
      state: 'read';
      full: { stays: boolean; visitors: boolean };
      stays: Stay[];
      visitors: Visitor[];
      recordings: string;
      heatmap: string;
    };
/** `since`: the first UTC day with a visit, null before the first one. */
export type WebsiteUse =
  NotRead | { state: 'read'; since: string | null; visits: VisitGroup[]; events: EventCount[]; allowed: AllowedUse };

type Steps<Name extends SiteEventName> = {
  [step in 'opened' | Extract<SiteProperties<Name>, { step: string }>['step']]: number;
};
export type WebsiteNumbers = {
  /** The first day, when that is within the two periods, or with all time. */
  since: string | null;
  visits: Tally;
  clicks: Tally;
  demos: Tally;
  prices: Tally;
  /** `from`: the first day of the period, which with all time is before visits were counted. */
  newStores: Tally & { from: string };
  sources: Named[];
  countries: Named<string | null>[];
  devices: Named[];
  languages: Named[];
  reached: Record<Part, number>;
  designer: Steps<'site_designer_reached'>;
  editor: Steps<'site_editor_reached'>;
  orderFiles: number;
  buttons: Named[];
  questions: Named[];
  /** The first answers to the cookie question: how many allowed statistics. */
  cookies: { yes: number; of: number };
  allowed:
    | NotRead
    | (Omit<Extract<AllowedUse, { state: 'read' }>, 'stays'> & {
        /** Visits of which we know where on Home they ended. This and `seconds` are empty when `full.stays`. */
        ended: number;
        /** The middle one of all visits, null without any. */
        seconds: number | null;
        parts: Record<Part, { left: number; seconds: number | null }>;
        returned: number;
        /** Empty when `full.visitors`. */
        cities: Named<string | null>[];
      });
};
export type Website =
  | NotRead
  /** No whole day was counted yet. `since`: today, or null before the first visit. */
  | { state: 'early'; since: string | null }
  | ({ state: 'read' } & WebsiteNumbers);

/** The most first. */
function tally<Item, Name extends string | null>(
  items: readonly Item[],
  name: (item: Item) => Name,
  value: (item: Item) => number = () => 1,
): Named<Name>[] {
  const totals = new Map<Name, number>();
  for (const item of items) totals.set(name(item), (totals.get(name(item)) ?? 0) + value(item));
  return [...totals]
    .map(([key, total]) => ({ name: key, value: total }))
    .filter((one) => one.value > 0)
    .sort((a, b) => b.value - a.value);
}
function median(values: readonly number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? null;
}
const perPart = <Value>(count: (part: Part) => Value) =>
  Object.fromEntries(SITE_SECTIONS.map((part) => [part, count(part)])) as Record<Part, Value>;
export const cameBack = ({ visits }: Visitor) => visits > 1;

function countAllowed(use: AllowedUse): WebsiteNumbers['allowed'] {
  if (use.state !== 'read') return use;
  const { full, visitors } = use;
  const stays = full.stays ? [] : use.stays;
  return {
    ...use,
    ended: stays.filter(({ last }) => last).length,
    seconds: median(stays.map(({ seconds }) => seconds)),
    parts: perPart((part) => ({
      left: stays.filter(({ last }) => last === part).length,
      seconds: median(stays.flatMap(({ parts }) => parts[part] || [])),
    })),
    returned: visitors.filter(cameBack).length,
    cities: tally(full.visitors ? [] : visitors, ({ city }) => city),
  };
}
/** `asked`: the days that `use` is about. */
export function countWebsite(use: WebsiteUse, newStores: WebsiteNumbers['newStores'], asked: Span): Website {
  if (use.state !== 'read') return use;
  const { since, visits, events } = use;
  const span = since ? countedSpan(asked, since) : null;
  if (!span || span.from >= span.until) return { state: 'early', since };
  const compare = (some: readonly Compared[]): Tally => ({
    now: sum(some.map((one) => one.now)),
    before: span.complete ? sum(some.map(({ before }) => before)) : null,
  });
  const of = <Name extends SiteEventName>(name: Name, ...codes: string[]) =>
    events.filter(({ event, code }) => event === name && (!codes.length || codes.includes(code)));
  const count = (name: SiteEventName, ...codes: string[]) => compare(of(name, ...codes)).now;
  const visitsPer = <Name extends string | null>(name: (group: VisitGroup) => Name) =>
    tally(visits, name, (group) => group.now);
  const codes = (some: readonly EventCount[]) =>
    tally(
      some,
      ({ code }) => code,
      (one) => one.now,
    );
  const buttons = of('site_button_pressed').filter(({ code }) => !(NO_REQUEST as readonly string[]).includes(code));
  const designer = (step: string) => count('site_designer_reached', step);
  const editor = (step: string) => count('site_editor_reached', step);
  const yes = count('site_consent_chosen', 'statistics');
  return {
    state: 'read',
    since: span.complete ? null : span.before,
    visits: compare(visits),
    clicks: compare(buttons),
    demos: compare(of('site_demo_opened')),
    prices: compare(of('site_section_seen', 'pricing')),
    newStores,
    sources: visitsPer(({ source }) => source),
    countries: visitsPer(({ country }) => country),
    devices: visitsPer(({ device }) => device),
    languages: visitsPer(({ language }) => language),
    reached: perPart((part) => count('site_section_seen', part)),
    designer: {
      opened: count('site_demo_opened', 'designer'),
      quantities: designer('quantities'),
      review: designer('review'),
      cart: designer('cart'),
    },
    editor: {
      opened: count('site_demo_opened', 'editor'),
      changed: editor('changed'),
      saved: editor('saved'),
      previewed: editor('previewed'),
      published: editor('published'),
    },
    orderFiles: count('site_demo_opened', 'order_files'),
    buttons: codes(buttons),
    questions: codes(of('site_question_opened')),
    cookies: { yes, of: yes + count('site_consent_chosen', 'none') },
    allowed: countAllowed(use.allowed),
  };
}
