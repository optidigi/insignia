import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { type BrowserType, chromium, firefox } from 'playwright';
import type { BuyerConfig } from '../src/buyer.ts';
import { serverPort } from './support.mts';

const colorIds = ['white', 'black', 'red', 'blue', 'green', 'yellow'];
const config = {
  id: 'names-product',
  name: 'Shirt',
  description: 'Shirt',
  storeName: 'Store',
  productName: 'Shirt',
  productDescription: 'Shirt',
  basePrice: 1000,
  currency: 'USD',
  locale: 'en',
  preview: 'photo',
  maxQuantity: 100,
  artworkLater: false,
  sizes: [{ id: 'small', label: 'Small' }],
  colors: colorIds.map((id) => ({
    id,
    name: id,
    availableSizeIds: ['small'],
    images: {
      front:
        'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000"%3E%3Crect width="1000" height="1000" fill="white"/%3E%3C/svg%3E',
    },
  })),
  variantMatrix: colorIds.map((id, index) => ({
    rowId: id,
    columnId: 'small',
    variantId: String(101 + index),
    available: true,
  })),
  views: [{ id: 'front', label: 'Front', illustration: 'front' }],
  positions: [
    {
      id: 'chest',
      name: 'Chest',
      view: 'front',
      x: 50,
      y: 50,
      width: 20,
      dimensions: [10],
      sizePrices: [0],
      price: 0,
      methodIds: ['print'],
    },
  ],
  methods: [{ id: 'print', label: 'Print', surcharge: 0 }],
};
let sources: Promise<[string, string]> | undefined;
const buildSources = () =>
  (sources ??= Promise.all([
    build({
      entryPoints: [new URL('../src/designer/frame-host.ts', import.meta.url).pathname],
      bundle: true,
      write: false,
      loader: { '.css': 'text' },
      format: 'esm',
      platform: 'browser',
    }),
    build({
      entryPoints: [new URL('../src/designer/frame.tsx', import.meta.url).pathname],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      define: { 'import.meta.env.DEV': 'false' },
      jsx: 'automatic',
      jsxImportSource: 'preact',
      loader: { '.css': 'text' },
      logLevel: 'error',
    }),
  ]).then(([host, frame]) => [host.outputFiles[0]?.text ?? '', frame.outputFiles[0]?.text ?? '']));

