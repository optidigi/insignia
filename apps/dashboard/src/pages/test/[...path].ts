import type { APIRoute } from 'astro';

/** Each page once more, for test stores. The middleware has read the view from the address. */
export const ALL: APIRoute = ({ url, rewrite }) => rewrite((url.pathname.slice('/test'.length) || '/') + url.search);
