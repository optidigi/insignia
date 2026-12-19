import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import { required } from './support/fixtures.mts';
import { draft, fixture } from './support/selected-browser.mts';

// Scope: the built editor framed by another origin, as Shopify Admin frames it. The frame sits in a clipped
// container with 66px of hidden content: the app can scroll that container, but the merchant cannot scroll it back.
// The container is a stand-in; Shopify's own markup is not reproduced here.

const desktop = { width: 1280, height: 500, frame: 1040, colours: ['Navy', 'Red'] };
const phone = {
  width: 390,
  height: 844,
  frame: 390,
  colours: ['Navy', 'Red', 'Green', 'Black', 'White', 'Grey', 'Pink', 'Blue'],
};

async function openFramed(t: Parameters<typeof fixture>[0], { width, height, frame, colours }: typeof desktop) {
  const initialDraft = structuredClone(draft);
  required(initialDraft.selectedSetup).product.variantPhotos = {
    options: [{ id: 'colour', name: 'Colour', values: colours.map((label) => ({ id: label, label })) }],
    variants: colours.map((label, index) => ({
      id: `gid://shopify/ProductVariant/${index + 1}`,
      label,
      optionValues: { colour: label },
    })),
    groupingOptionIds: ['colour'],
    assignments: colours.map((label) => ({
      groupKey: JSON.stringify([['colour', label]]),
      viewId: 'front',
      useShared: true,
    })),
  };
  const f = await fixture(t, { initialDraft: MerchantDraftSchema.parse(initialDraft) });
  const { page } = f;
  await page.setViewportSize({ width, height });
  await page.route(`${f.base}/api/admin/products/111/config`, (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const view = f.view();
    return route.fulfill({
      json: {
        ...view,
        product: {
          ...view.product,
          options: [{ id: 'colour', name: 'Colour', values: colours }],
          variants: colours.map((value, index) => ({
            id: `gid://shopify/ProductVariant/${index + 1}`,
            title: value,
            imageUrl: null,
            selectedOptions: [{ name: 'Colour', value }],
          })),
        },
      },
    });
  });
  // Only this synthetic host may frame the page, so the frame-ancestors policy is dropped for the test.
  await page.route(`${f.base}/admin/products/111/config*`, async (route) => {
    const response = await route.fetch();
    const { 'content-security-policy': _policy, ...headers } = response.headers();
    await route.fulfill({ response, headers });
  });
  const host = `${f.base.replace('127.0.0.1', 'localhost')}/synthetic-host`;
  await page.route(host, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<body style="margin:0"><div id="host" style="height:${height}px;overflow:hidden">
        <iframe style="display:block;border:0;width:${frame}px;height:${height}px"
          src="${f.base}/admin/products/111/config?locale=de"></iframe>
        <div style="height:66px"></div></div>`,
    }),
  );
  await page.goto(host);
  const app = page.frameLocator('iframe');
  await app.locator('.placement-canvas-status.is-ready').waitFor({ state: 'attached' });
  return { app, page };
}

test('opening the variant images scrolls the settings panel, never the frame around the app', {
  timeout: 30000,
}, async (t) => {
  const { app, page } = await openFramed(t, desktop);
  await app.locator('[data-variant-images-action]').click();
  const panel = app.locator('[data-variant-photo-panel]');
  await app.locator('[data-variant-photo-panel]:focus').waitFor();
  assert.equal(await page.locator('#host').evaluate((element) => element.scrollTop), 0);
  const offset = await panel.evaluate((element) => {
    const body = element.closest('.placement-properties-body');
    return body ? element.getBoundingClientRect().top - body.getBoundingClientRect().top : Number.NaN;
  });
  assert.ok(Math.abs(offset) <= 1, `The images start at the top of the settings panel (off by ${offset}px)`);
});

test('on a phone the variant images open below the pinned canvas', { timeout: 30000 }, async (t) => {
  const { app, page } = await openFramed(t, phone);
  // The images are one of the settings, which a narrow editor opens as a separate tab.
  await app.getByRole('tab').nth(1).click();
  await app.locator('[data-variant-images-action]').getByRole('button').click();
  await app.locator('[data-variant-photo-panel]:focus').waitFor();
  assert.equal(await page.locator('#host').evaluate((element) => element.scrollTop), 0);
  const gap = await app.locator('[data-variant-photo-panel]').evaluate((panel) => {
    const canvas = document.querySelector('.placement-workspace');
    return canvas ? panel.getBoundingClientRect().top - canvas.getBoundingClientRect().bottom : Number.NaN;
  });
  assert.ok(gap >= -1 && gap <= 40, `The images start just below the canvas (gap ${gap}px)`);
});
