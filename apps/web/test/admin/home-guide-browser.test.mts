import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { PurchaseListViewSchema } from '@insignia/contracts';
import type { Page, Request } from 'playwright';
import { assertAccessible } from './support/accessibility.mts';
import { browserFixture, preferences, routePolaris } from './support/selected-browser.mts';

/** Built Home and storefront-setup pages against synthetic Shopify theme and store reads. */

type Embed = 'active' | 'available' | 'unreadable' | 'rejected';
type GuideStep = 'product' | 'storefront' | 'test';

const embedRead = {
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

async function openMerchantPage(
  t: Parameters<typeof browserFixture>[0],
  path: string,
  scenario: {
    embed: Embed;
    product?: 'not_configured' | 'draft' | 'published';
    /** The only published product is not on the first catalog page. */
    publishedBeyondFirstPage?: boolean;
    /** The database-only setup-status read is unavailable. */
    setupStatusFails?: boolean;
    /** Receives the body of every saved guidance command. */
    saves?: unknown[];
    acknowledged?: GuideStep[];
    orders?: 'none' | 'test-only';
    locale?: string;
    /** Every admin read answers 403 "Read permission required", as for a fresh install without product access. */
    readDenied?: boolean;
    /** The first N preference reads answer 503, as while a fresh install's offline token is still being set up. */
    preferencesUnavailable?: number;
    /** The billing read's answer; `fail` is a 503. Defaults to an allowed plan. */
    billing?: Record<string, unknown> | 'fail';
    /** The setup-status read names a new store's Function wait (spec §6.2). */
    storePreparingUntil?: string;
    beforeNavigate?: (page: Page) => Promise<void>;
  },
): Promise<Page> {
  const { source, server, browser } = await browserFixture(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'Merchant page must not throw unhandled browser errors'));
  await page.addInitScript((read) => {
    // Record top-level navigations instead of leaving the synthetic admin.
    const opened: [string, string][] = [];
    Object.assign(window, { openedForTest: opened });
    window.open = (url, target) => {
      opened.push([String(url), String(target)]);
      return null;
    };
    window.shopify = {
      config: { shop: 'example.myshopify.com' },
      idToken: async () => 'synthetic-home-guide',
      app: {
        extensions: async () => {
          if (read === 'reject') throw new Error('Synthetic App Bridge failure');
          return read;
        },
      },
    };
  }, embedRead[scenario.embed]);
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === server.base ? route.continue() : route.abort('blockedbyclient'),
  );
  await routePolaris(page, source);
  await page.route('https://cdn.shopify.com/shopifycloud/app-bridge.js', (route) => route.fulfill({ body: '' }));
  await page.route('https://cdn.shopify.com/static/fonts/**', (route) => route.fulfill({ body: '' }));
  let guidance = { dismissed: false, completedSteps: scenario.acknowledged ?? [] };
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
    const state = scenario.product ?? 'not_configured';
    return scenario.publishedBeyondFirstPage
      ? route.fulfill({ json: { products: [product('not_configured')], nextCursor: 'page-2' } })
      : route.fulfill({ json: { products: [product(state)], nextCursor: null } });
  });
  // Publication comes from Insignia's database, not from paging the Shopify catalog.
  await page.route(/\/api\/admin\/setup-status$/, (route) =>
    scenario.setupStatusFails
      ? route.fulfill({ status: 503, json: { error: 'Setup status unavailable' } })
      : route.fulfill({
          json: {
            hasPublishedProduct: scenario.product === 'published',
            ...(scenario.storePreparingUntil ? { storePreparingUntil: scenario.storePreparingUntil } : {}),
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
    route.fulfill({ json: ordersPage(scenario.orders === 'test-only' ? [testOrder] : []) }),
  );
  // Registered last, so it answers before every route above.
  if (scenario.readDenied)
    await page.route(/\/api\/(admin|purchases)\//, (route) =>
      route.fulfill({ status: 403, json: { error: 'Read permission required' } }),
    );
  await scenario.beforeNavigate?.(page);
  await page.goto(`${server.base}${path}${scenario.locale ? `?locale=${scenario.locale}` : ''}`);
  return page;
}

const stepCheckbox = (page: Page, label: string) => page.getByRole('checkbox', { name: label });

test('Home guide ticks the theme and published-product steps from the same store state the setup page reports', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'published' });
  await page.getByText('2 of 3 complete', { exact: true }).waitFor();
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
  await page.getByText('0 of 3 complete', { exact: true }).waitFor();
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
  await page.getByText('2 of 3 complete', { exact: true }).waitFor();
  const storefront = stepCheckbox(page, 'Mark storefront connection as incomplete');
  assert.equal(await storefront.isChecked(), true);
  await storefront.click({ trial: true }); // enabled: a merchant-acknowledged step can be reopened
});

