import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { PurchaseListViewSchema } from '@insignia/contracts';
import type { Frame, Page } from 'playwright';
import { assertAccessible, assertMenusAnnounced } from './support/accessibility.mts';
import { browserFixture, preferences, routePolaris } from './support/selected-browser.mts';

/** Built Home and storefront-setup pages against synthetic Shopify theme and store reads. */

type Embed = 'active' | 'available' | 'off' | 'manual-block' | 'unreadable' | 'rejected';
type GuideStep = 'product' | 'storefront' | 'test' | 'order-card';

const embedOff = { handle: 'cart-repair', target: 'body', status: 'available', activations: [] };
const manualBlock = { handle: 'customize', target: 'section', status: 'available', activations: [] };
const embedRead = {
  /** The embed and the manual block are both surely off; `available` says nothing about the block. */
  off: [{ type: 'theme_app_extension', activations: [embedOff, manualBlock] }],
  'manual-block': [
    {
      type: 'theme_app_extension',
      activations: [
        embedOff,
        {
          ...manualBlock,
          status: 'active',
          activations: [{ target: 'template--1/main/block', themeId: 'gid://shopify/OnlineStoreTheme/123' }],
        },
      ],
    },
  ],
  active: [
    {
      type: 'theme_app_extension',
      activations: [
        {
          handle: 'cart-repair',
          target: 'body',
          status: 'active',
          activations: [{ target: 'theme/123', themeId: 'gid://shopify/OnlineStoreTheme/123' }],
        },
      ],
    },
  ],
  available: [
    {
      type: 'theme_app_extension',
      activations: [{ handle: 'cart-repair', target: 'body', status: 'available', activations: [] }],
    },
  ],
  unreadable: null,
  rejected: 'reject',
} as const;

const product = (state: 'not_configured' | 'draft' | 'published') => ({
  id: 'gid://shopify/Product/111',
  title: 'Organic cotton T-shirt',
  imageUrl: null,
  configurationSummary: { state },
});
const testOrder = {
  version: 'm8-purchase-v1',
  isTest: true,
  purchaseId: 'd841ee12-2075-4101-b3bc-429ad31a4059',
  orderId: 'gid://shopify/Order/1',
  orderName: '#1001',
  orderCreatedAt: '2026-11-13T12:00:00Z',
  currency: 'USD',
  exponent: 2,
  originalTotalMinor: '4500',
  firstPaidAt: null,
  financialStatus: 'PENDING',
  cancelledAt: null,
  exceptions: [],
  canUploadArtwork: true,
  canShareCustomerArtwork: false,
  artworkVersion: 0,
  artworkState: 'PENDING_ARTWORK',
  refunds: [],
  lines: [
    {
      orderLineId: 'line1',
      title: 'Purchased shirt',
      variantTitle: 'Blue / M',
      productId: '111',
      variantId: '11',
      quantity: 2,
      unitPriceMinor: '4500',
    },
  ],
  groups: [],
  artworkEvents: [],
};
const ordersPage = (items: unknown[]) =>
  PurchaseListViewSchema.parse({ version: 'm8-purchase-list-v1', items, nextCursor: null, timeZone: 'UTC' });
const statistics = {
  version: 'purchase-statistics-v1',
  timeZone: 'UTC',
  periodDays: 30,
  observedAt: '2026-11-14T10:00:00Z',
  available: true,
  series: [],
};

type PickerDouble = {
  pickerCalls: unknown[];
  answerPicker(selection?: { id: string }[] | 'fails'): void;
};
const answerPicker = (page: Page, selection?: { id: string }[] | 'fails') =>
  page.evaluate((value) => (window as unknown as PickerDouble).answerPicker(value), selection);
const pickerCalls = (page: Page) => page.evaluate(() => (window as unknown as PickerDouble).pickerCalls);

