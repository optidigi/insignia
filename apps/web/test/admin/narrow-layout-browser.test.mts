import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PurchaseListViewSchema } from '@insignia/contracts';
import type { Locator, Page } from 'playwright';
import { assertAccessible, assertMenusAnnounced } from './support/accessibility.mts';
import { fixture, product } from './support/selected-browser.mts';
import { methodsFixture } from './support/selected-methods-browser.mts';

// Scope: the built merchant UI with synthetic provider HTTP in an isolated Chromium (#444).
// These are not native Shopify mobile-app observations: the host's own header, bottom action bar
// and floating buttons are outside the iframe and cannot be seen here.
const products = [
  'Adidas All Day All Fear Polo — Customisation',
  'Insignia M5 acceptance — 27c397e10c26',
  'insignia-m5-009-439c9699-af2f-4e8a-b2c1-aaaaaaaaaaaa',
  'Plain tee',
].map((title, index) => ({
  ...product,
  id: `gid://shopify/Product/${200 + index}`,
  title,
  status: index === 1 ? 'ARCHIVED' : 'ACTIVE',
  configurationSummary:
    index % 2
      ? { state: 'published', methods: ['Print', 'Embroidery'], locations: ['Chest', 'Back'] }
      : { state: 'not_configured', methods: [], locations: [] },
}));

async function openProducts(f: Awaited<ReturnType<typeof fixture>>, width: number, height: number, locale = 'en') {
  await f.page.setViewportSize({ width, height });
  await f.page.route('**/api/admin/products?*', (route) => route.fulfill({ json: { products, nextCursor: null } }));
  await f.page.goto(`${f.base}/admin/products?locale=${locale}`);
  await f.page.waitForFunction(() => document.documentElement.dataset.adminReady === 'true');
  await f.page.getByRole('link', { name: 'Plain tee' }).waitFor();
}
test('catalog rows distinguish Shopify product status from Insignia publication', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await openProducts(f, 1200, 800);
  const row = f.page.getByRole('row').filter({ hasText: products[1]?.title });
  assert.equal(await row.getByText('Published', { exact: true }).count(), 1);
  assert.equal(await row.getByText('Shopify: Archived', { exact: true }).count(), 1);
});

const scrollerSelector = '#admin-route-content .resource-table-scroll';
// The fade is a mask on the scroll region: a gradient with a `calc(100% - Npx)` stop while columns
// are hidden to the right, a plain opaque gradient once the last column is in view, and none while
// keyboard focus draws the region's own ring.
const mask = (page: Page) =>
  page.locator(scrollerSelector).evaluate((el) => {
    const { maskImage, outlineStyle } = getComputedStyle(el);
    const hit = /calc\(100% - ([\d.]+)px\)/.exec(maskImage);
    return { maskImage, fadePx: hit ? Number(hit[1]) : 0, outlineStyle };
  });
const overflowsPage = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth > innerWidth);

type Fixture = Awaited<ReturnType<typeof fixture>>;
const orderItem = (n: number) => ({
  version: 'm8-purchase-v1',
  isTest: true,
  purchaseId: `d841ee12-2075-4101-b3bc-429ad31a40${50 + n}`,
  orderId: `gid://shopify/Order/${n}`,
  orderName: `#100${n}`,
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
});
async function openOrders(
  f: Fixture,
  width: number,
  height: number,
  { locale = 'en', items = [orderItem(1), orderItem(2)] }: { locale?: string; items?: object[] } = {},
) {
  await f.page.setViewportSize({ width, height });
  await f.page.route('**/api/purchases/v1?*', (route) =>
    route.fulfill({
      json: PurchaseListViewSchema.parse({ version: 'm8-purchase-list-v1', items, nextCursor: null, timeZone: 'UTC' }),
    }),
  );
  await f.page.goto(`${f.base}/admin/orders?locale=${locale}`);
  await f.page.waitForFunction(() => document.documentElement.dataset.adminReady === 'true');
  await f.page.getByText('#1002', { exact: true }).first().waitFor();
}

