import type { SITE_QUESTION_VERSION, SiteChoice, SiteEventName, SiteProperties, SiteReport } from '@insignia/contracts';

/** PostHog's public key. Without it the site asks nothing, stores nothing and sends nothing. */
export const key: string = import.meta.env.PUBLIC_STATISTICS_KEY ?? '';
/** Only on our own address: previews and tests stay silent. */
export const active =
  !import.meta.env.SSR &&
  key !== '' &&
  new URL(document.querySelector<HTMLLinkElement>('link[rel=canonical]')!.href).origin === location.origin &&
  !navigator.webdriver;

export const version: typeof SITE_QUESTION_VERSION = 1;
export type Answer = Pick<SiteChoice, 'statistics' | 'marketing' | 'counting'>;
/** Global Privacy Control: the browser already says no to cookies. */
export const refused = () => (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
export const visitorNumber = () => document.cookie.match(/(?:^|; )insignia_visitor=([\w-]+)/)?.[1];
const kept = () => document.cookie.match(`(?:^|; )insignia_choice=${version}\\.([01]{3})(-?)`);
export const answered = () => kept() !== null;
/** The page marks its own cookie with a dash. The one that our server sends back has none. */
export const untold = () => kept()?.[2] === '-';
export function keep(next: Answer) {
  const code = [next.statistics, next.marketing, next.counting].map(Number).join('');
  document.cookie = `insignia_choice=${version}.${code}-; Path=/; Max-Age=${180 * 24 * 60 * 60}; Secure; SameSite=Lax`;
}
/** What the visitor chose. After a yes whose number has expired, the question comes again. */
export function choice(): Answer & { made: boolean } {
  const cookie = kept();
  const [statistics, marketing, counting] = Array.from(cookie?.[1] ?? '001', (digit) => digit === '1');
  const expired = statistics && !untold() && !visitorNumber();
  if (refused() || expired) return { made: refused(), statistics: false, marketing: false, counting };
  return { made: cookie !== null, statistics, marketing, counting };
}
/** Whether the yes that gave this number still stands, also after an answer in another tab. */
export function stands(number: string, marketing: boolean) {
  const now = choice();
  return now.statistics && now.marketing === marketing && visitorNumber() === number;
}

const pages: Record<string, SiteReport['page'] | undefined> = {
  '/': 'home',
  '/support': 'support',
  '/privacy': 'privacy',
  '/terms': 'terms',
  '/voorwaarden': 'terms',
};
const sources: [SiteReport['source'], string][] = [
  ['ai', 'chatgpt|openai|perplexity|claude|gemini|copilot'],
  ['search', 'google|bing|duckduckgo|yahoo|ecosia|startpage|qwant|brave|baidu|yandex'],
  ['social', 'facebook|instagram|threads|linkedin|lnkd|reddit|youtube|tiktok|pinterest|twitter|x\\.com|t\\.co'],
  ['shopify', 'shopify'],
];
function findSource(): SiteReport['source'] {
  const { referrer } = document;
  const from = referrer && new URL(referrer);
  const [opened] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
  if ((from && from.origin === location.origin) || opened?.type !== 'navigate') return 'own';
  const name = new URLSearchParams(location.search).get('utm_source') || (from && from.hostname);
  if (!name) return 'unknown';
  return sources.find(([, names]) => new RegExp(`(^|\\.)(${names})(\\.|$)`, 'i').test(name))?.[0] ?? 'other';
}
const page = active ? pages[location.pathname.replace(/^\/nl(?=\/|$)/, '') || '/'] : undefined;
const source = active ? findSource() : 'unknown';

export const context = () => ({ page, language: document.documentElement.lang, source });

export type Report = <Name extends SiteEventName>(name: Name, properties: SiteProperties<Name>) => void;
let followed: Report | undefined;
/** What happened after a yes while PostHog was still loading, such as a demo that opens on arrival. */
const early = new Map<string, Parameters<Report>>();
/** The statistics after a yes get the same events. */
export function follow(next: Report | undefined) {
  followed = next;
  for (const event of early.values()) next?.(...event);
  early.clear();
}
const sent = new Set<string>();
/** Counts something without cookies, once until the page is reloaded (specification §13.3). */
export const report: Report = (name, properties) => {
  if (!page) return;
  const { made, statistics, counting } = choice();
  const event = { name, properties };
  const code = JSON.stringify(event);
  if (followed) followed(name, properties);
  else if (statistics) early.set(code, [name, properties]);
  if (!counting || sent.has(code)) return;
  sent.add(code);
  void fetch('/api/site/events', {
    method: 'POST',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, ...context(), consent: statistics ? 'yes' : made ? 'no' : 'open' }),
  }).catch(() => {});
};
