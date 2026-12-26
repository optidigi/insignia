import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import type { ConfigView } from '../../src/shared/admin-view.ts';
import { required } from './support/fixtures.mts';
import { fixture, hostSave, imageUrl } from './support/selected-browser.mts';

type Photo = { name: string; width?: number; height?: number; unlinked?: boolean };
const sizes = ['M', 'L'];
const urlOf = (index: number) => (index ? `https://cdn.shopify.com/synthetic-selected/mug-${index}.svg` : imageUrl);
const button = (page: Page, name: string | RegExp) =>
  page.getByRole('button', { name, ...(typeof name === 'string' ? { exact: true } : {}) });

async function shop(
  t: Parameters<typeof fixture>[0],
  photos: Photo[],
  broken = new Set<string>(),
  main = 0,
  variants?: Pick<ConfigView['product'], 'options' | 'variants'>,
) {
  const shape = photos.map(({ width = 1000, height = 1000 }) => ({ width, height }));
  const f = await fixture(t, { absent: true });
  await f.page.route('https://cdn.shopify.com/synthetic-selected/**', (route) => {
    const url = new URL(route.request().url());
    const index = photos.findIndex((_, item) => new URL(urlOf(item)).pathname === url.pathname);
    if (broken.has(photos[index]?.name ?? '')) return route.abort('failed');
    const { width, height } = shape[index] ?? { width: 1000, height: 1000 };
    return route.fulfill({
      contentType: 'image/svg+xml',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="hsl(${index * 40} 50% 70%)"/></svg>`,
    });
  });
  const facts: Partial<ConfigView['product']> = {
    images: photos
      .map(({ name }, index) => ({ id: `image_${index + 1}`, url: urlOf(index), ...shape[index]!, alt: name }))
      .sort((a, b) => Number(b.url === urlOf(main)) - Number(a.url === urlOf(main))),
    options: [
      { id: 'size', name: 'Size', values: sizes },
      { id: 'colour', name: 'Colour', values: photos.map(({ name }) => name) },
    ],
    variants: photos.flatMap(({ name, unlinked }, index) =>
      sizes.map((size, item) => ({
        id: `gid://shopify/ProductVariant/${index * sizes.length + item + 1}`,
        title: `${size} / ${name}`,
        imageUrl: unlinked ? null : urlOf(index),
        selectedOptions: [
          { name: 'Size', value: size },
          { name: 'Colour', value: name },
        ],
      })),
    ),
  };
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const view = f.view();
    return route.fulfill({ json: { ...view, product: { ...view.product, ...facts, ...variants } } });
  });
  await f.open();
  await f.page.locator('.placement-canvas-status.is-ready').waitFor({ state: 'attached' });
  const panel = f.page.locator('[data-variant-photo-panel]');
  const card = (name: string) => panel.locator('[data-photo-group-key]').filter({ hasText: name });
  const showView = () => f.page.locator('[data-outline-select-view-id]').first().click();
  return {
    f,
    page: f.page,
    panel,
    card,
    showView,
    async place() {
      await button(f.page, 'Add placement').first().click();
      await f.page.getByRole('textbox', { name: /^Placement name/ }).waitFor();
      await showView();
      await panel.waitFor();
    },
    toCheck: (count: number) =>
      panel
        .getByText('Check', { exact: true })
        .nth(count - 1)
        .waitFor(),
    undo: () => button(f.page, 'Undo').first(),
  };
}
async function saved(f: Awaited<ReturnType<typeof shop>>['f']) {
  while (f.mutations.length < 2) await f.page.waitForTimeout(50);
}
const question = (page: Page, count: number) =>
  page.getByText(`Is the artwork area right on these ${count} photos?`, { exact: true });
const mugs = ['White', 'Green', 'Red', 'Blue', 'Black', 'Sand'].map((name) => ({ name }));

