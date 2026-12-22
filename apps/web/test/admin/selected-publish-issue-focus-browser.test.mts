import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import type { Locator } from 'playwright';
import { required } from './support/fixtures.mts';
import { draft, fixture, methodId, product, selectedConfigView } from './support/selected-browser.mts';

// Scope: where a problem in the publish checklist takes the merchant, in the real built editor with synthetic
// provider HTTP. These are not native Shopify observations.
type Fixture = Awaited<ReturnType<typeof fixture>>;

const viewports = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
];

/** The first placement is priced per product and none of its sizes has a price yet. */
function unpricedDraft(sizeCount: number) {
  const value = structuredClone(draft);
  const selected = required(value.selectedSetup);
  const method = required(selected.product.methods[0]);
  method.pricing = 'product';
  method.amount = '';
  value.pricingRules = [];
  required(required(selected.product.views[0]).placements[0]).sizes = Array.from({ length: sizeCount }, (_, index) => ({
    id: index ? `size-${index}` : 'small',
    name: index ? `Size ${index}` : 'Small',
    widthPercent: String(50 - index),
    prices: {},
  }));
  required(selected.methodBindings[methodId]).prices = {
    default: { source: 'product', value: '' },
    '["chest","small"]': { source: 'product', value: '' },
  };
  return MerchantDraftSchema.parse(value);
}

const publishButton = (f: Fixture) =>
  f.page.locator('s-button[slot="primary-action"]').filter({ hasText: /^Publish$/ });
async function followIssue(f: Fixture, action: string) {
  await publishButton(f).evaluate((button: HTMLElement) => button.click());
  const checklist = f.page.locator('s-modal').filter({ hasText: 'Finish setup' });
  await checklist.getByRole('button', { name: action, exact: true }).click();
  await checklist.waitFor({ state: 'hidden' });
}

/** The control has keyboard focus and is what a pointer would hit: in view, and not under the pinned canvas. */
async function assertFocusedAndUncovered(control: Locator) {
  await control.evaluate(
    (element) =>
      new Promise<void>((resolve, reject) => {
        const deadline = performance.now() + 5000;
        const check = () => {
          let active = document.activeElement;
          while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
          const box = element.getBoundingClientRect();
          // The document hit is retargeted to the Polaris host that renders the control.
          const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
          const host = (element.getRootNode() as ShadowRoot).host;
          if (active === element && hit && (hit === host || host.contains(hit))) return resolve();
          if (performance.now() < deadline) return requestAnimationFrame(check);
          reject(
            new Error(
              `focus on ${active?.outerHTML.slice(0, 200)}; pointer hits ${hit?.outerHTML.slice(0, 200)} at ${Math.round(box.y)}`,
            ),
          );
        };
        check();
      }),
  );
}

for (const viewport of viewports) {
  const at = `${viewport.width}x${viewport.height}`;

  test(`"Add a price" in the publish checklist goes to the first size price (${at})`, { timeout: 30000 }, async (t) => {
    const f = await fixture(t, { initialDraft: unpricedDraft(1) });
    await f.page.setViewportSize(viewport);
    await f.open();
    await followIssue(f, 'Add a price');
    await assertFocusedAndUncovered(f.page.locator('.placement-price-row').getByRole('textbox'));
  });

  test(`"Add a price" opens a long size price list and goes to its first price (${at})`, {
    timeout: 30000,
  }, async (t) => {
    const f = await fixture(t, { initialDraft: unpricedDraft(8) });
    await f.page.setViewportSize(viewport);
    await f.open();
    await followIssue(f, 'Add a price');
    await assertFocusedAndUncovered(f.page.locator('.placement-price-row').first().getByRole('textbox'));
  });

  test(`"Review prices" opens a closed size price list and goes to the unreadable price (${at})`, {
    timeout: 30000,
  }, async (t) => {
    const f = await fixture(t, { initialDraft: unpricedDraft(8) });
    await f.open();
    const list = f.page.locator('.placement-price-row').first().locator('xpath=ancestor::details[1]');
    const setOpen = (open: boolean) =>
      list.evaluate((element: HTMLDetailsElement, value) => {
        element.open = value;
      }, open);
    await setOpen(true);
    const price = f.page.locator('.placement-price-row').nth(5).getByRole('textbox');
    await price.fill('1.234,5');
    await price.blur();
    await setOpen(false);
    // Phones show the canvas first, so the price was typed at the default desktop size.
    await f.page.setViewportSize(viewport);
    await followIssue(f, 'Review prices');
    await assertFocusedAndUncovered(price);
  });

  test(`"Add placement" in the publish checklist adds the placement and goes to its name (${at})`, {
    timeout: 30000,
  }, async (t) => {
    const value = structuredClone(draft);
    const setup = required(value.selectedSetup);
    required(setup.product.views[0]).placements = [];
    value.placements = [];
    value.pricingRules = [];
    value.geometry = { ...(value.geometry as object), views: [], steps: [] };
    const f = await fixture(t, { initialDraft: MerchantDraftSchema.parse(value) });
    await f.page.setViewportSize(viewport);
    await f.open();
    await followIssue(f, 'Add placement');
    await assertFocusedAndUncovered(f.page.getByRole('textbox', { name: /^Placement name/ }));
    assert.equal(await f.page.locator('[data-outline-select-placement-id]').count(), 1);
  });

  test(`the publish checklist opens the image picker, the method manager and the movement area (${at})`, {
    timeout: 45000,
  }, async (t) => {
    const value = structuredClone(draft);
    const front = required(required(value.selectedSetup).product.views[0]);
    const chest = required(front.placements[0]);
    required(value.selectedSetup).product.views.push({
      id: 'back',
      name: 'Back',
      imageUrl: '',
      imageWidth: 1,
      imageHeight: 1,
      placements: [{ ...structuredClone(chest), id: 'back-print', name: '', methodIds: [] }],
    });
    delete front.calibration;
    chest.customPlacementAllowed = true;
    const f = await fixture(t, { initialDraft: MerchantDraftSchema.parse(value) });
    await f.page.setViewportSize(viewport);
    await f.open();
    await publishButton(f).evaluate((button: HTMLElement) => button.click());
    const problems = f.page.locator('.placement-publication-issue s-text');
    await problems.first().waitFor();
    // Everything the setup still needs, in one list.
    assert.deepEqual((await problems.allInnerTexts()).sort(), [
      'Back · Unnamed placement: Choose at least one method, with a price.',
      'Back · Unnamed placement: Enter a placement name.',
      'Back: Choose an image for this view.',
      'Back: Measure this image so that Insignia knows the print sizes. Use a width you know on the product, such as the chest width.',
      'Front · Right chest: Set a movement area before allowing customers to move artwork.',
      'Front: Measure this image so that Insignia knows the print sizes. Use a width you know on the product, such as the chest width.',
    ]);
    await f.page.locator('s-modal').filter({ hasText: 'Finish setup' }).getByRole('button', { name: 'Cancel' }).click();
    await f.page.locator('s-modal').filter({ hasText: 'Finish setup' }).waitFor({ state: 'detached' });

    const dialog = f.page.locator('s-modal[data-method-dialog]');
    const close = async () => {
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await dialog.waitFor({ state: 'detached' });
    };
    await followIssue(f, 'Choose image');
    await dialog.and(f.page.locator('[heading="Change view image"]')).waitFor();
    await close();
    await followIssue(f, 'Manage methods');
    await dialog.and(f.page.locator('[heading*="ethod"]')).waitFor();
    assert.equal((await f.page.locator('.placement-view-overview-label').innerText()).trim(), 'Back');
    await close();
    await followIssue(f, 'Set movement area');
    await f.page.locator('.placement-toolbar-caption').getByText('Movement area', { exact: true }).waitFor();
  });
}