/** The Designer opened in one customer language, as the storefront frame does. */
async function openDesigner(
  t: TestContext,
  engine: BrowserType,
  locale: string,
  wording?: unknown,
  product: object = config,
) {
  const [host, frameSource] = await buildSources();
  const html = `<!doctype html><html><body><script type="module">
 import {createDesignerFrame} from '/host.js';
 createDesignerFrame({config:${JSON.stringify({ ...product, locale })},locale:'${locale}',${wording ? `wording:${JSON.stringify(wording)},` : ''}ports:{artwork:{upload:()=>new Promise(()=>{})},cart:{commit:()=>new Promise(()=>{})}},onClose(){}});
 </script></body></html>`;
  const server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? '/', 'http://fixture.test').pathname;
      if (path === '/') {
        response.setHeader('Content-Type', 'text/html');
        response.end(html);
      } else if (path === '/host.js' || path === '/insignia-designer-frame.js') {
        response.setHeader('Content-Type', 'text/javascript');
        response.end(path === '/host.js' ? host : frameSource);
      } else if (path === '/insignia-designer.css') {
        response.setHeader('Content-Type', 'text/css');
        response.end(await readFile(new URL(`../dist${path}`, import.meta.url)));
      } else {
        response.statusCode = 404;
        response.end();
      }
    })().catch(() => {
      response.statusCode = 500;
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await engine.launch({ headless: true });
  t.after(async () => {
    await browser.close();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(`http://127.0.0.1:${serverPort(server)}/`);
  const frame = page.frameLocator('dialog > iframe');
  await frame.locator('.app').waitFor({ timeout: 10000 });
  return frame;
}

// The accessible name a screen reader or speech input user gets for each control, per customer language.
const languages = [
  { locale: 'en', overflow: '+1, All 6 options', artwork: 'Choose artwork', action: 'Choose' },
  { locale: 'nl', overflow: '+1, Alle opties (6)', artwork: 'Ontwerp kiezen', action: 'Kiezen' },
  { locale: 'de', overflow: '+1, Alle 6 Optionen', artwork: 'Motiv auswählen', action: 'Auswählen' },
  { locale: 'fr', overflow: '+1, Toutes les 6 options', artwork: 'Choisir un visuel', action: 'Choisir' },
  { locale: 'es', overflow: '+1, Las 6 opciones', artwork: 'Elegir diseño', action: 'Elegir' },
  { locale: 'it', overflow: '+1, Tutte le 6 opzioni', artwork: 'Scegli la grafica', action: 'Scegli' },
];

for (const engine of [chromium, firefox])
  for (const language of languages)
    test(`${engine.name()} ${language.locale}: the colour overflow and empty artwork controls have one clean name containing their visible text`, async (t) => {
      const frame = await openDesigner(t, engine, language.locale);
      // Visible "+1" (#414): the name starts with it.
      assert.equal((await frame.locator('.more-colors').textContent())?.trim(), '+1');
      await frame.getByRole('button', { name: language.overflow, exact: true }).waitFor({ timeout: 2000 });
      // Empty placement artwork (#415): heading and trailing action are both visible; the name says the action once.
      await frame.locator('.empty-state button').click();
      const artwork = frame.locator('.artwork-choice');
      await artwork.waitFor();
      const visible = ((await artwork.textContent()) ?? '').replaceAll(/\s+/g, ' ').toLowerCase();
      assert.ok(
        visible.includes(language.artwork.toLowerCase()) && visible.includes(language.action.toLowerCase()),
        visible,
      );
      assert.ok(
        language.artwork.toLowerCase().includes(language.action.toLowerCase()),
        'the name contains the visible action word',
      );
      await frame.getByRole('button', { name: language.artwork, exact: true }).waitFor({ timeout: 2000 });
    });

// Merchant wording can rename the heading and the action separately; a heading without the action word must keep the
// visible action in the name, so speech input still matches it (label in name, #415 review).
for (const engine of [chromium, firefox])
  test(`${engine.name()}: merchant wording without the action word in the heading keeps the action in the name`, async (t) => {
    const frame = await openDesigner(t, engine, 'en', {
      wordingVersion: '1',
      overlays: {
        en: {
          locale: 'en',
          messages: {
            'customer:artwork.chooseArtwork': { message: 'Your logo' },
            'customer:artwork.choose': { message: 'Upload' },
          },
        },
      },
    });
    await frame.locator('.empty-state button').click();
    await frame.locator('.artwork-choice').waitFor();
    await frame.getByRole('button', { name: 'Your logo Upload', exact: true }).waitFor({ timeout: 2000 });
  });

// Shopify gives a product without variants one technical variant, `Title: Default Title` (#1167). Both published
// setups: the selected one, and the older one whose rows are built from the variants.
const rect = { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.3 };
const published: BuyerConfig = {
  version: 'm7-config-v1',
  productId: '111',
  revisionId: 'revision',
  contentHash: 'a'.repeat(64),
  title: 'Tote bag',
  shopCurrency: 'USD',
  methods: [{ id: 'print', label: 'Print' }],
  placements: [
    { id: 'front', label: 'Front', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: true },
  ],
  steps: [{ id: 'small', label: 'Small' }],
  options: [],
  variants: [
    {
      id: '222',
      label: 'Default Title',
      available: true,
      selectedOptions: [{ name: 'Title', value: 'Default Title' }],
      baseUnitMinor: '2000',
    },
  ],
  geometry: {
    version: 'm5-geometry-v1',
    views: [
      {
        id: 'front',
        image: { revisionId: 'photo', width: 1000, height: 1000 },
        variantImages: [],
        placements: [{ id: 'front', rect }],
      },
    ],
    steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 50, height: 50 } }],
  },
  imageUrls: { photo: 'https://example.test/photo.png' },
  ready: true,
  decorationPrices: [{ placementId: 'front', methodId: 'print', stepId: 'small', minor: '350' }],
};
const selected = {
  ...published,
  stepBindings: [{ placementId: 'front', sizeId: 'small', stepId: 'small' }],
  selectedSetup: {
    version: 'selected-product-setup-v1',
    methodBindings: {},
    product: {
      id: 'gid://shopify/Product/111',
      title: 'Tote bag',
      images: [{ id: 'photo', url: 'https://example.test/photo.png', width: 1000, height: 1000, alt: '' }],
      methods: [{ id: 'print', name: 'Print', pricing: 'product', amount: '' }],
      views: [
        {
          id: 'front',
          name: 'front',
          imageUrl: 'https://example.test/photo.png',
          imageWidth: 1000,
          imageHeight: 1000,
          placements: [
            {
              id: 'front',
              name: 'Front',
              rect,
              widthCm: '',
              heightCm: '',
              methodIds: ['print'],
              sizes: [{ id: 'small', name: 'Small', widthPercent: '50', prices: {} }],
              logoLaterAllowed: true,
              customPlacementAllowed: false,
            },
          ],
        },
      ],
    },
  },
} as BuyerConfig;
const setups = { selected, older: published };
let publishedModule: Promise<typeof import('../src/designer/published.ts')> | undefined;
/** The Designer's real mapping of a published setup. */
const mapped = async (source: BuyerConfig) => {
  publishedModule ??= (async () => {
    const compiled = await build({
      entryPoints: [new URL('../src/designer/published.ts', import.meta.url).pathname],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
    });
    const directory = await mkdtemp(join(tmpdir(), 'insignia-names-'));
    const file = join(directory, 'published.mjs');
    await writeFile(file, compiled.outputFiles[0]?.text ?? '');
    const loaded = await import(pathToFileURL(file).href);
    await rm(directory, { recursive: true, force: true });
    return loaded;
  })();
  return (await publishedModule).buildBuyerDesigner(source, { locale: 'en', storeName: 'Store' });
};

