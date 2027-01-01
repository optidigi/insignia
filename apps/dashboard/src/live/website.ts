import { SITE_SECTIONS, type SiteEventName, type SiteProperties } from '@insignia/contracts';
import type { Span } from '../data/numbers.ts';
import type { AllowedUse, EventCount, Part, Source, Stay, VisitGroup, Visitor, WebsiteUse } from '../data/website.ts';
import { checkRows, isCount, keepAnswers, logUnavailable, type PostHog, websiteUrls } from './posthog.ts';

/** The events that the page counts, each with the property that tells them apart. */
const CODES = {
  site_section_seen: 'section',
  site_demo_opened: 'demo',
  site_designer_reached: 'step',
  site_editor_reached: 'step',
  site_button_pressed: 'button',
  site_question_opened: 'question',
  site_consent_chosen: 'choice',
} satisfies { [Name in SiteEventName]?: keyof SiteProperties<Name> };
const named = Object.entries(CODES);
const moment = (day: string) => `toDateTime('${day} 00:00:00', 'UTC')`;
const during = (from: string, until: string) => `timestamp >= ${moment(from)} AND timestamp < ${moment(until)}`;
const OURS = `toString(properties.environment) = 'production'`;
/** In the period, and in the one before. The same event can arrive twice, always with the same `uuid`. */
const both = ({ before, from, until }: Span) =>
  `uniqIf(uuid, ${during(from, until)}), uniqIf(uuid, ${during(before, from)})`;

/** Going on to another page of ours is the same visit. Of all time, for the day that counting started. */
const visitsQuestion = (span: Span) => `
  SELECT toString(toDate(toTimeZone(min(timestamp), 'UTC'))),
    toString(properties.source) AS source, toString(properties.country) AS country,
    toString(properties.device) AS device, toString(properties.language) AS language, ${both(span)}
  FROM events
  WHERE event = 'site_page_opened' AND toString(properties.source) != 'own' AND ${OURS}
  GROUP BY source, country, device, language
  LIMIT 50000`;
const eventsQuestion = (span: Span) => `
  SELECT event, multiIf(${named.map(([name, code]) => `event = '${name}', toString(properties.${code})`).join(', ')}, '') AS code,
    ${both(span)}
  FROM events
  WHERE event IN (${named.map(([name]) => `'${name}'`).join(', ')}) AND ${OURS} AND ${during(span.before, span.until)}
    AND (event != 'site_consent_chosen' OR toString(properties.place) = 'banner')
  GROUP BY event, code
  LIMIT 50000`;

const SECONDS = [...SITE_SECTIONS, 'designer_demo', 'order_files_demo', 'editor_demo', 'page'];
/** A visit reports what is new each time its tab is hidden. */
const staysQuestion = ({ from, until }: Span) => `
  SELECT argMaxIf(toString(properties.last_section), timestamp, toString(properties.last_section) != '') AS last,
    ${SECONDS.map((name) => `sum(toInt(properties.seconds_${name}))`).join(', ')}
  FROM events
  WHERE event = 'web_sections_read' AND ${during(from, until)}
  GROUP BY properties.$session_id
  LIMIT 50000`;
const latest = (property: string) =>
  `argMaxIf(toString(properties.${property}), timestamp, toString(properties.${property}) != '')`;
const visitorsQuestion = ({ from, until }: Span) => `
  SELECT distinct_id, ${latest('$geoip_country_code')}, ${latest('$geoip_city_name')}, ${latest('$device_type')},
    argMinIf(toString(properties.source), timestamp, toString(properties.source) NOT IN ('', 'own')),
    uniq(properties.$session_id), toUnixTimestamp(max(timestamp)) AS last,
    countIf(event = 'web_button_pressed' AND toString(properties.button) != 'email' AND timestamp >= ${moment(from)}),
    countIf(event = 'web_section_seen' AND toString(properties.section) = 'pricing' AND timestamp >= ${moment(from)}),
    countIf(event = 'web_demo_opened' AND timestamp >= ${moment(from)})
  FROM events
  WHERE timestamp < ${moment(until)}
  GROUP BY distinct_id
  HAVING max(timestamp) >= ${moment(from)}
  ORDER BY last DESC
  LIMIT 50000`;