test('Home guide completes when every step is observed or acknowledged', { timeout: 30000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    product: 'published',
    acknowledged: ['test'],
  });
  await page.getByRole('heading', { name: 'Setup guide complete' }).waitFor();
  await page.getByText('3 of 3 complete', { exact: true }).waitFor();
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
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'published', orders: 'test-only' });
  await page.getByRole('heading', { name: 'Setup guide complete' }).waitFor();
  await page.getByText('3 of 3 complete', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Show getting started guide' }).click();
  const test = stepCheckbox(page, 'Complete: customer test (detected from your store)');
  assert.equal(await test.isChecked(), true);
  assert.equal(await test.isDisabled(), true, 'an observed order is not a manual acknowledgement');

  const none = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'published', orders: 'none' });
  await none.getByText('2 of 3 complete', { exact: true }).waitFor();
  assert.equal(await stepCheckbox(none, 'Mark customer test as complete').isChecked(), false);
});

test('a published product beyond the first catalog page still ticks the product step', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'available',
    product: 'published',
    publishedBeyondFirstPage: true,
  });
  await page.getByText('1 of 3 complete', { exact: true }).waitFor();
  assert.equal(await stepCheckbox(page, 'Complete: product setup (detected from your store)').isChecked(), true);
});

test('a rejected theme read leaves the theme step open without breaking the rest of Home', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'rejected', product: 'published' });
  await page.getByText('1 of 3 complete', { exact: true }).waitFor();
  assert.equal(await stepCheckbox(page, 'Mark storefront connection as complete').isChecked(), false);
});

test('saving guidance writes only the merchant acknowledgements, never observed steps', {
  timeout: 30000,
}, async (t) => {
  const saves: unknown[] = [];
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'published', saves });
  await page.getByText('2 of 3 complete', { exact: true }).waitFor();
  await stepCheckbox(page, 'Mark customer test as complete').click();
  await page.getByText('3 of 3 complete', { exact: true }).waitFor();
  assert.equal(saves.length, 1);
  const [command] = saves as { action: string; guidance: { completedSteps: string[] } }[];
  assert.equal(command?.action, 'guidance');
  assert.deepEqual(command?.guidance.completedSteps, ['test']);
});

test('the test step offers an explicit Mark as done, and testing stays available once done', {
  timeout: 30000,
}, async (t) => {
  const saves: unknown[] = [];
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'published', saves });
  await page.getByText('2 of 3 complete', { exact: true }).waitFor();
  await stepCheckbox(page, 'Mark customer test as complete').click({ trial: true }); // preferences loaded
  assert.equal(await page.getByRole('link', { name: 'Test a product' }).count(), 1);
  await page.getByRole('button', { name: 'Mark as done', exact: true }).click();
  await page.getByText('3 of 3 complete', { exact: true }).waitFor();
  const [command] = saves as { guidance: { completedSteps: string[] } }[];
  assert.deepEqual(command?.guidance.completedSteps, ['test']);
  // The completed guide can be reopened: the test is still there, the done button is not.
  await page.getByRole('button', { name: 'Show getting started guide' }).click();
  await page.getByRole('button', { name: 'Test a customization' }).click();
  await page.getByRole('link', { name: 'Test a product' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Mark as done', exact: true }).count(), 0);
  assert.equal(await stepCheckbox(page, 'Mark customer test as incomplete').isChecked(), true);
});

test('Mark as done is not offered before the store can be tested', { timeout: 30000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'available', product: 'published' });
  await page.getByText('1 of 3 complete', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Test a customization' }).click();
  await page.getByText('Publish a customized product and finish theme setup before testing.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Mark as done', exact: true }).count(), 0);
});

test('Home reads publication from the database-only setup status and never pages the catalog for it', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'published' });
  const catalog: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/admin/products') catalog.push(request.url());
  });
  await page.getByText('2 of 3 complete', { exact: true }).waitFor();
  await page.reload();
  await page.getByText('2 of 3 complete', { exact: true }).waitFor();
  assert.deepEqual(
    catalog.filter((url) => new URL(url).search !== ''),
    [],
    'no filtered catalog read',
  );
});

