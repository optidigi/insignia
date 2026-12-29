import type { APIRoute } from 'astro';

/** Privacy had this address before. */
export const GET: APIRoute = ({ url, locals, redirect }) => redirect(locals.inView(`/privacy${url.search}`), 301);
