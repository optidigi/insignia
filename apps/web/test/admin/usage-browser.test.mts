import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { BrowserErrorReportSchema } from '@insignia/contracts';
import type { Page } from 'playwright';
import { planStore } from './support/plan-store.mts';
import { fixture, product } from './support/selected-browser.mts';
import { until, usageReports } from './support/usage-reports.mts';

const settle = (page: Page) => page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
const plans = 'https://admin.shopify.com/store/example/charges/insignia/pricing_plans';
const embed = (status: 'active' | 'available') => [
  {
    type: 'theme_app_extension',
    activations: [
      {
        handle: 'cart-repair',
        target: 'body',
        status,
        activations: status === 'active' ? [{ target: 'theme', themeId: 'gid://shopify/OnlineStoreTheme/1' }] : [],
      },
    ],
  },
];

test('an editor visit counts once, and a tool once however often it is used, while the endpoint never answers', {
  timeout: 40_000,
}, async (t) => {
  const f = await fixture(t, { usage: true, billing: {} });
  const printed: string[] = [];
  f.page.on(
    'console',
    (message) =>
      message.type() === 'error' && !message.text().includes('ERR_BLOCKED_BY_CLIENT') && printed.push(message.text()),
  );
  const { events, named } = await usageReports(f.page, () => {});
  await f.open();
  await until(() => events.length === 1);
  assert.deepEqual(events, [{ name: 'screen_opened', properties: { screen: 'configuration' } }]);
  const preview = f.page.getByRole('button', { name: 'Preview', exact: true });
  const exit = f.page.getByRole('button', { name: 'Exit preview', exact: true });
  for (let use = 0; use < 2; use++) {
    await preview.click();
    await exit.click();
  }
  await preview.waitFor();
  await settle(f.page);
  assert.deepEqual(named('editor_tool_used'), [{ tool: 'size-preview' }]);
  assert.equal(events.length, 2);
  assert.deepEqual(printed, []);
});

test('an ended session, a refusing endpoint and a server without tracking change nothing on the page', {
  timeout: 60_000,
}, async (t) => {
  const preview = async (page: Page) => {
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await page.getByRole('button', { name: 'Exit preview', exact: true }).waitFor();
    await settle(page);
  };
  const refused = await fixture(t, { usage: true });
  const once = await usageReports(refused.page, (route) =>
    route.fulfill({ status: 401, headers: { 'X-Shopify-Retry-Invalid-Session-Request': '1' } }),
  );
  await refused.open();
  await preview(refused.page);
  assert.equal(once.events.length, 2, 'no second try');

  const ended = await fixture(t, { usage: true });
  const none = await usageReports(ended.page);
  await ended.open();
  await until(() => none.events.length === 1);
  await ended.page.evaluate(() => {
    Object.assign(window.shopify ?? {}, { idToken: () => Promise.reject(new Error('Session ended')) });
  });
  await preview(ended.page);
  assert.equal(none.events.length, 1);

  const off = await fixture(t);
  const silent = await usageReports(off.page);
  await off.open();
  await preview(off.page);
  assert.deepEqual(silent.events, []);
});

test('a crash of ours is reported once with only its place, and one of another script isn’t', {
  timeout: 40_000,
}, async (t) => {
  const f = await fixture(t, { usage: true });
  const { events, crashes } = await usageReports(f.page);
  await f.open();
  await until(() => events.length === 1);
  await f.page.evaluate(() => {
    // The fixture refuses uncaught errors; these are meant.
    window.addEventListener('error', (event) => event.preventDefault());
    const crash = (file: string) =>
      setTimeout(() => {
        const error = new TypeError('Shirt for Jan');
        error.stack = `TypeError: Shirt for Jan\n    at draw (${new URL(file, location.origin)}:3:14)`;
        throw error;
      });
    for (const file of ['/_astro/Gone.AbCdEf12.js', '/_astro/Gone.AbCdEf12.js', '/elsewhere/other.js']) crash(file);
  });
  await until(() => crashes.length === 1);
  await settle(f.page);
  assert.deepEqual(crashes, [{ type: 'TypeError', file: 'Gone.AbCdEf12.js', line: 3, column: 14 }]);
});

