import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { build } from 'astro';
import type { Browser, BrowserContextOptions, Request } from 'playwright';
import { createSiteStatistics } from '../../web/src/server/site/statistics-http.ts';

export const ADDRESS = 'https://insigniacustomizer.com';
const POSTHOG = 'https://e.insigniacustomizer.com';
const AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
};
type Sent = { event: string; properties: Record<string, unknown> };

/** Builds the site with statistics on, apart from `dist`. */
export async function buildSite() {
  const files = await mkdtemp(join(tmpdir(), 'insignia-site-'));
  process.env.PUBLIC_STATISTICS_KEY = 'phc_test';
  await build({ root: fileURLToPath(new URL('..', import.meta.url)), outDir: files, logLevel: 'error' });
  return { files, remove: () => rm(files, { recursive: true }) };
}
/** PostHog packs a body, and the parts of a recording in it once more. */
function unpack(value: unknown): unknown {
  if (typeof value === 'string' && value.startsWith('\x1f\x8b'))
    return unpack(JSON.parse(gunzipSync(Buffer.from(value, 'latin1')).toString()));
  if (Array.isArray(value)) return value.map(unpack);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, unpack(inner)]));
  return value;
}
function read(request: Request): Sent[] {
  const body = request.postDataBuffer();
  if (!body) return [];
  const text = (body[0] === 0x1f ? gunzipSync(body) : body).toString();
  const json = JSON.parse(
    text.startsWith('data=') ? Buffer.from(decodeURIComponent(text.slice(5)), 'base64').toString() : text,
  );
  return [unpack(json.batch ?? json.data ?? json)].flat() as Sent[];
}

/** A browser at our own address, with our own route behind it and a made-up PostHog that keeps what it gets. */
export async function openSite(
  browser: Browser,
  files: string,
  options: BrowserContextOptions & { privacyControl?: boolean; serverDown?: boolean } = {},
) {
  const { privacyControl, serverDown, ...settings } = options;
  const context = await browser.newContext({ userAgent: AGENT, viewport: { width: 1440, height: 940 }, ...settings });
  await context.addInitScript((control) => {
    // PostHog and the page leave a test's browser out.
    Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false });
    Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => undefined });
    if (control) Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true });
  }, privacyControl);
  const site = {
    context,
    down: serverDown ?? false,
    /** What our server's answers to a choice wait for. */
    slow: undefined as Promise<void> | undefined,
    /** Every address outside the page's own files. */
    requests: [] as string[],
    counted: [] as [name: string, properties: unknown, context: unknown][],
    agreed: [] as string[],
    /** The numbers that were given with marketing. */
    marketing: [] as string[],
    withdrawn: [] as string[],
    posthog: [] as Sent[],
  };
  const statistics = createSiteStatistics({
    usage: {
      enabled: true,
      trackSite: ({ name, properties }, more) => site.counted.push([name, properties, more]),
    },
    visitors: async () => {
      if (site.down) throw new Error();
      return {
        agree: async ({ marketing }) => {
          const number = crypto.randomUUID();
          site.agreed.push(number);
          if (marketing) site.marketing.push(number);
          return number;
        },
        holds: async (number, { marketing }) =>
          site.agreed.includes(number) &&
          !site.withdrawn.includes(number) &&
          site.marketing.includes(number) === marketing,
        withdraw: async (number) => void site.withdrawn.push(number),
      };
    },
  });
  await context.route('**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === ADDRESS && !url.pathname.startsWith('/api/')) {
      const name = url.pathname === '/' ? '/index' : url.pathname;
      const path = join(files, extname(name) ? name : name + '.html');
      const body = await readFile(path).catch(() => undefined);
      return route.fulfill(body ? { body, contentType: types[extname(path)] } : { status: 404 });
    }
    site.requests.push(url.origin + url.pathname);
    if (url.origin === ADDRESS) {
      const given = new Request(request.url(), {
        method: request.method(),
        headers: await request
          .allHeaders()
          .then((all) => Object.fromEntries(Object.entries(all).filter(([name]) => !name.startsWith(':')))),
        body: request.postDataBuffer() as BodyInit | null,
      });
      const counts = url.pathname === '/api/site/events';
      const { status, headers } = await statistics[counts ? 'events' : 'choice'](given);
      if (!counts) await site.slow;
      return route.fulfill({
        status,
        headers: { ...Object.fromEntries(headers), 'set-cookie': headers.getSetCookie().join('\n') },
      });
    }
    if (url.origin !== POSTHOG) return route.abort();
    const headers = {
      'access-control-allow-origin': ADDRESS,
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': '*, content-type, content-encoding',
    };
    if (request.method() === 'POST') site.posthog.push(...read(request));
    const settings = {
      supportedCompression: ['gzip', 'gzip-js'],
      autocapture_opt_out: false,
      heatmaps: true,
      capturePerformance: { web_vitals: true, network_timing: false },
      sessionRecording: { endpoint: '/s/', recorderVersion: 'v2' },
      surveys: false,
      siteApps: [],
      hasFeatureFlags: false,
    };
    return route.fulfill({ headers, json: url.pathname.endsWith('/config') ? settings : { status: 1 } });
  });
  return site;
}
