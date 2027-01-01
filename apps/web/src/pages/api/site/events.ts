import type { APIRoute } from 'astro';
import { siteStatistics } from '../../../server/site/production.ts';

export const ALL: APIRoute = ({ request }) => siteStatistics.events(request);