test('six colours open filled in; one button confirms five photos and one undo takes that back', {
  timeout: 60_000,
}, async (t) => {
  const { f, page, panel, place, toCheck, undo } = await shop(t, mugs);
  await button(page, 'Group by Colour').waitFor();
  assert.equal(await panel.locator('[data-photo-group-key]').count(), 6);
  await panel.getByText('Select all 6 photos', { exact: true }).waitFor();
  assert.equal(await undo().isDisabled(), true, 'the photos are part of the start');
  assert.equal(await page.evaluate(() => dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
  assert.equal(await button(page, /^Yes, confirm/).count(), 0, 'nothing to check without an artwork area');

  await place();
  await panel.getByText('Is the artwork area right on these 5 photos?', { exact: true }).waitFor();
  assert.equal(await panel.locator('.variant-photo-panel__area').count(), 6);
  const viewMark = page.locator('.placement-outline-mark').filter({ hasText: 'Check 5 photos' });
  await viewMark.waitFor();
  const confirm = button(page, 'Yes, confirm all');
  await confirm.click();
  await confirm.waitFor({ state: 'detached' });
  await viewMark.waitFor({ state: 'detached' });
  assert.equal(await panel.getByText('Check', { exact: true }).count(), 0);
  await page.locator('[data-variant-photo-panel]:focus').waitFor();
  await undo().click();
  await toCheck(5);
  await panel.focus();
  const focused = () =>
    page.evaluate(() => {
      let element = document.activeElement;
      while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
      return (element?.getRootNode() as ShadowRoot | undefined)?.host?.textContent ?? '';
    });
  for (let press = 0; press < 5 && (await focused()) !== 'Yes, confirm all'; press++) await page.keyboard.press('Tab');
  assert.equal(await focused(), 'Yes, confirm all');
  await page.keyboard.press('Enter');
  await button(page, /^Yes, confirm/).waitFor({ state: 'detached' });
  await page.locator('[data-variant-photo-panel]:focus').waitFor();
  await button(page, /Green$/)
    .first()
    .press('Enter');
  await panel.locator('.is-previewing[data-photo-group-key*="Green"]').waitFor();
  await button(page, /White$/)
    .first()
    .press('Enter');
  await panel.locator('.is-previewing[data-photo-group-key*="White"]').waitFor();

  await place();
  await question(page, 5).waitFor();
  await hostSave(page);
  await saved(f);
  const photos = required(required(f.read().selectedSetup).product.variantPhotos);
  assert.deepEqual(photos.groupingOptionIds, ['colour']);
  assert.equal(photos.assignments.filter(({ imageId }) => imageId).length, 6);

  const ruler = page.locator('.placement-canvas-ruler').getByRole('button');
  await button(page, /Green$/)
    .first()
    .click();
  await ruler.waitFor({ state: 'detached' });
  await button(page, /White$/)
    .first()
    .click();
  await ruler.click();
  await button(page, 'Cancel measurement').first().waitFor();
});

test('Confirm leaves out a photo of another shape and one that did not load; a selected one is confirmed', {
  timeout: 60_000,
}, async (t) => {
  const photos = mugs.map(({ name }) => (name === 'Blue' ? { name, width: 1000, height: 1400 } : { name }));
  const { page, panel, card, place } = await shop(t, photos, new Set(['Red']));
  await place();
  await card('Red').getByText('Image unavailable', { exact: true }).waitFor();
  await card('Blue').getByText('Different shape', { exact: true }).waitFor();
  assert.match(await panel.locator('[data-photo-group-key]').first().innerText(), /Blue/, 'another shape comes first');
  await question(page, 3).waitFor();
  await button(page, 'Yes, confirm all').click();
  await button(page, /^Yes, confirm/).waitFor({ state: 'detached' });
  await card('Blue').getByText('Different shape', { exact: true }).waitFor();
  await panel.getByRole('checkbox', { name: 'Select Blue', exact: true }).click();
  await button(page, 'Yes, confirm').click();
  await card('Blue').getByText('Different shape', { exact: true }).waitFor({ state: 'detached' });
  await card('Red').getByText('Image unavailable', { exact: true }).waitFor();
});

test('60 colours: all photos load without scrolling, and a broken one far down is never confirmed', {
  timeout: 90_000,
}, async (t) => {
  const photos = Array.from({ length: 60 }, (_, index) => ({ name: `Colour ${index + 1}.` }));
  const { f, page, card, place } = await shop(t, photos, new Set(['Colour 50.']));
  await place();
  await question(page, 58).waitFor();
  await button(page, 'Yes, confirm all').click();
  await button(page, /^Yes, confirm/).waitFor({ state: 'detached' });
  await card('Colour 50.').getByText('Image unavailable', { exact: true }).waitFor();
  await hostSave(page);
  await saved(f);
  const { assignments } = required(required(f.read().selectedSetup).product.variantPhotos);
  const waiting = assignments.filter(({ needsAlignmentReview }) => needsAlignmentReview);
  assert.deepEqual(
    waiting.map(({ groupKey }) => groupKey).filter((key) => !key.includes('Colour 1.')),
    [JSON.stringify([['colour', 'Colour 50.']])],
  );
});

test('a new product opens on the colour of the main photo, not on the first colour', { timeout: 60_000 }, async (t) => {
  const { panel } = await shop(t, mugs, new Set(), 2);
  await panel.locator('.is-previewing[data-photo-group-key*="Red"]').waitFor();
});

test('a colour without a linked photo shows the main one and asks for nothing; the grid asks for small copies', {
  timeout: 60_000,
}, async (t) => {
  const asked: string[] = [];
  const { page, panel, card, place } = await shop(
    t,
    mugs.map((mug, index) => (index > 2 ? { ...mug, unlinked: true } : mug)),
  );
  page.on('request', (request) => asked.push(request.url()));
  await place();
  await question(page, 2).waitFor();
  await card('Sand').getByText('Shared image', { exact: true }).waitFor();
  assert.equal(await panel.getByText('Image needed').count(), 0);
  await page.reload();
  await panel.waitFor();
  await page.waitForTimeout(500);
  assert.ok(asked.some((url) => url === `${urlOf(1)}?width=400`));
  assert.ok(!asked.includes(urlOf(1)), 'the full photo loads only on the canvas');
});

test('removing the view and adding a photo again fills in the others as a step of its own', {
  timeout: 60_000,
}, async (t) => {
  const { page, card, undo } = await shop(t, mugs);
  await button(page, 'Remove view').click();
  await page.locator('s-modal').getByRole('button', { name: 'Remove view', exact: true }).click();
  await button(page, /^(Add view|Choose image|Add product view)/)
    .first()
    .click();
  await page.locator('button.placement-image-choice').first().click();
  await page
    .locator('s-modal:has(.placement-image-picker)')
    .getByRole('button', { name: 'Add view', exact: true })
    .click();
  await card('Green').getByText('Shared image', { exact: true }).waitFor({ state: 'detached' });
  await undo().click();
  await card('Green').getByText('Shared image', { exact: true }).waitFor();
  await page.locator('.placement-canvas-status.is-ready').waitFor({ state: 'attached' });
});

test('on a phone the button stays under the pinned photo, and nothing is wider than 320 pixels', {
  timeout: 90_000,
}, async (t) => {
  const { f, page, panel, place } = await shop(
    t,
    Array.from({ length: 24 }, (_, index) => ({ name: `Colour ${index + 1}` })),
  );
  await place();
  await hostSave(page);
  await saved(f);
  await page.setViewportSize({ width: 320, height: 640 });
  for (const locale of ['en', 'de', 'fr', 'es', 'it', 'nl']) {
    await page.goto(`${f.base}/admin/products/111/config?locale=${locale}`);
    await page.locator('.placement-canvas-status.is-ready').waitFor({ state: 'attached' });
    if (!(await panel.isVisible())) await page.getByRole('tab').nth(1).click();
    await panel.locator('[data-photo-group-key]').nth(15).scrollIntoViewIfNeeded();
    const { gap, width, cut } = await page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect() ?? new DOMRect();
      const row = document.querySelector('.variant-photo-panel__check');
      return {
        gap: box('.variant-photo-panel__check').top - box('.placement-workspace').bottom,
        width: document.documentElement.scrollWidth,
        cut: !row || row.scrollWidth > row.clientWidth,
      };
    });
    assert.ok(Math.abs(gap) <= 1, `${locale}: the row sits under the photo (${gap}px)`);
    assert.equal(width, 320, locale);
    assert.equal(cut, false, locale);
  }
});

