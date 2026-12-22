import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import { required } from './support/fixtures.mts';
import { draft, fixture } from './support/selected-browser.mts';

// Scope: the built editor framed by another origin, as Shopify Admin frames it. The frame sits in a clipped
// container with 66px of hidden content: the app can scroll that container, but the merchant cannot scroll it back.
// The container is a stand-in; Shopify's own markup is not reproduced here.

const desktop = { width: 1280, height: 500, frame: 1040, colours: ['Navy', 'Red'], bottomInset: 0 };
// The frame Shopify Admin gives the app in a 1280x800 window. The settings fit, so their panel cannot scroll far enough.
const shopifyWindow = { width: 1216, height: 740, frame: 1216, colours: ['Navy', 'Red'], bottomInset: 66 };
const eightColours = ['Navy', 'Red', 'Green', 'Black', 'White', 'Grey', 'Pink', 'Blue'];
// So short that eight images are taller than the settings panel.
const shortWindow = { width: 1216, height: 440, frame: 1216, colours: eightColours, bottomInset: 66 };
// What a 1280x500 window leaves for the app: less than the editor's smallest height.
const lowWindow = { width: 1216, height: 438, frame: 1216, colours: ['Navy', 'Red'], bottomInset: 66 };
const phone = { width: 390, height: 844, frame: 390, colours: eightColours, bottomInset: 66 };

async function openFramed(
  t: Parameters<typeof fixture>[0],
  { width, height, frame, colours, bottomInset }: typeof desktop,
  { placements = true, locale = 'de' } = {},
) {
  const initialDraft = structuredClone(draft);
  if (!placements) required(required(initialDraft.selectedSetup).product.views[0]).placements = [];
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
    // App Bridge ends the app's own document with this spacer, as tall as Shopify's floating bottom bar.
    const spacer = `<style>body::after{content:'';display:block;height:${bottomInset}px;visibility:hidden}</style>`;
    const body = (await response.text()).replace('</head>', `${spacer}</head>`);
    await route.fulfill({ response, headers, body });
  });
  const host = `${f.base.replace('127.0.0.1', 'localhost')}/synthetic-host`;
  await page.route(host, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<body style="margin:0"><div id="host" style="height:${height}px;overflow:hidden">
        <iframe style="display:block;border:0;width:${frame}px;height:${height}px"
          src="${f.base}/admin/products/111/config?locale=${locale}"></iframe>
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
  await app.locator('[data-variant-images-action]').getByRole('button').click();
  const panel = app.locator('[data-variant-photo-panel]');
  await app.locator('[data-variant-photo-panel]:focus').waitFor();
  assert.equal(await page.locator('#host').evaluate((element) => element.scrollTop), 0);
  const offset = await panel.evaluate((element) => {
    const body = element.closest('.placement-properties-body');
    return body ? element.getBoundingClientRect().top - body.getBoundingClientRect().top : Number.NaN;
  });
  assert.ok(Math.abs(offset) <= 1, `The images start at the top of the settings panel (off by ${offset}px)`);
});

test('opening the variant images keeps the toolbar when the page itself can scroll', { timeout: 30000 }, async (t) => {
  const { app } = await openFramed(t, shopifyWindow);
  const scrolling = () =>
    app.locator('.placement-properties-body').evaluate((body) => ({
      page: scrollY,
      pageRoom: document.documentElement.scrollHeight - innerHeight,
      panelRoom: body.scrollHeight - body.clientHeight,
      toolbarTop: document.querySelector('.placement-canvas-toolbar')?.getBoundingClientRect().top ?? Number.NaN,
    }));
  const before = await scrolling();
  assert.equal(before.pageRoom, 66, 'The page must be able to scroll');
  await app.locator('[data-variant-images-action]').getByRole('button').click();
  const panel = app.locator('[data-variant-photo-panel]');
  await app.locator('[data-variant-photo-panel]:focus').waitFor();
  const start = await panel.evaluate((element) => {
    const body = element.closest('.placement-properties-body');
    return body ? element.getBoundingClientRect().top - body.getBoundingClientRect().top : Number.NaN;
  });
  assert.ok(start > 1, `The panel must be too short to bring the images to its top (${start}px)`);
  const opened = await scrolling();
  assert.equal(opened.page, 0, 'The page stays where it was');
  assert.equal(opened.toolbarTop, before.toolbarTop);
});

test('images taller than a short settings panel leave the page and the toolbar alone', {
  timeout: 30000,
}, async (t) => {
  const { app } = await openFramed(t, shortWindow);
  const positions = () =>
    app.locator('body').evaluate(() => {
      const top = (selector: string) => document.querySelector(selector)?.getBoundingClientRect().top ?? Number.NaN;
      return {
        page: scrollY,
        toolbar: top('.placement-canvas-toolbar'),
        images: top('[data-variant-photo-panel]') - top('.placement-properties-body'),
      };
    });
  const before = await positions();
  await app.locator('[data-variant-images-action]').getByRole('button').click();
  await app.locator('[data-variant-photo-panel]:focus').waitFor();
  const opened = await positions();
  assert.equal(opened.page, 0, 'The page stays where it was');
  assert.equal(opened.toolbar, before.toolbar);
  assert.ok(Math.abs(opened.images) <= 1, `The images start at the top of the panel (off by ${opened.images}px)`);
});