// An editor action never leaves a placement without sizes, so the checklist has no missing-size problem to follow.
test('a movement area being edited is kept when a photo or measurement button is used', {
  timeout: 45000,
}, async (t) => {
  const value = structuredClone(draft);
  const setup = required(value.selectedSetup);
  const front = required(setup.product.views[0]);
  const backImage = {
    ...required(setup.product.images[0]),
    id: 'product_back',
    url: 'https://cdn.shopify.com/back.jpg',
  };
  setup.product.images.push(backImage);
  const back = structuredClone(front);
  Object.assign(back, { id: 'back', name: 'Back', imageUrl: backImage.url });
  required(back.placements[0]).id = 'back-print';
  Object.assign(required(back.calibration), { imageUrl: backImage.url });
  const chest = required(front.placements[0]);
  chest.customPlacementAllowed = true;
  setup.product.views.push(back);
  delete front.calibration;
  const parsed = MerchantDraftSchema.parse(value);
  const f = await fixture(t, { initialDraft: parsed });
  await f.page.route(backImage.url, (route) => route.fulfill({ status: 404 }));
  await f.page.route('**/api/admin/products/111/config', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          json: {
            ...selectedConfigView(structuredClone(parsed), '1', true, 'ACTIVE', structuredClone(parsed.selectedSetup)),
            // Only Back's photo is gone from Shopify.
            product: { ...product, images: [required(setup.product.images[0])], imagesTruncated: false },
          },
        })
      : route.fallback(),
  );
  await f.open();
  const editing = f.page.locator('.placement-toolbar-caption').getByText('Movement area', { exact: true });
  const refusal = f.page
    .locator('.placement-notice')
    .getByText('Finish or cancel the movement area edit before changing selection.', { exact: true });
  await f.page.getByRole('button', { name: 'Set movement area', exact: true }).click();
  await editing.waitFor();
  const buttons = [
    f.page.locator('[data-product-photo-removed]').getByRole('button', { name: 'Choose image', exact: true }),
    f.page.locator('[data-measurement-needed]').getByRole('button', { name: 'Measure image', exact: true }),
  ];
  const kept: boolean[] = [];
  for (const button of buttons) {
    if (!(await editing.count())) await f.page.getByRole('button', { name: 'Set movement area', exact: true }).click();
    await editing.waitFor();
    await button.click();
    await f.page.waitForTimeout(200);
    kept.push((await editing.count()) === 1 && (await refusal.count()) === 1);
    const picker = f.page.locator('s-modal[heading="Change view image"]');
    if (await picker.count()) await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
  }
  assert.deepEqual(kept, [true, true]);
  assert.equal(await f.page.locator('.placement-canvas-ruler.is-active').count(), 0);
});

test('the only size of a placement cannot be removed', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await f.open();
  const remove = f.page.locator('.placement-size-row').getByRole('button', { name: /^Remove / });
  assert.equal(await remove.isDisabled(), true);
  await f.page.getByRole('button', { name: 'Add size', exact: true }).click();
  await remove.first().click();
  assert.equal(await f.page.locator('.placement-size-row').count(), 1);
  assert.equal(await remove.isDisabled(), true);
});
