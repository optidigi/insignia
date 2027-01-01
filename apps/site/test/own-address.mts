import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { build } from 'astro';
import { type Browser, type BrowserContextOptions, chromium } from 'playwright';
import { createSiteStatistics } from '../../web/src/server/site/statistics-http.ts';

export const ADDRESS = 'https://insigniacustomizer.com';
export const POSTHOG = 'https://e.insigniacustomizer.com';
const AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
};
type Sent = { event: string; timestamp: string; properties: Record<string, unknown> };

/** Builds the site with statistics on, apart from `dist`. */
export async function buildSite() {
  const files = await mkdtemp(join(tmpdir(), 'insignia-site-'));
  process.env.PUBLIC_STATISTICS_KEY = 'phc_test';
  await build({ root: fileURLToPath(new URL('..', import.meta.url)), outDir: files, logLevel: 'error' });
  return { files, remove: () => rm(files, { recursive: true }) };
}
/** PostHog leaves out a browser that looks like a test's. A user agent of the context is gone while a page closes.
 * So are the routes below, so nothing may reach the real addresses: at most `posthog`, a port of this machine. */
export const launch = (posthog?: number) =>
  chromium.launch({
    args: [
      `--user-agent=${AGENT}`,
      '--disable-blink-features=AutomationControlled',
      `--host-resolver-rules=${posthog ? `MAP ${new URL(POSTHOG).host} 127.0.0.1:${posthog}, ` : ''}MAP * ~NOTFOUND`,
      ...(posthog ? ['--ignore-certificate-errors', '--disable-features=LocalNetworkAccessChecks'] : []),
    ],
  });
/** A made-up PostHog on this machine, for what a page sends while it closes. */
export async function openPostHog() {
  const options = '-x509 -newkey rsa:2048 -nodes -keyout - -subj /CN=test -days 1';
  const pem = execFileSync('openssl', ['req', ...options.split(' ')], { stdio: ['ignore', 'pipe', 'ignore'] });
  const got: Sent[] = [];
  const server = createServer({ key: pem, cert: pem }, async (request, response) => {
    got.push(...read(await buffer(request)));
    response.end();
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const close = () => {
    server.close();
    server.closeAllConnections();
  };
  return { got, port: (server.address() as AddressInfo).port, close };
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
function read(body: Buffer | null): Sent[] {
  if (!body?.length) return [];
  const text = (body[0] === 0x1f ? gunzipSync(body) : body).toString();
  const json = JSON.parse(
    text.startsWith('data=') ? Buffer.from(decodeURIComponent(text.slice(5)), 'base64').toString() : text,
  );
  const sent = [unpack(json.batch ?? json.data ?? json)].flat() as Sent[];
  // What PostHog sends at once has no time of its own.
  return sent.map((event) => ({ ...event, timestamp: event.timestamp ?? new Date().toISOString() }));
}

/** A browser at our own address, with our own route behind it and a made-up PostHog that keeps what it gets. */
export async function openSite(
  browser: Browser,
  files: string,
  options: BrowserContextOptions & { privacyControl?: boolean; serverDown?: boolean } = {},
) {
  const { privacyControl, serverDown, ...settings } = options;
  const context = await browser.newContext({ viewport: { width: 1440, height: 940 }, ...settings });
  await context.addInitScript((control) => {
    Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => undefined });
    if (control) Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true });
  }, privacyControl);
  const site = {
    context,
    down: serverDown ?? false,
    /** What our server's answers to a choice wait for. */
    slow: undefined as Promise<void> | undefined,
    /** PostHog refuses what it gets, after this. */
    refusal: undefined as (() => Promise<void>) | undefined,
    /** Every address outside the page's own files. */
    requests: [] as string[],
    counted: [] as [name: string, properties: unknown, context: unknown][],
    crashes: [] as string[],
    agreed: [] as string[],
    /** The numbers that were given with marketing. */
    marketing: [] as string[],
    withdrawn: [] as string[],
    posthog: [] as Sent[],
  };
  const statistics = createSiteStatistics({
    usage: {
      enabled: true,
      refused: () => {},
      trackSite: ({ name, properties }, more) => site.counted.push([name, properties, more]),
      reportError: ({ value }) => site.crashes.push(value),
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
      if (body) return route.fulfill({ body, contentType: types[extname(path)] });
      const missing = name.startsWith('/nl/') ? 'nl/404.html' : '404.html';
      return route.fulfill({ status: 404, path: join(files, missing) });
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
    if (request.method() === 'POST') site.posthog.push(...read(request.postDataBuffer()));
    if (site.refusal && request.method() === 'POST') {
      await site.refusal();
      return route.fulfill({ headers, status: 503 });
    }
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
