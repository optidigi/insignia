import { randomUUID } from 'node:crypto';
import {
  BrowserErrorReportSchema,
  listedName,
  SITE_PHONE,
  SiteChoiceSchema,
  SiteEventSchema,
  SiteReportSchema,
} from '@insignia/contracts';
import type { SiteVisitorsRepository } from '@insignia/database';
import { browserErrorReport, type UsageTracking } from '@insignia/observability';
import { connectingAddress, createVisitorKey } from '../buyer/visitor-address.ts';
import { recordSystemFailure, type SystemFailureRecorder } from '../observability.ts';
import { readRequestJsonObject } from '../request-body.ts';
import { createRequestLimit, createVisitorLimit } from '../request-limit.ts';

const MAX_BYTES = 512;
const DAY_MS = 24 * 60 * 60_000;
const PER_VISITOR = { minute: 60, day: 1_000 };
/** They share a queue of 1,000 with the events and errors of stores, which is sent every 10 seconds. */
const PER_MINUTE = 300;
/** A month at this limit is 600,000, and PostHog gives a million for free. */
const PER_DAY = 20_000;
/** Each yes makes a row that stays for two years. */
const YES_PER_VISITOR_A_DAY = 50;
const YES_PER_DAY = 2_000;
const SIX_MONTHS = 180 * 24 * 60 * 60;
const BOT = /bot|crawl|spider|slurp|preview|headless|lighthouse/i;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const cookieOf = (request: Request, name: string) =>
  request.headers
    .get('cookie')
    ?.split(/;\s*/)
    .find((entry) => entry.startsWith(`${name}=`))
    ?.slice(name.length + 1);
/** The page reads both, so they aren't HttpOnly. Ours, because Safari keeps a script's cookies for only 7 days. */
const cookie = (name: string, value: string, maxAge = SIX_MONTHS) =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; SameSite=Lax`;
const answer = (status: number, cookies: string[] = []) => {
  const response = new Response(null, { status, headers: { 'Cache-Control': 'private, no-store' } });
  for (const entry of cookies) response.headers.append('Set-Cookie', entry);
  return response;
};

/** What the pages of insigniacustomizer.com send (docs/architecture/usage-statistics.md). */
export function createSiteStatistics(input: {
  usage: Pick<UsageTracking, 'enabled' | 'trackSite' | 'refused' | 'reportError'>;
  visitors: () => Promise<Pick<SiteVisitorsRepository, 'agree' | 'holds' | 'withdraw'>>;
  recordSystemFailure?: SystemFailureRecorder;
  now?: () => number;
}) {
  const { usage } = input;
  const now = input.now ?? Date.now;
  const visitorKey = createVisitorKey(randomUUID(), connectingAddress);
  const visitorMinute = createVisitorLimit(PER_VISITOR.minute, visitorKey, now);
  const visitorDay = createVisitorLimit(PER_VISITOR.day, visitorKey, now, DAY_MS);
  const siteMinute = createRequestLimit(PER_MINUTE, now);
  const siteDay = createRequestLimit(PER_DAY, now, DAY_MS);
  const visitorYes = createVisitorLimit(YES_PER_VISITOR_A_DAY, visitorKey, now, DAY_MS);
  const siteYes = createRequestLimit(YES_PER_DAY, now, DAY_MS);

  async function count(request: Request): Promise<void> {
    const agent = request.headers.get('user-agent') ?? '';
    if (!usage.enabled || request.method !== 'POST' || BOT.test(agent)) return;
    const sent = await readRequestJsonObject(request, MAX_BYTES);
    const body = SiteReportSchema.safeParse(sent);
    const crash = BrowserErrorReportSchema.safeParse(sent);
    // Anyone can send this, so the log gets one of our own names at most, and each only once an hour.
    const refused = body.success ? undefined : listedName(SiteEventSchema, sent?.event);
    if (refused) usage.refused(refused);
    if (
      !(body.success || crash.success) ||
      !visitorMinute(request) ||
      !visitorDay(request) ||
      !siteMinute('') ||
      !siteDay('')
    )
      return;
    if (crash.success) usage.reportError(browserErrorReport('site', crash.data.error, {}));
    if (!body.success) return;
    const { event, ...context } = body.data;
    const country = request.headers.get('cf-ipcountry') ?? '';
    usage.trackSite(event, {
      ...context,
      device: SITE_PHONE.test(agent) ? 'phone' : 'computer',
      // XX is unknown to Cloudflare.
      country: /^[A-Z]{2}$/.test(country) && country !== 'XX' ? country : null,
    });
  }
  return {
    async events(request: Request): Promise<Response> {
      await count(request).catch(() => {});
      return answer(204);
    },
    /** Keeps the answer in a cookie. A yes gives the visitor a number, and another answer ends the one they had. */
    async choice(request: Request): Promise<Response> {
      if (request.method !== 'POST') return answer(405);
      const body = SiteChoiceSchema.safeParse(await readRequestJsonObject(request, MAX_BYTES));
      if (!body.success) return answer(400);
      const { statistics, counting, ...consent } = body.data;
      const known = cookieOf(request, 'insignia_visitor') ?? '';
      const before = UUID.test(known) ? known : null;
      const code = [statistics, consent.marketing, counting].map(Number).join('');
      const kept = cookie('insignia_choice', `${consent.version}.${code}`);
      if (!before && !statistics) return answer(204, [kept]);
      try {
        const visitors = await input.visitors();
        if (before) {
          if (statistics && (await visitors.holds(before, consent))) return answer(204, [kept]);
          await visitors.withdraw(before);
        }
        const ended = cookie('insignia_visitor', '', 0);
        if (!statistics) return answer(204, [ended, kept]);
        if (!visitorYes(request) || !siteYes('')) return answer(429, before ? [ended] : []);
        return answer(204, [cookie('insignia_visitor', await visitors.agree(consent)), kept]);
      } catch (error) {
        recordSystemFailure(input.recordSystemFailure, 'site-choice', error);
        return answer(503);
      }
    },
  };
}
