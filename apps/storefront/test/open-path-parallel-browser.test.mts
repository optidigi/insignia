import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { build } from 'vite';
import config from '../vite.config.ts';
import { blueShirtConfig } from './buyer-configs.mts';
import { previewPhoto, serverPort } from './support.mts';

const CHUNK_DELAY_MS = 600;
const EAGER = new Set(['insignia-storefront.js', 'insignia-element.js']);

test('a click or preparation intent fetches the whole Designer open path in parallel', {
  timeout: 120_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'insignia-open-path-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await build({
    ...config,
    root: new URL('..', import.meta.url).pathname,
    logLevel: 'silent',
    build: { ...config.build, outDir: directory },
  });
  const element = await readFile(join(directory, 'insignia-element.js'), 'utf8');
  const literal = /"(\[(?:\\"insignia-[^\\"]+\\",?)+\])"/.exec(element)?.[1];
  assert.ok(literal, 'the build writes the open-path chunk list into the element');
  const listed = JSON.parse(JSON.parse(`"${literal}"`)) as string[];
  for (const prefix of ['insignia-modal-', 'insignia-buyer-', 'insignia-controller-', 'insignia-frame-host-'])
    assert.ok(
      listed.some((file) => file.startsWith(prefix)),
      `${prefix}* is on the open path`,
    );
  assert.ok(listed.includes('insignia-designer-frame.js'), 'the frame entry is on the open path');
  for (const file of listed) {
    const code = await readFile(join(directory, file), 'utf8');
    for (const [, imported] of code.matchAll(/^import[^;]*?["']\.\/(insignia-[^"']+\.js)["']/gm))
      assert.ok(
        listed.includes(imported ?? '') || imported?.startsWith('insignia-cart-line-'),
        `${file} imports ${imported}, which is listed`,
      );
  }

  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (path.startsWith('/cdn/')) {
      const name = path.slice('/cdn/'.length);
      try {
        const body = await readFile(join(directory, name));
        if (!EAGER.has(name) && !name.startsWith('insignia-cart-line-'))
          await new Promise((resolve) => setTimeout(resolve, CHUNK_DELAY_MS));
        response.setHeader('Content-Type', name.endsWith('.css') ? 'text/css' : 'text/javascript');
        response.setHeader('Access-Control-Allow-Origin', '*');
        response.end(body);
      } catch {
        response.writeHead(404).end();
      }
      return;
    }
    response.setHeader('Content-Type', 'text/html');
    response.end(
      '<!doctype html><html lang="en"><body><insignia-buyer product-id="111" country="US" style="display:contents"><button type="button" slot="trigger" class="button insignia-customise">Customise</button></insignia-buyer><script defer src="/cdn/insignia-storefront.js"></script></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  for (const intent of ['click', 'hover', 'focus', 'press'] as const) {
    await t.test(intent, async (t) => {
      const page = await browser.newPage();
      t.after(() => page.close());
      await page.route('**/v1/config?*', (route) =>
        route.fulfill({ json: { ...blueShirtConfig, shopCurrency: 'USD' } }),
      );
      await page.route('**/v1/sessions?*', (route) => route.fulfill({ status: 503, json: { error: 'unavailable' } }));
      await page.route('https://preview.example/**', (route) => route.fulfill(previewPhoto));
      const started = new Map<string, number>();
      const finished = new Map<string, number>();
      const buyerRequests: string[] = [];
      const name = (url: string) => new URL(url).pathname.split('/').at(-1) ?? '';
      page.on('request', (request) => {
        const path = name(request.url());
        if (!started.has(path)) started.set(path, Date.now());
        if (path === 'config' || path === 'cart.js' || path === 'sessions') buyerRequests.push(path);
      });
      page.on('requestfinished', (request) => {
        const path = name(request.url());
        if (!finished.has(path)) finished.set(path, Date.now());
      });
      await page.goto(`http://127.0.0.1:${serverPort(server)}/products/shirt`);
      await page.waitForFunction(() => !!customElements.get('insignia-buyer'));
      assert.deepEqual(
        listed.filter((file) => started.has(file)),
        [],
        'nothing on the open path loads before intent',
      );
      assert.deepEqual(buyerRequests, [], 'there are no buyer reads before intent');

      const trigger = page.locator('insignia-buyer button');
      const click = () => trigger.evaluate((button: HTMLButtonElement) => button.click());
      const configRequested = page.waitForRequest('**/v1/config?*');
      if (intent === 'click') await click();
      else if (intent === 'press')
        await trigger.dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true });
      else await trigger[intent]();
      const request = await configRequested;
      const configurationStart = started.get(name(request.url()));
      assert.ok(configurationStart !== undefined);
      if (intent !== 'click') {
        assert.deepEqual(buyerRequests, ['config'], 'preparation only reads public configuration');
        assert.equal(await page.locator('dialog:modal').count(), 0);
        await click();
      }
      await page.waitForFunction(
        (files) => files.every((file) => document.querySelector(`link[rel=modulepreload][href$="/${file}"]`)),
        listed,
      );
      const deadline = Date.now() + 30_000;
      while (listed.some((file) => !finished.has(file)) && Date.now() < deadline)
        await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
      const missing = listed.filter((file) => !finished.has(file));
      assert.deepEqual(missing, [], 'every open-path chunk is fetched');
      const lastStart = Math.max(...listed.map((file) => started.get(file) ?? Number.POSITIVE_INFINITY));
      const firstFinish = Math.min(...listed.map((file) => finished.get(file) ?? 0));
      t.diagnostic(
        `open path: ${listed.length} chunks; last request started ${lastStart - firstFinish}ms relative to the first chunk finishing`,
      );
      assert.ok(
        configurationStart < firstFinish,
        'the public configuration read does not wait for the lazy JavaScript to arrive',
      );
      assert.ok(
        lastStart < firstFinish,
        `all ${listed.length} open-path chunks start before the first one arrives (${CHUNK_DELAY_MS} ms each)`,
      );
      await page.frameLocator('dialog:modal > iframe[srcdoc]').locator('.app').waitFor();
      assert.equal(
        buyerRequests.filter((path) => path === 'config').length,
        1,
        'opening reuses the configuration read',
      );
    });
  }
});