async function openMerchantPage(
  t: Parameters<typeof browserFixture>[0],
  path: string,
  scenario: {
    embed: Embed;
    product?: 'not_configured' | 'draft' | 'published';
    /** How long ago the store's first product went live. */
    liveForHours?: number;
    /** The database-only setup-status read is unavailable. */
    setupStatusFails?: boolean;
    /** The setup-status read never answers. */
    setupStatusHangs?: boolean;
    /** The product list answers 503, or never; `catalog-fails` is a 503 for the store's whole catalog only. */
    products?: 'fail' | 'hang' | 'catalog-fails';
    /** The store's catalog is empty. */
    noProducts?: true;
    /** App Bridge has a resource picker: a test double that records its calls and waits for `answerPicker`. */
    picker?: true;
    /** The merchant put the setup guide away earlier. */
    guideDismissed?: true;
    /** Receives the body of every saved guidance command. */
    saves?: unknown[];
    acknowledged?: GuideStep[];
    orders?: 'none' | 'test-only' | 'fail';
    lookingForOrders?: true;
    locale?: string;
    /** The staff member's regional format, and whether App Bridge has it at once or after `answerRegional`. */
    regional?: { locale: string; arrives: 'early' | 'late' };
    viewport?: { width: number; height: number };
    /** Every admin read answers 403;
     * `products` leaves orders readable, as for staff with order access only. */
    readDenied?: boolean | 'products';
    /** As the products answer tells it. */
    canEdit?: boolean;
    /** The first N preference reads answer 503, as while a fresh install's offline token is still being set up. */
    preferencesUnavailable?: number;
    /** The billing read's answer; `fail` is a 503. Defaults to an allowed plan. */
    billing?: Record<string, unknown> | 'fail';
    /** The setup-status read names a new store's Function wait (spec §6.2). */
    storePreparingUntil?: string;
    /** The same, but only once Home has asked to start the wait, as on a new store's first view. */
    storePreparedUntil?: string;
    /** Asking to start the wait fails, after the read answered. */
    prepareFails?: boolean;
    /** Open the page in a frame of another origin, as Shopify Admin does. Read it through `appFrame`. */
    embedded?: boolean;
  },
): Promise<Page> {
  const { source, server, browser } = await browserFixture(t);
  const page = await browser.newPage();
  if (scenario.viewport) await page.setViewportSize(scenario.viewport);
  page.setDefaultTimeout(10000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'Merchant page must not throw unhandled browser errors'));
  await page.addInitScript(
    ({ read, locale, regional, picker }) => {
      // Record top-level navigations instead of leaving the synthetic admin.
      const opened: [string, string][] = [];
      Object.assign(window, { openedForTest: opened });
      const host = window as unknown as PickerDouble;
      host.pickerCalls = [];
      window.open = (url, target) => {
        opened.push([String(url), String(target)]);
        return null;
      };
      const answered =
        regional?.arrives === 'late'
          ? new Promise((resolve) => document.addEventListener('test:regional', resolve, { once: true }))
          : undefined;
      window.shopify = {
        config: {
          shop: 'example.myshopify.com',
          ...(regional ? { locale: regional.arrives === 'early' ? regional.locale : locale } : {}),
        },
        ...(regional
          ? {
              user: async () => {
                await answered;
                return { locale: regional.locale };
              },
            }
          : {}),
        idToken: async () => 'synthetic-home-guide',
        ...(picker
          ? {
              resourcePicker: (options: unknown) => {
                host.pickerCalls.push(options);
                return new Promise((resolve, reject) => {
                  host.answerPicker = (selection) =>
                    selection === 'fails' ? reject(new Error('No picker')) : resolve(selection);
                });
              },
            }
          : {}),
        app: {
          extensions: async () => {
            if (read === 'reject') throw new Error('Synthetic App Bridge failure');
            return read;
          },
        },
      };
    },
    { read: embedRead[scenario.embed], locale: scenario.locale, regional: scenario.regional, picker: scenario.picker },
  );
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === server.base ? route.continue() : route.abort('blockedbyclient'),
  );
  if (scenario.embedded) await embedInAdmin(page);
  await routePolaris(page, source);
  await page.route('https://cdn.shopify.com/shopifycloud/app-bridge.js', (route) => route.fulfill({ body: '' }));
  await page.route('https://cdn.shopify.com/static/fonts/**', (route) => route.fulfill({ body: '' }));
  let guidance = { dismissed: scenario.guideDismissed ?? false, completedSteps: scenario.acknowledged ?? [] };
  let guidanceVersion = 0;
  let unavailable = scenario.preferencesUnavailable ?? 0;
  await page.route('**/api/admin/preferences', (route) => {
    if (route.request().method() === 'GET' && unavailable > 0) {
      unavailable--;
      return route.fulfill({ status: 503, json: { error: 'Store preferences unavailable' } });
    }
    if (route.request().method() === 'POST') {
      const command = route.request().postDataJSON();
      scenario.saves?.push(command);
      guidance = command.guidance;
      guidanceVersion++;
      return route.fulfill({
        json: {
          kind: 'saved',
          preferences: { ...preferences, guidanceVersion: String(guidanceVersion), guidance },
        },
      });
    }
    return route.fulfill({ json: { ...preferences, guidanceVersion: String(guidanceVersion), guidance } });
  });
  await page.route(/\/api\/admin\/products(\?.*)?$/, (route) => {
    if (scenario.products === 'hang') return;
    if (scenario.products === 'fail') return route.fulfill({ status: 503, json: { error: 'Products unavailable' } });
    const state = scenario.product ?? 'not_configured';
    const drafts = new URL(route.request().url()).searchParams.get('configuration') === 'draft';
    if (!drafts && scenario.products === 'catalog-fails')
      return route.fulfill({ status: 503, json: { error: 'Products unavailable' } });
    const listed = !scenario.noProducts && (!drafts || state === 'draft');
    return route.fulfill({
      json: { products: listed ? [product(state)] : [], nextCursor: null, canEdit: scenario.canEdit },
    });
  });
  // Publication comes from Insignia's database, not from paging the Shopify catalog.
  await page.route(/\/api\/admin\/setup-status$/, (route) =>
    scenario.setupStatusHangs
      ? undefined
      : scenario.setupStatusFails || (scenario.prepareFails && route.request().method() === 'POST')
        ? route.fulfill({ status: 503, json: { error: 'Setup status unavailable' } })
        : route.fulfill({
            json: {
              hasPublishedProduct: scenario.product === 'published',
              ...(scenario.liveForHours === undefined
                ? {}
                : { firstPublishedAt: new Date(Date.now() - scenario.liveForHours * 3_600_000).toISOString() }),
              ...(scenario.storePreparingUntil ? { storePreparingUntil: scenario.storePreparingUntil } : {}),
              ...(scenario.storePreparedUntil && route.request().postDataJSON()?.action === 'prepare'
                ? { storePreparingUntil: scenario.storePreparedUntil }
                : {}),
            },
          }),
  );
  await page.route(/\/api\/admin\/billing$/, (route) =>
    scenario.billing === 'fail'
      ? route.fulfill({ status: 503, json: { error: 'Billing status unavailable' } })
      : route.fulfill({ json: scenario.billing ?? { newActionsAllowed: true } }),
  );
  await page.route(/\/api\/purchases\/v1\/statistics$/, (route) => route.fulfill({ json: statistics }));
  await page.route(/\/api\/purchases\/v1\?/, (route) =>
    scenario.orders === 'fail'
      ? route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE' } } })
      : route.fulfill({
          json: {
            ...ordersPage(scenario.orders === 'test-only' ? [testOrder] : []),
            ...(scenario.lookingForOrders && { lookingForOrders: true }),
          },
        }),
  );
  // Registered last, so it answers before every route above.
  if (scenario.readDenied)
    await page.route(scenario.readDenied === 'products' ? /\/api\/admin\// : /\/api\/(admin|purchases)\//, (route) =>
      route.fulfill({
        status: 403,
        json:
          scenario.readDenied === 'products'
            ? { error: 'Read permission required', code: 'READ_PERMISSION_REQUIRED' }
            : { error: 'Shop mismatch' },
      }),
    );
  const url = `${server.base}${path}${scenario.locale ? `?locale=${scenario.locale}` : ''}`;
  await page.goto(scenario.embedded ? `${adminHost}?app=${encodeURIComponent(url)}` : url);
  return page;
}

const adminHost = 'https://admin.shopify.com/store/example/apps/insignia';

/**
 * Serves a stand-in for Shopify Admin: a title bar in the parent page and the app in a frame of another origin. Like
 * App Bridge, the title bar button only clicks the app's hidden `secondary-actions` button; focus stays in the parent.
 */
