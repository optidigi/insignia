import assert from 'node:assert/strict';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { MerchantDraftSchema } from '@insignia/contracts';
import type { Page } from 'playwright';
import { required } from './support/fixtures.mts';
import { draft, fixture, hostSave, imageUrl } from './support/selected-browser.mts';

// Scope: real built merchant UI/Polaris in an isolated browser with synthetic provider HTTP (issue #443).
// These are not native Shopify observations.

/** Front was never measured; Back was. */
function twoViewDraft() {
  const value = structuredClone(draft);
  const setup = required(value.selectedSetup);
  const front = required(setup.product.views[0]);
  const { calibration, ...uncalibratedFront } = front;
  assert.ok(calibration);
  setup.product.views = [
    uncalibratedFront,
    { id: 'back', name: 'Back', imageUrl, imageWidth: 1000, imageHeight: 1000, calibration, placements: [] },
  ];
  const geometry = value.geometry as { views: unknown[] };
  value.geometry = {
    ...geometry,
    views: [
      ...geometry.views,
      {
        id: 'back',
        image: { revisionId: 'product_111', width: 1000, height: 1000 },
        variantImages: [],
        placements: [],
      },
    ],
  };
  value.labels = { ...required(value.labels), views: { front: 'Front', back: 'Back' } };
  return MerchantDraftSchema.parse(value);
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function setField(f: Fixture, name: string, value: string) {
  await f.page
    .locator(`:is(s-number-field, s-text-field)[name="${name}"]`)
    .evaluate((field: HTMLInputElement, next) => {
      field.value = next;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }, value);
}

async function drawAndApply(f: Fixture) {
  await f.page.getByText('Enter point coordinates').first().click();
  await setField(f, 'measurement-a-x', '10');
  await setField(f, 'measurement-a-y', '10');
  await setField(f, 'measurement-b-x', '60');
  await setField(f, 'measurement-b-y', '10');
  await setField(f, 'reference-length', '40');
  await f.page.getByRole('button', { name: 'Apply', exact: true }).click();
  await f.page.locator('.placement-measure-controls').waitFor({ state: 'detached' });
}

const offer = (f: Fixture) => f.page.locator('[data-measurement-offer]');
const measureOffered = (f: Fixture) => offer(f).getByRole('button', { name: 'Measure image', exact: true }).click();

test('measuring is offered for a view that has no measurement, and applies to that view', {
  timeout: 40000,
}, async (t) => {
  const f = await fixture(t, { initialDraft: twoViewDraft() });
  await f.open();
  await f.page.locator('#placement-outline').getByText('Back', { exact: true }).first().click();
  assert.equal(await f.page.getByRole('textbox', { name: /^View name/ }).inputValue(), 'Back');
  assert.equal(await offer(f).count(), 0, 'Back was measured');
  await f.page.locator('#placement-outline').getByText('Front', { exact: true }).first().click();
  assert.equal(await f.page.getByRole('textbox', { name: /^View name/ }).inputValue(), 'Front');
  await measureOffered(f);
  await drawAndApply(f);
  await f.page.getByText('Image measured', { exact: true }).waitFor();
  assert.equal(await offer(f).count(), 0);
});

test('calibration started from the canvas still applies to the selected view', {
  timeout: 40000,
}, async (t) => {
  const f = await fixture(t, { initialDraft: twoViewDraft() });
  await f.open();
  await offer(f).waitFor();
  await f.page.locator('.placement-canvas-ruler').getByRole('button', { name: 'Measure image', exact: true }).click();
  await drawAndApply(f);
  await f.page.locator('.placement-estimate-row').waitFor();
  assert.equal(await offer(f).count(), 0);
});

test('a photo that changed in Shopify after it was measured shows no size and says why', {
  timeout: 30000,
}, async (t) => {
  const initialDraft = structuredClone(draft);
  required(required(initialDraft.selectedSetup).product.views[0]?.calibration).imageUrl =
    'https://cdn.shopify.com/synthetic-selected/earlier.jpg';
  const f = await fixture(t, { initialDraft });
  await f.open();
  await offer(f).getByText('This image changed after you measured it', { exact: false }).waitFor();
  assert.equal(
    await f.page.locator('.placement-row-dimensions, .placement-estimate-row, .placement-size-real').count(),
    0,
  );
});

test('the real size of the production sheet stands under each percentage while its photo is measured', {
  timeout: 60000,
}, async (t) => {
  // Red has its own area on the shared photo; the production sheet prints one size for all colours.
  const initialDraft = appearanceDraft();
  const product = required(initialDraft.selectedSetup).product;
  required(product.views[0]).calibration = structuredClone(
    required(required(required(draft.selectedSetup).product.views[0]).calibration),
  );
  const red = required(product.variantPhotos?.assignments[1]);
  red.placementRects = { chest: { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.2 } };
  const f = await fixture(t, { initialDraft });
  const row = f.page.locator('.placement-size-row');
  const size = row.locator('.placement-size-real');
  const percent = row.getByRole('textbox').nth(1);
  const shows = async (text: string, note: string) => {
    await f.page
      .waitForFunction((text) => document.querySelector('.placement-size-real')?.textContent === text, text, {
        timeout: 5000,
      })
      .catch(async () => assert.equal(await size.textContent(), text, note));
    assert.equal(await percent.evaluate((input) => input.ariaDescription ?? ''), text, `${note}, for a screen reader`);
  };
  await openRedAppearance(f);
  await shows('9 × 7.5 cm', "50% of 18 × 15 cm, with Red's own photo and area on screen");
  await f.open();
  await shows('9 × 7.5 cm', '50% of 18 × 15 cm');
  const height = (await row.boundingBox())?.height;
  for (const [typed, text] of [
    ['', ''],
    ['7', '1.3 × 1.1 cm'],
    ['75', '13.5 × 11.3 cm'],
    ['75,5', '13.6 × 11.3 cm'],
    ['0', ''],
    ['100', '18 × 15 cm'],
    ['101', ''],
    ['abc', ''],
    ['50', '9 × 7.5 cm'],
  ] as const) {
    await percent.fill(typed);
    await shows(text, `"${typed}"`);
    assert.equal((await row.boundingBox())?.height, height, `nothing jumps at "${typed}"`);
  }
});

test('clearing the measurement removes the real sizes at once', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await f.open();
  const size = f.page.locator('.placement-size-real');
  await size.getByText('9 × 7.5 cm', { exact: true }).waitFor();
  await f.page.getByRole('button', { name: 'Measure image', exact: true }).click();
  await f.page.getByRole('button', { name: 'Clear measurement', exact: true }).click();
  await size.waitFor({ state: 'detached' });
  const percent = f.page.locator('.placement-size-row').getByRole('textbox').nth(1);
  assert.equal(await percent.evaluate((input) => input.ariaDescription ?? ''), '');
});