const configureProduct = (page: Page) =>
  page.locator('s-button[slot="primary-action"]', { hasText: 'Configure product' });

const returnToHome = (page: Page) =>
  page.evaluate(() => {
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
  });

test('Home offers Configure a product before setup status for a store with orders and a current plan', {
  timeout: 30000,
}, async (t) => {
  const setupRequested = Promise.withResolvers<void>();
  const releaseSetup = Promise.withResolvers<void>();
  const releaseBilling = Promise.withResolvers<void>();
  t.after(() => {
    releaseSetup.resolve();
    releaseBilling.resolve();
  });
  const productReads: string[] = [];
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    product: 'draft',
    orders: 'test-only',
    beforeNavigate: async (page) => {
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname === '/api/admin/products' || url.pathname === '/api/admin/setup-status')
          productReads.push(url.pathname + url.search);
      });
      await page.route(/\/api\/admin\/setup-status$/, async (route) => {
        setupRequested.resolve();
        await releaseSetup.promise;
        await route.fulfill({ json: { hasPublishedProduct: true } });
      });
      await page.route(/\/api\/admin\/billing$/, async (route) => {
        await releaseBilling.promise;
        await route.fulfill({ json: { newActionsAllowed: true } });
      });
    },
  });
  await setupRequested.promise;
  await page.getByText('Purchased shirt', { exact: true }).waitFor();
  const configure = configureProduct(page);
  assert.equal(await configure.count(), 0, 'billing is still unknown');

  releaseBilling.resolve();
  // The embedded fixture exposes the page's action slot. Shopify renders that action in its host header.
  await configure.waitFor({ state: 'attached', timeout: 2000 });
  assert.equal(await configure.getAttribute('href'), '/admin/products');
  assert.equal(await page.getByRole('heading', { name: 'Setup guide complete' }).count(), 0);

  releaseSetup.resolve();
  await page.getByRole('heading', { name: 'Setup guide complete' }).waitFor();
  assert.equal(await configure.count(), 1);
  assert.deepEqual(productReads, ['/api/admin/products', '/api/admin/setup-status']);
  await page.close();
});

test('Home waits for orders and current billing only while the setup status is pending', {
  timeout: 30000,
}, async (t) => {
  const setupRequested = Promise.withResolvers<void>();
  const releaseFirstSetup = Promise.withResolvers<void>();
  const firstSetupFinished = Promise.withResolvers<void>();
  const refreshedSetupRequested = Promise.withResolvers<void>();
  const releaseRefreshedSetup = Promise.withResolvers<void>();
  const releaseOrders = Promise.withResolvers<void>();
  const releaseRefreshedBilling = Promise.withResolvers<void>();
  t.after(() => {
    releaseFirstSetup.resolve();
    releaseRefreshedSetup.resolve();
    releaseOrders.resolve();
    releaseRefreshedBilling.resolve();
  });
  let firstSetup = true;
  let firstBilling = true;
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    product: 'draft',
    orders: 'test-only',
    beforeNavigate: async (page) => {
      await page.route(/\/api\/purchases\/v1\?/, async (route) => {
        await releaseOrders.promise;
        await route.fallback();
      });
      await page.route(/\/api\/admin\/setup-status$/, async (route) => {
        if (firstSetup) {
          firstSetup = false;
          setupRequested.resolve();
          await releaseFirstSetup.promise;
          // The client has aborted this request by the time the older answer arrives.
          await route.fulfill({ json: { hasPublishedProduct: true } }).catch(() => undefined);
          firstSetupFinished.resolve();
        } else {
          refreshedSetupRequested.resolve();
          await releaseRefreshedSetup.promise;
          await route.fulfill({ json: { hasPublishedProduct: false } });
        }
      });
      await page.route(/\/api\/admin\/billing$/, async (route) => {
        if (firstBilling) {
          firstBilling = false;
          await route.fallback();
        } else {
          await releaseRefreshedBilling.promise;
          await route.fulfill({ status: 503, json: { error: 'Billing status unavailable' } });
        }
      });
    },
  });
  await setupRequested.promise;
  await billingAnswered(page);
  const configure = configureProduct(page);
  assert.equal(await configure.count(), 0, 'orders are still pending');
  releaseOrders.resolve();
  await configure.waitFor({ state: 'attached' });

  await returnToHome(page);
  await refreshedSetupRequested.promise;
  await page.getByText('Purchased shirt', { exact: true }).waitFor();
  assert.equal(await configure.count(), 0, 'the previous plan cannot enable the early shortcut during refresh');
  releaseRefreshedSetup.resolve();
  await page.getByText('2 of 3 complete', { exact: true }).waitFor();
  assert.equal(await configure.count(), 1, 'the ready-state shortcut works while billing refreshes');
  const readyAction = await configure.elementHandle();
  const orderRegion = page.getByRole('region', { name: 'Customized orders' });
  const before = await orderRegion.boundingBox();
  const billingResponse = page.waitForResponse(/\/api\/admin\/billing$/);
  releaseRefreshedBilling.resolve();
  assert.equal((await billingResponse).status(), 503);
  releaseFirstSetup.resolve();
  await firstSetupFinished.promise;
  assert.equal(await page.getByText('2 of 3 complete', { exact: true }).count(), 1);
  assert.equal(await readyAction?.evaluate((action) => action.isConnected), true, 'the ready action stays mounted');
  assert.deepEqual(await orderRegion.boundingBox(), before);
});

