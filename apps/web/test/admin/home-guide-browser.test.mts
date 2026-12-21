import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { PurchaseListViewSchema } from '@insignia/contracts';
import type { Frame, Page } from 'playwright';
import { assertAccessible, assertMenusAnnounced } from './support/accessibility.mts';
import { assertFits } from './support/fits.mts';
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
    /** The setup-status read never answers. */
    setupStatusHangs?: boolean;
    /** The product list answers 503, or never. */
    products?: 'fail' | 'hang';
    /** Receives the body of every saved guidance command. */
    saves?: unknown[];
    acknowledged?: GuideStep[];
    orders?: 'none' | 'test-only';
    locale?: string;
    /** The staff member's regional format, and whether App Bridge has it at once or after `answerRegional`. */
    regional?: { locale: string; arrives: 'early' | 'late' };
    viewport?: { width: number; height: number };
    /** Every admin read answers 403 "Read permission required", as for a fresh install without product access. */
    readDenied?: boolean;
    /** The first N preference reads answer 503, as while a fresh install's offline token is still being set up. */
    preferencesUnavailable?: number;
    /** The billing read's answer; `fail` is a 503. Defaults to an allowed plan. */
    billing?: Record<string, unknown> | 'fail';
    /** The setup-status read names a new store's Function wait (spec §6.2). */
    storePreparingUntil?: string;
    /** The store currency the product list names; the list omits it by default. */
    shopCurrency?: string;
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
    ({ read, locale, regional }) => {
      // Record top-level navigations instead of leaving the synthetic admin.
      const opened: [string, string][] = [];
      Object.assign(window, { openedForTest: opened });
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
        app: {
          extensions: async () => {
            if (read === 'reject') throw new Error('Synthetic App Bridge failure');
            return read;
          },
        },
      };
    },
    { read: embedRead[scenario.embed], locale: scenario.locale, regional: scenario.regional },
  );
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === server.base ? route.continue() : route.abort('blockedbyclient'),
  );
  if (scenario.embedded) await embedInAdmin(page);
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
    if (scenario.products === 'hang') return;
    if (scenario.products === 'fail') return route.fulfill({ status: 503, json: { error: 'Products unavailable' } });
    const state = scenario.product ?? 'not_configured';
    const currency = scenario.shopCurrency ? { shopCurrency: scenario.shopCurrency } : {};
    return scenario.publishedBeyondFirstPage
      ? route.fulfill({ json: { products: [product('not_configured')], nextCursor: 'page-2', ...currency } })
      : route.fulfill({ json: { products: [product(state)], nextCursor: null, ...currency } });
  });
  // Publication comes from Insignia's database, not from paging the Shopify catalog.
  await page.route(/\/api\/admin\/setup-status$/, (route) =>
    scenario.setupStatusHangs
      ? undefined
      : scenario.setupStatusFails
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
  await assertMenusAnnounced(page, ['Last 30 days']);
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

test('completing Home guidance with the keyboard saves the acknowledgement and returns focus to the guide', {
  timeout: 30000,
}, async (t) => {
  const saves: unknown[] = [];
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'published', saves });
  await page.getByText('2 of 3 complete', { exact: true }).waitFor();
  const check = stepCheckbox(page, 'Mark customer test as complete');
  await check.click({ trial: true }); // preferences loaded
  await page.getByRole('button', { name: 'Connect your theme', exact: true }).focus();
  await page.keyboard.press('Tab');
  assert.ok(await check.evaluate((element) => element.matches(':focus-visible')));
  await page.keyboard.press('Space');
  await page.getByText('3 of 3 complete', { exact: true }).waitFor();
  await check.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Show getting started guide' }).and(page.locator(':focus-within')).waitFor();
  assert.equal(saves.length, 1);
  const [command] = saves as { action: string; guidance: { completedSteps: string[] } }[];
  assert.equal(command?.action, 'guidance');
  assert.deepEqual(command?.guidance.completedSteps, ['test']);
});

for (const press of ['keyboard', 'mouse'] as const)
  test(`restoring the guide from Shopify's title bar with the ${press} moves focus to the guide's toggle`, {
    timeout: 30000,
  }, async (t) => {
    const page = await openMerchantPage(t, '/admin/home', {
      embed: 'active',
      product: 'published',
      orders: 'test-only',
      embedded: true,
    });
    const app = appFrame(page);
    await app.getByText('3 of 3 complete', { exact: true }).waitFor();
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
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'published', embedded: true });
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

test('Home says that a store’s currency isn’t supported, before it sends the merchant to buy a plan', {
  timeout: 60000,
}, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', {
    embed: 'active',
    billing: billingView('inactive', false),
    shopCurrency: 'GBP',
  });
  const notice = page.locator('s-banner[data-unsupported-currency]');
  await notice.waitFor();
  assert.equal(await notice.getAttribute('heading'), 'Your store’s currency isn’t supported');
  assert.match(await notice.innerText(), /US dollars \(USD\) or euros \(EUR\)\. Your store uses GBP, so you can’t/);
  await billingAnswered(page);
  await page.waitForTimeout(500);
  assert.deepEqual(await opened(page), [], 'no automatic plan selection for a store that cannot use the app');
  assert.equal(await page.getByText('Review your plan', { exact: true }).count(), 0, 'nor an invitation to pick one');
});

test('Home shows no currency notice in a USD or EUR store, or when the currency is not known', {
  timeout: 60000,
}, async (t) => {
  for (const shopCurrency of ['USD', 'EUR', undefined]) {
    const page = await openMerchantPage(t, '/admin/home', {
      embed: 'active',
      billing: billingView('inactive', false),
      ...(shopCurrency ? { shopCurrency } : {}),
    });
    await page.getByText('Review your plan', { exact: true }).waitFor();
    await page.waitForFunction(() => (window as unknown as { openedForTest: unknown[] }).openedForTest.length > 0);
    assert.equal(await page.locator('[data-unsupported-currency]').count(), 0, String(shopCurrency));
  }
});

for (const [name, scenario] of [
  ['the product list fails', { products: 'fail' }],
  ['the product list does not answer', { products: 'hang' }],
  ['the setup status does not answer', { setupStatusHangs: true, shopCurrency: 'USD' }],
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

for (const locale of ['de', 'nl'])
  for (const width of [390, 1280])
    test(`the Home currency notice fits at ${width}px in ${locale}`, { timeout: 30000 }, async (t) => {
      const page = await openMerchantPage(t, '/admin/home', {
        embed: 'active',
        shopCurrency: 'GBP',
        locale,
        viewport: { width, height: 844 },
      });
      const notice = page.locator('s-banner[data-unsupported-currency]');
      await notice.waitFor();
      await assertFits(page, notice, `home-currency-${locale}-${width}`);
    });

test('Home says when a new store can publish while its checkout setup is still preparing, and nothing otherwise', {
  timeout: 30000,
}, async (t) => {
  const readyAt = new Date(Date.now() + 20 * 60_000);
  const shown = Math.ceil(readyAt.getTime() / 60_000) * 60_000;
  const zone = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
    .formatToParts(shown)
    .find((part) => part.type === 'timeZoneName')?.value;
  const time = `${new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(shown)} ${zone}`;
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

test('axe: the Home setup guide has no violations', { timeout: 60000 }, async (t) => {
  const page = await openMerchantPage(t, '/admin/home', { embed: 'active', product: 'published' });
  await page.getByText('2 of 3 complete', { exact: true }).waitFor();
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
  await page.getByText('2 von 3 abgeschlossen', { exact: true }).waitFor();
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