test("the browser's own undo in a measuring point restores the exact point", { timeout: 30000 }, async (t) => {
  const initialDraft = structuredClone(draft);
  const view = required(required(initialDraft.selectedSetup).product.views[0]);
  required(view.calibration).a = { x: 0.43214, y: 0 };
  const f = await fixture(t, { initialDraft });
  await f.open();
  await f.page.getByRole('button', { name: 'Measure image', exact: true }).click();
  await f.page.locator('.placement-measure-controls').getByText('Enter point coordinates').click();
  const point = f.page.locator('s-text-field[name="measurement-a-x"]').getByRole('textbox');
  assert.equal(await point.inputValue(), '43.2');
  await point.click();
  await point.press('Control+A');
  await point.pressSequentially('60');
  await point.blur();
  await point.click();
  for (let attempt = 0; attempt < 5 && (await point.inputValue()) !== '43.2'; attempt++) await point.press('Control+z');
  assert.equal(await point.inputValue(), '43.2', 'The browser restored the text it showed');
  await setField(f, 'reference-length', '40');
  await f.page.getByRole('button', { name: 'Apply', exact: true }).click();
  await f.page.locator('.placement-measure-controls').waitFor({ state: 'detached' });
  await f.page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'show');
  await hostSave(f.page);
  await f.page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'hide');
  const saved = required(f.read().selectedSetup).product.views[0]?.calibration;
  assert.equal(saved?.distanceCm, 40);
  assert.equal(saved?.a.x, 0.43214);
});

const redImageUrl = 'https://cdn.shopify.com/synthetic-selected/hoodie-red-front.jpg';
const navyKey = JSON.stringify([['colour', 'Navy']]);
const redKey = JSON.stringify([['colour', 'Red']]);
const redImage = { id: 'image_2', url: redImageUrl, width: 1000, height: 1000, alt: 'Red hoodie' };

/** Front is uncalibrated and has a Red appearance whose own photo differs from the base view image (#454). */
function appearanceDraft() {
  const value = structuredClone(draft);
  const setup = required(value.selectedSetup);
  const { calibration, ...uncalibratedFront } = required(setup.product.views[0]);
  assert.ok(calibration);
  setup.product.views = [uncalibratedFront];
  setup.product.images = [...setup.product.images, redImage];
  setup.product.variantPhotos = {
    options: [{ id: 'colour', name: 'Colour', values: ['Navy', 'Red'].map((label) => ({ id: label, label })) }],
    variants: ['Navy', 'Red'].map((colour, index) => ({
      id: `gid://shopify/ProductVariant/${index + 1}`,
      label: colour,
      optionValues: { colour },
    })),
    groupingOptionIds: ['colour'],
    assignments: [
      { groupKey: navyKey, viewId: 'front', useShared: true },
      { groupKey: redKey, viewId: 'front', imageId: redImage.id },
    ],
  };
  return MerchantDraftSchema.parse(value);
}