/** Contract of a table that is wider than its page: it scrolls inside its own region and says so. */
async function assertScrollingTable(f: Fixture, lastColumn: string) {
  const { page } = f;
  assert.equal(await overflowsPage(page), false, 'the page itself never scrolls sideways');
  const scroller = page.locator(scrollerSelector);
  assert.equal(
    await scroller.evaluate((el) => el.scrollWidth > el.clientWidth),
    true,
    'a tablet cannot show every column, so the table scrolls inside its own region',
  );
  const start = await mask(page);
  assert.match(start.maskImage, /^linear-gradient/, 'hidden columns to the right are signalled by a fade');
  assert.equal(start.fadePx, 32);
  await page.locator(`${scrollerSelector} tbody tr`).first().hover();
  assert.equal(await overflowsPage(page), false);
  // Keyboard focus draws the region's own ring, which a mask would fade at the trailing edge.
  await scroller.focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction((selector) => (document.querySelector(selector)?.scrollLeft ?? 0) > 0, scrollerSelector);
  const focused = await mask(page);
  assert.equal(focused.maskImage, 'none');
  assert.equal(focused.outlineStyle, 'solid', 'the focus ring is fully visible');
  await scroller.evaluate((el) => {
    (el as HTMLElement).blur();
    el.scrollTo({ left: el.scrollWidth });
  });
  await page.waitForFunction((selector) => {
    const el = document.querySelector(selector);
    return !!el && Math.abs(el.scrollLeft + el.clientWidth - el.scrollWidth) < 1;
  }, scrollerSelector);
  await page.waitForFunction((selector) => {
    const m = getComputedStyle(document.querySelector(selector) as Element).maskImage;
    return m.startsWith('linear-gradient') && !/calc\(100% - /.test(m);
  }, scrollerSelector);
  const reachable = await page.evaluate(
    ({ selector, column }) => {
      const box = (document.querySelector(selector) as Element).getBoundingClientRect();
      const headers = [...document.querySelectorAll('#admin-route-content .admin-resource-table th')];
      const target = headers.find((th) => th.textContent?.trim() === column);
      const pinned = headers[0]?.getBoundingClientRect();
      if (!target || !pinned) throw new Error(`${column} header missing`);
      target.scrollIntoView({ inline: 'start', block: 'nearest' });
      const rect = target.getBoundingClientRect();
      return { fits: rect.right <= box.right + 1, clear: rect.left >= pinned.right - 1 };
    },
    { selector: scrollerSelector, column: lastColumn },
  );
  assert.deepEqual(reachable, { fits: true, clear: true }, `the ${lastColumn} column can be scrolled fully into view`);
}
/** On a phone every row is a block: nothing scrolls sideways, and no text leaves its block or covers other text. */
async function assertBlocks(page: Page, name: string) {
  const found = await page.evaluate((selector) => {
    const scroller = document.querySelector(selector) as HTMLElement;
    const problems: string[] = [];
    const blocks = [...scroller.querySelectorAll('tbody tr')];
    let last = 0;
    for (const block of blocks) {
      const edge = block.getBoundingClientRect();
      if (edge.top < last) problems.push('blocks overlap');
      last = edge.bottom;
      // Polaris hosts have no box of their own, so the elements around them are measured.
      const parts = [
        ...block.querySelectorAll<HTMLElement>(
          '.resource-table-check,.product-resource-thumbnail,.order-record-name,.catalog-product-name,.order-label,td[data-column]',
        ),
      ]
        .map((part) => ({ part, text: part.innerText.trim() || part.className, box: part.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 1 && box.height > 1);
      for (const { part, text } of parts)
        if (part.scrollWidth > part.clientWidth + 1) problems.push(`${text} is wider than its place`);
      parts.forEach(({ text, box }, index) => {
        if (box.left < edge.left - 1 || box.right > edge.right + 1 || box.bottom > edge.bottom + 1)
          problems.push(`${text} leaves its block`);
        for (const other of parts.slice(index + 1))
          if (
            Math.min(box.right, other.box.right) - Math.max(box.left, other.box.left) > 1 &&
            Math.min(box.bottom, other.box.bottom) - Math.max(box.top, other.box.top) > 1
          )
            problems.push(`${text} covers ${other.text}`);
      });
    }
    return { blocks: blocks.length, problems, sideways: scroller.scrollWidth - scroller.clientWidth };
  }, scrollerSelector);
  assert.ok(found.blocks > 0, name);
  assert.deepEqual({ ...found, blocks: 0 }, { blocks: 0, problems: [], sideways: 0 }, name);
  assert.equal(await overflowsPage(page), false, name);
}
async function assertWideTable(f: Fixture) {
  assert.equal(await overflowsPage(f.page), false);
  assert.equal(await f.page.locator(scrollerSelector).evaluate((el) => el.scrollWidth > el.clientWidth), false);
  const wide = await mask(f.page);
  assert.equal(wide.fadePx, 0, 'nothing is hidden, so nothing fades');
}

const locales = ['en', 'nl', 'de', 'fr', 'es', 'it'];
const longName =
  'Kapuzenpullover aus Bio-Baumwolle mit Reißverschluss und Seitentaschen, extra lang geschnitten, für Vereine und Feuerwehren';
const manyLabels = {
  ...orderItem(1),
  originalTotalMinor: '1247450',
  cancelledAt: '2026-11-14T12:00:00Z',
  fulfillmentStatus: 'PARTIALLY_FULFILLED',
  financialStatus: 'PARTIALLY_REFUNDED',
};

test('on a phone an order is a block, with the artwork status as its first label', { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  const { page } = f;
  for (const locale of locales) {
    await openOrders(f, 320, 844, { locale, items: [manyLabels, orderItem(2)] });
    await assertBlocks(page, locale);
  }
  await openOrders(f, 390, 844, { items: [manyLabels, orderItem(2)] });
  await assertBlocks(page, '390 px');
  const row = page.getByRole('row').filter({ hasText: '#1001' });
  // What people see, from top to bottom and left to right.
  const seen = await row.evaluate((block) =>
    [...block.querySelectorAll<HTMLElement>('.order-record-name,.order-label,td[data-column]')]
      .filter((part) => part.getClientRects().length)
      .map((part) => ({ text: part.innerText.trim(), box: part.getBoundingClientRect() }))
      .sort((a, b) => (Math.abs(a.box.top - b.box.top) > 8 ? a.box.top - b.box.top : a.box.left - b.box.left))
      .map(({ text }) => text),
  );
  assert.deepEqual(seen, [
    '#1001',
    'USD\u00a012,474.50',
    'Nov 13, 2026, 12:00 PM UTC',
    '2 items',
    'Artwork needed',
    'Partially refunded',
    'Partially fulfilled',
    'Test',
    'Canceled',
  ]);
  await page.evaluate(() => {
    for (const part of document.querySelectorAll<HTMLElement>('tbody s-text, tbody s-badge')) part.style.zoom = '2';
  });
  await assertBlocks(page, 'text twice as large');
});

test('on a phone a product is a block with its photo, two lines of name, methods and status', {
  timeout: 60000,
}, async (t) => {
  const f = await fixture(t);
  const { page } = f;
  products.push({
    ...product,
    id: 'gid://shopify/Product/300',
    title: longName,
    status: 'DRAFT',
    configurationSummary: { state: 'published', methods: ['Print', 'Embroidery'], locations: ['Chest'] },
  });
  t.after(() => products.pop());
  for (const locale of locales) {
    await openProducts(f, 320, 844, locale);
    await assertBlocks(page, locale);
  }
  await openProducts(f, 390, 844);
  await assertBlocks(page, '390 px');
  await openProducts(f, 320, 844);
  const name = page.getByRole('link', { name: longName, exact: true });
  const row = page.getByRole('row').filter({ has: name });
  const lines = await row.locator('.catalog-product-name').evaluate((el) => {
    return (
      el.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(el.children[0] as Element).lineHeight)
    );
  });
  assert.ok(lines > 1.5 && lines < 2.5, `${lines} lines of name`);
  assert.equal(await row.locator('.product-resource-thumbnail').isVisible(), true);
  assert.equal(await row.getByText('Print, Embroidery', { exact: true }).isVisible(), true);
  assert.equal(await row.getByText('Published', { exact: true }).isVisible(), true);
  assert.equal(await row.getByText('Shopify: Draft', { exact: true }).isVisible(), true);
  // Without a column name "None configured" says nothing, so that line is left out.
  assert.equal(await page.getByText('None configured', { exact: true }).filter({ visible: true }).count(), 0);
  const box = await row.boundingBox();
  assert.ok(box);
  const checkbox = page.getByRole('checkbox', { name: `Select ${longName}`, exact: true });
  await page.mouse.click(box.x + 3, box.y + 40);
  assert.equal(await checkbox.isChecked(), true);
  await page.mouse.click(box.x + 3, box.y + 40);
  assert.equal(await checkbox.isChecked(), false);
  assert.match(page.url(), /\/admin\/products\?/, 'selecting opens nothing');
  await name.press('Enter');
  await page.waitForURL(/\/admin\/products\/300/);
});

test('a block leaves out the columns the merchant hides, without gaps', { timeout: 40000 }, async (t) => {
  const f = await fixture(t);
  const { page } = f;
  await openOrders(f, 390, 844);
  const row = page.getByRole('row').filter({ hasText: '#1002' });
  const height = async () => (await row.boundingBox())?.height ?? 0;
  const full = await height();
  await page.getByRole('button', { name: 'Display options', exact: true }).click();
  const hide = (column: string) => page.getByRole('button', { name: `Hide ${column}`, exact: true });
  await hide('Date').waitFor();
  // The block has no place for the methods, so there is no switch for them.
  assert.equal(await hide('Decoration methods').filter({ visible: true }).count(), 0);
  await hide('Customized items').click();
  await row.getByText('2 items', { exact: true }).waitFor({ state: 'hidden' });
  const separator = () =>
    row.locator('td[data-column="date"]').evaluate((cell) => getComputedStyle(cell, '::after').content);
  assert.equal(await separator(), 'none', 'no separator without the items');
  assert.equal(await height(), full);
  await hide('Date').click();
  await row.locator('td[data-column="date"]').waitFor({ state: 'detached' });
  assert.equal(await height(), full - 24, 'the line is gone');
  await assertBlocks(page, 'without date and items');
});

test('a block keeps the table for screen readers, and a finger selects it beside the checkbox', {
  timeout: 60000,
}, async (t) => {
  const f = await fixture(t);
  const { page } = f;
  await openOrders(f, 390, 844);
  const table = page.getByRole('table', { name: 'Orders', exact: true });
  assert.equal(await table.getByRole('row').count(), 3);
  assert.ok((await table.getByRole('columnheader', { name: 'Artwork status', exact: true }).count()) === 1);
  const row = table.getByRole('row').filter({ hasText: '#1002' });
  assert.ok((await row.getByRole('cell').count()) >= 5);
  // The browser's own accessibility tree: the changed `display` must not turn rows and cells into plain text.
  const { nodes } = await (await page.context().newCDPSession(page)).send('Accessibility.getFullAXTree');
  const roles = nodes.map(({ role }) => role?.value);
  assert.equal(roles.filter((role) => role === 'table').length, 1);
  assert.equal(roles.filter((role) => role === 'row').length, 3);
  assert.ok(roles.filter((role) => role === 'cell' || role === 'gridcell').length >= 10);
  await assertAccessible(page);
  const checkbox = page.getByRole('checkbox', { name: 'Select order #1002', exact: true });
  const before = await row.boundingBox();
  assert.ok(before);
  // The corner of the 44 px tap area, outside the box itself.
  await page.mouse.click(before.x + 3, before.y + 40);
  assert.equal(await checkbox.isChecked(), true);
  await page.getByText('1 selected', { exact: true }).waitFor();
  assert.deepEqual(await row.boundingBox(), before, 'nothing moves when the selection bar appears');
  await page.mouse.click(before.x + 3, before.y + 40);
  assert.equal(await checkbox.isChecked(), false);
  await checkbox.press('Space');
  assert.equal(await checkbox.isChecked(), true);
  const plain = await row.evaluate((el) => getComputedStyle(el).backgroundColor);
  await checkbox.press('Space');
  // Pressing turns the block grey; letting go opens the order.
  await page.mouse.move(before.x + 200, before.y + 40);
  await page.mouse.down();
  assert.equal(await row.evaluate((el) => getComputedStyle(el).backgroundColor), plain);
  await page.mouse.up();
  await page.waitForURL(/\/admin\/orders\/.+/);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`${scheme}: the Products and Orders tables stay reachable on a tablet and signal the hidden columns`, {
    timeout: 60000,
  }, async (t) => {
    const f = await fixture(t);
    await f.page.emulateMedia({ colorScheme: scheme });
    await openProducts(f, 820, 1180);
    await assertScrollingTable(f, 'Variants');
    await openOrders(f, 820, 1180);
    await assertScrollingTable(f, 'Customized items');
  });

  test(`${scheme}: the Products and Orders tables show every column without a scroll hint on a wide screen`, {
    timeout: 60000,
  }, async (t) => {
    const f = await fixture(t);
    await f.page.emulateMedia({ colorScheme: scheme });
    await openProducts(f, 1440, 900);
    await assertWideTable(f);
    await openOrders(f, 1440, 900);
    await assertWideTable(f);
  });

  test(`${scheme}: the editor keeps the canvas in view beside the settings and clear of a bottom bar on a phone`, {
    timeout: 60000,
  }, async (t) => {
    const f = await fixture(t);
    await f.page.emulateMedia({ colorScheme: scheme });
    await f.open();
    await f.page.setViewportSize({ width: 390, height: 700 });
    await f.page.getByRole('tab', { name: 'Settings', exact: true }).click();
    await f.page.getByRole('textbox', { name: /^Placement name/ }).waitFor({ state: 'visible' });
    assert.equal(await overflowsPage(f.page), false);
    const workspace = f.page.locator('.placement-workspace');
    const canvas = await workspace.evaluate((el) => el.getBoundingClientRect().height);
    assert.ok(canvas >= 200 && canvas <= 0.4 * 700, `canvas leaves room for settings (${canvas}px of 700)`);
    // Scroll deep into the settings: the canvas stays pinned and the settings sit below it.
    const together = await f.page.evaluate(() => {
      const heading = [...document.querySelectorAll('.placement-properties .placement-property-section')].find((el) =>
        el.textContent?.trim().startsWith('Decoration methods'),
      );
      if (!heading) throw new Error('heading missing');
      heading.scrollIntoView({ block: 'start' });
      const w = document.querySelector('.placement-workspace')?.getBoundingClientRect();
      if (!w) throw new Error('workspace missing');
      return {
        scrolled: scrollY > 100,
        canvasTop: w.top,
        headingBelow: heading.getBoundingClientRect().top >= w.bottom - 1,
        canvasVisible: w.top >= 0 && w.bottom <= innerHeight,
      };
    });
    assert.equal(together.scrolled, true);
    assert.equal(together.canvasTop, 0, 'the canvas stays pinned while the settings scroll');
    assert.equal(together.canvasVisible, true);
    assert.equal(together.headingBelow, true, 'settings scroll beneath the canvas, not behind it');
    // A field that sits partly under the pinned canvas is brought clear of it when focused.
    const name = f.page.getByRole('textbox', { name: /^Placement name/ });
    await f.page.evaluate(() => scrollTo(0, 0));
    const resting = (await name.boundingBox())?.y ?? 0;
    await f.page.evaluate((y) => scrollTo(0, y - 100), resting);
    await name.focus();
    const focused = await f.page.evaluate(() => {
      const w = document.querySelector('.placement-workspace')?.getBoundingClientRect();
      if (!w) throw new Error('workspace missing');
      return w.bottom;
    });
    assert.ok(((await name.boundingBox())?.y ?? 0) >= focused - 1, 'a focused field is not hidden beneath the canvas');
    // The last control scrolls clear of a bottom action bar.
    await f.page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    const clearance = await f.page.evaluate(() => {
      const last = [...document.querySelectorAll('.placement-properties button, .placement-properties s-button')]
        .filter((el) => el.getClientRects().length)
        .at(-1);
      if (!last) throw new Error('last control missing');
      return innerHeight - last.getBoundingClientRect().bottom;
    });
    assert.ok(clearance >= 56, `the last control stays above a bottom action bar (${clearance}px clear)`);
    // The pin shows a separation from the settings that scroll beneath it.
    await f.page.evaluate(() => scrollTo(0, 0));
    assert.notEqual(await workspace.evaluate((el) => getComputedStyle(el).boxShadow), 'none');
    // The expanded canvas is not pinned and adds no scroll padding.
    await f.page.getByRole('button', { name: 'Expand canvas', exact: true }).click();
    await f.page.locator('.placement-workspace.is-expanded').waitFor();
    const expanded = await f.page.evaluate(() => ({
      position: getComputedStyle(document.querySelector('.placement-workspace') as Element).position,
      padding: getComputedStyle(document.documentElement).scrollPaddingTop,
    }));
    assert.deepEqual(expanded, { position: 'static', padding: 'auto' });
  });
}

test('the editor header exports no unlabelled button group to the host', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  // App Bridge exports an s-button-group as `label` attribute || "Button Group" (see issue #444). The panel and
  // history controls now live in the editor, so the page header has no group to label (#441).
  const unlabelled = await f.page
    .locator('s-page > s-button-group[slot="secondary-actions"]')
    .evaluateAll((groups) => groups.filter((group) => !group.getAttribute('label')).length);
  assert.equal(unlabelled, 0);
});

/** Free, with another product holding the slot: selecting a published product offers to choose it instead. */
async function selectProductOnFree(f: Fixture) {
  await openProducts(f, 1280, 800);
  await f.page.getByRole('checkbox', { name: 'Select Plain tee', exact: true }).check();
  await f.page.getByRole('button', { name: 'Choose product for Free', exact: true }).waitFor();
}
const onFree = { billing: { productionTools: false, logoLater: false, freeProductId: '999' } };

test('axe: the Products list with a selected product has no violations', {
  timeout: 60000,
}, async (t) => {
  const f = await fixture(t, onFree);
  await selectProductOnFree(f);
  await assertAccessible(f.page);
});

// The selection hides the column titles; each header keeps its name as text (#978).
test('axe: the Products list at phone width in Dutch, with a selected product, has no violations', {
  timeout: 60000,
}, async (t) => {
  const f = await fixture(t, onFree);
  await openProducts(f, 390, 844, 'nl');
  await f.page.getByRole('checkbox', { name: 'Plain tee selecteren', exact: true }).check();
  const name = 'Acties voor geselecteerde producten';
  await f.page.getByRole('button', { name, exact: true }).click();
  const menu = f.page.getByRole('menu', { name, exact: true });
  await menu.getByRole('menuitem', { name: 'Overzicht downloaden', exact: true }).waitFor();
  await assertAccessible(f.page);
});

async function assertMenuTrigger(trigger: Locator, menuId: string) {
  await trigger.waitFor();
  assert.equal(await trigger.getAttribute('aria-haspopup'), 'menu');
  assert.equal(await trigger.getAttribute('aria-controls'), menuId);
  assert.equal(await trigger.page().locator(`s-menu[id="${menuId}"]`).count(), 1);
}

test('the mobile Products actions button reports whether the menu is open through keyboard and pointer dismissal', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  await openProducts(f, 390, 844);
  const { page } = f;
  const name = 'Actions for selected products';
  const row = page.getByRole('checkbox', { name: 'Select Plain tee', exact: true });
  await row.press('Space');
  const trigger = page.getByRole('button', { name, exact: true });
  const menu = page.getByRole('menu', { name, exact: true });
  const focused = page.locator(':focus-within');
  async function checkMenu(open: boolean) {
    await menu.waitFor({ state: open ? 'visible' : 'hidden' });
    await trigger.and(page.getByRole('button', { expanded: open })).waitFor();
  }

  await assertMenuTrigger(trigger, 'products-mobile-selection-actions');
  await checkMenu(false);
  const bounds = await trigger.boundingBox();
  assert.equal(bounds?.width, 24);
  assert.equal(bounds?.height, 24);
  // The selected Products view has no naturally disabled menu trigger. Exercise the same native button while disabled.
  await trigger.evaluate((element) => {
    if (!(element instanceof HTMLButtonElement)) throw new Error('Expected a native menu button');
    element.disabled = true;
    element.click();
    element.disabled = false;
  });
  await checkMenu(false);
  await trigger.press('Enter');
  await checkMenu(true);
  await page.keyboard.press('ArrowDown');
  await menu.getByRole('menuitem').and(focused).waitFor();
  await checkMenu(true);
  await page.keyboard.press('Escape');
  await trigger.and(focused).waitFor();
  await checkMenu(false);
  await page.keyboard.press('Enter');
  await checkMenu(true);
  await page.getByText('1 selected', { exact: true }).click();
  await checkMenu(false);
  await trigger.click();
  await checkMenu(true);
  await trigger.click();
  await checkMenu(false);
  await trigger.click();
  const download = page.waitForEvent('download');
  await menu.getByRole('menuitem', { name: 'Download summary', exact: true }).press('Enter');
  assert.match((await download).suggestedFilename(), /^products-configuration-.*\.csv$/);
  await checkMenu(false);
  await trigger.and(focused).waitFor();
});