type Text = string | null;
type Amount = number | null;
type VisitRow = [
  first: string,
  source: Source,
  country: Text,
  VisitGroup['device'],
  VisitGroup['language'],
  now: Amount,
  before: Amount,
];
type EventRow = [SiteEventName, code: string, now: Amount, before: Amount];
type StayRow = [last: Part | '' | null, ...seconds: Amount[]];
type VisitorRow = [
  id: string,
  country: Text,
  city: Text,
  device: Text,
  source: Source | '' | null,
  visits: Amount,
  last: number,
  clicked: Amount,
  prices: Amount,
  demos: Amount,
];
/** `texts`: how many columns come before the numbers. */
const fits =
  (texts: number, length: number) =>
  (row: readonly unknown[]): boolean =>
    row.length === length && row.slice(texts).every(isCount);

/** What visitors did on our own website: from everyone, and from those who allowed cookies. */
export function createWebsiteReader(posthog: PostHog, site: PostHog, now = Date.now) {
  async function rows<Row extends readonly unknown[]>(
    from: NonNullable<PostHog>,
    query: string,
    isRow: (row: Row) => boolean,
  ) {
    const { results } = (await from.ask('query/', { query: { kind: 'HogQLQuery', query } })) as { results: Row[] };
    return checkRows(results, isRow);
  }
  async function readAllowed(span: Span): Promise<AllowedUse> {
    if (!site) return { state: 'off' };
    const { person, ...links } = websiteUrls(site.project);
    try {
      const [stays, visitors] = await Promise.all([
        rows<StayRow>(site, staysQuestion(span), fits(1, 1 + SECONDS.length)),
        rows<VisitorRow>(site, visitorsQuestion(span), fits(5, 10)),
      ]);
      return {
        state: 'read',
        ...links,
        stays: stays.map(
          ([last, ...seconds]): Stay => ({
            last: last || null,
            parts: Object.fromEntries(SITE_SECTIONS.map((part, at) => [part, seconds[at] ?? 0])),
            seconds: seconds.reduce<number>((total, value) => total + (value ?? 0), 0),
          }),
        ),
        visitors: visitors.map(
          ([id, country, city, device, source, visits, last, clicked, prices, demos]): Visitor => ({
            url: person(id),
            country: country || null,
            city: city || null,
            device: device || null,
            source: source || null,
            visits: visits ?? 0,
            lastAt: new Date(last * 1000).toISOString(),
            step: clicked ? 'clicked' : prices ? 'prices' : demos ? 'demo' : 'visited',
          }),
        ),
      };
    } catch (error) {
      logUnavailable('dashboard_website_visitors_unavailable', error);
      return { state: 'failed' };
    }
  }
  async function read(span: Span): Promise<WebsiteUse> {
    if (!posthog) return { state: 'off' };
    try {
      const [visits, events, allowed] = await Promise.all([
        rows<VisitRow>(posthog, visitsQuestion(span), fits(5, 7)),
        rows<EventRow>(posthog, eventsQuestion(span), fits(2, 4)),
        readAllowed(span),
      ]);
      return {
        state: 'read',
        since: visits.map(([first]) => first).sort()[0] ?? null,
        visits: visits.map(([, source, country, device, language, now, before]) => ({
          source,
          country: country || null,
          device,
          language,
          now: now ?? 0,
          before: before ?? 0,
        })),
        events: events.map(
          ([event, code, now, before]): EventCount => ({
            event,
            code,
            now: now ?? 0,
            before: before ?? 0,
          }),
        ),
        allowed,
      };
    } catch (error) {
      logUnavailable('dashboard_website_unavailable', error);
      return { state: 'failed' };
    }
  }
  return keepAnswers(read, now);
}
