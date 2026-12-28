import type { APIRoute } from 'astro';
import { adminServices } from '../../../server/admin/runtime.js';
import { handleUsageEvent } from '../../../server/admin/usage-http.js';
import { webUsage } from '../../../server/usage.js';

export const POST: APIRoute = ({ request }) => handleUsageEvent(request, adminServices(), webUsage);
