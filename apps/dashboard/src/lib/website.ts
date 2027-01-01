import type { SITE_QUESTIONS, SiteEventContext, SiteProperties } from '@insignia/contracts';
import type { Period } from '../data/numbers.ts';
import { cameBack, type NO_REQUEST, type Part, type Source, type Visitor, type Website } from '../data/website.ts';
import { fullDay, longDay, utcDay } from './days.ts';

/** What the main button of our website says. */
export const GOAL = 'Request access';
/** What the cookie question on our website calls it. */
export const ONLY = 'only with Statistics on';
export const partNames: Record<Part, string> = {
  top: 'Top',
  features: 'Features',
  editor: 'Editor demo',
  pricing: 'Prices',
  questions: 'Questions',
  end: 'End of the page',
};
export const sourceNames: Record<Source, string> = {
  search: 'Search engines',
  ai: 'AI assistants',
  social: 'Social media',
  shopify: 'Shopify',
  other: 'Other websites',
  unknown: 'Unknown',
};
/** Of one visitor. */
export const oneSourceNames: Record<Source, string> = {
  ...sourceNames,
  search: 'Search engine',
  ai: 'AI assistant',
  other: 'Other website',
};
export const buttonNames: Record<
  Exclude<SiteProperties<'site_button_pressed'>['button'], (typeof NO_REQUEST)[number]>,
  string
> = {
  request_access: GOAL,
  ask_free: 'Ask about Free',
  ask_standard: 'Ask about Standard',
  ask_pro: 'Ask about Pro',
};
export const questionNames: Record<(typeof SITE_QUESTIONS)[number], string> = {
  access: 'How to get it',
  own_products: 'Own products',
  setup: 'Setup',
  theme: 'Theme',
  speed: 'Speed',
  files: 'Files',
  production: 'Production',
  prices: 'Prices',
  artwork_later: 'Artwork later',
  billing: 'Billing',
};
export const deviceNames: Record<SiteEventContext['device'], string> = { phone: 'Phone', computer: 'Computer' };
export const languageNames: Record<SiteEventContext['language'], string> = { en: 'English', nl: 'Dutch' };
const regions = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' });
/** `of` throws at what isn't shaped like a code. */
export const countryName = (code: string | null) => (code && /^[A-Z]{2}$/.test(code) && regions.of(code)) || 'Unknown';
/** A code that is newer than this page shows as itself. */
export const nameOf = (names: Record<string, string>, code: string) =>
  Object.hasOwn(names, code) ? (names[code] ?? code) : code;
export const stepNames: Record<Visitor['step'], string> = {
  clicked: 'Clicked a request button',
  prices: 'Saw prices',
  demo: 'Tried a demo',
  visited: 'Only looked',
};
/** "5,000+" when there are more than we read. */
export const amountText = (value: number, full: boolean) => `${value.toLocaleString('en-GB')}${full ? '+' : ''}`;
/** "1 min 27 s" */
export function timeText(seconds: number | null): string {
  if (seconds === null) return '–';
  const [minutes, rest] = [Math.floor(seconds / 60), seconds % 60];
  return [minutes && `${minutes} min`, (rest || !minutes) && `${rest} s`].filter(Boolean).join(' ');
}
/** While there is no whole day to count. */
export const earlyText = (since: string, now: Date) =>
  since > utcDay(now) ? `Counting starts on ${longDay(since)}.` : 'Counting started today. First numbers tomorrow.';
export const sinceText = (found: Website) =>
  found.state === 'read' && found.since ? `Counted since ${fullDay(found.since)}.` : undefined;

export const whoNames = { all: 'All', back: 'Came back', clicked: 'Clicked' } as const;
export type Who = keyof typeof whoNames;
export const WHO = Object.keys(whoNames) as Who[];
export const chooseVisitors = (visitors: readonly Visitor[], who: Who) =>
  visitors.filter((one) => (who === 'back' ? cameBack(one) : who === 'all' || one.step === 'clicked'));

export function websiteHref(part: 'overview' | 'visitors', period: Period, more: { show?: Who; whole?: boolean } = {}) {
  const query = new URLSearchParams();
  if (period !== 30) query.set('days', String(period));
  if (more.show && more.show !== 'all') query.set('show', more.show);
  if (more.whole) query.set('list', 'all');
  return `/website${part === 'visitors' ? '/visitors' : ''}${query.size ? `?${query}` : ''}`;
}
