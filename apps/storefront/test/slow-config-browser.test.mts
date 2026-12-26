import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, firefox } from 'playwright';
import { build } from 'vite';
import config from '../vite.config.ts';
import { blueShirtConfig } from './buyer-configs.mts';
import { previewPhoto, serverPort } from './support.mts';

const SCRIPT_DELAY_MS = 10_600;
const CONFIG_DELAY_MS = 100;
const CONFIG_PATH = /\/apps\/(?:insignia|refused)\/v1\/config\?/;
const BUYER_CHUNK = /\/cdn\/insignia-buyer-[^/]+\.js$/;
const LAZY_SCRIPT = /^insignia-(?:buyer|modal)-.*\.js$/;

test('a configuration reply survives slower Designer JavaScript in both browsers', { timeout: 90_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'insignia-slow-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await build({
    ...config,
    root: new URL('..', import.meta.url).pathname,
    logLevel: 'silent',
    build: { ...config.build, outDir: directory },
  });

  // Use different origins for the shop and theme CDN, as Shopify does. Queued script requests must not block config.
  const cdn = createServer(async (request, response) => {
    const file = new URL(request.url ?? '/', 'http://localhost').pathname.slice('/cdn/'.length);
    try {
      const body = await readFile(join(directory, file));
      if (LAZY_SCRIPT.test(file)) await delay(SCRIPT_DELAY_MS);
      response.setHeader('Access-Control-Allow-Origin', '*');
      response.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : 'text/javascript');
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (path.endsWith('/v1/config')) {
      const refused = path.startsWith('/apps/refused/');
      await delay(CONFIG_DELAY_MS);
      response.writeHead(refused ? 403 : 200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify(
          refused
            ? {
                code: 'ENTITLEMENT_DENIED',
                message: 'Customization is unavailable.',
                requestId: 'refused',
                details: { reason: 'NOT_IN_PLAN' },
              }
            : { ...blueShirtConfig, shopCurrency: 'USD' },
        ),
      );
      return;
    }
    if (path === '/apps/insignia/v1/sessions') {
      response.writeHead(503, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    const proxy = path === '/refused' ? 'refused' : 'insignia';
    response.setHeader('Content-Type', 'text/html');
    response.end(`<!doctype html><html lang="en"><body style="margin:32px;font:18px system-ui">
<insignia-buyer product-id="111" country="US" proxy-base="/apps/${proxy}">
<button slot="trigger" class="button" style="padding:12px 24px">Customize</button>
</insignia-buyer><script defer src="http://127.0.0.1:${serverPort(cdn)}/cdn/insignia-storefront.js"></script></body></html>`);
  });
  for (const listener of [cdn, server]) {
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => listener.close(() => resolve())));
  }

  for (const engine of [chromium, firefox]) {
    await t.test(engine.name(), { concurrency: true }, async (t) => {
      const browser = await engine.launch({ headless: true });
      t.after(() => browser.close());
      await Promise.all(
        [
          ['click', 'included'],
          ['hover', 'included'],
          ['click', 'refused'],
          ['focus', 'refused'],
        ].map(([intent, outcome]) =>
          t.test(`${intent} ${outcome}`, async (t) => {
            const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
            t.after(() => page.close());
            await page.route('https://preview.example/**', (route) => route.fulfill(previewPhoto));
            const configRequests: number[] = [];
            page.on('request', (request) => {
              if (CONFIG_PATH.test(request.url())) configRequests.push(performance.now());
            });
            await page.goto(`http://127.0.0.1:${serverPort(server)}/${outcome}`);
            await page.waitForFunction(() => !!customElements.get('insignia-buyer'));
            assert.deepEqual(configRequests, [], 'no configuration before intent');
            const trigger = page.locator('insignia-buyer button');
            const click = () => trigger.evaluate((button: HTMLButtonElement) => button.click());
            const configFinished = page.waitForEvent('requestfinished', (request) => CONFIG_PATH.test(request.url()));
            const buyerFinished = page.waitForEvent('requestfinished', (request) => BUYER_CHUNK.test(request.url()));
            const started = performance.now();
            if (intent === 'click') await click();
            else if (intent === 'hover') await trigger.hover();
            else await page.keyboard.press('Tab');
            const reply = await configFinished;
            const configMs = performance.now() - started;
            assert.equal((await reply.response())?.status(), outcome === 'refused' ? 403 : 200);
            assert.ok(configMs < 5000, `configuration finished in ${Math.round(configMs)} ms`);
            assert.equal(configRequests.length, 1);
            const [configStarted] = configRequests;
            assert.ok(configStarted !== undefined);
            if (intent !== 'click') assert.equal(await page.locator('dialog:modal').count(), 0);
            if (intent === 'hover') await click();
            await buyerFinished;
            const buyerMs = performance.now() - started;
            t.diagnostic(`Configuration finished at ${Math.round(configMs)} ms, buyer JS at ${Math.round(buyerMs)} ms`);
            assert.ok(
              performance.now() - configStarted > 10_000 && configMs < buyerMs,
              'the configuration body arrived before the request deadline and the buyer module arrived after it',
            );

            try {
              if (outcome === 'included') {
                await page.frameLocator('dialog:modal > iframe[srcdoc]').locator('.app').waitFor({ timeout: 8000 });
                await page.waitForFunction(
                  () =>
                    document.querySelector<HTMLIFrameElement>('dialog:modal > iframe[srcdoc]')?.style.visibility ===
                    'visible',
                  undefined,
                  { timeout: 8000 },
                );
              } else {
                if (intent === 'click')
                  await page
                    .getByText('Customization is closed for this product.', { exact: true })
                    .waitFor({ timeout: 5000 });
                else {
                  await trigger.filter({ hasText: 'Unavailable' }).waitFor({ timeout: 5000 });
                  assert.equal(await trigger.evaluate((button) => button === document.activeElement), true);
                  assert.equal(await page.locator('dialog:modal').count(), 0);
                }
                assert.equal(await trigger.getAttribute('aria-disabled'), 'true');
              }
              assert.equal(configRequests.length, 1, 'opening reuses the first configuration reply');
            } finally {
              if (process.env.INSIGNIA_STARTUP_CAPTURE_DIR)
                await page.screenshot({
                  path: join(process.env.INSIGNIA_STARTUP_CAPTURE_DIR, `${engine.name()}-${intent}-${outcome}.png`),
                });
            }
          }),
        ),
      );
    });
  }
});