async function embedInAdmin(page: Page) {
  // Chromium asks before a public origin may load this machine's server.
  await page.context().grantPermissions(['local-network-access'], { origin: new URL(adminHost).origin });
  await page.route(`${adminHost}*`, (route) => {
    const app = new URL(route.request().url()).searchParams.get('app');
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><title>Shopify</title><button id="title-bar">Setup guide</button>
        <iframe allow="local-network-access" src="${app}" width="1200" height="600"></iframe>
        <script>document.getElementById('title-bar').addEventListener('click', () =>
          document.querySelector('iframe').contentWindow.postMessage('title-bar-action', '*'));</script>`,
    });
  });
  await page.addInitScript(() => {
    if (window.top === window) return;
    window.addEventListener('message', ({ data }) => {
      if (data === 'title-bar-action')
        document.querySelector<HTMLElement>('s-page > s-button[slot="secondary-actions"]')?.click();
    });
  });
}

const focusedIn = (app: Frame) => app.evaluate(() => `focus is on ${document.activeElement?.outerHTML.slice(0, 120)}`);

function appFrame(page: Page): Frame {
  const [frame] = page.mainFrame().childFrames();
  assert.ok(frame, 'the app is open in the admin frame');
  return frame;
}

const stepCheckbox = (page: Page | Frame, label: string) => page.getByRole('checkbox', { name: label });

test('Home guide ticks the theme and published-product steps from the same store state the setup page reports', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'published' });
  await page.getByText('2 of 4 complete', { exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Get started with Insignia' }).count(), 1);
  const test = stepCheckbox(page, 'Mark customer test as complete');
  await test.click({ trial: true }); // waits until the merchant's preferences are loaded and editable
  const product = stepCheckbox(page, 'Complete: product setup (detected from your store)');
  const storefront = stepCheckbox(page, 'Complete: storefront connection (detected from your store)');
  assert.equal(await product.isChecked(), true);
  assert.equal(await storefront.isChecked(), true);
  assert.equal(await product.isDisabled(), true, 'an observed fact is not a manual acknowledgement');
  assert.equal(await storefront.isDisabled(), true);
  assert.equal(await test.isChecked(), false, 'a customer test is only ever acknowledged by the merchant');
  assert.equal(await test.isDisabled(), false);
  assert.equal(
    await page.getByText('Detected from your store', { exact: true }).count(),
    2,
    'visible note per locked step',
  );
  assert.equal(await storefront.evaluate((box) => getComputedStyle(box).cursor), 'default', 'locked is not clickable');
  assert.equal(await page.getByText('Connect your theme', { exact: true }).count(), 1, 'step title stays listed');
  assert.equal(await page.getByRole('link', { name: 'Open theme setup' }).count(), 0, 'no theme action when connected');
});

test('Home guide leaves the theme step open while the embed is disabled and the product step open until published', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'available', product: 'draft' });
  await page.getByText('0 of 4 complete', { exact: true }).waitFor();
  const storefront = stepCheckbox(page, 'Mark storefront connection as complete');
  await storefront.click({ trial: true }); // enabled: the merchant can still acknowledge an open step
  assert.equal(await storefront.isChecked(), false);
  assert.equal(await stepCheckbox(page, 'Mark product setup as complete').isChecked(), false);
});

test('Home guide never ticks the theme step from an unreadable theme check and keeps manual acknowledgements', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'unreadable',
    product: 'published',
    acknowledged: ['storefront'],
  });
  await page.getByText('2 of 4 complete', { exact: true }).waitFor();
  const storefront = stepCheckbox(page, 'Mark storefront connection as incomplete');
  assert.equal(await storefront.isChecked(), true);
  await storefront.click({ trial: true }); // enabled: a merchant-acknowledged step can be reopened
});

test('Home guide completes when every step is observed or acknowledged', { timeout: 30000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    product: 'published',
    acknowledged: ['test', 'order-card'],
  });
  await page.getByRole('heading', { name: 'Setup guide complete' }).waitFor();
  await page.getByText('4 of 4 complete', { exact: true }).waitFor();
});

test('storefront setup asks for a theme save only while a theme change is still needed', {
  timeout: 30000,
}, async (t) => {
  const save = 'Save theme changes in Shopify.';
  const needed = await openMerchantPage(t, '/admin/settings/storefront', { embed: 'available' });
  await needed.getByText('Not enabled', { exact: true }).first().waitFor();
  assert.equal(
    await needed.getByText(save, { exact: true }).count(),
    1,
    'adding the embed is saved in the theme editor',
  );

  const done = await openMerchantPage(t, '/admin/settings/storefront', { embed: 'active' });
  await done.getByText('Enabled', { exact: true }).first().waitFor();
  assert.equal(await done.getByText(save, { exact: true }).count(), 0, 'nothing to save when everything is enabled');

  const unknown = await openMerchantPage(t, '/admin/settings/storefront', { embed: 'unreadable' });
  await unknown.getByText('Theme setup needs a manual check', { exact: true }).waitFor();
  assert.equal(await unknown.getByText(save, { exact: true }).count(), 0, 'no save request from an unverified state');
});

test('storefront setup links the optional customization block to its Shopify app block deep link', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/settings/storefront', { embed: 'active' });
  await page.getByText('Enabled', { exact: true }).first().waitFor();
  const link = page.locator('s-link', { hasText: 'Add the customization block' });
  assert.equal(await link.count(), 1);
  const href = new URL((await link.getAttribute('href')) ?? '');
  assert.equal(href.pathname, '/admin/themes/current/editor');
  assert.equal(href.searchParams.get('template'), 'product');
  assert.match(href.searchParams.get('addAppBlockId') ?? '', /^[a-f0-9]{32}\/customize$/);
  assert.equal(href.searchParams.get('target'), 'mainSection');
});

test('Home order tiles say that test orders count and cancelled orders do not, in every bundled language', {
  timeout: 60000,
}, async (t) => {
  const expected: Record<string, [string, string]> = {
    en: [
      'Orders containing at least one Insignia design. Test orders are counted; canceled orders are not.',
      'Total quantity of customized items ordered. Test orders are counted; canceled orders are not.',
    ],
    nl: [
      'Bestellingen met ten minste één Insignia-ontwerp. Testbestellingen tellen mee; geannuleerde bestellingen niet.',
      'Totaal aantal bestelde artikelen met personalisatie. Testbestellingen tellen mee; geannuleerde bestellingen niet.',
    ],
    de: [
      'Bestellungen mit mindestens einer Insignia-Gestaltung. Testbestellungen werden mitgezählt, stornierte Bestellungen nicht.',
      'Gesamtzahl der bestellten Artikel mit Produktanpassungen. Testbestellungen werden mitgezählt, stornierte Bestellungen nicht.',
    ],
    fr: [
      'Commandes contenant au moins une personnalisation Insignia. Les commandes de test sont comptabilisées, les commandes annulées ne le sont pas.',
      'Quantité totale d’articles personnalisés commandés. Les commandes de test sont comptabilisées, les commandes annulées ne le sont pas.',
    ],
    es: [
      'Pedidos que contienen al menos una personalización de Insignia. Los pedidos de prueba se cuentan; los cancelados, no.',
      'Cantidad total de artículos personalizados pedidos. Los pedidos de prueba se cuentan; los cancelados, no.',
    ],
    it: [
      'Ordini che contengono almeno una personalizzazione Insignia. Gli ordini di prova vengono conteggiati, quelli annullati no.',
      'Quantità totale di articoli personalizzati ordinati. Gli ordini di prova vengono conteggiati, quelli annullati no.',
    ],
  };
  for (const [locale, definitions] of Object.entries(expected)) {
    const page = await openMerchantPage(t, '/admin/home', {
      embed: 'active',
      product: 'published',
      orders: 'test-only',
      locale,
    });
    await page.locator('s-tooltip').first().waitFor({ state: 'attached' });
    const shown = (await page.locator('s-tooltip').allTextContents()).map((text) => text.trim());
    assert.deepEqual(shown.slice(0, 2), definitions, locale);
    const downloadedScripts = await page.evaluate(() => [
      ...new Set(
        performance
          .getEntriesByType('resource')
          .map(({ name }) => new URL(name))
          .filter((url) => url.origin === location.origin)
          .flatMap(({ pathname }) => /^\/_astro\/([\w.-]+\.js)$/.exec(pathname)?.[1] ?? []),
      ),
    ]);
    const downloadedLanguages = downloadedScripts.flatMap(
      (name) => /^admin-(de|es|fr|it|nl)\.[^.]+\.js$/.exec(name)?.[1] ?? [],
    );
    assert.deepEqual(downloadedLanguages, locale === 'en' ? [] : [locale]);
    if (locale === 'en') {
      const assets = await Promise.all(
        downloadedScripts.map((name) => readFile(new URL(`../../dist/client/_astro/${name}`, import.meta.url))),
      );
      const bytes = assets.reduce((sum, asset) => sum + gzipSync(asset, { level: 9 }).length, 0);
      t.diagnostic(`English Home local JavaScript: ${bytes} gzip bytes`);
      assert.ok(bytes > 0 && bytes <= 200 * 1024, 'English Home must stay within its local JavaScript budget');
    }
    await page.close();
  }
});

test('a recorded order, even a test order, ticks the test step; without one it stays a manual step', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    product: 'published',
    acknowledged: ['order-card'],
    orders: 'test-only',
  });
  await page.getByRole('heading', { name: 'Setup guide complete' }).waitFor();
  await page.getByText('4 of 4 complete', { exact: true }).waitFor();
  await assertMenusAnnounced(page, ['Last 30 days']);
  await page.getByRole('button', { name: 'Show getting started guide' }).click();
  const test = stepCheckbox(page, 'Complete: customer test (detected from your store)');
  assert.equal(await test.isChecked(), true);
  assert.equal(await test.isDisabled(), true, 'an observed order is not a manual acknowledgement');

  const none = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'published', orders: 'none' });
  await none.getByText('2 of 4 complete', { exact: true }).waitFor();
  assert.equal(await stepCheckbox(none, 'Mark customer test as complete').isChecked(), false);
});

test('a published product beyond the first catalog page still ticks the product step', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'available',
    product: 'published',
  });
  await page.getByText('1 of 4 complete', { exact: true }).waitFor();
  assert.equal(await stepCheckbox(page, 'Complete: product setup (detected from your store)').isChecked(), true);
});

test('a rejected theme read leaves the theme step open without breaking the rest of Home', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'rejected', product: 'published' });
  await page.getByText('1 of 4 complete', { exact: true }).waitFor();
  assert.equal(await stepCheckbox(page, 'Mark storefront connection as complete').isChecked(), false);
});

test('completing Home guidance with the keyboard saves the acknowledgement and returns focus to the guide', {
  timeout: 30000,
}, async (t) => {
  const saves: unknown[] = [];
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    product: 'published',
    acknowledged: ['order-card'],
    saves,
  });
  await page.getByText('3 of 4 complete', { exact: true }).waitFor();
  const check = stepCheckbox(page, 'Mark customer test as complete');
  await check.click({ trial: true }); // preferences loaded
  await page.getByRole('button', { name: 'Connect your theme', exact: true }).focus();
  await page.keyboard.press('Tab');
  assert.ok(await check.evaluate((element) => element.matches(':focus-visible')));
  await page.keyboard.press('Space');
  await page.getByText('4 of 4 complete', { exact: true }).waitFor();
  await check.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Show getting started guide' }).and(page.locator(':focus-within')).waitFor();
  assert.equal(saves.length, 1);
  const [command] = saves as { action: string; guidance: { completedSteps: string[] } }[];
  assert.equal(command?.action, 'guidance');
  assert.deepEqual(command?.guidance.completedSteps, ['test', 'order-card']);
});

for (const press of ['keyboard', 'mouse'] as const)
  test(`restoring the guide from Shopify's title bar with the ${press} moves focus to the guide's toggle`, {
    timeout: 30000,
  }, async (t) => {
    const page = await openMerchantPage(t, '/admin/home', {
      embed: 'active',
      product: 'published',
      acknowledged: ['order-card'],
      orders: 'test-only',
      embedded: true,
    });
    const app = appFrame(page);
    await app.getByText('4 of 4 complete', { exact: true }).waitFor();
    await app.getByRole('button', { name: 'Dismiss getting started' }).focus();
    await page.keyboard.press('Enter');
    await app.getByRole('button', { name: 'Dismiss getting started' }).waitFor({ state: 'detached' });
    await app.locator('s-page > s-button[slot="secondary-actions"]').waitFor({ state: 'attached' });

    const titleBar = page.getByRole('button', { name: 'Setup guide' });
    // Focus entering the app again makes Home read the store again; that read must not take the focus away.
    const reread = page.waitForResponse(/\/api\/purchases\/v1\/statistics$/);
    if (press === 'mouse') await titleBar.click();
    else {
      await titleBar.focus();
      await page.keyboard.press('Enter');
    }
    await reread;
    const toggle = app.getByRole('button', { name: 'Show getting started guide' });
    await toggle.waitFor();
    await page.waitForTimeout(300);
    assert.equal(await toggle.and(app.locator(':focus')).count(), 1, await focusedIn(app));
    await page.keyboard.press('Enter');
    await app.getByRole('button', { name: 'Hide getting started guide' }).and(app.locator(':focus')).waitFor();
  });

test('completing the guide inside Shopify Admin keeps focus on the toggle, also after visiting the title bar', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    product: 'published',
    acknowledged: ['order-card'],
    embedded: true,
  });
  const app = appFrame(page);
  const check = stepCheckbox(app, 'Mark customer test as complete');
  await check.click({ trial: true }); // preferences loaded
  await check.focus();
  await page.keyboard.press('Space');
  const toggle = app.getByRole('button', { name: 'Show getting started guide' });
  await toggle.and(app.locator(':focus')).waitFor();
  await page.getByRole('button', { name: 'Setup guide' }).focus();
  const reread = page.waitForResponse(/\/api\/purchases\/v1\/statistics$/);
  await toggle.focus();
  await reread;
  await page.waitForTimeout(300);
  assert.equal(await toggle.and(app.locator(':focus')).count(), 1, await focusedIn(app));
});

test('the test step offers an explicit Mark as done, and testing stays available once done', {
  timeout: 30000,
}, async (t) => {
  const saves: unknown[] = [];
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    product: 'published',
    acknowledged: ['order-card'],
    saves,
  });
  await page.getByText('3 of 4 complete', { exact: true }).waitFor();
  await stepCheckbox(page, 'Mark customer test as complete').click({ trial: true }); // preferences loaded
  assert.match(
    (await page.getByRole('link', { name: 'Test a product' }).getAttribute('href')) ?? '',
    /^\/admin\/products(?:\?|$)/,
  );
  await page.getByRole('button', { name: 'Mark as done', exact: true }).click();
  await page.getByText('4 of 4 complete', { exact: true }).waitFor();
  const [command] = saves as { guidance: { completedSteps: string[] } }[];
  assert.deepEqual(command?.guidance.completedSteps, ['test', 'order-card']);
  // The completed guide can be reopened: the test is still there, the done button is not.
  await page.getByRole('button', { name: 'Show getting started guide' }).click();
  await page.getByRole('button', { name: 'Test a customization' }).click();
  await page.getByRole('link', { name: 'Test a product' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Mark as done', exact: true }).count(), 0);
  assert.equal(await stepCheckbox(page, 'Mark customer test as incomplete').isChecked(), true);
});

test('the order card step opens Shopify orders and is done once the merchant says so', {
  timeout: 30000,
}, async (t) => {
  const saves: unknown[] = [];
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    product: 'published',
    orders: 'test-only',
    saves,
  });
  await page.getByText('3 of 4 complete', { exact: true }).waitFor();
  // With orders the guide starts closed.
  await page.getByRole('button', { name: 'Show getting started guide' }).click();
  await stepCheckbox(page, 'Mark order card as complete').click({ trial: true }); // preferences loaded
  const open = page.locator('s-button[href="shopify://admin/orders"]');
  await open.waitFor();
  assert.equal(await open.getAttribute('target'), '_top');
  await page.getByRole('button', { name: 'Mark as done', exact: true }).click();
  await page.getByText('4 of 4 complete', { exact: true }).waitFor();
  const [command] = saves as { guidance: { completedSteps: string[] } }[];
  assert.deepEqual(command?.guidance.completedSteps, ['order-card']);
});

test('Mark as done is not offered before the store can be tested', { timeout: 30000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'available', product: 'published' });
  await page.getByText('1 of 4 complete', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Test a customization' }).click();
  await page.getByText('Publish a customized product and finish theme setup before testing.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Mark as done', exact: true }).count(), 0);
});

test('Home reads its newest drafts, and asks for the store’s products only when nothing is set up', {
  timeout: 30000,
}, async (t) => {
  for (const [product, expected] of [
    ['published', ['?configuration=draft&limit=3']],
    ['draft', ['?configuration=draft&limit=3']],
    ['not_configured', ['?configuration=draft&limit=3', '?limit=1']],
  ] as const) {
    const page = await openMerchantPage(t, '/admin/home', { embed: 'active', product });
    const settled = page.getByText(product === 'published' ? '2 of 4 complete' : '1 of 4 complete', { exact: true });
    await settled.waitFor();
    const reads: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/api/admin/products') reads.push(url.search);
    });
    await page.reload();
    await settled.waitFor();
    assert.deepEqual(reads, expected, product);
  }
});

test('Home keeps its guide when it cannot tell whether the store has products', { timeout: 30000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'available', products: 'catalog-fails' });
  await page.getByText('0 of 4 complete', { exact: true }).waitFor();
  await page
    .getByRole('link', { name: 'Configure product' })
    .or(page.getByRole('button', { name: 'Configure product' }))
    .first()
    .waitFor();
  assert.equal(await page.getByText('Try again, or open products to continue.').count(), 0);
});

test('an unanswered setup status never ticks the product step', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'available',
    product: 'published',
    setupStatusFails: true,
  });
  await page.getByText('0 of 4 complete', { exact: true }).waitFor();
  assert.equal(await stepCheckbox(page, 'Mark product setup as complete').isChecked(), false);
});

test('refused for another reason than a missing right, Home points to the app permissions', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', readDenied: true });
  await page.getByRole('heading', { name: 'Insignia needs access to your products' }).first().waitFor();
  assert.equal(await page.getByText('Open Insignia in Shopify', { exact: true }).count(), 0);
  const action = page.getByRole('link', { name: 'Check app permissions' });
  assert.equal(await action.count(), 1);
  assert.match((await action.getAttribute('href')) ?? '', /\/admin\/settings\/permissions$/);
});

for (const orders of ['test-only', undefined] as const)
  test(`staff with order access only see the notice about products on Home, ${orders ? 'beside their orders' : 'also before the first order'}`, {
    timeout: 30000,
  }, async (t) => {
    const page = await openMerchantPage(t, '/admin/home', { embed: 'off', readDenied: 'products', orders });
    await page
      .getByText(
        'You need the Products permission in Shopify to see this. Ask the store owner to give your account that permission.',
        { exact: true },
      )
      .waitFor();
    if (orders) await page.locator('[href="/admin/orders"]').filter({ hasText: 'View all orders' }).waitFor();
    else await page.getByRole('heading', { name: 'No customized orders yet' }).waitFor();
    assert.equal(await page.locator('[data-home-section="setup"]').count(), 0, 'no storefront setup');
    assert.equal(await page.getByRole('heading', { name: 'Insignia needs access to your products' }).count(), 0);
  });

for (const [name, canEdit] of [
  ['who may only view', false],
  ['whose rights are not told', undefined],
] as const)
  test(`the guide's Configure product button for staff ${name} products`, { timeout: 30000 }, async (t) => {
    const page = await openMerchantPage(t, '/admin/home', { embed: 'off', canEdit });
    const button = page.locator('.home-guide__action s-button').filter({ hasText: 'Configure product' });
    await button.waitFor();
    const enabled = canEdit !== false;
    assert.equal(await button.evaluate((element: HTMLButtonElement) => element.disabled), !enabled);
    assert.equal(
      await page
        .locator('.home-guide__action')
        .getByText(
          'You can view this but not change it. To make changes, ask the store owner for permission to edit products in Shopify.',
          { exact: true },
        )
        .count(),
      enabled ? 0 : 1,
    );
  });

test('staff with order access only can try again when their orders do not load on Home', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', readDenied: 'products', orders: 'fail' });
  await page.getByText('Orders couldn’t be loaded', { exact: true }).waitFor();
  assert.equal(await page.locator('s-button').filter({ hasText: 'Retry' }).count(), 1);
  assert.equal(await page.getByRole('heading', { name: 'Insignia needs access to your products' }).count(), 0);
});

