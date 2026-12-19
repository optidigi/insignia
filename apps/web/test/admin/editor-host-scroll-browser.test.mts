import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import { required } from './support/fixtures.mts';
import { draft, fixture } from './support/selected-browser.mts';

// Scope: the built editor framed by another origin, as Shopify Admin frames it. The frame sits in a clipped
// container with 66px of hidden content: the app can scroll that container, but the merchant cannot scroll it back.
// The container is a stand-in; Shopify's own markup is not reproduced here.

const colours = ['Navy', 'Red'];

async function openFramed(t: Parameters<typeof fixture>[0]) {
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
  await page.setViewportSize({ width: 1280, height: 500 });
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
      body: `<body style="margin:0"><div id="host" style="height:500px;overflow:hidden">
        <iframe style="display:block;border:0;width:1040px;height:500px"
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
  const { app, page } = await openFramed(t);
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