/** A solid red PNG: unmistakable next to the base hoodie photograph. */
function redPng() {
  const width = 8;
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.alloc(width * 4).map((_, index) => (index % 4 === 0 || index % 4 === 3 ? 255 : 0)),
  ]);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(width, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: width }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Share of clearly red pixels on the painted canvas: the appearance photo is red, the base photo is not. */
async function redShare(page: Page) {
  const shot = await page.locator('.placement-canvas canvas').first().screenshot();
  return page.evaluate(async (base64) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))]));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No 2D context');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    let red = 0;
    for (let index = 0; index < data.length; index += 4)
      if ((data[index] ?? 0) > 180 && (data[index + 1] ?? 255) < 70 && (data[index + 2] ?? 255) < 70) red++;
    return red / (data.length / 4);
  }, shot.toString('base64'));
}
async function waitForRedShare(page: Page, test: (share: number) => boolean, message: string) {
  const deadline = Date.now() + 8000;
  let share = Number.NaN;
  while (Date.now() < deadline) {
    share = await redShare(page);
    if (test(share)) return;
    await page.waitForTimeout(150);
  }
  assert.fail(`${message} (red share ${share})`);
}

/** Opens an appearance draft with its Navy and Red variants, then chooses Red, which has its own photo. */
async function openRedAppearance(f: Awaited<ReturnType<typeof fixture>>) {
  await f.page.route(redImageUrl, (route) =>
    route.fulfill({ body: redPng(), contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' } }),
  );
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const view = f.view();
    return route.fulfill({
      json: {
        ...view,
        product: {
          ...view.product,
          images: [...required(view.product.images), redImage],
          options: [{ id: 'colour', name: 'Colour', values: ['Navy', 'Red'] }],
          variants: ['Navy', 'Red'].map((colour, index) => ({
            id: `gid://shopify/ProductVariant/${index + 1}`,
            title: colour,
            imageUrl: null,
            selectedOptions: [{ name: 'Colour', value: colour }],
          })),
        },
      },
    });
  });
  await f.open();
  await f.page.locator('.variant-photo-selector s-select').evaluate((select: HTMLSelectElement, key) => {
    select.value = key;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, redKey);
}

test('#454: the offer to measure uses the base image, not the active appearance photo', {
  timeout: 45000,
}, async (t) => {
  const f = await fixture(t, { initialDraft: appearanceDraft() });
  // Choose the Red appearance: the canvas now shows its own photo.
  await openRedAppearance(f);
  await waitForRedShare(f.page, (share) => share > 0.3, 'The Red appearance photo is shown');
  await measureOffered(f);
  await f.page.getByText('Choose two points along a length you know, such as the chest width.').waitFor();
  await waitForRedShare(
    f.page,
    (share) => share < 0.02,
    'Measuring shows the base image, not the Red appearance photo',
  );
  await drawAndApply(f);
  // The calibration the merchant measured is the one stored, on the base view image.
  await hostSave(f.page);
  const deadline = Date.now() + 8000;
  const stored = () => required(f.read().selectedSetup).product.views[0]?.calibration;
  while (!stored() && Date.now() < deadline) await f.page.waitForTimeout(100);
  assert.equal(stored()?.imageUrl, imageUrl);
  assert.equal(stored()?.distanceCm, 40);
});

test('Ctrl+S inside an artwork area field saves the value to the appearance being edited', {
  timeout: 30000,
}, async (t) => {
  const initialDraft = appearanceDraft();
  const red = required(required(initialDraft.selectedSetup).product.variantPhotos?.assignments[1]);
  red.placementRects = { chest: { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.2 } };
  const f = await fixture(t, { initialDraft });
  await openRedAppearance(f);
  const width = f.page.getByRole('textbox', { name: 'Width', exact: true });
  await f.page.waitForFunction(
    () => document.querySelector<HTMLElementTagNameMap['s-text-field']>('[name="area-width"]')?.value === '30',
  );
  await width.fill('40');
  await width.press('Control+s');
  const deadline = Date.now() + 8000;
  while (!f.mutations.length && Date.now() < deadline) await f.page.waitForTimeout(50);
  const saved = MerchantDraftSchema.parse(JSON.parse(required(f.mutations[0]).body).draft).selectedSetup?.product;
  assert.deepEqual(
    saved?.views[0]?.placements[0]?.rect,
    { centerX: 0.38, centerY: 0.315, width: 0.18, height: 0.15 },
    'The area shared by the other appearances is unchanged',
  );
  assert.deepEqual(saved?.variantPhotos?.assignments[1]?.placementRects, {
    chest: { centerX: 0.5, centerY: 0.5, width: 0.4, height: 0.2 },
  });
  await f.page.waitForFunction(
    () => document.querySelector<HTMLElementTagNameMap['s-text-field']>('[name="area-width"]')?.value === '40',
  );
});

test('beside a small canvas the measuring form follows below it, and the measured line stays free', {
  timeout: 60000,
}, async (t) => {
  for (const viewport of [
    { width: 700, height: 900 },
    { width: 390, height: 844 },
    { width: 390, height: 540 },
  ]) {
    const label = `${viewport.width}×${viewport.height}`;
    const f = await fixture(t, { initialDraft: twoViewDraft() });
    await f.page.setViewportSize(viewport);
    await f.open();
    const canvas = f.page.locator('.placement-canvas-scroll');
    await f.page.locator('.placement-canvas-ruler').getByRole('button').click();
    await f.page.locator('.placement-canvas-measure-prompt').waitFor();
    const before = required(await canvas.boundingBox());
    for (const x of [0.35, 0.65])
      await f.page.mouse.click(before.x + before.width * x, before.y + before.height * 0.5);
    const form = f.page.locator('.placement-measure-controls');
    await form.waitFor();
    const [stage, controls] = [required(await canvas.boundingBox()), required(await form.boundingBox())];
    assert.ok(Math.abs(stage.height - before.height) <= 1, `${label}: the canvas keeps its height`);
    assert.ok(controls.y >= stage.y + stage.height - 1, `${label}: the form is below the canvas`);
    const line = required(await f.page.locator('.placement-calibration-line line').boundingBox());
    assert.ok(line.x >= stage.x && line.x + line.width <= stage.x + stage.width, `${label}: the line is in view`);
    await setField(f, 'reference-length', '40');
    const apply = form.getByRole('button', { name: 'Apply', exact: true });
    await apply.scrollIntoViewIfNeeded();
    await apply.click();
    await form.waitFor({ state: 'detached' });
  }
});

test('a dragged line is finished on release, and the text stands above the photo', { timeout: 60000 }, async (t) => {
  for (const [width, height] of [
    [1280, 800],
    [320, 700],
  ] as const) {
    const f = await fixture(t, { initialDraft: twoViewDraft() });
    await f.page.setViewportSize({ width, height });
    await f.open();
    await f.page.locator('.placement-canvas-ruler').getByRole('button').click();
    const prompt = f.page.locator('.placement-canvas-measure-prompt');
    await prompt.waitFor();
    const canvas = f.page.locator('.placement-canvas-scroll');
    const box = required(await canvas.boundingBox());
    const text = required(await prompt.boundingBox());
    assert.ok(text.y + text.height <= box.y + 1, `${width}: nothing over the photo`);
    const at = (x: number, y: number) => [box.x + box.width * x, box.y + box.height * y] as const;
    const form = f.page.locator('.placement-measure-controls');
    // A click with an unsteady hand is a first point, not a line.
    await f.page.mouse.move(...at(0.4, 0.3));
    await f.page.mouse.down();
    await f.page.mouse.move(at(0.4, 0.3)[0] + 3, at(0.4, 0.3)[1]);
    await f.page.mouse.up();
    await prompt.getByText('Choose the end', { exact: false }).waitFor();
    assert.equal(await form.count(), 0);
    await f.page.keyboard.press('Escape');
    await prompt.waitFor({ state: 'detached' });

    await f.page.locator('.placement-canvas-ruler').getByRole('button').click();
    await prompt.waitFor();
    await f.page.mouse.move(...at(0.4, 0.3));
    await f.page.mouse.down();
    await f.page.mouse.move(...at(0.5, 0.35), { steps: 4 });
    await prompt.getByText('Choose the end', { exact: false }).waitFor();
    assert.deepEqual(await canvas.boundingBox(), box, `${width}: the photo stays still during the drag`);
    assert.equal(await form.count(), 0, 'the form waits for the release');
    await f.page.mouse.move(...at(0.6, 0.4), { steps: 4 });
    await f.page.mouse.up();
    await form.waitFor();
    await setField(f, 'reference-length', '40');
    await form.getByRole('button', { name: 'Apply', exact: true }).click();
    await form.waitFor({ state: 'detached' });
  }
});
