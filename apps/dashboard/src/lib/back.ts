import { type View, viewOf, viewPath } from './view.ts';

const PAGES: [RegExp, string][] = [
  [/^\/$/, 'Home'],
  [/^\/errors$/, 'Errors'],
  [/^\/privacy$/, 'Privacy requests'],
  [/^\/stores$/, 'Stores'],
  [/^\/analytics$/, 'Analytics'],
  [/^\/stores\/[^/]+$/, 'the store'],
  [/^\/features(?:\/|$)/, 'Features'],
  [/^\/system$/, 'System'],
  // What else its new stores can get.
  [/^\/groups$/, 'the group'],
];
export type Back = { href: string; name: string };

/** A path of ours from a form or an address, never another site. As the browser shows it, so with its view. */
export function ownPath(text: string | null): string | null {
  const base = 'http://own.invalid';
  if (!text?.startsWith('/') || !URL.canParse(text, base)) return null;
  const { origin, pathname, search } = new URL(text, base);
  // `/.//name` is ours to the parser, but as a new address its `//name` is another site.
  return origin === base && !pathname.startsWith('//') ? pathname + search : null;
}

/** The page of this view that led here, with its filters. `from` keeps it while someone looks at more parts of a page. */
export function cameFrom(url: URL, request: Request, view: View): Back | null {
  const referer = request.headers.get('referer');
  const path =
    ownPath(url.searchParams.get('from')) ?? (URL.canParse(referer ?? '') ? ownPath(refererPath(referer)) : null);
  if (!path || viewOf(path) !== view) return null;
  const [name, all] = path.split('?');
  // What was saved there is told once.
  const kept = new URLSearchParams(all);
  for (const told of ['saved', 'missed']) kept.delete(told);
  const query = String(kept);
  const plain = (view === 'test' ? name?.slice(viewPath('test', '/').length) : name)?.replace(/(.)\/$/, '$1') || '/';
  const found = PAGES.find(([known]) => known.test(plain))?.[1];
  return found ? { href: plain + (query ? `?${query}` : ''), name: found } : null;
}
/** The page to go back to, which then says once what was saved. */
export const withSaved = (href: string, saved: string | null) =>
  saved ? `${href}${href.includes('?') ? '&' : '?'}${new URLSearchParams({ saved })}` : href;
const refererPath = (referer: string | null) => {
  const { pathname, search } = new URL(referer ?? '');
  return pathname + search;
};
