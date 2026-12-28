import type { APIRoute } from 'astro';
import { createProductionDesignerReports } from '../../../../server/buyer/usage-http.ts';
import { webUsage } from '../../../../server/usage.ts';

const report = createProductionDesignerReports(webUsage, process.env);
export const ALL: APIRoute = ({ request }) => report(request);