test('right after install a briefly unavailable preferences read is retried before Home gives up', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', preferencesUnavailable: 2 });
  await page.getByRole('heading', { name: 'Get started with Insignia' }).waitFor({ timeout: 15000 });
  assert.equal(await page.getByText('Open Insignia in Shopify', { exact: true }).count(), 0);
});

const pricingPlans = 'https://admin.shopify.com/store/example/charges/insignia-staging-2/pricing_plans';
const billingView = (status: 'inactive' | 'unavailable' | 'trial' | 'active', newActionsAllowed: boolean) => ({
  status,
  observedAt: status === 'unavailable' ? null : '2026-11-17T10:00:00.000Z',
  trialEndsAt: null,
  currentCycle: null,
  scheduledCancellation: false,
  pendingChange: false,
  newActionsAllowed,
  standardPrice: { amount: '49.99', currency: 'USD', intervalDays: 30 },
  recurringPrice: null,
  developmentTerms: false,
  managementUrl: pricingPlans,
});
/** Resolves once this document has received a billing answer, however early it arrived. */
const billingAnswered = (page: Page) =>
  page.waitForFunction(() =>
    performance.getEntriesByType('resource').some((entry) => entry.name.endsWith('/api/admin/billing')),
  );
const opened = (page: Page) =>
  page.evaluate(() => (window as unknown as { openedForTest: [string, string][] }).openedForTest);

