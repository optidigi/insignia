import type { APIRoute } from 'astro';
import { handleAdminRequest } from '../../../server/admin/http.js';
import { adminServices } from '../../../server/admin/runtime.js';

const handle: APIRoute = ({ request }) => handleAdminRequest(request, adminServices(), { kind: 'included-products' });
export const GET = handle;
export const POST = handle;
