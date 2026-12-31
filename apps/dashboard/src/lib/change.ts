import { type Audience, FEATURES, type OtherChange } from '../data/types.ts';
import { storeHref } from './stores.ts';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
export const MAX_REASON = 200;
/** The most products that a plan may be limited to (MAX_INCLUDED_PRODUCTS in @insignia/contracts). */
export const MAX_PRODUCTS = 1000;

/** What a form can't have twice stands there once, as it does in an address. */
export async function readForm({ url, request }: { url: URL; request: Request }): Promise<URLSearchParams> {
  const input = new URLSearchParams(url.searchParams);
  if (request.method !== 'POST') return input;
  const form = await request.formData();
  for (const name of new Set(form.keys())) {
    input.delete(name);
    for (const value of form.getAll(name)) if (typeof value === 'string') input.append(name, value);
  }
  return input;
}

const oneOf = <Value extends string>(value: string | null, allowed: readonly Value[]): Value | null =>
  allowed.find((known) => known === value) ?? null;

/** Who can get a feature. A share comes with its percentage. */
export const AUDIENCES = ['plan', 'test_stores', 'share', 'everyone'] as const;
export function readAudience(input: URLSearchParams): Audience | null {
  const chosen = oneOf(input.get('to'), AUDIENCES);
  if (chosen !== 'share') return chosen;
  const share = input.get('share') ?? '';
  return /^[1-9][0-9]?$/.test(share) ? Number(share) : null;
}

/** The change that an address or a form of `/change` names, or null. The end date is asked on the form itself: see `readEndDate`. */
export function readChange(input: URLSearchParams): OtherChange | null {
  const storeId = input.get('store');
  const problemId = input.get('problem');
  const feature = oneOf(input.get('feature'), FEATURES);
  const to = input.get('to');
  switch (input.get('action')) {
    case 'feature': {
      const value = oneOf(to, ['off', 'default']);
      return storeId && feature && value ? { action: 'feature', storeId, feature, to: value, until: null } : null;
    }
    case 'products': {
      if (!storeId) return null;
      const word = oneOf(to, ['unlimited', 'default']);
      if (word) return { action: 'products', storeId, to: word, until: null };
      const places = to && /^[1-9][0-9]{0,3}$/.test(to) ? Number(to) : 0;
      return places >= 1 && places <= MAX_PRODUCTS ? { action: 'products', storeId, to: places, until: null } : null;
    }
    case 'test-store': {
      const value = oneOf(to, ['on', 'off']);
      return storeId && value ? { action: 'test-store', storeId, to: value } : null;
    }
    case 'statistics':
      return storeId ? { action: 'statistics', storeId, to: 'off', erase: input.get('erase') === 'yes' } : null;
    case 'retry':
    case 'handled':
      return problemId ? { action: input.get('action') as 'retry' | 'handled', problemId } : null;
    case 'asked': {
      const value = oneOf(to, ['sent', 'again']);
      return problemId && value ? { action: 'asked', problemId, to: value } : null;
    }
    default:
      return null;
  }
}

/** The day itself still counts: it ends at 22:00 UTC, before midnight in the Netherlands. An empty field means no end. */
export function readEndDate(value: string | null, now: Date): string | null | 'invalid' {
  if (!value) return null;
  const start = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
  if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== value) return 'invalid';
  const end = start + 22 * HOUR - 1;
  return end > now.getTime() && end < now.getTime() + 2 * 366 * DAY ? new Date(end).toISOString() : 'invalid';
}

/** What we do about a problem speaks for itself. */
export const needsReason = (change: OtherChange) => !('problemId' in change);
export function readReason(value: string | null): string | null {
  const reason = (value ?? '').replace(/\s+/g, ' ').trim();
  return reason.length >= 3 && reason.length <= MAX_REASON ? reason : null;
}

/** Where to go after saving; only to a page of our own. */
export function returnPath(change: OtherChange): string {
  if (change.action === 'asked') return '/';
  if (change.action === 'retry' || change.action === 'handled') return '/errors';
  return storeHref(change.storeId);
}

export function changeUrl(change: OtherChange): string {
  const query = new URLSearchParams({ action: change.action });
  if ('storeId' in change) query.set('store', change.storeId);
  if ('problemId' in change) query.set('problem', change.problemId);
  if ('feature' in change) query.set('feature', change.feature);
  if ('to' in change) query.set('to', String(change.to));
  return `/change?${query}`;
}