test('Home opens Shopify plan selection once per session when the store definitively has no plan, and keeps the banner', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', billing: billingView('inactive', false) });
  await page.getByText('Review your plan', { exact: true }).waitFor();
  await page.waitForFunction(() => (window as unknown as { openedForTest: unknown[] }).openedForTest.length > 0);
  assert.deepEqual(await opened(page), [[pricingPlans, '_top']]);
  assert.match(
    (await page.getByRole('link', { name: 'View billing' }).getAttribute('href')) ?? '',
    /\/admin\/settings\/billing$/,
    'the banner and Billing link stay as the fallback',
  );

  // Returning to the app (focus) re-reads billing but does not prompt again.
  const reread = page.waitForResponse(/\/api\/admin\/billing$/);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
  });
  await reread;
  await page.waitForTimeout(300);
  assert.equal((await opened(page)).length, 1);
  // A merchant who comes back without choosing a plan is not sent away again in this session.
  await page.reload();
  await page.getByText('Review your plan', { exact: true }).waitFor();
  await billingAnswered(page);
  await page.waitForTimeout(500);
  assert.deepEqual(await opened(page), []);
  await page.getByText('Review your plan', { exact: true }).waitFor();
});

test('Home says that recent orders are still looked for once the store has a setup, not to a new store', {
  timeout: 30000,
}, async (t) => {
  const looking = (page: Page) =>
    page.getByText('Still looking for recent orders. This can take a few minutes.', { exact: true });
  const reinstalled = await openMerchantPage(t, '/admin/home', {
    embed: 'available',
    product: 'draft',
    lookingForOrders: true,
  });
  await reinstalled.getByRole('heading', { name: 'Get started with Insignia' }).waitFor();
  await looking(reinstalled).waitFor();
  const fresh = await openMerchantPage(t, '/admin/home', { embed: 'available', lookingForOrders: true });
  await fresh.getByRole('heading', { name: 'Get started with Insignia' }).waitFor();
  assert.equal(await looking(fresh).count(), 0);
});

