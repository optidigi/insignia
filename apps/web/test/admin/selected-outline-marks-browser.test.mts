import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import type { Page } from 'playwright';
import { required } from './support/fixtures.mts';
import { draft, fixture, methodId } from './support/selected-browser.mts';

const long = 'Rückseite mit Klettverschluss und Verschlusslasche';

/** Front: one placement in order, one without a method. Back: a photo that needs a check, one placement in order. */
async function editor(t: TestContext) {
  const value = structuredClone(draft);
  const setup = required(value.selectedSetup);
  const front = required(setup.product.views[0]);
  const chest = required(front.placements[0]);
  const placement = (id: string, name: string, done: boolean) => ({
    ...structuredClone(chest),
    id,
    name,
    ...(done ? {} : { methodIds: [] }),
  });
  setup.product.views = [
    { ...front, name: 'Vorderseite', placements: [chest, placement('sleeve', 'Unterhalb der Stickerei', false)] },
    { ...structuredClone(front), id: 'back', name: long, needsAlignmentReview: true },
    { ...structuredClone(front), id: 'side', name: 'Side', placements: [placement('left', 'Left', false)] },
    { ...structuredClone(front), id: 'inside', name: 'Inside', placements: [] },
  ].map((view) => ({
    ...view,
    placements: view.placements.map((area) => ({ ...area, id: area.id === 'chest' ? `${view.id}-chest` : area.id })),
  }));
  setup.methodBindings = {};
  return fixture(t, { initialDraft: MerchantDraftSchema.parse(value) });
}
const outline = (page: Page) => page.locator('#placement-outline');
const mark = (page: Page, name: string) => outline(page).getByRole('button', { name, exact: true });
const expandAll = (page: Page) =>
  outline(page).evaluate((list) => {
    for (const button of list.querySelectorAll<HTMLElement>('.placement-disclosure[aria-expanded="false"]'))
      button.click();
  });
/** Everything in the list with its place; the marks apart, since they come and go. */
const places = (page: Page) =>
  outline(page).evaluate((list) =>
    [
      ...list.querySelectorAll(
        '.placement-view, .placement-row, .placement-add, .placement-disclosure, [data-placement-row-action], .placement-view > *, .placement-row > *',
      ),
    ].map((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return [element.classList[0], x, y, width, height].join(' ');
    }),
  );
const rows = (page: Page) =>
  outline(page).evaluate((list) =>
    [...list.querySelectorAll('.placement-view-heading, .placement-row-shell')]
      .filter((row) => row.getClientRects().length)
      .map((row) => {
        const box = row.getBoundingClientRect();
        const found = row.querySelector('.placement-outline-mark')?.getBoundingClientRect();
        const label = row.querySelector('button > span:not(.placement-color-dot)')?.getBoundingClientRect();
        const bin = row.querySelector('[data-placement-row-action="remove"]')?.getBoundingClientRect();
        return {
          height: box.height,
          fromEnd: found ? box.right - found.right : null,
          centred: !found || Math.abs(found.top + found.height / 2 - box.top - box.height / 2) < 0.6,
          nameFree: !label || !found || label.right <= found.left,
          beforeBin: !found || !bin || found.right <= bin.left + 0.1,
        };
      }),
  );
async function touch(f: Awaited<ReturnType<typeof editor>>) {
  const devtools = await f.context.newCDPSession(f.page);
  await devtools.send('Emulation.setTouchEmulationEnabled', { enabled: true });
}

test('every row keeps one height and its mark one place, with a mouse and on touch', { timeout: 60_000 }, async (t) => {
  const f = await editor(t);
  await f.open();
  await expandAll(f.page);
  const check = async (width: number, height: number, fromEnd: number, onTouch: boolean) => {
    await f.page.setViewportSize({ width, height: 900 });
    if (width < 1181) await f.page.locator('[data-panel="placements"]').click();
    const found = await rows(f.page);
    assert.equal(found.length, 8);
    assert.equal(found.filter((row) => row.fromEnd !== null).length, 3, 'sleeve, back and left');
    for (const row of found) {
      assert.equal(row.height, height, `at ${width}`);
      assert.ok(row.centred && row.nameFree && (!onTouch || row.beforeBin), JSON.stringify({ width, row }));
      if (row.fromEnd !== null) assert.equal(Math.round(row.fromEnd), fromEnd, `at ${width}`);
    }
    assert.ok(
      await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `no side scroll at ${width}`,
    );
  };
  await check(1280, 30, 2, false);
  await touch(f);
  for (const width of [320, 375, 390, 1280]) await check(width, 44, 74, true);
});

test('nothing moves on hover or when a problem comes and goes', { timeout: 60_000 }, async (t) => {
  const f = await editor(t);
  await f.open();
  await expandAll(f.page);
  await f.page.setViewportSize({ width: 1280, height: 900 });
  const resting = await places(f.page);
  await outline(f.page).locator('[data-outline-select-view-id="back"]').hover();
  assert.deepEqual(await places(f.page), resting);
  // The same product, with the one problem of Back gone.
  const marks = await outline(f.page).locator('.placement-outline-mark').count();
  await outline(f.page).locator('[data-outline-select-view-id="back"]').click();
  await f.page.getByRole('button', { name: 'Mark alignment reviewed', exact: true }).click();
  await mark(f.page, 'Review alignment').waitFor({ state: 'detached' });
  assert.equal(await outline(f.page).locator('.placement-outline-mark').count(), marks - 1);
  assert.deepEqual(await places(f.page), resting);
});