test('a saved draft or cart line of a product without variants reopens and saves exactly as before (#1167)', async () => {
  const group = {
    productId: '111',
    configRevisionId: 'revision',
    revisionContentHash: 'a'.repeat(64),
    design: {
      placements: [
        {
          placementId: 'front',
          methodId: 'print',
          stepId: 'small',
          artwork: { kind: 'deferred' as const, intentId: 'intent' },
        },
      ],
      options: [],
    },
    variants: [{ variantId: '222', quantity: 3 }],
  };
  // The quantity keys written out: they are derived from the option and must not move.
  const code = (text: string) => [...text].map((char) => char.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  const option = code('[["Title","Default Title"]]');
  const point = [...'variant:222'].map((char) => char.charCodeAt(0).toString(16).padStart(6, '0')).join('');
  const keys = { selected: `row_${code('[]')}:column_${option}`, older: `id-${point}:column_${code('[]')}` };
  for (const name of ['selected', 'older'] as const) {
    const designer = await mapped(setups[name]);
    const design = designer.restore(group, 'design');
    assert.deepEqual(design.quantities, { [keys[name]]: 3 });
    assert.equal(JSON.stringify(designer.desired(design)), JSON.stringify(group));
  }
});

const quantityNames = {
  en: ['Tote bag quantity', 'Decrease Tote bag quantity', 'Increase Tote bag quantity'],
  nl: ['Aantal voor Tote bag', 'Aantal voor Tote bag verlagen', 'Aantal voor Tote bag verhogen'],
  de: ['Menge für Tote bag', 'Menge für Tote bag verringern', 'Menge für Tote bag erhöhen'],
  fr: ['Quantité pour Tote bag', 'Diminuer Quantité pour Tote bag', 'Augmenter Quantité pour Tote bag'],
  es: ['Cantidad de Tote bag', 'Reducir Cantidad de Tote bag', 'Aumentar Cantidad de Tote bag'],
  it: ['Quantità di Tote bag', 'Riduci Quantità di Tote bag', 'Aumenta Quantità di Tote bag'],
};
for (const [locale, names] of Object.entries(quantityNames))
  for (const [setup, source] of Object.entries(setups).filter(([setup]) => setup === 'selected' || locale === 'en'))
    test(`${locale}, ${setup} setup: a product without variants shows no option name, and its quantity has a clear one`, async (t) => {
      const { config } = await mapped(source);
      for (const color of config.colors)
        color.images = {
          [config.views[0]?.id ?? '']: 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg"/%3E',
        };
      const frame = await openDesigner(t, chromium, locale, undefined, config);
      const clean = async (step: number) => {
        await frame.locator(`.app[data-step="${step}"]`).waitFor();
        const shown = await frame
          .locator('.app')
          .evaluate((app) =>
            [
              app.textContent,
              ...[...app.querySelectorAll('[aria-label], [alt], [title]')].flatMap((element) =>
                ['aria-label', 'alt', 'title'].map((name) => element.getAttribute(name)),
              ),
            ].join('\n'),
          );
        assert.doesNotMatch(shown, /Title|Selection/);
      };
      await frame.locator('.empty-state button').click();
      await frame.locator('.artwork-choice').click();
      await frame.locator('.later-button').click();
      await clean(0);
      assert.equal(await frame.locator('.color-section').count(), 0);
      await frame.locator('.panel-footer .primary-button').click();
      await clean(1);
      const [field, decrease, increase] = names;
      await frame.getByRole('button', { name: decrease, exact: true }).waitFor();
      await frame.getByRole('button', { name: increase, exact: true }).click();
      const input = frame.getByRole('textbox', { name: field, exact: true });
      assert.equal(await input.inputValue(), '1');
      await input.fill('2.5');
      await frame.locator('.panel-footer .primary-button').click();
      await clean(1);
      // The summary takes focus a frame after the refused click; text typed before that would be lost.
      await frame.locator('.validation-summary:focus').waitFor();
      await input.fill('3');
      await frame.locator('.panel-footer .primary-button').click();
      await clean(2);
      assert.equal(await frame.locator('.review-option-name').innerText(), 'Tote bag');
      assert.equal(await frame.locator('.review-size-list').count(), 0);
    });

// An older setup shows each variant as a row of its own, so its only column has no name in Shopify.
for (const [locale, word] of Object.entries({
  en: 'Selection',
  nl: 'Selectie',
  de: 'Auswahl',
  fr: 'Sélection',
  es: 'Selección',
  it: 'Selezione',
}))
  test(`${locale}: an older setup with one real option names its only column in the buyer's language`, async (t) => {
    const variant = published.variants[0]!;
    const { config } = await mapped({
      ...published,
      variants: ['Red', 'Blue'].map((value, index) => ({
        ...variant,
        id: `${222 + index}`,
        label: value,
        selectedOptions: [{ name: 'Color', value }],
      })),
    } as BuyerConfig);
    const frame = await openDesigner(t, chromium, locale, undefined, config);
    await frame.locator('.empty-state button').click();
    await frame.locator('.artwork-choice').click();
    await frame.locator('.later-button').click();
    await frame.locator('.panel-footer .primary-button').click();
    const input = frame.locator('.app[data-step="1"] input[inputmode="numeric"]').first();
    const name = (await input.getAttribute('aria-label')) ?? '';
    assert.ok(name.includes('Red') && name.includes(word), name);
    await input.fill('2');
    await frame.locator('.panel-footer .primary-button').click();
    assert.equal(await frame.locator('.app[data-step="2"] .review-size-list dt').innerText(), word);
    if (locale !== 'en') assert.doesNotMatch(await frame.locator('.app').innerText(), /\bSelection\b/);
  });
