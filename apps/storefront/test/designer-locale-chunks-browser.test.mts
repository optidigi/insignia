import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCustomerTranslator } from '@insignia/ui-localization/customer';
import { chromium, type Page } from 'playwright';
import { build } from 'vite';
import config from '../vite.config.ts';
import { blueShirtConfig } from './buyer-configs.mts';
import { previewPhoto, serverPort } from './support.mts';

const CHUNK_DELAY_MS = 400;
const EAGER = new Set(['insignia-storefront.js', 'insignia-element.js']);
const answerConfig = (page: Page) =>
  page.route('**/apps/insignia/**', (route) =>
    new URL(route.request().url()).pathname.endsWith('/config')
      ? route.fulfill({ json: { ...blueShirtConfig, shopCurrency: 'USD' } })
      : route.fulfill({ status: 503, json: { error: 'unavailable' } }),
  );
const localeChunk = /^insignia-customer-([a-z]{2})-[^.]+\.js$/;

test('a buyer fetches only their own Designer language, with the open path, and sees the Designer in it', {
  timeout: 180_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'insignia-locale-chunks-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await build({
    ...config,
    root: new URL('..', import.meta.url).pathname,
    logLevel: 'silent',
    build: { ...config.build, outDir: directory },
  });
  const files = (await readdir(directory)).filter((file) => file.endsWith('.js'));
  const chunks = new Map(
    files.flatMap((file) => (localeChunk.exec(file)?.[1] ? [[localeChunk.exec(file)?.[1], file]] : [])),
  );
  assert.deepEqual(
    [...chunks.keys()].sort(),
    ['de', 'es', 'fr', 'it', 'nl'],
    'English is bundled; each other language is a chunk',
  );
  for (const language of ['nl', 'de']) {
    const copy = createCustomerTranslator(language).t('customer:recovery.unresolvedWriteHelp');
    const holders: string[] = [];
    for (const file of files) if ((await readFile(join(directory, file), 'utf8')).includes(copy)) holders.push(file);
    assert.deepEqual(holders, [chunks.get(language)], `${language} copy`);
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname.startsWith('/cdn/')) {
      const name = url.pathname.slice('/cdn/'.length);
      try {
        const body = await readFile(join(directory, name));
        if (!EAGER.has(name) && !name.startsWith('insignia-cart-line-'))
          await new Promise((resolve) => setTimeout(resolve, CHUNK_DELAY_MS));
        response.setHeader('Content-Type', name.endsWith('.css') ? 'text/css' : 'text/javascript');
        response.end(body);
      } catch {
        response.writeHead(404).end();
      }
      return;
    }
    const lang = url.searchParams.get('lang') ?? 'en';
    response.setHeader('Content-Type', 'text/html');
    response.end(
      `<!doctype html><html lang="${lang}"><body><insignia-buyer product-id="111" country="US" language="${lang}" style="display:contents"><button type="button" slot="trigger" class="button insignia-customise">Customize</button></insignia-buyer><script defer src="/cdn/insignia-storefront.js"></script></body></html>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  for (const language of ['nl', 'en']) {
    const page = await browser.newPage();
    await answerConfig(page);
    await page.route('https://preview.example/**', (route) => route.fulfill(previewPhoto));
    await page.route('**/cart.js', (route) => route.fulfill({ json: { items: [], attributes: {}, currency: 'USD' } }));
    const started = new Map<string, number>();
    const finished = new Map<string, number>();
    const name = (url: string) => new URL(url).pathname.split('/').at(-1) ?? '';
    page.on('request', (request) => started.set(name(request.url()), started.get(name(request.url())) ?? Date.now()));
    page.on('requestfinished', (request) =>
      finished.set(name(request.url()), finished.get(name(request.url())) ?? Date.now()),
    );
    await page.goto(`http://127.0.0.1:${serverPort(server)}/products/shirt?lang=${language}`);
    await page.waitForFunction(() => !!customElements.get('insignia-buyer'));
    assert.deepEqual(
      [...started.keys()].filter((file) => localeChunk.test(file)),
      [],
      'no language before intent',
    );
    const clicked = Date.now();
    await page.locator('insignia-buyer button').evaluate((button: HTMLButtonElement) => button.click());
    const { t: translate } = createCustomerTranslator(language);
    const frame = page.frameLocator('dialog > iframe');
    await frame.getByRole('heading', { name: translate('customer:artwork.emptyTitle'), exact: true }).waitFor();
    assert.equal(
      await page.evaluate(() => document.querySelector('iframe')?.contentDocument?.documentElement.lang),
      language,
    );
    assert.deepEqual(
      [...started.keys()].filter((file) => localeChunk.test(file)),
      language === 'en' ? [] : [chunks.get(language)],
      `${language}: only the buyer's language is fetched`,
    );
    if (language !== 'en') {
      const firstFinish = Math.min(
        ...[...finished]
          .filter(([file]) => file.startsWith('insignia-') && (started.get(file) ?? 0) >= clicked)
          .map(([, at]) => at),
      );
      assert.ok((started.get(chunks.get(language) ?? '') ?? Number.POSITIVE_INFINITY) < firstFinish);
    }
    await page.close();
  }

  const page = await browser.newPage();
  await answerConfig(page);
  await page.route('https://preview.example/**', (route) => route.fulfill(previewPhoto));
  await page.route('**/cart.js', (route) => route.fulfill({ json: { items: [], attributes: {}, currency: 'USD' } }));
  await page.route(`**/cdn/${chunks.get('nl')}`, () => {});
  await page.goto(`http://127.0.0.1:${serverPort(server)}/products/shirt?lang=nl`);
  await page.waitForFunction(() => !!customElements.get('insignia-buyer'));
  const clicked = Date.now();
  const configuration = page.waitForRequest('**/v1/config?*', { timeout: 2000 });
  await page.locator('insignia-buyer button').evaluate((button: HTMLButtonElement) => button.click());
  await configuration;
  assert.equal(await page.locator('dialog:modal').count(), 0, 'the dialog still waits for the buyer language');
  const { t: english } = createCustomerTranslator('en');
  await page
    .frameLocator('dialog > iframe')
    .getByRole('heading', { name: english('customer:artwork.emptyTitle'), exact: true })
    .waitFor({ timeout: 20_000 });
  assert.equal(
    await page.evaluate(() => document.querySelector('iframe')?.contentDocument?.documentElement.lang),
    'en',
  );
  assert.ok(Date.now() - clicked < 10_000, `opened after ${Date.now() - clicked} ms`);
  await page.close();

  const replaced = await browser.newPage();
  await replaced.route('https://preview.example/**', (route) => route.fulfill(previewPhoto));
  let releaseLocale: (() => Promise<void>) | undefined;
  await replaced.route(
    `**/cdn/${chunks.get('nl')}`,
    (route) => {
      releaseLocale = () => route.continue();
    },
    { times: 1 },
  );
  await replaced.route('**/apps/insignia/v1/config?*', (route) => {
    if (new URL(route.request().url()).searchParams.get('country') === 'NL')
      return route.fulfill({ json: { ...blueShirtConfig, shopCurrency: 'USD' } });
    // Keep the old context's request in flight until the opener cancels it.
  });
  await replaced.route('**/apps/insignia/v1/sessions', (route) => route.fulfill({ status: 503 }));
  const buyer = replaced.locator('insignia-buyer');
  const trigger = buyer.locator('button');
  const configCountry = (url: string, country: string) => {
    const { pathname, searchParams } = new URL(url);
    return pathname.endsWith('/v1/config') && searchParams.get('country') === country;
  };
  await replaced.goto(`http://127.0.0.1:${serverPort(server)}/products/shirt?lang=nl`);
  await replaced.waitForFunction(() => !!customElements.get('insignia-buyer'));
  const originalConfig = replaced.waitForRequest((request) => configCountry(request.url(), 'US'), { timeout: 2000 });
  await trigger.evaluate((button: HTMLButtonElement) => button.click());
  const originalRequest = await originalConfig;
  const aborted = replaced.waitForEvent('requestfailed', {
    predicate: (request) => request === originalRequest,
    timeout: 2000,
  });
  await buyer.evaluate((element) => element.setAttribute('country', 'NL'));
  await aborted;

  const freshConfig = replaced.waitForRequest((request) => configCountry(request.url(), 'NL'), { timeout: 2000 });
  await trigger.evaluate((button: HTMLButtonElement) => button.click());
  await freshConfig;
  assert.ok(releaseLocale, 'the locale request is pending across the context change');
  await releaseLocale();
  const { t: dutch } = createCustomerTranslator('nl');
  await replaced
    .frameLocator('dialog:modal > iframe')
    .getByRole('heading', { name: dutch('customer:artwork.emptyTitle'), exact: true })
    .waitFor();
  assert.equal(await replaced.locator('dialog').count(), 1);
  await replaced.close();
});
