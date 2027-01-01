import { randomUUID } from 'node:crypto';
import { SiteChoiceSchema, SiteReportSchema } from '@insignia/contracts';
import type { SiteVisitorsRepository } from '@insignia/database';
import type { UsageTracking } from '@insignia/observability';
import { connectingAddress, createVisitorKey } from '../buyer/visitor-address.ts';
import { readRequestJsonObject } from '../request-body.ts';
import { createRequestLimit, createVisitorLimit } from '../request-limit.ts';

const MAX_BYTES = 512;
const DAY_MS = 24 * 60 * 60_000;
/** Of the events. A day at the limit is 600,000 a month, and PostHog gives a million for free. */
const PER_VISITOR = 60;
const PER_DAY = 20_000;
const CHOICES_PER_VISITOR = 10;
/** Each yes makes a row that stays for two years. */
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
const answer = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'private, no-store' } });

/** What the pages of insigniacustomizer.com send (specification §13.3). */
export function createSiteStatistics(input: {
  usage: Pick<UsageTracking, 'enabled' | 'trackSite'>;
  visitors: () => Promise<Pick<SiteVisitorsRepository, 'agree' | 'holds' | 'withdraw'>>;
  now?: () => number;
}) {
  const { usage } = input;
  const now = input.now ?? Date.now;
  const visitorKey = createVisitorKey(randomUUID(), connectingAddress);
  const eventAdmitted = createVisitorLimit(PER_VISITOR, visitorKey, now);
  const choiceAdmitted = createVisitorLimit(CHOICES_PER_VISITOR, visitorKey, now);
  const dayAdmitted = createRequestLimit(PER_DAY, now, DAY_MS);
  const yesAdmitted = createRequestLimit(YES_PER_DAY, now, DAY_MS);

  async function count(request: Request): Promise<void> {
    const agent = request.headers.get('user-agent') ?? '';
    if (!usage.enabled || request.method !== 'POST' || BOT.test(agent) || !eventAdmitted(request)) return;
    const body = SiteReportSchema.safeParse(await readRequestJsonObject(request, MAX_BYTES));
    if (!body.success || !dayAdmitted('')) return;
    const { event, ...context } = body.data;
    const country = request.headers.get('cf-ipcountry') ?? '';
    usage.trackSite(event, {
      ...context,
      device: /Mobi|Android/.test(agent) ? 'phone' : 'computer',
      // XX is unknown to Cloudflare.
      country: /^[A-Z]{2}$/.test(country) && country !== 'XX' ? country : null,
    });
  }
  return {
    /** The answer is always the same and empty. */
    async events(request: Request): Promise<Response> {
      await count(request).catch(() => {});
      return answer(204);
    },
    /** Keeps the answer in a cookie. A yes gives the visitor a number, and another answer ends the one they had. */
    async choice(request: Request): Promise<Response> {
      if (request.method !== 'POST') return answer(405);
      if (!choiceAdmitted(request)) return answer(429);
      const body = SiteChoiceSchema.safeParse(await readRequestJsonObject(request, MAX_BYTES));
      if (!body.success) return answer(400);
      const { version, language, statistics, recordings, counting } = body.data;
      const known = cookieOf(request, 'insignia_visitor') ?? '';
      const before = UUID.test(known) ? known : null;
      const response = answer(204);
      const keep = (...given: Parameters<typeof cookie>) => response.headers.append('Set-Cookie', cookie(...given));
      try {
        if (before || statistics) {
          const visitors = await input.visitors();
          if (!before || !statistics || !(await visitors.holds(before, { version, recordings }))) {
            if (statistics && !yesAdmitted('')) return answer(429);
            if (before) await visitors.withdraw(before);
            if (statistics) keep('insignia_visitor', await visitors.agree({ version, language, recordings }));
            else keep('insignia_visitor', '', 0);
          } else keep('insignia_visitor', before);
        }
        keep('insignia_choice', `${version}.${[statistics, recordings, counting].map(Number).join('')}`);
        return response;
      } catch {
        return answer(503);
      }
    },
  };
}
