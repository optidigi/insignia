import type { SiteReport } from './site-events.js';

const names: [Exclude<SiteReport['source'], 'own' | 'unknown'>, string][] = [
  ['ai', 'chatgpt|openai|perplexity|claude|gemini|copilot'],
  ['search', 'google|bing|duckduckgo|yahoo|ecosia|startpage|qwant|brave|baidu|yandex'],
  ['social', 'facebook|instagram|threads|linkedin|lnkd|reddit|youtube|tiktok|pinterest|twitter|x\\.com|t\\.co'],
  ['shopify', 'shopify'],
];
/**
 * The kind of campaign or website that someone came from, by its `utm_source` or host name. Its own entry
 * (`@insignia/contracts/site-source`), so that the website's first script doesn't get zod.
 */
export const siteSource = (from: string) =>
  names.find(([, some]) => new RegExp(`(^|\\.)(${some})(\\.|$)`, 'i').test(from))?.[0] ?? 'other';