test('the mobile Orders actions button supports Escape and clears the selection from its menu', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  await openOrders(f, 390, 844);
  const { page } = f;
  const row = page.getByRole('checkbox', { name: 'Select order #1002', exact: true });
  await row.press('Space');
  const name = 'Selected order actions';
  const trigger = page.getByRole('button', { name, exact: true });
  const menu = page.getByRole('menu', { name, exact: true });
  await assertMenuTrigger(trigger, 'orders-mobile-selection-actions');
  await trigger.and(page.getByRole('button', { expanded: false })).waitFor();
  await trigger.press('Space');
  await menu.waitFor();
  await trigger.and(page.getByRole('button', { expanded: true })).waitFor();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await trigger
    .and(page.getByRole('button', { expanded: false }))
    .and(page.locator(':focus-within'))
    .waitFor();
  await page.keyboard.press('Enter');
  await menu.getByRole('menuitem', { name: 'Clear selection', exact: true }).click();
  await trigger.waitFor({ state: 'hidden' });
  assert.equal(await row.isChecked(), false);
  // Blocks have no header, so the focus goes to the first order instead of getting lost.
  await page
    .getByRole('checkbox', { name: 'Select order #1001', exact: true })
    .and(page.locator(':focus-within'))
    .waitFor();
  await row.press('Space');
  await trigger.and(page.getByRole('button', { expanded: false })).waitFor();
  await trigger.click();
  await trigger.and(page.getByRole('button', { expanded: true })).waitFor();
  await page.getByText('1 selected', { exact: true }).click();
  await menu.waitFor({ state: 'hidden' });
  await trigger.and(page.getByRole('button', { expanded: false })).waitFor();
});