test('a crash in any of our built files is accepted', async () => {
  const files = (await readdir(new URL('../../dist/client/_astro', import.meta.url))).filter((file) =>
    file.endsWith('.js'),
  );
  assert.ok(files.length > 10);
  const place = { type: 'Error', line: 1, column: 1 };
  assert.deepEqual(
    files.filter((file) => !BrowserErrorReportSchema.safeParse({ error: { ...place, file } }).success),
    [],
  );
});

test('a search on Products counts once per visit, never with its text', { timeout: 40_000 }, async (t) => {
  const f = await fixture(t, { usage: true });
  const { events, named } = await usageReports(f.page);
  const reads: string[] = [];
  await f.page.route('**/api/admin/products?*', (route) => {
    reads.push(new URL(route.request().url()).searchParams.get('q') ?? '');
    return route.fulfill({
      json: {
        products: [{ ...product, configurationSummary: { state: 'draft', methods: [], locations: [] } }],
        nextCursor: null,
      },
    });
  });
  await f.page.goto(`${f.base}/admin/products?q=shirt`);
  const search = f.page.getByRole('searchbox').first();
  await search.waitFor();
  await until(() => events.length === 1);
  await settle(f.page);
  assert.deepEqual(events, [{ name: 'screen_opened', properties: { screen: 'products' } }], 'a restored search');
  for (const text of ['hoodie', 'cap']) {
    await search.fill(text);
    await until(() => reads.at(-1) === text);
  }
  await settle(f.page);
  assert.deepEqual(named('list_filtered'), [{ screen: 'products', by: 'search' }]);
  assert.equal(events.length, 2);
});

test('a filter on Products counts once, and the downloaded list with its number of products', {
  timeout: 40_000,
}, async (t) => {
  const f = await fixture(t, { usage: true });
  const { events, named } = await usageReports(f.page);
  await planStore(f.page, { published: 3, places: 3, plan: 'current' });
  await f.page.goto(`${f.base}/admin/products?configuration=published`);
  const all = f.page.getByRole('checkbox', { name: 'Select all shown products' }).first();
  await all.waitFor();
  await until(() => events.length === 1);
  await settle(f.page);
  assert.deepEqual(named('list_filtered'), [], 'a restored filter');
  for (const state of ['Draft', 'Published']) {
    await f.page
      .getByRole('button', { name: /^Filter/ })
      .first()
      .click();
    await f.page.locator('s-choice-list label.choice').filter({ hasText: state }).first().click();
  }
  await all.check();
  const downloaded = f.page.waitForEvent('download');
  await f.page.getByRole('button', { name: 'Download summary', exact: true }).first().click();
  await downloaded;
  await until(() => named('product_list_downloaded').length === 1);
  assert.deepEqual(named('list_filtered'), [{ screen: 'products', by: 'setup' }]);
  assert.deepEqual(named('product_list_downloaded'), [{ products: 3 }]);
});

test('a press that leads to our plans says once why, and still leaves while the report hangs', {
  timeout: 40_000,
}, async (t) => {
  const f = await fixture(t, { usage: true });
  const { named } = await usageReports(f.page, () => {});
  await planStore(f.page, { published: 4, places: 3, plan: 'current' });
  await f.page.goto(`${f.base}/admin/products`);
  const plansLink = f.page.locator('[data-plan-products]').getByRole('link', { name: 'Upgrade plan' });
  await plansLink.waitFor();
  await f.page.evaluate(() => {
    document.addEventListener('click', (event) => event.preventDefault(), { once: true });
  });
  await plansLink.click();
  await plansLink.click();
  await f.page.waitForURL('**/admin/settings/billing*');
  await until(() => named('plans_asked').length > 0);
  await settle(f.page);
  assert.deepEqual(named('plans_asked'), [{ screen: 'products', reason: 'product_limit' }]);
});

