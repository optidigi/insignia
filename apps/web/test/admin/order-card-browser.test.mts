import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { OrderCard } from '../../../../extensions/insignia-order-card/src/order-card.ts';

const extension = new URL('../../../../extensions/insignia-order-card/', import.meta.url);
const texts = async (locale: string): Promise<Record<string, string>> =>
  JSON.parse(await readFile(new URL(`locales/${locale}.json`, extension), 'utf8'));
const purchaseId = 'd841ee12-2075-4101-b3bc-429ad31a4059';

test('the card on Shopify’s order page: designs, a text, an error, its buttons and its size', async (t) => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('src/card.tsx', extension))],
    bundle: true,
    minify: true,
    write: false,
    format: 'iife',
    globalName: 'orderCard',
    jsx: 'automatic',
    jsxImportSource: 'preact',
  });
  const [script] = outputFiles;
  assert(script);
  assert(gzipSync(script.contents).byteLength < 64 * 1024, 'Shopify refuses a bigger extension');

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const nl = await texts('nl');
  type Answer = { status: number; json?: OrderCard; body?: string } | 'offline';
  let answers: Answer[] = [];
  const asked: string[] = [];
  /** The last answer repeats. */
  async function card(...next: Answer[]) {
    answers = next;
    asked.length = 0;
    const page = await browser.newPage();
    await page.route('https://app.example/**', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/')
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' });
      asked.push(url.pathname + url.search);
      const answer = answers[Math.min(asked.length, answers.length) - 1];
      return !answer || answer === 'offline' ? route.abort() : route.fulfill(answer);
    });
    await page.goto('https://app.example/');
    await page.evaluate((translations) => {
      Object.assign(window, {
        shopify: {
          data: { selected: [{ id: 'gid://shopify/Order/1001' }] },
          i18n: { translate: (key: string) => translations[key] },
        },
      });
    }, nl);
    await page.addScriptTag({ content: `${script?.text};orderCard.default()` });
    await page.locator('s-spinner').waitFor({ state: 'detached' });
    const shown = await page.evaluate(() => ({
      texts: [...document.querySelectorAll('s-heading, s-text, s-badge')].map((element) => element.textContent),
      images: [...document.querySelectorAll('s-thumbnail')].map((element) => element.getAttribute('src')),
      buttons: [...document.querySelectorAll('s-button')].map((element) => [
        element.textContent,
        element.getAttribute('href'),
      ]),
    }));
    await page.close();
    return shown;
  }

  assert.deepEqual(
    await card({
      status: 200,
      json: {
        purchaseId,
        designs: [
          {
            title: '10 × Heavy T-shirt',
            photo: 'https://files.example/shirt.png',
            placements: [
              { name: 'Voorkant', detail: 'Borduren · Groot', logo: 'https://files.example/logo.png' },
              { name: 'Mouw', detail: 'Borduren · Klein', badge: 'Ontwerp nodig' },
            ],
          },
        ],
        more: 'Nog 2 ontwerpen in Insignia',
      },
    }),
    {
      texts: [
        '10 × Heavy T-shirt',
        'Voorkant · Borduren · Groot',
        'Mouw · Borduren · Klein',
        'Ontwerp nodig',
        'Nog 2 ontwerpen in Insignia',
      ],
      // No link for the missing logo: Shopify then draws its placeholder instead of a broken picture.
      images: ['https://files.example/shirt.png', 'https://files.example/logo.png', null],
      buttons: [['Openen in Insignia', `app:admin/orders/${purchaseId}`]],
    },
  );
  assert.deepEqual(asked, ['/api/purchases/v1/order-card/1001?locale=nl']);
  // A 404 of the route has a text; the one of a server without the route has not.
  assert.deepEqual(await card({ status: 404, json: { message: 'Geen gepersonaliseerde artikelen', designs: [] } }), {
    texts: ['Geen gepersonaliseerde artikelen'],
    images: [],
    buttons: [],
  });
  const failed = { texts: [nl.failed], images: [], buttons: [['Openen in Insignia', 'app:admin/orders']] };
  for (const status of [401, 403, 404]) {
    assert.deepEqual(await card({ status, body: '{"code":"X"}' }), failed, `${status}`);
    assert.equal(asked.length, 1, `${status} is a definite refusal`);
  }
  const loaded = { status: 200, json: { message: 'Geen gepersonaliseerde artikelen', designs: [] } };
  for (const temporary of ['offline', { status: 409, body: '{"code":"BUSY"}' }, { status: 503, body: '' }] as const) {
    assert.deepEqual((await card(temporary, loaded)).texts, ['Geen gepersonaliseerde artikelen']);
    assert.equal(asked.length, 2);
    assert.deepEqual(await card(temporary), failed);
    assert.equal(asked.length, 2, 'one more try, never a third');
  }
});

test('each language file has every text and names its own language', async () => {
  const files = await readdir(new URL('locales/', extension));
  assert.equal(files.length, 6);
  const keys = Object.keys(await texts('en.default'));
  for (const file of files) {
    const found = await texts(file.replace('.json', ''));
    assert.deepEqual(Object.keys(found), keys, file);
    assert.equal(found.locale, file.slice(0, 2));
  }
});
