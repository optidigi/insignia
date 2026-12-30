import { STORE_FILTERS, STORE_SORTS, type StoreFilter, type StoreQuery, type StoreSort } from '../data/types.ts';

export const filterNames: Record<Exclude<StoreFilter, 'all'>, string> = {
  attention: 'Needs you',
  new: 'New this week',
  'no-product': 'Not live',
  paying: 'On a paid plan',
  uninstalled: 'Left',
};
export const sortNames: Record<StoreSort, string> = {
  status: 'Needs you first',
  orders: 'Most orders',
  installed: 'Newest first',
  name: 'Name',
  plan: 'Plan',
  products: 'Most live products',
  'last-order': 'Last order',
};

export const readList = (input: URLSearchParams): StoreQuery => ({
  search: (input.get('search') ?? '').trim().slice(0, 100),
  filter: STORE_FILTERS.find((name) => name === input.get('filter')) ?? 'all',
  sort: STORE_SORTS.find((name) => name === input.get('sort')) ?? 'status',
});
/** An address of Merchants that keeps the list as it is. */
export function listHref(path: string, { search, filter, sort }: StoreQuery, more: Record<string, string> = {}) {
  const query = new URLSearchParams({
    ...(search && { search }),
    ...(filter !== 'all' && { filter }),
    ...(sort !== 'status' && { sort }),
    ...more,
  });
  return `${path}${query.size ? `?${query}` : ''}`;
}
export const storeHref = (id: string) => `/merchants/${encodeURIComponent(id)}`;
