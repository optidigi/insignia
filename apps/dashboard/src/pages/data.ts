import type { APIRoute } from 'astro';

/** Privacy had this address before. */
export const GET: APIRoute = ({ url, redirect }) => redirect(`/privacy${url.search}`, 301);