test('Home says when the current plan ends, what stops then, and links to choosing a plan again', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    billing: {
      ...billingView('active', true),
      currentCycle: { startTime: '2026-12-22T00:00:00Z', endTime: '2027-01-21T00:00:00Z' },
      scheduledCancellation: true,
      timeZone: 'America/Los_Angeles',
    },
  });
  // The day is the store's own, not UTC.
  const notice = page.locator('s-banner[heading="Your plan ends on Jan 20, 2027"]');
  await notice
    .getByText('After that, your customizable products are unavailable to customers.', { exact: true })
    .waitFor();
  assert.equal(await notice.locator('s-button').getAttribute('href'), pricingPlans);
  assert.deepEqual(await opened(page), []);
});

for (const [name, billing] of [
  ['an unverified plan', billingView('unavailable', false)],
  ['a failed billing read', 'fail'],
  ['an active trial', billingView('trial', true)],
] as const)
  test(`Home never opens plan selection for ${name}`, { timeout: 30000 }, async (t) => {
    const page = await openMerchantPage(t, '/admin/home', { embed: 'active', billing });
    await page.getByRole('heading', { name: 'Get started with Insignia' }).waitFor();
    await billingAnswered(page);
    await page.waitForTimeout(500);
    assert.deepEqual(await opened(page), []);
  });

for (const [name, scenario] of [
  ['the product list fails', { products: 'fail' }],
  ['the product list does not answer', { products: 'hang' }],
  ['the setup status does not answer', { setupStatusHangs: true }],
] as const)
  test(`Home still opens plan selection soon when ${name}`, { timeout: 30000 }, async (t) => {
    const page = await openMerchantPage(t, '/admin/home', {
      embed: 'active',
      billing: billingView('inactive', false),
      ...scenario,
    });
    await billingAnswered(page);
    await page.waitForFunction(
      () => (window as unknown as { openedForTest: unknown[] }).openedForTest.length > 0,
      undefined,
      { timeout: 6000 },
    );
    assert.deepEqual(await opened(page), [[pricingPlans, '_top']]);
  });

test('Home says when a new store can publish while its checkout setup is still preparing, and nothing otherwise', {
  timeout: 30000,
}, async (t) => {
  const readyAt = new Date(Date.now() + 20 * 60_000);
  const shown = Math.ceil(readyAt.getTime() / 60_000) * 60_000;
  const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(shown);
  const notice = `Your store is still being set up for product customization: Shopify needs some time to start Insignia in your cart and checkout. You can publish products from ${time}.`;
  for (const known of [
    { product: 'draft', storePreparingUntil: readyAt.toISOString() },
    { product: 'not_configured', storePreparedUntil: readyAt.toISOString() },
    // Not knowing whether the store has products does not keep the wait from starting.
    { product: 'not_configured', products: 'catalog-fails', storePreparedUntil: readyAt.toISOString() },
  ] as const) {
    const preparing = await openMerchantPage(t, '/admin/home', { embed: 'active', ...known });
    await preparing.getByText(notice, { exact: true }).waitFor();
    assert.equal(await preparing.locator('s-banner[tone="info"][data-home-section="store-preparing"]').count(), 1);
    await preparing.close();
  }

  for (const storePreparingUntil of [new Date(Date.now() - 60_000).toISOString(), undefined]) {
    const page = await openMerchantPage(t, '/admin/home', {
      embed: 'active',
      product: 'draft',
      ...(storePreparingUntil ? { storePreparingUntil } : {}),
    });
    await page.getByText('1 of 4 complete', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-home-section="store-preparing"]').count(), 0, String(storePreparingUntil));
    assert.equal(await page.getByText(/still being set up/).count(), 0);
    await page.close();
  }
});

test('Home stays complete and claims no time when starting a new store’s wait fails', { timeout: 30000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'draft', prepareFails: true });
  await page.waitForResponse((response) => response.request().method() === 'POST' && response.status() === 503);
  await page.getByText('1 of 4 complete', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-home-section="store-preparing"]').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Try again', exact: true }).count(), 0);
});

/** App Bridge answers `user()` now, and the page has had its turn to handle that. */
async function answerRegional(page: Page) {
  await page.locator('html[data-admin-ready="true"]').waitFor();
  await page.evaluate(async () => {
    document.dispatchEvent(new Event('test:regional'));
    await window.shopify.user?.();
    await new Promise((resolve) => setTimeout(resolve));
  });
}