test('the menu buttons on Methods and in the editor are announced as menu buttons', { timeout: 30000 }, async (t) => {
  const methods = await methodsFixture(t);
  await methods.open();
  const row = methods.page.getByRole('button', { name: 'Actions for Printing', exact: true });
  await row.waitFor();
  await assertMenusAnnounced(methods.page, ['Actions for Printing']);
  // Opening and closing renders the button again.
  await row.press('Enter');
  await methods.page.getByRole('menuitem', { name: 'Delete method', exact: true }).waitFor();
  await methods.page.keyboard.press('Escape');
  await row.and(methods.page.getByRole('button', { expanded: false })).waitFor();
  await assertMenusAnnounced(methods.page, ['Actions for Printing']);

  const editor = await fixture(t);
  await editor.open();
  await editor.page.getByRole('button', { name: 'More actions for selected placement', exact: true }).waitFor();
  await assertMenusAnnounced(editor.page, ['Outline actions', 'More actions for selected placement']);
});

test('the Methods selection menu stays operable on desktop and mobile', { timeout: 30000 }, async (t) => {
  const f = await methodsFixture(t);
  const { page } = f;
  await page.setViewportSize({ width: 1440, height: 900 });
  await f.open();
  await page.getByRole('checkbox', { name: 'Select Printing', exact: true }).press('Space');
  // Selecting moves focus to the bulk checkbox in the next frame; a key pressed before that would go there.
  await page
    .getByRole('checkbox', { name: 'Select all shown methods on this page' })
    .and(page.locator(':focus-within'))
    .waitFor();
  const menu = page.getByRole('menu', { name: 'Selected method actions', exact: true });
  const desktop = page.getByRole('button', { name: 'More actions', exact: true });
  await assertMenuTrigger(desktop, 'methods-bulk-actions');
  await desktop.and(page.getByRole('button', { expanded: false })).focus();
  await page.keyboard.press('Enter');
  await menu.getByRole('menuitem', { name: 'Delete methods', exact: true }).waitFor();
  await desktop.and(page.getByRole('button', { expanded: true })).waitFor();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await desktop
    .and(page.getByRole('button', { expanded: false }))
    .and(page.locator(':focus-within'))
    .waitFor();

  await page.setViewportSize({ width: 390, height: 844 });
  const mobile = page.getByRole('button', { name: 'Selected method actions', exact: true });
  await assertMenuTrigger(mobile, 'methods-mobile-actions');
  await mobile.click();
  await menu.getByRole('menuitem', { name: 'Export summary', exact: true }).waitFor();
  await mobile.and(page.getByRole('button', { expanded: true })).waitFor();
  await mobile.click();
  await menu.waitFor({ state: 'hidden' });
  await mobile.and(page.getByRole('button', { expanded: false })).waitFor();
});

