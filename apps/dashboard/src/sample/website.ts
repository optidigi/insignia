import { SITE_SECTIONS, type SiteEventName, type SiteProperties } from '@insignia/contracts';
import { type Span, sum } from '../data/numbers.ts';
import type { EventCount, Source, Stay, VisitGroup, Visitor, WebsiteUse } from '../data/website.ts';
import { addDays, daysBetween } from '../lib/days.ts';
import { websiteUrls } from '../live/posthog.ts';
import type { SampleName } from './source.ts';

/** In the order of who comes most, so that every next visit takes the next one. */
const SOURCES: Source[] = [
  'search',
  'unknown',
  'search',
  'social',
  'search',
  'unknown',
  'shopify',
  'search',
  'ai',
  'social',
  'other',
];
const PLACES = [
  ['NL', 'Amsterdam'],
  ['US', 'New York'],
  ['NL', 'Utrecht'],
  ['BE', 'Antwerp'],
  ['NL', 'Amsterdam'],
  ['DE', 'Cologne'],
  ['GB', 'London'],
  ['NL', 'Rotterdam'],
  ['NL', null],
  ['FR', 'Lyon'],
  ['NL', 'Amsterdam'],
  ['US', 'Austin'],
  ['DE', 'Berlin'],
] as const;
/** Visits in the period, and in the one before. */
const VISITS: Record<number, [now: number, before: number]> = { 7: [84, 66], 30: [312, 214], 90: [694, 161] };
const COUNTED_DAYS = 130;
const FIRST = { days: 4, visits: 14 };
const HOUR = 3_600_000;

/** Our website after four months, in its first days, or before the first visit. */
export function sampleWebsite(name: SampleName, { from, until }: Span): WebsiteUse {
  if (name === 'stopped') return { state: 'failed' };
  const { person, ...links } = websiteUrls('0');
  if (name === 'launch')
    return {
      state: 'read',
      since: null,
      visits: [],
      events: [],
      allowed: { state: 'read', full: { stays: false, visitors: false }, stays: [], visitors: [], ...links },
    };
  const first = name === 'one';
  const counted = first ? FIRST.days : COUNTED_DAYS;
  const days = Math.min(daysBetween(from, until), counted);
  const [now, before] = first ? [FIRST.visits, 0] : (VISITS[daysBetween(from, until)] ?? [0, 0]);
  const visits = Array.from({ length: now + before }, (_, at): VisitGroup => {
    const country = PLACES[at % PLACES.length]?.[0] ?? null;
    return {
      source: SOURCES[at % SOURCES.length] ?? 'unknown',
      country: at % 17 === 16 ? null : country,
      device: at % 8 < 5 ? 'computer' : 'phone',
      language: country === 'NL' && at % 5 ? 'nl' : 'en',
      now: at < now ? 1 : 0,
      before: at < now ? 0 : 1,
    };
  });
  const counts = <Name extends SiteEventName>(
    event: Name,
    shares: { [code in SiteProperties<Name>[keyof SiteProperties<Name>] & string]?: number },
  ) =>
    Object.entries<number | undefined>(shares).map(
      ([code, share = 0]): EventCount => ({
        event,
        code,
        now: Math.round(now * share),
        before: Math.round(before * share),
      }),
    );
  const [allowed, people] = [Math.round(now * 0.6), Math.round(now * 0.5)];
  return {
    state: 'read',
    since: addDays(until, -counted),
    visits,
    events: [
      ...counts('site_section_seen', {
        top: 1,
        features: 0.77,
        editor: 0.65,
        pricing: 0.47,
        questions: 0.34,
        end: 0.22,
      }),
      ...counts('site_demo_opened', { designer: 0.19, editor: 0.12, order_files: 0.05 }),
      ...counts('site_designer_reached', { quantities: 0.12, review: 0.08, cart: 0.06 }),
      ...counts('site_editor_reached', { changed: 0.08, saved: 0.05, previewed: 0.045, published: 0.03 }),
      ...counts('site_button_pressed', { request_access: 0.025, ask_standard: 0.01, ask_pro: 0.004, email: 0.01 }),
      ...counts('site_question_opened', { access: 0.05, prices: 0.035, theme: 0.03, files: 0.02, production: 0.01 }),
      ...counts('site_consent_chosen', { statistics: 0.6, none: 0.24 }),
    ],
    allowed: {
      state: 'read',
      ...links,
      full: { stays: false, visitors: false },
      stays: Array.from({ length: allowed }, (_, at): Stay => {
        // Some never open Home.
        const reached = [1, 4, 6, 2, 6, 1, 3, 5, 0, 4, 6, 3, 2][at % 13] ?? 1;
        const seconds = [22, 9, 14, 17, 11, 4].slice(0, reached).map((usual) => usual + ((at * 7) % 11));
        return {
          last: SITE_SECTIONS[reached - 1] ?? null,
          parts: Object.fromEntries(seconds.map((value, part) => [SITE_SECTIONS[part], value])),
          seconds: sum(seconds) + (reached && at % 4 ? 0 : 95),
        };
      }),
      visitors: Array.from({ length: people }, (_, at): Visitor => {
        const [country, city] = PLACES[(at * 5) % PLACES.length] ?? [null, null];
        return {
          url: person(`sample-${at}`),
          country,
          city,
          device: at % 8 === 7 ? null : at % 3 === 1 ? 'phone' : 'computer',
          source: at % 9 === 4 ? null : (SOURCES[(at * 4) % SOURCES.length] ?? null),
          visits: at % 6 === 2 ? 2 + (at % 4) : 1,
          lastAt: new Date(Date.parse(until) - HOUR * (2 + (at / people) * (24 * days - 12))).toISOString(),
          step: at % 29 === 2 ? 'clicked' : at % 3 === 2 ? 'prices' : at % 5 === 0 ? 'demo' : 'visited',
        };
      }),
    },
  };
}
