import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import type { Page } from 'playwright';
import { required } from './support/fixtures.mts';
import { draft, fixture, hostSave, imageUrl, selectedConfigView } from './support/selected-browser.mts';

// #1369: a product nobody set up opens with its first Shopify photo as the first view.
const images = [{ id: 'image_501', url: imageUrl, width: 1000, height: 1000, alt: 'Synthetic mug' }];
const fresh = { absent: true, images };
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const viewName = (page: Page) => page.getByRole('textbox', { name: /^View name/ });
const start = (page: Page) => page.locator('.placement-start-copy');
const photoShown = (page: Page) => page.locator('.placement-canvas-status.is-ready').waitFor({ state: 'attached' });
const nothingUnsaved = async (page: Page) => {
  assert.equal(await page.evaluate(() => dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
  for (const control of ['undo', 'redo'])
    assert.equal(
      await button(page, control === 'undo' ? 'Undo' : 'Redo')
        .first()
        .isDisabled(),
      true,
      control,
    );
};
/** The merchant comes back to this tab, which reads the product again. */
const look = async (page: Page) => {
  const read = page.waitForResponse((r) => r.url().endsWith('/config') && r.request().method() === 'GET');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await read;
};

test('opening shows the photo as View 1, saves nothing and leaves without a warning', {
  timeout: 60_000,
}, async (t) => {
  const f = await fixture(t, fresh);
  await f.open();
  await photoShown(f.page);
  assert.equal(await viewName(f.page).inputValue(), 'View 1');
  assert.equal(await start(f.page).count(), 0);
  assert.equal(
    await f.page.evaluate(() => !!document.activeElement?.closest('s-text-field')),
    false,
    'the name field has no focus',
  );
  await nothingUnsaved(f.page);
  // Read again, as every return to the tab does: the same view, still nothing unsaved.
  await look(f.page);
  await nothingUnsaved(f.page);
  await f.page.reload();
  await photoShown(f.page);
  assert.deepEqual(f.mutations, []);
});

test('the first change and one save store the view; Undo and Discard go back to the photo', {
  timeout: 60_000,
}, async (t) => {
  const f = await fixture(t, fresh);
  await f.open();
  await photoShown(f.page);
  const added = f.page.getByRole('textbox', { name: /^Placement name/ });
  await button(f.page, 'Add placement').first().click();
  await added.waitFor();
  await button(f.page, 'Undo').first().click();
  await added.waitFor({ state: 'detached' });
  await photoShown(f.page);
  assert.equal(await viewName(f.page).inputValue(), 'View 1');
  await viewName(f.page).fill('Front');
  const saved = f.page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/config'));
  await hostSave(f.page);
  await saved;
  const stored = required(f.read().selectedSetup).product;
  assert.deepEqual(
    stored.views.map((view) => [view.name, view.imageUrl]),
    [['Front', imageUrl]],
  );
  assert.deepEqual(
    f.mutations.map((entry) => JSON.parse(entry.body).action),
    ['create', 'save'],
  );
});

test('a setup that was saved without its view stays empty, with the neutral drawing', {
  timeout: 60_000,
}, async (t) => {
  const emptied = structuredClone(draft);
  required(emptied.selectedSetup).product.views = [];
  required(emptied.selectedSetup).product.images = images;
  const f = await fixture(t, {
    images,
    initialDraft: MerchantDraftSchema.parse({
      ...emptied,
      methods: [],
      placements: [],
      pricingRules: [],
      labels: undefined,
      geometry: { version: 'm5-geometry-v1', views: [{ id: 'front', placements: [], variantImages: [] }], steps: [] },
    }),
  });
  await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
  await start(f.page).waitFor();
  await f.page.setViewportSize({ width: 320, height: 640 });
  await f.page.goto(`${f.base}/admin/products/111/config?locale=de`);
  const heading = start(f.page).getByRole('heading', { name: 'Fügen Sie Ihre erste Produktansicht hinzu' });
  assert.equal(await heading.evaluate((element) => getComputedStyle(element).textAlign), 'center');
  assert.match(required(await f.page.locator('.placement-start-image s-image').getAttribute('src')), /empty-records/);
});

test('staff without rights see the photo and can change nothing', { timeout: 60_000 }, async (t) => {
  const f = await fixture(t, { ...fresh, readOnly: true });
  await f.open();
  await photoShown(f.page);
  await f.page.locator('.placement-workflow-content[inert]').waitFor({ state: 'attached' });
  assert.deepEqual(f.mutations, []);
});

test('two tabs with a new product: an untouched one shows what the other saved, a changed one keeps its work', {
  timeout: 60_000,
}, async (t) => {
  const f = await fixture(t, fresh);
  let exists = false;
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (route.request().method() !== 'GET' || !exists) return route.fallback();
    return route.fulfill({ json: { ...f.view(), config: selectedConfigView().config } });
  });
  const warning = f.page.locator('s-banner').filter({ hasText: 'This draft was saved elsewhere' });
  const placement = f.page.getByText('Right chest', { exact: true }).first();
  await f.open();
  await photoShown(f.page);
  exists = true;
  await look(f.page);
  await placement.waitFor();
  assert.equal(await warning.count(), 0);
  await nothingUnsaved(f.page);

  exists = false;
  await f.page.reload();
  await photoShown(f.page);
  await viewName(f.page).fill('Mine');
  exists = true;
  await look(f.page);
  await warning.waitFor();
  assert.equal(await viewName(f.page).inputValue(), 'Mine');
});

