import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import type { Locator } from 'playwright';
import { required } from './support/fixtures.mts';
import { draft, fixture, methodId } from './support/selected-browser.mts';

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

async function followIssue(f: Fixture, action: string) {
  await f.page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: /^Publish$/ })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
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

  test(`"Add placement" in the publish checklist goes to the view's Add placement button (${at})`, {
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
    await assertFocusedAndUncovered(f.page.locator('#placement-properties [data-add-placement]').getByRole('button'));
  });
}

// An editor action never leaves a placement without sizes, so the checklist has no missing-size problem to follow.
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