test('a press that leaves a page that was open for longer than a session token lasts is reported', {
  timeout: 40_000,
}, async (t) => {
  const f = await fixture(t, { usage: true });
  const { named } = await usageReports(f.page);
  await planStore(f.page, { published: 4, places: 3, plan: 'current' });
  await f.page.addInitScript(() => {
    const jwt = (seconds: number) =>
      `synthetic-selected-token.${btoa(JSON.stringify({ exp: Date.now() / 1000 + seconds }))}.`;
    const opened = Date.now();
    Object.assign(window.shopify ?? {}, {
      idToken: async () => {
        if (Date.now() < opened + 2000) return jwt(5);
        await new Promise((resolve) => setTimeout(resolve, 400));
        return jwt(60);
      },
    });
  });
  await f.page.goto(`${f.base}/admin/products`);
  const plansLink = f.page.locator('[data-plan-products]').getByRole('link', { name: 'Upgrade plan' });
  await plansLink.waitFor();
  await f.page.waitForTimeout(5000);
  await plansLink.hover();
  await f.page.waitForTimeout(600);
  await plansLink.click();
  await f.page.waitForURL('**/admin/settings/billing*');
  await settle(f.page);
  assert.deepEqual(named('plans_asked'), [{ screen: 'products', reason: 'product_limit' }]);
});

test('the theme status counts again only when it changed', { timeout: 40_000 }, async (t) => {
  const f = await fixture(t, { usage: true });
  const { named } = await usageReports(f.page);
  await f.page.addInitScript((answer) => {
    Object.assign(window, { themeAnswer: answer, themeReads: 0 });
    Object.assign(window.shopify ?? {}, {
      config: { shop: 'example.myshopify.com' },
      app: {
        extensions: async () => {
          Object.assign(window, { themeReads: Number(Reflect.get(window, 'themeReads')) + 1 });
          const themeAnswer = Reflect.get(window, 'themeAnswer');
          if (!themeAnswer) throw new Error('no answer');
          return themeAnswer;
        },
      },
    });
  }, embed('available'));
  await f.page.goto(`${f.base}/admin/settings/storefront`);
  const comeBack = async (reads: number, phase = 'ready') => {
    await f.page.evaluate(() => {
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new Event('focus'));
    });
    await f.page.waitForFunction((count) => Reflect.get(window, 'themeReads') === count, reads);
    await f.page.locator(`[data-storefront-phase="${phase}"]`).waitFor();
  };
  await f.page.locator('[data-storefront-phase="ready"]').waitFor();
  await comeBack(2);
  await f.page.evaluate((answer) => Object.assign(window, { themeAnswer: answer }), embed('active'));
  await comeBack(3);
  await f.page.evaluate(() => Object.assign(window, { themeAnswer: null }));
  await comeBack(4, 'failed');
  await until(() => named('theme_status_seen').length === 3);
  assert.deepEqual(named('theme_status_seen'), [{ status: 'available' }, { status: 'active' }, { status: 'unknown' }]);
});

test('going to Shopify’s plan page counts, and still happens when the report hangs', { timeout: 40_000 }, async (t) => {
  const f = await fixture(t, { usage: true });
  const { named } = await usageReports(f.page, () => {});
  let status = 'active';
  await f.page.route('**/api/admin/billing', (route) =>
    route.fulfill({
      json: {
        status,
        observedAt: '2026-12-28T10:00:00.000Z',
        trialEndsAt: null,
        currentCycle: null,
        scheduledCancellation: false,
        pendingChange: false,
        newActionsAllowed: true,
        standardPrice: null,
        recurringPrice: null,
        developmentTerms: false,
        managementUrl: plans,
      },
    }),
  );
  await f.page.route(plans, (route) => route.fulfill({ contentType: 'text/html', body: 'Plans' }));
  await f.page.goto(`${f.base}/admin/settings/billing`);
  const link = f.page.getByRole('link', { name: 'Manage plan in Shopify' });
  await link.waitFor();
  await until(() => named('screen_opened').length === 1);
  await link.click();
  await f.page.waitForURL(plans);
  await until(() => named('plan_page_opened').length === 1);
  assert.deepEqual(named('screen_opened'), [{ screen: 'billing' }]);
  assert.deepEqual(named('plan_page_opened'), [{ screen: 'billing', automatic: false }]);

  status = 'inactive';
  await f.page.addInitScript(() => {
    const token = window.shopify?.idToken;
    const slow = async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return token?.();
    };
    Object.assign(window.shopify ?? {}, { idToken: slow });
  });
  await f.page.goto(`${f.base}/admin/home`);
  await f.page.waitForURL(plans);
  await until(() => named('plan_page_opened').length === 2);
  assert.deepEqual(named('plan_page_opened')[1], { screen: 'home', automatic: true });
});
