import { DesignerReportSchema, designerCounts } from '@insignia/contracts';
import { browserErrorReport, type UsageTracking } from '@insignia/observability';
import { createAppProxyVerifier } from '@insignia/shopify';
import { readRequestJsonObject } from '../request-body.ts';
import { createRequestLimit, createVisitorLimit } from '../request-limit.ts';
import { createVisitorKey } from './visitor-address.ts';

const MAX_BYTES = 512;
/** One opening makes a handful of reports. */
const PER_VISITOR = 30;
const PER_STORE = 600;

/**
 * What only a shopper's page knows about its use of the Designer (docs/architecture/usage-statistics.md): a code
 * with a few details from closed lists, added to the store's day, or the place of a crash. The answer is always 204 and
 * empty. It stays off the buyer's session, limits and database connections.
 */
export function createDesignerReports(input: {
  usage: Pick<UsageTracking, 'enabled' | 'countDesigner' | 'reportError'>;
  verifyProxy(url: URL): Promise<{ shop: string } | null>;
  visitorKey(request: Request): Uint8Array | null;
  now?: () => number;
}) {
  const { usage } = input;
  const now = input.now ?? Date.now;
  const visitorAdmitted = createVisitorLimit(PER_VISITOR, input.visitorKey, now);
  const storeAdmitted = createRequestLimit(PER_STORE, now);
  async function report(request: Request): Promise<void> {
    if (!usage.enabled || request.method !== 'POST') return;
    const proxy = await input.verifyProxy(new URL(request.url));
    if (!proxy || !visitorAdmitted(request) || !storeAdmitted(proxy.shop)) return;
    const body = DesignerReportSchema.safeParse(await readRequestJsonObject(request, MAX_BYTES));
    if (!body.success) return;
    usage.countDesigner(proxy.shop, designerCounts(body.data));
    if ('error' in body.data)
      usage.reportError(browserErrorReport('designer', body.data.error, { shopDomain: proxy.shop }));
  }
  return async (request: Request): Promise<Response> => {
    await report(request).catch(() => {});
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'private, no-store' } });
  };
}

/**
 * Tells a page that opens the Designer that this server counts. Without it the page reports nothing: an older server
 * would refuse the report, and the browser would print that in the shopper's console.
 */
export function withDesignerUsage(route: string, response: Response, usage: Pick<UsageTracking, 'enabled'>): Response {
  if (route === 'config' && usage.enabled) response.headers.set('X-Insignia-Usage', '2');
  return response;
}

export function createProductionDesignerReports(usage: UsageTracking, env: NodeJS.ProcessEnv) {
  const { SHOPIFY_CLIENT_ID: apiKey, SHOPIFY_CLIENT_SECRET: secret, APP_URL, ARTWORK_PROXY_PATH_PREFIX } = env;
  const configured = usage.enabled && apiKey && secret && APP_URL && ARTWORK_PROXY_PATH_PREFIX;
  return createDesignerReports({
    usage,
    verifyProxy: configured
      ? createAppProxyVerifier({
          apiKey,
          apiSecret: secret,
          hostName: new URL(APP_URL).host,
          pathPrefix: ARTWORK_PROXY_PATH_PREFIX,
        })
      : async () => null,
    visitorKey: configured ? createVisitorKey(secret) : () => null,
  });
}