for (const arrives of ['early', 'late'] as const) {
  const open = (t: Parameters<typeof openMerchantPage>[0], locale: string, regional: string) =>
    openMerchantPage(t, '/admin/home', {
      embed: 'active',
      orders: 'test-only',
      locale,
      regional: { locale: regional, arrives },
    });

  test(`dates and numbers follow the staff member's regional format when it arrives ${arrives}`, {
    timeout: 30000,
  }, async (t) => {
    const page = await open(t, 'en', 'en-NL');
    await answerRegional(page);
    await page.locator('html[data-admin-ready="true"][data-admin-format-locale="en-NL"]').waitFor();
    const date = new Intl.DateTimeFormat('en-NL', { dateStyle: 'medium', timeZone: 'UTC' });
    await page
      .getByText(date.format(new Date(testOrder.orderCreatedAt)), { exact: false })
      .first()
      .waitFor();
    // The next page starts with the same formats.
    await page.getByRole('link', { name: /#1001/ }).first().click();
    await page.waitForURL((url) => url.pathname.startsWith('/admin/orders'));
    assert.equal(new URL(page.url()).searchParams.get('locale'), 'en-NL');
  });

  test(`a regional format in another language never changes the page's language when it arrives ${arrives}`, {
    timeout: 30000,
  }, async (t) => {
    const page = await open(t, 'nl', 'en-US');
    await answerRegional(page);
    const html = page.locator('html');
    assert.equal(await html.getAttribute('lang'), 'nl');
    assert.equal(await html.getAttribute('data-admin-format-locale'), 'nl');
  });
}

test('an unsupported regional format keeps the host locale', { timeout: 30000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    locale: 'en-GB',
    regional: { locale: 'pl-PL', arrives: 'late' },
  });
  await answerRegional(page);
  assert.equal(await page.locator('html').getAttribute('data-admin-format-locale'), 'en-GB');
});

const lateRegional = { embed: 'active', locale: 'en', regional: { locale: 'en-NL', arrives: 'late' } } as const;
const storedLanguage = (page: Page) => page.evaluate(() => localStorage.getItem('insignia.admin.language.v1'));

test('a late regional format never cancels a language that is still loading', { timeout: 30000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/settings', lateRegional);
  await page.locator('html[data-admin-ready="true"]').waitFor();
  const loading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  await page.route(/\/admin-nl\.[^/]+\.js$/, async (route) => {
    loading.resolve();
    await release.promise;
    await route.continue();
  });
  const language = page.locator('#admin-language').getByRole('combobox');
  await language.selectOption('nl');
  await loading.promise;
  await answerRegional(page);
  release.resolve();
  await page.locator('html[lang="nl"][data-admin-format-locale="nl"]').waitFor();
  assert.equal(await storedLanguage(page), 'nl');
  // Back to automatic, the page uses the region that arrived meanwhile.
  await language.selectOption({ index: 0 });
  await page.locator('html[lang="en"][data-admin-format-locale="en-NL"]').waitFor();
  assert.equal(await storedLanguage(page), null);
});

test('a stored language survives a late regional format', { timeout: 30000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/settings', lateRegional);
  await page.locator('html[data-admin-ready="true"]').waitFor();
  await page.evaluate(() => localStorage.setItem('insignia.admin.language.v1', 'de'));
  await page.reload();
  await answerRegional(page);
  const html = page.locator('html');
  assert.equal(await html.getAttribute('lang'), 'de');
  assert.equal(await html.getAttribute('data-admin-format-locale'), 'de');
});

const themeOff = (page: Page) => page.locator('[data-home-section="theme-off"]');
const connectTheme = (page: Page) => page.locator('[data-home-section="setup"]').getByText('Connect your theme');

test('Home warns when Insignia is off in the live theme after the first day, until it is on again', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'off',
    product: 'published',
    liveForHours: 25,
    guideDismissed: true,
  });
  await page.getByRole('heading', { name: 'Customizable products unavailable to customers' }).waitFor();
  await themeOff(page)
    .getByText('Insignia is off in your live theme. Turn it on, then click Save in the theme editor.', { exact: true })
    .waitFor();
  const button = themeOff(page).locator('s-button');
  assert.equal(await button.count(), 1);
  assert.equal(await button.getAttribute('target'), '_top');
  const href = new URL((await button.getAttribute('href')) ?? '');
  assert.equal(href.pathname, '/admin/themes/current/editor');
  assert.match(href.searchParams.get('activateAppId') ?? '', /^[a-f0-9]{32}\/cart-repair$/);
  assert.equal(await connectTheme(page).count(), 0, 'the message replaces the loose line');

  // Turned on and saved in the theme editor, then back in the app.
  await page.evaluate((read) => {
    const { shopify } = window as unknown as { shopify: { app: { extensions(): Promise<unknown> } } };
    shopify.app.extensions = async () => read;
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
  }, embedRead.active);
  await themeOff(page).waitFor({ state: 'detached' });
});

test('with the guide still open, the message that Insignia is off has the only main button', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'off', product: 'published', liveForHours: 25 });
  await themeOff(page).waitFor({ state: 'attached' });
  const step = page.locator('[data-home-section="guidance"] s-button[href="/admin/settings/storefront"]');
  assert.equal(await step.getAttribute('variant'), 'secondary');
  const main = page.locator('#admin-route-content s-button[variant="primary"]');
  assert.equal(await main.evaluateAll((buttons) => buttons.filter((button) => !button.closest('[hidden]')).length), 1);
});

test('on the first day Home keeps only the calm theme step, also with the guide closed', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'off',
    product: 'published',
    liveForHours: 1,
    guideDismissed: true,
  });
  await connectTheme(page).waitFor();
  await billingAnswered(page);
  await page.waitForTimeout(300);
  assert.equal(await themeOff(page).count(), 0);
});

test('without a plan Home shows only the plan message, also when Insignia is off in the theme', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'off',
    product: 'published',
    liveForHours: 25,
    billing: billingView('inactive', false),
  });
  await page.getByText('Review your plan', { exact: true }).waitFor();
  await page.waitForTimeout(300);
  assert.equal(await themeOff(page).count(), 0);
});

for (const [name, scenario] of [
  ['no product is live', { embed: 'off', product: 'draft' }],
  ['the theme has the manual Customize block', { embed: 'manual-block', product: 'published', liveForHours: 25 }],
  ['the manual block is not reported', { embed: 'available', product: 'published', liveForHours: 25 }],
  ['the theme check is unreadable', { embed: 'unreadable', product: 'published', liveForHours: 25 }],
  ['the theme check fails', { embed: 'rejected', product: 'published', liveForHours: 25 }],
] as const)
  test(`Home does not say that Insignia is off when ${name}`, { timeout: 30000 }, async (t) => {
    const page = await openMerchantPage(t, '/admin/home', { ...scenario, guideDismissed: true });
    await connectTheme(page).waitFor();
    await billingAnswered(page);
    await page.waitForTimeout(300);
    assert.equal(await themeOff(page).count(), 0);
  });

test('axe: the message that Insignia is off fits a phone in German', { timeout: 60000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'off',
    product: 'published',
    liveForHours: 25,
    locale: 'de',
    viewport: { width: 390, height: 844 },
  });
  await page.getByRole('heading', { name: 'Personalisierbare Produkte für die Kundschaft nicht verfügbar' }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await assertAccessible(page);
});

test('axe: the Home setup guide has no violations', { timeout: 60000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'published' });
  await page.getByText('2 of 4 complete', { exact: true }).waitFor();
  await stepCheckbox(page, 'Mark customer test as complete').click({ trial: true }); // preferences loaded
  await assertAccessible(page);
});

