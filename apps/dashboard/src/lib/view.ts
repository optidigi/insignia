/** Real merchants, or test stores. The view is in the address: each page has a twin under `/test`. */
export type View = 'live' | 'test';

export const viewOf = (path: string): View => (/^\/test(?=\/|$)/.test(path) ? 'test' : 'live');
export const otherView = (view: View): View => (view === 'live' ? 'test' : 'live');
/** The address of a page in a view. Code elsewhere knows only the address in Live. */
export const viewPath = (view: View, path: string) =>
  view === 'live' ? path : `/test${path.replace(/^\/(?=\?|$)/, '')}`;

export const viewNames: Record<View, string> = { live: 'Live', test: 'Test' };
export const viewWords = {
  live: { list: 'Merchants', one: 'merchant' },
  test: { list: 'Stores', one: 'test store' },
} as const satisfies Record<View, { list: string; one: string }>;