test('the words show on hover and on the Tab key, and a press opens the settings with the first of them', {
  timeout: 60_000,
}, async (t) => {
  const f = await editor(t);
  await f.open();
  const words = f.page.locator('.placement-outline-mark s-tooltip');
  // Side is closed, so its mark says what is inside.
  const side = mark(f.page, 'Finish 1 placement');
  await side.hover();
  await words.filter({ hasText: 'Finish 1 placement' }).waitFor({ state: 'visible' });
  await f.page.mouse.move(1000, 600);
  await words.filter({ hasText: 'Finish 1 placement' }).waitFor({ state: 'hidden' });
  await outline(f.page).locator('[data-outline-select-view-id="side"]').focus();
  await f.page.keyboard.press('Tab');
  await words.filter({ hasText: 'Finish 1 placement' }).waitFor({ state: 'visible' });
  await f.page.keyboard.press('Enter');
  // Like its row, the mark opens the view, and then it is at the placement itself.
  await outline(f.page).locator('[data-outline-select-view-id="side"][aria-current="true"]').waitFor();
  await side.waitFor({ state: 'detached' });
  assert.equal(
    await f.page.evaluate(() => document.activeElement?.getAttribute('data-outline-select-view-id')),
    'side',
    'the focus stays in the row',
  );
  await outline(f.page)
    .locator('[data-outline-sort-id="left"]')
    .getByRole('button', { name: 'Choose methods', exact: true })
    .click();
  await outline(f.page).locator('[data-outline-select-placement-id="left"][aria-pressed="true"]').waitFor();
  await f.page.locator('.placement-heading-problem').getByText('Choose methods', { exact: true }).waitFor();
});

test('one mark for several problems: red, with what broke first', { timeout: 60_000 }, async (t) => {
  const f = await editor(t);
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const view = f.view();
    // Every photo is gone from the product in Shopify.
    view.product = { ...view.product, images: [], imagesTruncated: false };
    return route.fulfill({ json: view });
  });
  await f.open();
  const both = mark(f.page, 'Image missing, Review alignment');
  await both.hover();
  const lines = outline(f.page)
    .locator('.placement-outline-mark[data-broken="true"]')
    .filter({ has: f.page.locator('s-paragraph', { hasText: 'Review alignment' }) })
    .locator('s-paragraph');
  assert.deepEqual(await lines.allInnerTexts(), ['Image missing', 'Review alignment']);
});

test('nothing below the prices moves while the merchant types one', { timeout: 60_000 }, async (t) => {
  const value = structuredClone(draft);
  value.pricingRules = [];
  const setup = required(value.selectedSetup);
  setup.product.methods = [{ id: methodId, name: 'Printing', explanation: '', pricing: 'product', amount: '' }];
  setup.methodBindings = {};
  const f = await fixture(t, { initialDraft: MerchantDraftSchema.parse(value) });
  await f.open();
  const words = f.page.locator('.placement-heading-problem');
  const parts = () =>
    f.page.locator('#placement-properties').evaluate((panel) =>
      [...panel.querySelectorAll('.placement-panel-heading, .placement-property-section')].map((part) => {
        const { height } = part.getBoundingClientRect();
        return [(part as HTMLElement).offsetTop, height];
      }),
    );
  for (const width of [320, 390, 1280]) {
    await f.page.setViewportSize({ width, height: 800 });
    if (width < 1181) await f.page.locator('[data-panel="settings"]').click();
    const price = f.page.locator('[data-placement-methods]').getByRole('textbox').first();
    if (!(await price.isVisible())) await f.page.locator('[data-placement-methods] summary').first().click();
    await words.getByText('Add a price', { exact: true }).waitFor();
    const resting = await parts();
    await price.fill('4');
    await words.waitFor({ state: 'detached' });
    assert.deepEqual(await parts(), resting, `typed at ${width}`);
    await price.fill('');
    await words.waitFor();
    assert.deepEqual(await parts(), resting, `emptied at ${width}`);
  }
});

test('the title line stays one line on a narrow phone in every language', { timeout: 60_000 }, async (t) => {
  const f = await editor(t);
  await f.page.setViewportSize({ width: 320, height: 800 });
  await touch(f);
  for (const locale of ['en', 'nl', 'de', 'fr', 'es', 'it']) {
    await f.open(locale);
    await f.page.locator('[data-panel="placements"]').click();
    await outline(f.page).locator('[data-outline-select-view-id="back"]').click();
    const line = f.page.locator('.placement-heading-problem');
    await line.waitFor();
    const found = await line.evaluate((element) => {
      const width = (part: Element | null | undefined) => part?.getBoundingClientRect().width ?? 0;
      return {
        height: element.parentElement?.getBoundingClientRect().height,
        name: width(element.previousElementSibling),
        words: width(element.lastElementChild),
        menuEnd: element.nextElementSibling?.getBoundingClientRect().right ?? Number.NaN,
      };
    });
    assert.equal(found.height, 40, locale);
    assert.ok(found.name >= 72 && found.words > 100 && found.menuEnd <= 320, JSON.stringify({ locale, found }));
  }
});