for (const [label, billing] of [
  ['an HTTP failure', 'fail'],
  ['a malformed allowance', { newActionsAllowed: 'true' }],
] as const) {
  test(`Home keeps the first-use draft action when billing returns ${label}`, { timeout: 30000 }, async (t) => {
    const page = await openMerchantPage(t, '/admin/home', {
      embed: 'active',
      product: 'draft',
      billing,
      beforeNavigate: async (page) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.route('**/admin/products/111/config', (route) =>
          route.fulfill({ body: 'Product editor fixture', contentType: 'text/html' }),
        );
      },
    });
    await billingAnswered(page);
    const step = page.getByRole('button', { name: 'Finish product setup' });
    await step.waitFor();
    const action = page.getByRole('link', { name: 'Continue setup' });
    await action.waitFor({ timeout: 2000 });
    await step.focus();
    await page.keyboard.press('Tab');
    assert.ok(await action.evaluate((element) => element.matches(':focus-visible')));
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/admin\/products\/111\/config$/);
  });

  test(`Home offers the product shortcut once setup finishes when billing returns ${label}`, {
    timeout: 30000,
  }, async (t) => {
    const releaseSetup = Promise.withResolvers<void>();
    t.after(releaseSetup.resolve);
    const page = await openMerchantPage(t, '/admin/home', {
      embed: 'active',
      product: 'published',
      orders: 'test-only',
      billing,
      beforeNavigate: (page) =>
        page.route(/\/api\/admin\/setup-status$/, async (route) => {
          await releaseSetup.promise;
          await route.fallback();
        }),
    });
    await billingAnswered(page);
    await page.getByText('Purchased shirt', { exact: true }).waitFor();
    const action = configureProduct(page);
    assert.equal(await action.count(), 0, 'an unusable billing answer cannot enable the early shortcut');
    releaseSetup.resolve();
    await page.getByRole('heading', { name: 'Setup guide complete' }).waitFor();
    assert.equal(await action.count(), 1);
  });
}

test('Home offers the ready product shortcut while the orders read is pending', { timeout: 30000 }, async (t) => {
  const releaseOrders = Promise.withResolvers<void>();
  t.after(releaseOrders.resolve);
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    product: 'published',
    beforeNavigate: (page) =>
      page.route(/\/api\/purchases\/v1\?/, async (route) => {
        await releaseOrders.promise;
        await route.fallback();
      }),
  });
  await billingAnswered(page);
  await page.getByRole('heading', { name: 'Get started with Insignia' }).waitFor();
  await page.getByRole('status', { name: 'Loading customized orders' }).waitFor();
  const action = configureProduct(page);
  assert.equal(await action.count(), 1);
  releaseOrders.resolve();
  await action.waitFor({ state: 'detached' });
});

