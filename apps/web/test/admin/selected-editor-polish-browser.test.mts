import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type MerchantDraft, MerchantDraftSchema } from '@insignia/contracts';
import type { ConfigView } from '../../src/shared/admin-view.ts';
import { required } from './support/fixtures.mts';
import {
  catalog,
  draft,
  editName,
  fixture,
  hostSave,
  methodId,
  product,
  routeMethodLibrary,
  selectedConfigView,
} from './support/selected-browser.mts';

// Scope: real built UI/client/Polaris in an isolated browser with synthetic provider HTTP and App Bridge doubles (#442).
// These are not native Shopify observations.
type Fixture = Awaited<ReturnType<typeof fixture>>;

const publishButton = (f: Fixture) =>
  f.page.locator('s-button[slot="primary-action"]').filter({ hasText: /^Publish$/ });
/** The editor reads `value` as the live setup and the current draft, with `fresh` product data from Shopify. */
const serveLive = (f: Fixture, value: MerchantDraft, fresh: Partial<ConfigView['product']> = {}) =>
  f.page.route('**/api/admin/products/111/config', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          json: {
            ...selectedConfigView(structuredClone(value), '1', true, 'ACTIVE', required(value.selectedSetup)),
            product: { ...product, ...fresh },
          },
        })
      : route.fallback(),
  );

const clickPublish = (f: Fixture) =>
  publishButton(f).evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());

test('#442 item 1: the publish dialog says plainly that shoppers can customize the product once it is live', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  await clickPublish(f);
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  await modal.waitFor({ state: 'visible' });
  const text = await modal.innerText();
  assert.match(text, /Shoppers will be able to customize this product/);
  assert.doesNotMatch(text, /preview/i);
  await modal.getByRole('button', { name: 'Publish', exact: true }).waitFor();
});

test('#442 item 2: "Draft saved" goes to the Shopify toast, which stays long enough to read', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.addInitScript(() => {
    const toasts: [string, { duration?: number } | undefined][] = [];
    (window as unknown as { toasts: typeof toasts }).toasts = toasts;
    window.shopify = {
      ...window.shopify,
      toast: { show: (message: string, options?: { duration?: number }) => toasts.push([message, options]) },
    } as Window['shopify'];
  });
  await f.open();
  await editName(f.page, 'Toasted');
  await hostSave(f.page);
  await f.page.waitForFunction(() => (window as unknown as { toasts: unknown[] }).toasts.length > 0);
  const [message, options] = await f.page.evaluate(
    () => (window as unknown as { toasts: [string, { duration?: number }][] }).toasts[0]!,
  );
  assert.equal(message, 'Draft saved.');
  assert.ok((options?.duration ?? 0) >= 8000, 'long enough to read');
  assert.equal(await f.page.locator('.placement-notice.is-feedback').count(), 0, 'no in-page banner over the fields');
  assert.equal(
    await f.page.locator('.placement-announcement', { hasText: 'Draft saved' }).count(),
    0,
    'the host toast announces it; the iframe live region does not repeat it',
  );
});

// The placement fields the merchant is about to click; the issue saw a click on Center Y land on Height.
async function fieldBoxes(f: Fixture) {
  const boxes: [string, number, number][] = [];
  for (const name of ['Width', 'Height', 'Center X', 'Center Y']) {
    const box = required(
      await f.page.locator('.placement-fields-grid').getByRole('textbox', { name, exact: true }).boundingBox(),
    );
    boxes.push([name, Math.round(box.y), Math.round(box.x)]);
  }
  return boxes;
}
async function publishFromDialog(f: Fixture) {
  await clickPublish(f);
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  await modal.getByRole('button', { name: 'Publish', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
}

test('#1025: "Published" without a host toast floats over the editor and leaves the placement fields in place', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  await f.page.locator('.placement-fields-grid').getByRole('textbox', { name: 'Center Y', exact: true }).waitFor();
  const before = await fieldBoxes(f);
  await publishFromDialog(f);
  const notice = f.page.locator('.placement-notice', { hasText: 'Published' });
  await notice.waitFor({ state: 'visible' });
  assert.deepEqual(await fieldBoxes(f), before, 'the fields under the pointer do not move');
  assert.equal(await notice.evaluate((node) => getComputedStyle(node).position), 'fixed');
});

test('#1025: with the host, "Published" goes to the Shopify toast like "Draft saved"', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.addInitScript(() => {
    const toasts: string[] = [];
    (window as unknown as { toasts: typeof toasts }).toasts = toasts;
    window.shopify = {
      ...window.shopify,
      toast: { show: (message: string) => toasts.push(message) },
    } as Window['shopify'];
  });
  await f.open();
  await f.page.locator('.placement-fields-grid').getByRole('textbox', { name: 'Center Y', exact: true }).waitFor();
  const before = await fieldBoxes(f);
  await publishFromDialog(f);
  await f.page.waitForFunction(() => (window as unknown as { toasts: string[] }).toasts.length > 0);
  assert.deepEqual(await f.page.evaluate(() => (window as unknown as { toasts: string[] }).toasts), [
    'Published. This setup is now live.',
  ]);
  assert.equal(await f.page.locator('.placement-notice').count(), 0, 'no in-page banner above the fields');
  assert.deepEqual(await fieldBoxes(f), before);
});

