import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import type { Page } from 'playwright';
import { required } from './support/fixtures.mts';
import { draft, fixture } from './support/selected-browser.mts';

// #1285: in the outline, a photo, its name and the number of placements share one line.
const long = 'Vorderansicht Langarm Damen mit Kapuze und Reissverschluss in allen Farben Gr. S';
const unbroken = 'Vorderansichtlangarmdamenmitkapuzeundreissverschlussinallenfarbenundgroessenxsxl';

async function outline(t: TestContext, views: [string, number][], locale = 'en', broken = false) {
  const value = structuredClone(draft);
  const setup = required(value.selectedSetup);
  const front = required(setup.product.views[0]);
  const chest = required(front.placements[0]);
  setup.product.views = views.map(([name, count], view) => ({
    ...structuredClone(front),
    id: view ? `view-${view}` : 'front',
    name,
    ...(broken && !view ? { needsAlignmentReview: true } : {}),
    placements: Array.from({ length: count }, (_, index) => ({
      ...structuredClone(chest),
      id: !view && !index ? 'chest' : `area-${view}-${index}`,
      name: index === 1 ? long : `Area ${index + 1}`,
    })),
  }));
  const f = await fixture(t, { initialDraft: MerchantDraftSchema.parse(value) });
  if (broken)
    await f.page.route('**/api/admin/products/111/config', (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const view = f.view();
      required(view.config).publishedSetup = structuredClone(setup);
      return route.fulfill({ json: view });
    });
  await f.open(locale);
  return f;
}
const rows = (page: Page) =>
  page.locator('.placement-view:visible, .placement-row:visible').evaluateAll((elements) =>
    elements.map((row) => {
      const box = (element: Element | null | undefined) => element?.getBoundingClientRect();
      const [first, second, third] = Array.from(row.children).filter((child) => child.getClientRects().length);
      const middle = (element: Element | undefined) => {
        const rect = box(element);
        return rect ? rect.top + rect.height / 2 : Number.NaN;
      };
      const label = second as HTMLElement;
      const actions = Array.from(
        row.parentElement?.querySelectorAll('[data-placement-row-action]') ?? [],
        (action) => box(action)?.left ?? 0,
      );
      return {
        name: label.textContent ?? '',
        oneLine: label.getBoundingClientRect().height < 22 && Math.abs(middle(first) - middle(label)) < 3,
        number: third?.matches('.placement-count') ? (third.firstElementChild?.textContent ?? '') : null,
        numberInLine: !third || Math.abs(middle(third) - middle(label)) < 3,
        numberWhole: !third?.matches('.placement-count') || third.scrollWidth <= third.clientWidth,
        numberFree: !third?.matches('.placement-count') || (box(third)?.right ?? 0) <= Math.min(...actions) + 1,
        cut: label.scrollWidth > label.clientWidth,
        title: label.title,
      };
    }),
  );
const noSideScroll = (page: Page) =>
  page.locator('.placement-outline-body').evaluate((body) => body.scrollWidth <= body.clientWidth);

test('photo, name and number share one line for every count and width', { timeout: 60_000 }, async (t) => {
  // Twenty views; the counts stay within what one editor can hold comfortably on screen.
  const views: [string, number][] = [
    ['Front', 2],
    [long, 12],
    [unbroken, 100],
    ['Empty', 0],
    ['One', 1],
    ...Array.from({ length: 15 }, (_, index): [string, number] => [`View ${index + 6}`, 1]),
  ];
  const { page } = await outline(t, views);
  for (const width of [1300, 1000, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 390) await page.locator('[data-panel="placements"]').click();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const shown = await rows(page);
    assert.ok(shown.length >= 22, `${shown.length} rows at ${width}`);
    for (const row of shown) {
      const where = `${row.name} at ${width}: ${JSON.stringify(row)}`;
      assert.ok(row.oneLine && row.numberInLine && row.numberWhole, where);
      assert.equal(row.title, row.cut ? row.name : '', where);
      if (row.name === long || row.name === unbroken) assert.ok(row.cut, where);
    }
    assert.deepEqual(
      shown
        .filter((row) => row.number !== null)
        .slice(0, 5)
        .map((row) => row.number),
      ['2', '12', '100', '0', '1'],
    );
    assert.ok(await noSideScroll(page), `sideways at ${width}`);
    // The row's buttons take the place of the number.
    const count = page.locator('.placement-view-heading').first().locator('.placement-count');
    await page.locator('.placement-view').first().hover();
    assert.equal(await count.evaluate((element) => getComputedStyle(element).opacity), '0', `hover at ${width}`);
    await page.mouse.move(0, 0);
  }
});