test('Home keeps a plan refusal through stale, failed and malformed billing reads until explicitly allowed', {
  timeout: 30000,
}, async (t) => {
  const firstBilling = Promise.withResolvers<Request>();
  const releaseFirstBilling = Promise.withResolvers<void>();
  const firstBillingFinished = Promise.withResolvers<void>();
  t.after(releaseFirstBilling.resolve);
  const returns = [
    { json: { newActionsAllowed: false } },
    { status: 503, json: { error: 'Billing status unavailable' } },
    { json: { newActionsAllowed: 'true' } },
    { json: { newActionsAllowed: true } },
  ];
  let first = true;
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    product: 'published',
    orders: 'test-only',
    beforeNavigate: (page) =>
      page.route(/\/api\/admin\/billing$/, async (route) => {
        if (first) {
          first = false;
          firstBilling.resolve(route.request());
          await releaseFirstBilling.promise;
          await route.fulfill({ json: { newActionsAllowed: true } }).catch(() => undefined);
          firstBillingFinished.resolve();
        } else {
          const reply = returns.shift();
          assert.ok(reply);
          await route.fulfill(reply);
        }
      }),
  });
  const staleRequest = await firstBilling.promise;
  const guideReady = page.getByRole('heading', { name: 'Setup guide complete' });
  const notice = page.getByText('Review your plan', { exact: true });
  const action = configureProduct(page);
  await guideReady.waitFor();
  const aborted = page.waitForEvent('requestfailed', { predicate: (request) => request === staleRequest });
  await returnToHome(page);
  await aborted;
  await notice.waitFor();
  releaseFirstBilling.resolve();
  await firstBillingFinished.promise;
  await guideReady.waitFor();
  assert.equal(await action.count(), 0, 'an aborted allowance cannot clear the current refusal');

  for (const status of [503, 200]) {
    const response = page.waitForResponse(/\/api\/admin\/billing$/);
    await returnToHome(page);
    assert.equal((await response).status(), status);
    await guideReady.waitFor();
    assert.equal(await notice.count(), 1);
    assert.equal(await action.count(), 0);
  }
  await returnToHome(page);
  await action.waitFor({ state: 'attached' });
  assert.equal(await notice.count(), 0);
});

test('an unanswered setup status never ticks the product step beyond what the first page proves', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'available',
    product: 'published',
    publishedBeyondFirstPage: true,
    setupStatusFails: true,
  });
  await page.getByText('0 of 3 complete', { exact: true }).waitFor();
  assert.equal(await stepCheckbox(page, 'Mark product setup as complete').isChecked(), false);
});

test('without product access Home explains the missing permission instead of asking to reopen the app', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', readDenied: true });
  await page.getByRole('heading', { name: 'Insignia needs access to your products' }).first().waitFor();
  assert.equal(await page.getByText('Open Insignia in Shopify', { exact: true }).count(), 0);
  const action = page.getByRole('link', { name: 'Check app permissions' });
  assert.equal(await action.count(), 1);
  assert.match((await action.getAttribute('href')) ?? '', /\/admin\/settings\/permissions$/);
});

test('right after install a briefly unavailable preferences read is retried before Home gives up', {
  timeout: 30000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', preferencesUnavailable: 2 });
  await page.getByRole('heading', { name: 'Get started with Insignia' }).waitFor({ timeout: 15000 });
  assert.equal(await page.getByText('Open Insignia in Shopify', { exact: true }).count(), 0);
});

const pricingPlans = 'https://admin.shopify.com/store/example/charges/insignia-staging-2/pricing_plans';
const billingView = (status: 'inactive' | 'unavailable' | 'trial', newActionsAllowed: boolean) => ({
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

test('Home says when a new store can publish while its checkout setup is still preparing, and nothing otherwise', {
  timeout: 30000,
}, async (t) => {
  const readyAt = new Date(Date.now() + 20 * 60_000);
  const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(
    Math.ceil(readyAt.getTime() / 60_000) * 60_000,
  );
  const notice = `Your store is still being set up for product customization. You can publish products from ${time}.`;
  const preparing = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    product: 'draft',
    storePreparingUntil: readyAt.toISOString(),
  });
  await preparing.getByText(notice, { exact: true }).waitFor();
  assert.equal(await preparing.locator('s-banner[tone="info"][data-home-section="store-preparing"]').count(), 1);
  await preparing.close();

  for (const storePreparingUntil of [new Date(Date.now() - 60_000).toISOString(), undefined]) {
    const page = await openMerchantPage(t, '/admin/home', {
      embed: 'active',
      product: 'draft',
      ...(storePreparingUntil ? { storePreparingUntil } : {}),
    });
    await page.getByText('1 of 3 complete', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-home-section="store-preparing"]').count(), 0, String(storePreparingUntil));
    assert.equal(await page.getByText(/still being set up/).count(), 0);
    await page.close();
  }
});

test('axe: the Home setup guide has no violations', { timeout: 60000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'published' });
  await page.getByText('2 of 3 complete', { exact: true }).waitFor();
  await stepCheckbox(page, 'Mark customer test as complete').click({ trial: true }); // preferences loaded
  await assertAccessible(page);
});
