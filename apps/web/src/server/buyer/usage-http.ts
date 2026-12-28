import { DesignerReportSchema } from '@insignia/contracts';
import { browserErrorReport, type UsageTracking } from '@insignia/observability';
import { createAppProxyVerifier } from '@insignia/shopify';
import { readRequestJsonObject } from '../request-body.ts';
import { createVisitorKey } from './visitor-address.ts';

const MAX_BYTES = 512;
const MINUTE_MS = 60_000;
/** One opening makes a handful of reports. */
const PER_VISITOR = 30;
const PER_STORE = 600;
const MAX_VISITORS = 10_000;

/**
 * What only a shopper's page knows about its use of the Designer (specification §13.3): one code, added to the store's
 * day, or the place of a crash. The answer is always 204 and empty. It stays off the buyer's session, limits and database connections.
 */
export function createDesignerReports(input: {
  usage: Pick<UsageTracking, 'enabled' | 'countDesigner' | 'reportError'>;
  verifyProxy(url: URL): Promise<{ shop: string } | null>;
  visitorKey(request: Request): Uint8Array | null;
  now?: () => number;
}) {
  const { usage } = input;
  const now = input.now ?? Date.now;
  let minute = 0;
  const stores = new Map<string, number>();
  const visitors = new Map<string, number>();
  function admit(used: Map<string, number>, key: string, limit: number) {
    const count = (used.get(key) ?? 0) + 1;
    if (count > limit) return false;
    used.set(key, count);
    return true;
  }
  /** In memory only, and forgotten when the next minute begins. */
  function admitted(request: Request, shop: string) {
    const current = Math.floor(now() / MINUTE_MS);
    if (current !== minute) {
      minute = current;
      stores.clear();
      visitors.clear();
    }
    const key = input.visitorKey(request);
    if (key && (visitors.size >= MAX_VISITORS || !admit(visitors, Buffer.from(key).toString('base64'), PER_VISITOR)))
      return false;
    return admit(stores, shop, PER_STORE);
  }
  async function report(request: Request): Promise<void> {
    if (!usage.enabled || request.method !== 'POST') return;
    const proxy = await input.verifyProxy(new URL(request.url));
    if (!proxy || !admitted(request, proxy.shop)) return;
    const body = DesignerReportSchema.safeParse(await readRequestJsonObject(request, MAX_BYTES));
    if (!body.success) return;
    if ('code' in body.data) return usage.countDesigner(proxy.shop, body.data.code);
    usage.countDesigner(proxy.shop, 'error_crashed');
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
  if (route === 'config' && usage.enabled) response.headers.set('X-Insignia-Usage', '1');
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