test('#442 item 5: a new size starts smaller than the existing sizes and is not a copy of them', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  await f.page.getByRole('button', { name: 'Add size', exact: true }).click();
  const rows = () =>
    f.page
      .locator('.placement-size-row')
      .evaluateAll((nodes) =>
        nodes.map((row) => Array.from(row.querySelectorAll('s-text-field')).map((field) => field.value)),
      );
  // The fixture's only size is "Small" at 50 %; the new one is half of the smallest.
  assert.deepEqual(await rows(), [
    ['Small', '50'],
    ['Size 1', '25'],
  ]);
  await f.page.getByRole('button', { name: 'Add size', exact: true }).click();
  assert.deepEqual(
    (await rows()).map((row) => row[1]),
    ['50', '25', '12'],
  );
});

test('#442 item 7 and #711: with no views, Publish is disabled and the empty state only asks for a photo', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t, { absent: true });
  await f.open();
  const start = f.page.locator('.placement-start-copy');
  await start.getByText('Add your first product view').waitFor();
  assert.equal(await publishButton(f).evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled), true);
  assert.equal(
    (await start.innerText()).replace(/\s+/g, ' ').trim(),
    'Add your first product view Choose a product photo to get started. Add view',
  );
  await start.getByRole('button', { name: 'Add view', exact: true }).click();
  await f.page.locator('s-modal .placement-image-picker').waitFor({ state: 'visible' });
  assert.equal(f.mutations.length, 0);
});

