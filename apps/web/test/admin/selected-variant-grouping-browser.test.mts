import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MerchantDraftSchema } from '@insignia/contracts';
import type { Route } from 'playwright';
import { required } from './support/fixtures.mts';
import { draft, editName, fixture, hostSave, imageUrl } from './support/selected-browser.mts';

// Scope: real built merchant UI with the pinned real Polaris select, driven through its inner native
// control as a merchant does. Setting `value` on the host element instead would hide #1107.

const photoPath = fileURLToPath(
  new URL('../../../../frontend/admin/examples/admin/support/assets/legacy-catalog/hoodie-front.jpg', import.meta.url),
);
const redImage = {
  id: 'image_2',
  url: 'https://cdn.shopify.com/synthetic-selected/hoodie-red-front.jpg',
  width: 1000,
  height: 1000,
  alt: 'Red hoodie',
};
const redAssignment = { groupKey: JSON.stringify([['colour', 'Red']]), viewId: 'front', imageId: redImage.id };
const combinations = ['Navy', 'Red'].flatMap((colour) => ['M', 'L'].map((size) => ({ colour, size })));

const showRedImage = (route: Route) =>
  route.fulfill({ path: photoPath, headers: { 'Access-Control-Allow-Origin': '*' } });

async function openGroupedByColour(
  t: Parameters<typeof fixture>[0],
  options: { image?: typeof showRedImage; needsAlignmentReview?: boolean; secondView?: boolean } = {},
) {
  const initialDraft = structuredClone(draft);
  const setup = required(initialDraft.selectedSetup);
  if (options.secondView)
    setup.product.views.push({ ...required(setup.product.views[0]), id: 'back', name: 'Back', placements: [] });
  setup.product.images = [...setup.product.images, redImage];
  setup.product.variantPhotos = {
    options: [
      { id: 'colour', name: 'Colour', values: ['Navy', 'Red'].map((label) => ({ id: label, label })) },
      { id: 'size', name: 'Size', values: ['M', 'L'].map((label) => ({ id: label, label })) },
    ],
    variants: combinations.map(({ colour, size }, index) => ({
      id: `gid://shopify/ProductVariant/${index + 1}`,
      label: `${colour} / ${size}`,
      optionValues: { colour, size },
    })),
    groupingOptionIds: ['colour'],
    assignments: [
      { groupKey: JSON.stringify([['colour', 'Navy']]), viewId: 'front', useShared: true },
      options.needsAlignmentReview ? { ...redAssignment, needsAlignmentReview: true } : redAssignment,
    ],
  };
  const f = await fixture(t, { initialDraft: MerchantDraftSchema.parse(initialDraft) });
  await f.page.route(`${redImage.url}*`, options.image ?? showRedImage);
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const view = f.view();
    return route.fulfill({
      json: {
        ...view,
        product: {
          ...view.product,
          images: [...required(view.product.images), redImage],
          options: [
            { id: 'colour', name: 'Colour', values: ['Navy', 'Red'] },
            { id: 'size', name: 'Size', values: ['M', 'L'] },
          ],
          variants: combinations.map(({ colour, size }, index) => ({
            id: `gid://shopify/ProductVariant/${index + 1}`,
            title: `${colour} / ${size}`,
            imageUrl: null,
            selectedOptions: [
              { name: 'Colour', value: colour },
              { name: 'Size', value: size },
            ],
          })),
        },
      },
    });
  });
  await f.open();
  const panel = f.page.locator('[data-variant-photo-panel]');
  // The panel belongs to the view's details, not the placement the fixture opens on.
  if (!(await panel.isVisible()))
    await f.page.locator('#placement-outline').getByText('Front', { exact: true }).first().click();
  await panel.waitFor();
  const photos = () => required(required(f.read().selectedSetup).product.variantPhotos);
  return {
    f,
    panel,
    photos,
    edit: () => panel.getByRole('button', { name: /^Group/ }).click(),
    varyBy: panel.getByRole('combobox', { name: 'Photos vary by' }),
    alsoVariesBy: panel.getByRole('combobox', { name: 'Also varies by' }),
    apply: panel.getByRole('button', { name: 'Apply grouping', exact: true }),
    async save(mutations: number) {
      await hostSave(f.page);
      const deadline = Date.now() + 8000;
      while (f.mutations.length < mutations && Date.now() < deadline) await f.page.waitForTimeout(50);
      assert.equal(f.mutations.length, mutations, 'The grouping change is saved');
    },
  };
}