test('no other jump in the editor moves a page that can scroll', { timeout: 30000 }, async (t) => {
  const { app } = await openFramed(t, shopifyWindow);
  const pageScroll = () => app.locator('body').evaluate(() => scrollY);
  const name = app.locator('#placement-properties [data-editor-name-field]').first().getByRole('textbox');
  const focused = (value: string) =>
    name.evaluate(
      (input, expected) =>
        new Promise<void>((resolve) => {
          const check = () => {
            const root = input.getRootNode();
            if (
              root instanceof ShadowRoot &&
              root.activeElement === input &&
              'value' in input &&
              input.value === expected
            )
              resolve();
            else requestAnimationFrame(check);
          };
          check();
        }),
      value,
    );

  await app.locator('[data-outline-select-view-id="front"]').dblclick();
  await focused('Front');
  assert.equal(await pageScroll(), 0, 'Renaming a view');

  await app.locator('[data-outline-select-placement-id="chest"]').dblclick();
  await focused('Right chest');
  assert.equal(await pageScroll(), 0, 'Renaming a placement');

  // The size name sits far down the settings; a refused save jumps to it.
  const sizeName = app.locator('.placement-size-row').getByRole('textbox').first();
  await sizeName.fill('');
  await app.locator('.placement-properties-body').evaluate((body) => body.scrollTo(0, 0));
  await app.locator('ui-save-bar button[variant="primary"]').evaluate((button: HTMLElement) => button.click());
  await app.locator('[data-field-invalid="true"]:focus').first().waitFor({ state: 'attached' });
  assert.equal(await pageScroll(), 0, 'A refused save');
  const [field, body] = await Promise.all([
    sizeName.boundingBox(),
    app.locator('.placement-properties-body').boundingBox(),
  ]);
  assert.ok(field && body && field.y >= body.y && field.y + field.height <= body.y + body.height, 'The field shows');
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

// The label appears again above 960px.
for (const [locale, addPlacement, widths] of [
  ['en', 'Add placement', [320, 390]],
  ['de', 'Position hinzufügen', [320, 390, 801]],
  ['nl', 'Decoratieplek toevoegen', [801, 961]],
] as const)
  for (const width of widths)
    test(`at ${width}px the ${locale} toolbar of a view without placements shows Undo and Redo in full`, {
      timeout: 30000,
    }, async (t) => {
      const { app } = await openFramed(t, { ...phone, width, frame: width }, { placements: false, locale });
      const toolbar = app.locator('.placement-canvas-toolbar');
      const edges = async (selector: string) => {
        const box = required(await toolbar.locator(selector).first().boundingBox());
        return { left: box.x, right: box.x + box.width };
      };
      const undo = await edges('s-button[icon="undo"] button');
      const redo = await edges('s-button[icon="redo"] button');
      // Undo and Redo sit in a box that clips them; the canvas controls start after it.
      const clip = await edges(':scope > div:first-child');
      const actions = await edges('.placement-canvas-actions');
      const trace = JSON.stringify({ undo, redo, clip, actions });
      assert.ok(undo.left >= clip.left && redo.right <= clip.right, `Redo is cut off: ${trace}`);
      assert.ok(redo.right <= actions.left, `Redo is covered: ${trace}`);
      assert.ok(actions.right <= width, `The canvas controls fit: ${trace}`);
      await toolbar.getByRole('button', { name: addPlacement, exact: true }).click({ trial: true });
    });

test('in a low window the mouse wheel reaches Add view and Remove view', { timeout: 30000 }, async (t) => {
  const { app, page } = await openFramed(t, lowWindow, { locale: 'en' });
  await app.locator('[data-outline-select-view-id="front"]').click();
  for (const [name, panel] of [
    ['Add view', '#placement-outline'],
    ['Remove view', '.placement-properties-body'],
  ] as const) {
    const button = app.locator('#placement-outline, #placement-properties').getByRole('button', { name, exact: true });
    const hidden = async () => {
      const box = required(await button.boundingBox());
      return box.y + box.height > lowWindow.height;
    };
    await app.locator('body').evaluate(() => scrollTo(0, 0));
    assert.equal(await hidden(), true, `${name} starts below the window`);
    await app.locator(panel).hover();
    for (let turn = 0; turn < 12 && (await hidden()); turn++) {
      await page.mouse.wheel(0, 200);
      await page.waitForTimeout(150);
    }
    assert.equal(await hidden(), false, `${name} scrolls into the window`);
    await button.click({ trial: true });
  }
  assert.equal(await page.locator('#host').evaluate((element) => element.scrollTop), 0);
});