test('the usual short names fit beside 12 placements in every language', { timeout: 90_000 }, async (t) => {
  for (const [locale, name] of [
    ['en', 'Front'],
    ['nl', 'Voorkant'],
    ['de', 'Vorderseite'],
    ['fr', 'Devant'],
    ['es', 'Frontal'],
    ['it', 'Davanti'],
  ] as const) {
    const { page } = await outline(t, [[name, 12]], locale);
    await page.setViewportSize({ width: 1300, height: 900 });
    const row = required((await rows(page))[0]);
    assert.equal(row.cut, false, `${name} in ${locale}`);
  }
});

test('the Tab key shows the full name in the row; a click does not', { timeout: 45_000 }, async (t) => {
  const { page } = await outline(t, [
    [long, 12],
    ['Back', 1],
  ]);
  await page.setViewportSize({ width: 1300, height: 900 });
  const view = page.locator('[data-outline-select-view-id="front"]');
  const height = () => view.evaluate((element) => element.getBoundingClientRect().height);
  const resting = await height();
  await view.click();
  assert.equal(await height(), resting);
  await page.locator('.placement-disclosure').first().focus();
  await page.keyboard.press('Tab');
  assert.equal(await view.evaluate((element) => element === document.activeElement), true);
  assert.ok((await height()) > resting);
  assert.equal(required((await rows(page))[0]).cut, false);
  await page.keyboard.press('Tab');
  assert.equal(await height(), resting);
});

test('a screen reader hears the name and the count in words, and the missing step at its mark', {
  timeout: 45_000,
}, async (t) => {
  const { page } = await outline(t, [['Front', 12]], 'de', true);
  const list = page.locator('#placement-outline');
  await list.getByRole('button', { name: 'Front 12 Positionen', exact: true }).waitFor();
  await list.getByRole('button', { name: 'Ausrichtung nicht geprüft', exact: true }).waitFor();
  assert.equal(await page.locator('.placement-count [accessibilityvisibility="hidden"]').innerText(), '12');
});

test('on a phone, a tapped row opens its settings with the full name', { timeout: 45_000 }, async (t) => {
  const f = await outline(t, [
    ['Front', 1],
    [long, 12],
  ]);
  await f.page.setViewportSize({ width: 390, height: 844 });
  const devtools = await f.context.newCDPSession(f.page);
  await devtools.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  assert.ok(await f.page.evaluate(() => matchMedia('(hover: none), (pointer: coarse)').matches));
  await f.page.locator('[data-panel="placements"]').click();
  for (const row of await rows(f.page))
    assert.ok(row.oneLine && row.numberInLine && row.numberFree, `the buttons leave the number free: ${row.name}`);
  assert.ok(await f.page.locator('.placement-row-dimensions').count(), 'a placement has a size');
  assert.equal(await f.page.locator('.placement-row-dimensions:visible').count(), 0, 'its name gets that room');
  await f.page.locator('[data-outline-select-view-id="view-1"]').click();
  const field = f.page.getByRole('textbox', { name: /^View name/ });
  await field.waitFor();
  assert.equal(await field.inputValue(), long);
});