test('#1107: grouped images return to the same image for all variants and stay so after a reload', {
  timeout: 45000,
}, async (t) => {
  const { f, panel, photos, edit, varyBy, apply, save } = await openGroupedByColour(t);
  const rows = panel.locator('[data-photo-group-key]');
  assert.equal(await rows.count(), 2);

  await edit();
  await varyBy.selectOption({ label: 'Same image for all variants' });
  await apply.click();
  await varyBy.waitFor({ state: 'detached' });
  await panel.getByText('Same image for all variants.', { exact: true }).waitFor();
  assert.equal(await rows.count(), 0);
  await save(1);
  assert.deepEqual(photos().groupingOptionIds, []);

  await f.open();
  await panel.or(f.page.locator('#placement-outline')).first().waitFor();
  if (!(await panel.isVisible()))
    await f.page.locator('#placement-outline').getByText('Front', { exact: true }).first().click();
  await panel.getByText('Same image for all variants.', { exact: true }).waitFor();
  assert.equal(await rows.count(), 0);
  assert.equal(required(required(f.read().selectedSetup).product.views[0]).imageUrl, imageUrl);

  // Grouping by the same option again brings back the images assigned before.
  await edit();
  assert.equal(
    await varyBy.evaluate((select: HTMLSelectElement) => select.selectedOptions[0]?.textContent),
    'Same image for all variants',
  );
  await varyBy.selectOption({ label: 'Colour' });
  await apply.click();
  await rows.first().waitFor();
  assert.equal(await rows.count(), 2);
  await save(2);
  assert.deepEqual(photos().groupingOptionIds, ['colour']);
  assert.deepEqual(
    photos().assignments.find((item) => item.groupKey === redAssignment.groupKey),
    redAssignment,
  );
});

test('Undo, Redo and reload restore the selected view, placement and appearance', { timeout: 45000 }, async (t) => {
  const { f, panel } = await openGroupedByColour(t, { secondView: true });
  const { page } = f;
  const chest = page.locator('[data-outline-select-placement-id="chest"]');
  const back = page.locator('[data-outline-select-view-id="back"]');
  const appearance = page.locator('.variant-photo-selector').getByRole('combobox');
  const shownAppearance = () => appearance.locator('option:checked').textContent();
  const history = (name: 'Undo' | 'Redo') => page.locator('[data-placement-editor]').getByRole('button', { name });

  await panel.getByRole('button', { name: 'Preview Red', exact: true }).click();
  await chest.click();
  await editName(page, 'Edited chest');
  await back.click();
  await appearance.selectOption({ label: 'Shared image' });

  await history('Undo').click();
  await chest.and(page.locator('[aria-pressed="true"]')).waitFor();
  assert.equal(await shownAppearance(), 'Red');

  await history('Redo').click();
  await back.and(page.locator('[aria-current="true"]')).waitFor();
  assert.equal(await shownAppearance(), 'Shared image');

  await page.goto(`${f.base}/admin/products/111/config?locale=en`);
  await back.and(page.locator('[aria-current="true"]')).waitFor();
  assert.equal(await shownAppearance(), 'Shared image');

  await f.open();
  await chest.and(page.locator('[aria-pressed="true"]')).waitFor();
  assert.equal(await shownAppearance(), 'Shared image');
});

test('#1107: an additional grouping option can return to "Choose an option"', { timeout: 45000 }, async (t) => {
  const { panel, photos, edit, alsoVariesBy, apply, save } = await openGroupedByColour(t);
  await edit();
  await panel.getByRole('button', { name: 'Add another option', exact: true }).click();
  assert.equal(await apply.isDisabled(), true, 'An unchosen option cannot be applied');
  await alsoVariesBy.selectOption({ label: 'Size' });
  assert.equal(await apply.isDisabled(), false);
  await alsoVariesBy.selectOption({ label: 'Choose an option' });
  assert.equal(await apply.isDisabled(), true, 'The choice is cleared');
  await alsoVariesBy.selectOption({ label: 'Size' });
  await apply.click();
  await panel.locator('[data-photo-group-key]').nth(3).waitFor();
  await save(1);
  assert.deepEqual(photos().groupingOptionIds, ['colour', 'size']);
});

test('"Use and next" assigns an image and moves to the next group without one; "Use image" finishes', {
  timeout: 45000,
}, async (t) => {
  const { f, panel, photos, edit, varyBy, apply, save } = await openGroupedByColour(t);
  // Grouping by size leaves both groups without an image.
  await edit();
  await varyBy.selectOption({ label: 'Size' });
  await apply.click();
  const groupKey = (size: string) => JSON.stringify([['size', size]]);
  await panel.getByRole('button', { name: 'Preview M', exact: true }).click();
  await panel.getByRole('button', { name: 'Choose image for M', exact: true }).click();

  const dialog = (size: string) => f.page.locator(`s-modal[heading="Choose Front image for ${size}"]`);
  const useNext = f.page.getByRole('button', { name: 'Use image and choose Front image for L', exact: true });
  await dialog('M').getByRole('radio', { name: 'Red hoodie' }).click();
  await useNext.click();
  await dialog('L').getByRole('radio', { name: 'Synthetic owned hoodie' }).click();
  assert.equal(await useNext.count(), 0, 'No further group needs an image');
  await dialog('L').getByRole('button', { name: 'Use image', exact: true }).click();
  await dialog('L').waitFor({ state: 'detached' });
  assert.equal(await f.page.locator('s-modal[heading^="Choose Front image"]').count(), 0);
  await save(1);
  assert.deepEqual(
    ['M', 'L'].map((size) => photos().assignments.find((item) => item.groupKey === groupKey(size))?.imageId),
    [redImage.id, 'product_111'],
  );
});