test('#442 item 3: Enter in the Add method name field adds exactly one method; an empty name shows the name error', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  const library = await routeMethodLibrary(f.page);
  await f.open();
  await f.page.getByRole('button', { name: 'Manage methods', exact: true }).click();
  const dialog = f.page.locator('s-modal[data-method-dialog]');
  // Enter counts from the moment the field is there, also before the first paint.
  await f.page.evaluate(() => {
    const observer = new MutationObserver(() => {
      const field = document.querySelector('s-text-field[data-new-product-method]');
      if (!field) return;
      observer.disconnect();
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  await dialog.getByRole('button', { name: 'Add method', exact: true }).first().click();
  const name = dialog.getByRole('textbox', { name: 'Method name', exact: true });
  // An empty name is refused.
  await dialog.locator('s-text-field[data-new-product-method][error]:not([error=""])').waitFor({ state: 'attached' });
  await name.fill('Embroidery');
  await name.press('Enter');
  await f.page.keyboard.press('Enter');
  await name.waitFor({ state: 'detached' });
  // The new method is added to the placement and its price screen opens.
  await dialog.locator('section[aria-label*="Embroidery"]').waitFor();
  await dialog.getByRole('button', { name: 'Back to methods', exact: true }).click();
  assert.equal(await dialog.getByRole('checkbox', { name: 'Embroidery', exact: true }).count(), 1);
  assert.equal(library.posts.length, 1, 'one library create for repeated Enter');
});

// Pre-resubmission test round (21 December 2026): the Dutch footer was wider than the dialog and cut off its main button.
test('the Add method dialog shows its whole footer in every admin language', { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  await routeMethodLibrary(f.page);
  for (const locale of ['en', 'nl', 'de', 'fr', 'es', 'it']) {
    await f.page.setViewportSize({ width: 1280, height: 800 });
    await f.open(locale);
    await f.page.locator('[data-placement-methods] .placement-section-label s-button').click();
    const dialog = f.page.locator('s-modal[data-method-dialog]');
    await dialog.locator('.pm-manager__create-action s-button').click();
    const name = dialog.getByRole('textbox');
    await name.waitFor();
    for (const width of [1280, 390]) {
      await f.page.setViewportSize({ width, height: 800 });
      const surface = required(await f.page.getByRole('dialog').boundingBox());
      const controls = [name, ...(await dialog.locator('s-button[slot]').getByRole('button').all())];
      assert.equal(controls.length, 4, 'the name field, Back, Cancel and Add method');
      for (const control of controls) {
        const box = required(await control.boundingBox());
        assert.ok(
          box.x >= surface.x && box.x + box.width <= surface.x + surface.width,
          `${locale} at ${width}px: a control ends at ${box.x + box.width}, the dialog at ${surface.x + surface.width}`,
        );
      }
    }
  }
});

// Same round: in a method row the price coverage was drawn over the method name and "Edit prices".
test('a priced method row does not overlap its own texts in any admin language', { timeout: 60000 }, async (t) => {
  const initialDraft = structuredClone(draft);
  const method = required(required(initialDraft.selectedSetup).product.methods[0]);
  method.pricing = 'product';
  method.amount = '';
  const f = await fixture(t, { initialDraft });
  await routeMethodLibrary(f.page, [
    {
      ...required(catalog.methods[0]),
      configuration: { ...required(catalog.methods[0]).configuration, pricing: 'product', amount: '' },
    },
  ]);
  for (const locale of ['en', 'nl', 'de', 'fr', 'es', 'it']) {
    await f.page.setViewportSize({ width: 1280, height: 800 });
    await f.open(locale);
    await f.page.locator('[data-placement-methods] .placement-section-label s-button').click();
    const row = f.page.locator('s-modal .pm-manager__method.is-product-method.is-enabled');
    await row.locator('.pm-manager__coverage').waitFor();
    for (const width of [1280, 390]) {
      await f.page.setViewportSize({ width, height: 800 });
      const overlaps = await row.evaluate((element) => {
        const boxes = ['.pm-manager__choice', '.pm-manager__coverage', '.pm-manager__price-action'].map((selector) => {
          const cell = element.querySelector(selector) as Element;
          // The text can run out of its cell. The checkbox draws its label itself, so only its cell can be measured.
          const range = document.createRange();
          range.selectNodeContents(cell);
          const text = range.getBoundingClientRect();
          return { selector, box: text.width ? text : cell.getBoundingClientRect() };
        });
        const outer = element.getBoundingClientRect();
        return boxes.flatMap(({ selector, box }, index) => [
          ...(box.width && box.left >= outer.left && box.right <= outer.right ? [] : [`${selector} leaves the row`]),
          ...boxes
            .slice(index + 1)
            .filter(
              (other) =>
                box.left < other.box.right &&
                other.box.left < box.right &&
                box.top < other.box.bottom &&
                other.box.top < box.bottom,
            )
            .map((other) => `${selector} over ${other.selector}`),
        ]);
      });
      assert.deepEqual(overlaps, [], `${locale} at ${width}px`);
    }
  }
});

test('with many sizes, an opened price list stays open across placements, and unticking a method is saved', {
  timeout: 30000,
}, async (t) => {
  const initialDraft = structuredClone(draft);
  const setup = required(initialDraft.selectedSetup);
  const method = required(setup.product.methods[0]);
  method.pricing = 'product';
  method.amount = '';
  initialDraft.pricingRules = [];
  required(setup.methodBindings[methodId]).prices = {};
  const front = required(setup.product.views[0]);
  const chest = required(front.placements[0]);
  // Price lists start closed only with more than six sizes.
  chest.sizes = Array.from({ length: 7 }, (_, index) => ({
    id: `size-${index}`,
    name: `Size ${index}`,
    widthPercent: `${10 + index}`,
    prices: {},
  }));
  front.placements.push({ ...structuredClone(chest), id: 'left', name: 'Left chest' });
  const f = await fixture(t, { initialDraft });
  await f.open();
  const list = f.page.locator('details.placement-method-size-prices');
  assert.equal(await list.evaluate((details: HTMLDetailsElement) => details.open), false);
  await list.locator('summary').click();
  await f.page.getByRole('textbox', { name: 'Price for Size 0', exact: true }).waitFor();
  await f.page.locator('[data-outline-select-placement-id="left"]').click();
  await f.page.locator('[data-outline-select-placement-id="left"][aria-pressed="true"]').waitFor();
  assert.equal(await list.evaluate((details: HTMLDetailsElement) => details.open), true);

  await f.page.getByRole('checkbox', { name: 'Printing', exact: true }).click();
  await list.waitFor({ state: 'detached' });
  const saved = f.page.waitForResponse((response) => response.request().method() === 'PUT');
  await hostSave(f.page);
  assert.equal((await saved).status(), 200);
  assert.deepEqual(
    f.read().selectedSetup?.product.views[0]?.placements.map((placement) => placement.methodIds),
    [[methodId], []],
  );
});

test('T2-6: the publish review points out a placement name that is still the default, which shoppers see as written', {
  timeout: 20000,
}, async (t) => {
  const value = structuredClone(draft);
  required(required(required(value.selectedSetup).product.views[0]).placements[0]).name = 'Placement 1';
  const f = await fixture(t, { initialDraft: MerchantDraftSchema.parse(value) });
  await f.open();
  await clickPublish(f);
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  await modal.locator('[data-default-names]').waitFor();
  assert.match(
    await modal.locator('[data-default-names]').innerText(),
    /Shoppers see view and placement names as written\. These still have their default name: Placement 1\./,
  );
  await modal.getByRole('button', { name: 'Publish', exact: true }).waitFor();
});

test('T3b-2: a published product photo that is gone from the product in Shopify is noticed when the editor opens', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await serveLive(f, draft, { images: [], imagesTruncated: false });
  await f.open();
  const notice = f.page.locator('s-banner[tone="warning"][data-product-photo-removed]');
  await notice.waitFor();
  assert.equal(
    (await notice.locator('xpath=self::*').evaluate((node) => node.firstChild?.textContent)) ?? '',
    'A product photo this setup uses was changed or removed in Shopify. Choose a new photo and publish. Until then, shoppers still see the old photo.',
  );
  // The outline and the publish review name the same problem.
  assert.equal((await f.page.locator('.placement-outline-issue.is-broken').innerText()).trim(), 'Choose image');
  await clickPublish(f);
  const review = f.page.locator('s-modal').filter({ hasText: 'Finish setup' });
  await review.getByText('Front: Choose a working product image.').waitFor();
  await review.getByRole('button', { name: 'Cancel', exact: true }).click();
  await review.waitFor({ state: 'detached' });
  await notice.getByRole('button', { name: 'Choose image', exact: true }).click();
  // The removed photo is no longer offered, so nothing is chosen until another one is uploaded.
  const dialog = f.page.locator('s-modal[heading="Change view image"]');
  const use = dialog.locator('s-button[slot="primary-action"]');
  await use.waitFor();
  assert.equal(await use.evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled), true);
  await dialog.getByText('No product images yet').waitFor();
  assert.equal(await dialog.getByRole('radio').count(), 0);
});

test('a draft whose photo is gone from Shopify says so too, shows no measured size, and asks to measure the next photo', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  const next = { id: 'product_next', url: 'https://cdn.shopify.com/next.jpg', width: 1000, height: 1000, alt: 'Next' };
  await f.page.route(next.url, (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000"/>',
    }),
  );
  let images: object[] = [...required(f.view().product.images), next];
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const read = f.view();
    return route.fulfill({ json: { ...read, product: { ...read.product, images, imagesTruncated: false } } });
  });
  const notice = f.page.locator('[data-product-photo-removed]');
  const measured = f.page.locator('.placement-estimate-row, .placement-row-dimensions, .placement-size-real');
  await f.open();
  await measured.first().waitFor();
  assert.equal(await notice.count(), 0);

  images = [next];
  await f.open();
  await notice
    .filter({ hasText: 'A product photo this setup uses was changed or removed in Shopify. Choose a new photo.' })
    .waitFor();
  assert.equal(await measured.count(), 0, 'no centimetres for a photo that is gone');

  await notice.getByRole('button', { name: 'Choose image', exact: true }).click();
  const dialog = f.page.locator('s-modal[heading="Change view image"]');
  await dialog.getByRole('radio').first().click();
  const use = dialog.locator('s-button[slot="primary-action"]');
  // Disabled until the chosen photo has loaded.
  await use.evaluate(async (button: HTMLElementTagNameMap['s-button']) => {
    while (button.disabled) await new Promise(requestAnimationFrame);
  });
  await use.click();
  await notice.waitFor({ state: 'detached' });
  await f.page
    .getByText(/^This image changed after you measured it/)
    .first()
    .waitFor();
  assert.equal(await measured.count(), 0);
});

