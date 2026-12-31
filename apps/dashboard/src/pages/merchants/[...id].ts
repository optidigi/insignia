import type { APIRoute } from 'astro';
import { readStores, storeHref, storesHref } from '../../lib/stores.ts';

/** Stores had this address before, with filters of its own. What has no place in the filter now is left out. */
export const GET: APIRoute = ({ params, url, locals, redirect }) => {
  const input = url.searchParams;
  const { sort } = readStores(input);
  const search = input.get('search');
  const asked = input.get('filter');
  if (search) input.append('store', search);
  if (asked === 'new') input.set('installed', 'new');
  if (asked === 'paying') input.set('pays', 'yes');
  const { filter } = readStores(input);
  return redirect(locals.inView(params.id ? storeHref(params.id) : storesHref({ filter, sort })), 301);
};