test('a colour image that does not load holds publishing until a retry loads it', { timeout: 45000 }, async (t) => {
  let answer: (route: Route) => unknown = (route) => route.abort('failed');
  let requests = 0;
  const { f, panel } = await openGroupedByColour(t, {
    image: async (route) => {
      requests++;
      await answer(route);
    },
  });
  const row = panel.locator('[data-photo-group-key*="Red"]');
  const retry = row.getByRole('button', { name: 'Retry Red image', exact: true });
  const publish = f.page.locator('s-button[slot="primary-action"]').filter({ hasText: /^Publish$/ });
  /** What the publish review says about the image. */
  async function review(heading: string) {
    await publish.evaluate((button: HTMLElement) => button.click());
    const modal = f.page.locator(`s-modal[heading="${heading}"]`);
    await modal.waitFor();
    const text = await modal.innerText();
    await modal
      .getByRole('button', { name: /^(Close|Cancel)$/ })
      .first()
      .click();
    await modal.waitFor({ state: 'detached' });
    return text;
  }
  await row.getByText('Image unavailable', { exact: true }).waitFor();
  assert.equal(await panel.getByRole('button', { name: 'Retry Navy image', exact: true }).count(), 0);
  assert.match(await review('Finish setup before publishing'), /Choose a working image for Red · Front\./);
  assert.equal(requests, 1);

  // A retry that fails again can be tried again.
  await retry.click();
  await row.getByText('Image unavailable', { exact: true }).waitFor();
  while (requests < 2) await f.page.waitForTimeout(20);

  let release: () => void = () => {};
  answer = async (route) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    await showRedImage(route);
  };
  await retry.click();
  await row.getByText('Loading image…', { exact: true }).waitFor();
  assert.match(await review('Finish setup before publishing'), /Wait for Red · Front to load\./);
  while (requests < 3) await f.page.waitForTimeout(20);
  release();
  await retry.waitFor({ state: 'detached' });
  assert.equal(await row.getByText(/Image unavailable|Loading image/).count(), 0);
  // Nothing holds it anymore: the publish starts, with a save.
  const started = f.page.waitForRequest((request) => request.method() === 'PUT');
  await publish.evaluate((button: HTMLElement) => button.click());
  await started;
  assert.equal(requests, 3, 'One request per try');
});

test('Confirm alignment waits until the image is shown and then has focus', { timeout: 45000 }, async (t) => {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { f, panel, photos, save } = await openGroupedByColour(t, {
    needsAlignmentReview: true,
    image: async (route) => {
      await held;
      await showRedImage(route);
    },
  });
  await panel.getByRole('button', { name: 'Review alignment for Red', exact: true }).click();
  const confirm = f.page.locator('[data-confirm-variant-alignment]');
  await confirm.waitFor();
  await f.page
    .getByText('Red · Front: is the artwork area in the same place on this photo?', { exact: true })
    .waitFor();
  await f.page.waitForTimeout(300);
  assert.equal(await confirm.evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled), true);
  release();
  await f.page.waitForFunction(
    () => document.activeElement?.hasAttribute('data-confirm-variant-alignment') ?? false,
    undefined,
    { timeout: 10000 },
  );
  assert.equal(await confirm.evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled), false);
  await confirm.click();
  await confirm.waitFor({ state: 'detached' });
  await save(1);
  assert.equal(
    photos().assignments.find((item) => item.groupKey === redAssignment.groupKey)?.needsAlignmentReview,
    false,
  );
});

for (const choice of ['an open grouping choice', 'ticked photos'])
  test(`#1284: ${choice} stays when another tab saved a newer version`, { timeout: 45000 }, async (t) => {
    const { f, panel, edit, varyBy } = await openGroupedByColour(t);
    const tick = panel.locator('s-checkbox[label="Select Navy"]').first();
    if (choice === 'ticked photos') await panel.getByRole('checkbox', { name: 'Select Navy' }).click();
    else {
      await edit();
      await varyBy.selectOption({ label: 'Same image for all variants' });
    }
    await f.page.route('**/api/admin/products/111/config', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const view = f.view();
      required(view.config).draftVersion = '2';
      return route.fulfill({ json: view });
    });
    await f.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await f.page.getByText('This draft was saved elsewhere', { exact: false }).first().waitFor();
    if (choice === 'ticked photos')
      assert.equal(await tick.evaluate((element: HTMLElementTagNameMap['s-checkbox']) => element.checked), true);
    else
      assert.equal(
        await varyBy.evaluate((select: HTMLSelectElement) => select.selectedOptions[0]?.textContent),
        'Same image for all variants',
      );
  });
