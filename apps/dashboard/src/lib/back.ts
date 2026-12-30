import { type View, viewOf, viewPath } from './view.ts';

const PAGES: [RegExp, string][] = [
  [/^\/$/, 'Home'],
  [/^\/errors$/, 'All errors'],
  [/^\/privacy$/, 'Privacy requests'],
  [/^\/analytics$/, 'Analytics'],
  [/^\/features(?:\/|$)/, 'Features'],
  [/^\/system$/, 'System'],
];
export type Back = { href: string; name: string };

/** A path of ours from a form or an address, never another site. As the browser shows it, so with its view. */
export function ownPath(text: string | null): string | null {
  if (!text?.startsWith('/')) return null;
  const { origin, pathname, search } = new URL(text, 'http://own.invalid');
  return origin === 'http://own.invalid' ? pathname + search : null;
}

/** The page of this view that led here, with its filters. `from` keeps it while someone looks at more parts of a page. */
export function cameFrom(url: URL, request: Request, view: View): Back | null {
  const referer = request.headers.get('referer');
  const path =
    ownPath(url.searchParams.get('from')) ?? (URL.canParse(referer ?? '') ? ownPath(refererPath(referer)) : null);
  if (!path || viewOf(path) !== view) return null;
  const [name, query] = path.split('?');
  const plain = (view === 'test' ? name?.slice(viewPath('test', '/').length) : name)?.replace(/(.)\/$/, '$1') || '/';
  const page = PAGES.find(([known]) => known.test(plain));
  return page ? { href: plain + (query ? `?${query}` : ''), name: page[1] } : null;
}
const refererPath = (referer: string | null) => {
  const { pathname, search } = new URL(referer ?? '');
  return pathname + search;
};
