import type { APIRoute } from 'astro';
import { readStores, storesHref } from '../lib/stores.ts';

/** The numbers had this address before they stood with the stores. */
export const GET: APIRoute = ({ url, locals, redirect }) =>
  redirect(locals.inView(storesHref({ period: readStores(url.searchParams).period })), 301);