test('on a phone the view name and Add placement are on the first screen, in every language', {
  timeout: 120_000,
}, async (t) => {
  const f = await fixture(t, fresh);
  for (const locale of ['en', 'nl', 'de', 'fr', 'es', 'it'])
    for (const width of [320, 390]) {
      await f.page.setViewportSize({ width, height: 640 });
      await f.page.goto(`${f.base}/admin/products/111/config?locale=${locale}`);
      await photoShown(f.page);
      const seen = await f.page.evaluate(() => {
        const title = document.querySelector<HTMLElement>('.placement-canvas-title');
        const add = document.querySelector<HTMLElement>('.placement-canvas-actions s-button[icon="plus"]');
        const box = add?.getBoundingClientRect();
        return {
          name: title?.textContent,
          cut: !title || title.scrollWidth > title.clientWidth,
          add: !!box && box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth,
          caption: document.querySelector('.placement-toolbar-caption')?.textContent,
        };
      });
      assert.deepEqual(
        { ...seen, name: undefined },
        { name: undefined, cut: false, add: true, caption: '' },
        `${locale} ${width}: ${seen.name}`,
      );
    }
});

// #1370: the message about a photo that doesn't load stood below the zoom bar.
test('a photo that does not load says so in the middle of the canvas, with nothing over it', {
  timeout: 90_000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.route(imageUrl, (route) => route.abort('failed'));
  for (const width of [320, 390, 1280]) {
    await f.page.setViewportSize({ width, height: 696 });
    await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
    const message = f.page.locator('.placement-canvas-status.is-problem');
    await message.getByText('Image not loaded. Change the image or reload the page.').waitFor();
    assert.deepEqual(
      await message.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const canvas = required(element.closest('.placement-canvas-component')).getBoundingClientRect();
        function required(value: Element | null) {
          if (!value) throw new Error('No canvas');
          return value;
        }
        const points = [0.1, 0.5, 0.9].flatMap((x) =>
          [0.15, 0.5, 0.85].map((y) => [box.left + box.width * x, box.top + box.height * y] as const),
        );
        return {
          free: points.every(([x, y]) => element.contains(document.elementFromPoint(x, y))),
          middle: Math.abs(box.top + box.height / 2 - (canvas.top + canvas.height / 2)) < 30,
        };
      }),
      { free: true, middle: true },
      `${width}`,
    );
  }
});
