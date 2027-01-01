import { SITE_PHONE, SITE_SECTIONS, type SiteEventName, type SiteProperties } from '@insignia/contracts';
import { siteSource } from '@insignia/contracts/site-source';
import type { Span } from '../data/numbers.ts';
import {
  type AllowedUse,
  type EventCount,
  NO_REQUEST,
  type Source,
  type Stay,
  type VisitGroup,
  type Visitor,
  type WebsiteUse,
} from '../data/website.ts';
import { addDays } from '../lib/days.ts';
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

/** Anyone can send events to the project of the website's visitors, so nothing there is taken as it comes: at most this
 * many rows, short texts, and only visitors with a number like ours. */
const MOST = 5000;
const ALLOWED = `match(distinct_id, '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')`;
const short = (property: string) => `substring(toString(properties.${property}), 1, 80)`;
/** PostHog deletes visitors 12 months after their yes. */
const KEPT_DAYS = 365;
const SECONDS = [...SITE_SECTIONS, 'designer_demo', 'order_files_demo', 'editor_demo', 'page'];
/** A visit reports what is new each time its tab is hidden, at most 5 minutes per part. A tab that was left open gets a
 * new session from PostHog without a page opened, so the time belongs to the visitor's last page opened before it. */
const staysQuestion = ({ from, until }: Span) => `
  SELECT argMaxIf(ended, at, notEmpty(ended)),
    ${SECONDS.map((name) => `sumIf(s_${name}, s_${name} >= 0 AND s_${name} <= 300)`).join(', ')}
  FROM (
    SELECT name, at, ended, ${SECONDS.map((name) => `s_${name}`).join(', ')},
      argMaxIf(session, at, name = '$pageview') OVER (PARTITION BY visitor ORDER BY at ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS visit
    FROM (
      SELECT uuid, any(event) AS name, any(distinct_id) AS visitor, any(toString(properties.$session_id)) AS session,
        any(timestamp) AS at, any(${short('last_section')}) AS ended,
        ${SECONDS.map((name) => `any(toInt(properties.seconds_${name})) AS s_${name}`).join(', ')}
      FROM events
      WHERE event IN ('$pageview', 'web_sections_read') AND ${ALLOWED} AND notEmpty(toString(properties.$session_id))
        AND ${during(from, until)}
      GROUP BY uuid
    )
  )
  WHERE name = 'web_sections_read' AND notEmpty(visit)
  GROUP BY visit
  LIMIT ${MOST}`;
const latest = (property: string) =>
  `argMaxIf(${short(property)}, timestamp, notEmpty(toString(properties.${property})))`;
const AGENT = 'toString(properties.$raw_user_agent)';
/** Which campaign or website brought them. PostHog has neither without Marketing. */
const FROM = `if(notEmpty(toString(properties.utm_source)), ${short('utm_source')}, ${short('$referring_domain')})`;
/** What PostHog says of a visit without a campaign that started at an address typed, or on a page of ours. */
const NOWHERE = ['$direct', 'insigniacustomizer.com'];
const visitorsQuestion = ({ from, until }: Span) => `
  SELECT distinct_id, ${latest('$geoip_country_code')}, ${latest('$geoip_city_name')},
    argMaxIf(if(match(${AGENT}, '${SITE_PHONE.source}'), 'phone', 'computer'), timestamp, notEmpty(${AGENT})),
    argMinIf(ifNull(${FROM}, ''), timestamp, event = '$pageview'),
    uniqIf(properties.$session_id, event = '$pageview'), toUnixTimestamp(max(timestamp)) AS newest,
    countIf(event = 'web_button_pressed' AND toString(properties.button) NOT IN (${NO_REQUEST.map((button) => `'${button}'`).join(', ')}) AND timestamp >= ${moment(from)}),
    countIf(event = 'web_section_seen' AND toString(properties.section) = 'pricing' AND timestamp >= ${moment(from)}),
    countIf(event = 'web_demo_opened' AND timestamp >= ${moment(from)})
  FROM events
  WHERE (event = '$pageview' OR startsWith(event, 'web_')) AND ${ALLOWED} AND ${during(addDays(until, -KEPT_DAYS), until)}
  GROUP BY distinct_id
  HAVING max(timestamp) >= ${moment(from)} AND countIf(event = '$pageview') > 0
  ORDER BY newest DESC
  LIMIT ${MOST}`;

type Text = string | null;
type VisitRow = [
  first: string,
  source: Source,
  country: Text,
  VisitGroup['device'],
  VisitGroup['language'],
  now: number,
  before: number,
];
type EventRow = [SiteEventName, code: string, now: number, before: number];
type StayRow = [last: Text, ...seconds: (number | null)[]];
type VisitorRow = [
  id: string,
  country: Text,
  city: Text,
  device: Text,
  from: Text,
  visits: number,
  last: number,
  clicked: number,
  prices: number,
  demos: number,
];
const isNumber = (value: unknown): boolean => typeof value === 'number';
/** `texts`: how many columns come before the numbers. */
const fits =
  (texts: number, length: number, isValue = isNumber) =>
  (row: readonly unknown[]): boolean =>
    row.length === length && row.slice(texts).every(isValue);

/** A text that isn't one of ours is unknown. */
const oneOf = <Value extends string>(values: readonly Value[], text: Text) =>
  values.find((value) => value === text) ?? null;
/** A made-up city can turn the text around it, or be empty to the eye. */
const plain = (text: Text) => text?.replace(/\p{C}/gu, '').trim() || null;

/** What visitors did on our own website: from everyone, and from those who allowed statistics. */
export function createWebsiteReader(posthog: PostHog, site: PostHog, now = Date.now) {
  async function rows<Row extends readonly unknown[]>(
    from: NonNullable<PostHog>,
    name: string,
    query: string,
    isRow: (row: Row) => boolean,
  ) {
    return checkRows(await from.query<Row>(`website_${name}`, query), isRow);
  }
  async function readAllowed(span: Span): Promise<AllowedUse> {
    if (!site) return { state: 'off' };
    const { person, ...links } = websiteUrls(site.project);
    try {
      const [stays, visitors] = await Promise.all([
        rows<StayRow>(site, 'stays', staysQuestion(span), fits(1, 1 + SECONDS.length, isCount)),
        rows<VisitorRow>(site, 'visitors', visitorsQuestion(span), fits(5, 10)),
      ]);
      return {
        state: 'read',
        ...links,
        full: { stays: stays.length >= MOST, visitors: visitors.length >= MOST },
        stays: stays.map(
          ([last, ...seconds]): Stay => ({
            last: oneOf(SITE_SECTIONS, last),
            parts: Object.fromEntries(SITE_SECTIONS.map((part, at) => [part, seconds[at] ?? 0])),
            seconds: seconds.reduce<number>((total, value) => total + (value ?? 0), 0),
          }),
        ),
        visitors: visitors.map(
          ([id, country, city, device, from, visits, last, clicked, prices, demos]): Visitor => ({
            url: person(id),
            country: country || null,
            city: plain(city),
            device: oneOf(['phone', 'computer'], device),
            source: from && !NOWHERE.includes(from) ? siteSource(from) : null,
            visits,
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
        rows<VisitRow>(posthog, 'visits', visitsQuestion(span), fits(5, 7)),
        rows<EventRow>(posthog, 'events', eventsQuestion(span), fits(2, 4)),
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
          now,
          before,
        })),
        events: events.map(
          ([event, code, now, before]): EventCount => ({
            event,
            code,
            now,
            before,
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