test('a product that is a draft or archived in Shopify says before and after publishing that shoppers cannot see it', {
  timeout: 40000,
}, async (t) => {
  for (const [status, badge] of [
    ['DRAFT', 'Shopify: Draft'],
    ['ARCHIVED', 'Shopify: Archived'],
    ['ACTIVE', ''],
  ] as const) {
    const f = await fixture(t);
    await f.page.route('**/api/admin/products/111/config', (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const read = f.view();
      return route.fulfill({ json: { ...read, product: { ...read.product, status } } });
    });
    await f.open();
    if (badge) await f.page.getByText(badge, { exact: true }).waitFor();
    await clickPublish(f);
    const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
    const publish = modal.getByRole('button', { name: 'Publish', exact: true });
    await publish.waitFor();
    const warning = modal.locator('[data-not-active-in-shopify]');
    if (badge)
      assert.equal(
        (await warning.innerText()).trim(),
        'This product isn’t active in Shopify. Shoppers can’t see it until you set it to Active there.',
      );
    else assert.equal(await warning.count(), 0);
    await publish.click();
    await f.page
      .locator('.placement-notice')
      .getByText(
        badge
          ? 'Published. Shoppers will see this product once it’s active in Shopify.'
          : 'Published. This setup is now live.',
        { exact: true },
      )
      .waitFor();
  }
});