for (const withFinish of [false, true]) {
  test(`size photos survive saving and reopening${withFinish ? ' with a missing finish photo' : ''}`, {
    timeout: 60_000,
  }, async (t) => {
    const sizes = ['Small', 'Large'];
    const finishes = withFinish ? ['Matte', 'Gloss'] : [''];
    const { f, panel, place, page } = await shop(
      t,
      sizes.map((name) => ({ name })),
      new Set(),
      0,
      {
        options: [
          { id: 'size', name: 'Size', values: sizes },
          ...(withFinish ? [{ id: 'finish', name: 'Finish', values: finishes }] : []),
        ],
        variants: sizes.flatMap((size, index) =>
          finishes.map((finish, item) => ({
            id: `gid://shopify/ProductVariant/${index * finishes.length + item + 1}`,
            title: [size, finish].filter(Boolean).join(' / '),
            imageUrl: size === 'Large' && finish === 'Matte' ? null : urlOf(index),
            selectedOptions: [{ name: 'Size', value: size }, ...(finish ? [{ name: 'Finish', value: finish }] : [])],
          })),
        ),
      },
    );
    const cards = panel.locator('[data-photo-group-key]');
    await cards.first().waitFor();
    assert.equal(await cards.count(), sizes.length * finishes.length);
    await place();
    await button(page, /^Yes, confirm/).click();
    await hostSave(page);
    await saved(f);
    const photos = required(required(f.read().selectedSetup).product.variantPhotos);
    assert.deepEqual(photos.groupingOptionIds, withFinish ? ['size', 'finish'] : ['size']);
    const large = photos.assignments.filter(({ imageId }) => imageId === 'image_2');
    assert.equal(large.length, 1);
    assert.equal(large[0]?.groupKey, withFinish ? '[["size","Large"],["finish","Gloss"]]' : '[["size","Large"]]');
    await f.open();
    await page.locator('.placement-canvas-status.is-ready').waitFor({ state: 'attached' });
    if (!(await panel.isVisible())) await page.locator('[data-outline-select-view-id]').first().click();
    await cards.first().waitFor();
    assert.equal(await cards.count(), sizes.length * finishes.length);
    if (withFinish) await cards.filter({ hasText: 'Large / Matte' }).getByText('Shared image').waitFor();
    assert.equal(await panel.getByText('Check', { exact: true }).count(), 0);
  });
}

test('Select all names the filtered photos and selects only those without changing the product', async (t) => {
  const { f, panel, card } = await shop(t, [...mugs, { name: 'Light blue' }, { name: 'Navy' }, { name: 'Pink' }]);
  const selection = panel.locator('.variant-photo-panel__selection');
  await selection.getByText('Select all 9 photos', { exact: true }).waitFor();
  await panel.getByRole('searchbox', { name: 'Search photos' }).fill('blue');
  await selection.getByText('Select all 2 photos', { exact: true }).waitFor();
  await selection.getByRole('checkbox').click();
  await selection.getByText('2 selected', { exact: true }).waitFor();
  await panel.getByRole('searchbox', { name: 'Search photos' }).fill('');
  await card('Pink').waitFor();
  assert.equal(await panel.locator('.is-selected[data-photo-group-key]').count(), 2);
  assert.equal(await card('Pink').getByRole('checkbox').isChecked(), false);
  await button(f.page, 'Use one image').waitFor();
  assert.equal(f.mutations.length, 0);
});