test('Choose-for-Free confirmation supports keyboard navigation and Escape, and has no axe violations', {
  timeout: 60000,
}, async (t) => {
  const f = await fixture(t, onFree);
  await selectProductOnFree(f);
  const { page } = f;
  const opener = page.getByRole('button', { name: 'Choose product for Free', exact: true });
  await opener.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Choose product for Free', exact: true });
  // The action buttons are slotted into the shadow dialog, so their locators start at the page.
  const confirm = page.getByRole('button', { name: 'Use this product', exact: true });
  const focused = page.locator(':focus-within');
  await confirm.waitFor();
  await dialog.and(focused).waitFor();
  for (let tab = 0; tab < 4; tab++) {
    await page.keyboard.press('Tab');
    assert.equal(await dialog.and(focused).count(), 1, 'focus stays inside the dialog on the way to confirmation');
    if (await confirm.and(focused).count()) break;
  }
  assert.equal(await confirm.and(focused).count(), 1, 'Tab reaches the confirmation button');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.getByRole('button', { name: 'Cancel', exact: true }).and(focused).count(), 1);
  await assertAccessible(page);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await opener.and(focused).waitFor();
});

test('the editor says whether the setup is published at every width, on either tab', { timeout: 40000 }, async (t) => {
  const f = await fixture(t);
  await f.open();
  const status = f.page.locator('.placement-editor').getByText(/^(Draft|Published)$/);
  const publish = f.page.locator('s-button[slot="primary-action"]').filter({ hasText: /^Publish$/ });
  for (const width of [390, 700, 1000, 1280]) {
    await f.page.setViewportSize({ width, height: 844 });
    assert.deepEqual(await status.filter({ visible: true }).allInnerTexts(), ['Draft'], String(width));
  }
  await f.page.setViewportSize({ width: 700, height: 844 });
  await publish.evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  await f.page
    .locator('s-modal')
    .filter({ hasText: 'Publish setup' })
    .getByRole('button', { name: 'Publish', exact: true })
    .click();
  await status.filter({ visible: true, hasText: 'Published' }).waitFor();
  for (const width of [390, 700])
    for (const tab of ['Settings', 'Views & placements']) {
      await f.page.setViewportSize({ width, height: 844 });
      await f.page.getByRole('tab', { name: tab, exact: true }).click();
      assert.deepEqual(await status.filter({ visible: true }).allInnerTexts(), ['Published'], `${width} ${tab}`);
    }
});