test('an image can be published without measuring it; its settings offer it as optional', {
  timeout: 30000,
}, async (t) => {
  const value = structuredClone(draft);
  delete required(required(value.selectedSetup).product.views[0]).calibration;
  const f = await fixture(t, { initialDraft: MerchantDraftSchema.parse(value) });
  await f.open();
  await clickPublish(f);
  const review = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  await review.getByRole('button', { name: 'Cancel', exact: true }).click();
  await review.waitFor({ state: 'detached' });
  const offer = f.page.locator('[data-measurement-offer]');
  assert.match(await offer.innerText(), /^Optional: /);
  await f.page.locator('[data-placement-view-overview]').getByRole('button').click();
  await offer.getByRole('button', { name: 'Measure image', exact: true }).click();
  await f.page.locator('.placement-canvas-ruler.is-active').waitFor();
  assert.equal(await offer.count(), 0);
});

test('the outline says in words what a new placement still needs, and warns only about what stopped working', {
  timeout: 30000,
}, async (t) => {
  const value = structuredClone(draft);
  const f = await fixture(t, { initialDraft: MerchantDraftSchema.parse(value) });
  await f.open();
  const outline = f.page.locator('#placement-outline');
  const lines = outline.locator('.placement-outline-issue');
  assert.equal(await lines.count(), 0);
  await outline.getByRole('button', { name: 'Add placement', exact: true }).click();
  // Part of the row's name, so a screen reader and a touch screen get it as well.
  await outline.getByRole('button', { name: /^Placement 1 Choose methods$/ }).waitFor();
  assert.equal(await outline.locator('s-icon[type="alert-circle"]').count(), 0);

  const front = required(required(value.selectedSetup).product.views[0]);
  front.needsAlignmentReview = true;
  const changed = await fixture(t, { initialDraft: MerchantDraftSchema.parse(value) });
  // Never published: the check is just the next step.
  await changed.open();
  assert.equal((await changed.page.locator('.placement-outline-issue').innerText()).trim(), 'Review alignment');
  assert.equal(await changed.page.locator('.placement-outline-issue.is-broken').count(), 0);
  // Shoppers see this view.
  await serveLive(changed, MerchantDraftSchema.parse(value));
  await changed.open();
  const warning = changed.page.locator('.placement-outline-issue.is-broken');
  assert.equal((await warning.innerText()).trim(), 'Review alignment');
  assert.equal(await warning.locator('s-icon[type="alert-circle"]').count(), 1);
});