test('axe: the Home setup guide at phone width in German has no violations', { timeout: 60000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    product: 'published',
    locale: 'de',
    viewport: { width: 390, height: 844 },
  });
  assert.equal(await page.locator('html').getAttribute('lang'), 'de');
  await page.getByText('2 von 4 abgeschlossen', { exact: true }).waitFor();
  await stepCheckbox(page, 'Kundentest als abgeschlossen markieren').click({ trial: true }); // preferences loaded
  await assertAccessible(page);
});

test('Home and Settings end with Help: support by email and the privacy policy and terms, in Dutch where they exist', {
  timeout: 60000,
}, async (t) => {
  const links = async (page: Page) => {
    const help = page.locator('[data-admin-help]');
    await help.waitFor();
    return help
      .locator('s-link')
      .evaluateAll((items) =>
        items.map((item) => [item.textContent?.trim(), item.getAttribute('href'), item.getAttribute('target')]),
      );
  };
  const home = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'draft' });
  assert.deepEqual(await links(home), [
    ['Contact support', 'mailto:insignia@optidigi.nl', '_blank'],
    ['Privacy policy', 'https://insigniacustomizer.com/privacy', '_blank'],
    ['Terms', 'https://insigniacustomizer.com/terms', '_blank'],
  ]);
  await home.close();
  const settings = await openMerchantPage(t, '/admin/settings', { embed: 'active', locale: 'nl' });
  assert.deepEqual(await links(settings), [
    ['Contact opnemen met support', 'mailto:insignia@optidigi.nl', '_blank'],
    ['Privacybeleid', 'https://insigniacustomizer.com/nl/privacy', '_blank'],
    ['Voorwaarden', 'https://insigniacustomizer.com/nl/voorwaarden', '_blank'],
  ]);
  await settings.close();
});

const configureButton = (page: Page) => page.getByRole('button', { name: 'Configure product', exact: true });
const picked = [{ id: 'gid://shopify/Product/111' }];
const editorOpened = (page: Page) => page.waitForURL((url) => url.pathname === '/admin/products/111/config');

test('the setup guide opens Shopify’s product picker with one press, and the chosen product’s editor', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'available',
    picker: true,
    viewport: { width: 390, height: 844 },
  });
  const configure = configureButton(page);
  await configure.waitFor();
  assert.equal(await configure.count(), 1);
  const home = page.url();
  // A second press while the picker is open does not open another one; cancelling leaves everything as it was.
  await configure.focus();
  await page.keyboard.press('Enter');
  await page.locator('s-button[loading]', { hasText: 'Configure product' }).dispatchEvent('click');
  assert.deepEqual(await pickerCalls(page), [
    {
      type: 'product',
      action: 'select',
      multiple: false,
      filter: { variants: false, hidden: true, archived: false, query: 'gift_card:false' },
    },
  ]);
  await answerPicker(page);
  await page.waitForFunction(() => document.activeElement?.localName === 's-button');
  assert.equal(page.url(), home);

  // From the keyboard again: the button kept the focus.
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window as unknown as PickerDouble).pickerCalls.length === 2);
  await answerPicker(page, 'fails');
  await page.locator('s-banner[tone="warning"]', { hasText: 'The product could not be selected' }).waitFor();

  // A 204 answer leaves the browser here, as a page that Back restores.
  const editor = '**/admin/products/111/config*';
  await page.route(editor, (route) => route.fulfill({ status: 204 }));
  const leaving = page.waitForRequest(editor);
  await configure.click();
  await answerPicker(page, picked);
  await leaving;
  const busy = page.locator('s-button[loading]', { hasText: 'Configure product' });
  await busy.waitFor();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await busy.waitFor({ state: 'detached' });
  await page.unroute(editor);
  await configure.click();
  await answerPicker(page, picked);
  await editorOpened(page);
});

test('the cards for a store without a set-up product or without orders open the picker too', {
  timeout: 30000,
}, async (t) => {
  for (const [state, heading] of [
    ['not_configured', 'Make a product customizable'],
    ['published', 'No customized orders yet'],
  ] as const) {
    const page = await openMerchantPage(t, '/admin/home', {
      embed: 'active',
      product: state,
      picker: true,
      guideDismissed: true,
    });
    await page.getByRole('heading', { name: heading }).waitFor();
    assert.equal(await configureButton(page).count(), 1, state);
    await configureButton(page).click();
    await answerPicker(page, picked);
    await editorOpened(page);
  }
});

test('Home of a store with orders has no Configure product button, also without its guide', {
  timeout: 30000,
}, async (t) => {
  for (const guideDismissed of [undefined, true] as const)
    for (const viewport of [
      { width: 1280, height: 900 },
      { width: 390, height: 844 },
    ]) {
      const page = await openMerchantPage(t, '/admin/home', {
        embed: 'active',
        product: 'published',
        orders: 'test-only',
        picker: true,
        viewport,
        ...(guideDismissed && { guideDismissed }),
      });
      await page.getByText('#1001', { exact: true }).waitFor();
      if (guideDismissed) await page.locator('s-button[slot="secondary-actions"]').waitFor({ state: 'attached' });
      else await page.getByText('3 of 4 complete', { exact: true }).waitFor();
      assert.equal(await page.locator('s-button[slot="primary-action"]').count(), 0);
      assert.equal(await configureButton(page).count(), 0);
    }
});

test('without a plan, a picker or a product Home keeps its other ways on', { timeout: 30000 }, async (t) => {
  const first = { embed: 'available', product: 'not_configured' } as const;
  const noPlan = await openMerchantPage(t, '/admin/home', {
    ...first,
    picker: true,
    billing: { newActionsAllowed: false },
  });
  await noPlan.locator('s-button[href^="/admin/products"]', { hasText: 'View products' }).first().waitFor();
  assert.equal(await configureButton(noPlan).count(), 0);

  const noPicker = await openMerchantPage(t, '/admin/home', first);
  await noPicker.locator('s-button[href^="/admin/products"]', { hasText: 'Configure product' }).waitFor();

  const empty = await openMerchantPage(t, '/admin/home', { ...first, picker: true, noProducts: true });
  await empty.locator('s-button', { hasText: 'Add product' }).waitFor();
  assert.equal(await configureButton(empty).count(), 0);
});

test('the guide’s picker button and its failure fit a phone in every language', { timeout: 30000 }, async (t) => {
  await Promise.all(
    (
      [
        ['en', 'Configure product'],
        ['nl', 'Product configureren'],
        ['de', 'Produkt konfigurieren'],
        ['fr', 'Configurer le produit'],
        ['es', 'Configurar producto'],
        ['it', 'Configura il prodotto'],
      ] as const
    ).map(async ([locale, label]) => {
      const page = await openMerchantPage(t, '/admin/home', {
        embed: 'available',
        picker: true,
        locale,
        viewport: { width: 390, height: 844 },
      });
      // In Dutch the step's own title reads the same.
      await page.locator('s-button', { hasText: label }).getByRole('button').click();
      await answerPicker(page, 'fails');
      const notice = page.locator('s-banner[tone="warning"]');
      await notice.waitFor();
      assert.doesNotMatch(await notice.innerText(), /selectionFailed/, locale);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), locale);
    }),
  );
});
