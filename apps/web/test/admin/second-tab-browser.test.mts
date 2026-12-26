import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { type MerchantDraft, MerchantDraftSchema } from '@insignia/contracts';
import type { Page } from 'playwright';
import { required } from './support/fixtures.mts';
import { catalog, draft, editName, fixture, hostSave, unsettledSave } from './support/selected-browser.mts';

const warning = (page: Page) =>
  page.locator('s-banner').filter({ hasText: 'This draft was saved elsewhere, for example in another tab.' });
const name = (page: Page) => page.getByRole('textbox', { name: /^Placement name/ });
const button = (page: Page, label: string) => page.getByRole('button', { name: label, exact: true });
const publish = (page: Page) =>
  page.locator('s-page > s-button[slot="primary-action"]').filter({ hasText: /^Publish$/ });
const undo = (page: Page) => page.locator('[data-editor-control="undo"]');
const setupOf = (value: MerchantDraft) => required(value.selectedSetup);
const frontOf = (value: MerchantDraft) => required(setupOf(value).product.views[0]);
const named = (value: string) => {
  const next = structuredClone(draft);
  required(frontOf(next).placements[0]).name = value;
  return next;
};
const methodsPath = '**/api/admin/methods?view=catalog';

async function secondTab(t: TestContext, { published = false, first = structuredClone(draft) as MerchantDraft } = {}) {
  const f = await fixture(t);
  let stored = { version: 1, draft: first };
  const saves: { draftVersion: string; name: string | undefined }[] = [];
  await f.page.route('**/api/admin/products/111/config', (route) => {
    const request = route.request();
    const view = () => {
      const read = f.view();
      const config = required(read.config);
      Object.assign(config, { draft: structuredClone(stored.draft), draftVersion: String(stored.version) });
      if (published)
        Object.assign(config.publication, {
          state: 'ACTIVE',
          activeRevisionId: 'live',
          revisionId: 'live',
          inEffect: true,
        });
      return read;
    };
    if (request.method() === 'GET') return route.fulfill({ json: view() });
    if (request.method() !== 'PUT') return route.fallback();
    const body = request.postDataJSON();
    const next = MerchantDraftSchema.parse(body.draft);
    saves.push({ draftVersion: body.draftVersion, name: frontOf(next).placements[0]?.name });
    if (body.draftVersion !== String(stored.version))
      return route.fulfill({ status: 409, json: { error: 'Draft changed', noEffect: true } });
    stored = { version: stored.version + 1, draft: next };
    return route.fulfill({ json: { kind: 'saved', draftVersion: String(stored.version), view: view() } });
  });
  await f.open();
  return {
    page: f.page,
    setStorePreparingUntil: f.setStorePreparingUntil,
    saves,
    otherTabSaves: (next: MerchantDraft) => {
      stored = { version: stored.version + 1, draft: next };
    },
    look: () => f.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))),
  };
}
const nameBecomes = async (page: Page, value: string) => {
  await page.waitForFunction(
    (expected) =>
      document.querySelector<HTMLElementTagNameMap['s-text-field']>('s-text-field[name="placement-name"]')?.value ===
      expected,
    value,
  );
};
async function assertQuiet(page: Page) {
  assert.equal(await warning(page).count(), 0);
  assert.equal(await undo(page).evaluate((element: HTMLElementTagNameMap['s-button']) => element.disabled), true);
  assert.equal(
    await page.evaluate(() => dispatchEvent(new Event('beforeunload', { cancelable: true }))),
    true,
    'nothing is unsaved',
  );
}

test('a tab without changes quietly shows what other tabs saved, and saves on top of it', {
  timeout: 45_000,
}, async (t) => {
  const e = await secondTab(t);
  await editName(e.page, 'Saved here');
  await hostSave(e.page);
  await e.page.waitForFunction(() => !document.querySelector('.placement-workflow-content[inert]'));
  await name(e.page).focus();
  const body = e.page.locator('.placement-properties-body');
  const scrolled = await body.evaluate((element) => {
    element.scrollTop = 120;
    return element.scrollTop;
  });
  e.otherTabSaves(named('Second save'));
  e.otherTabSaves(named('Third save'));
  await e.look();
  await nameBecomes(e.page, 'Third save');
  await assertQuiet(e.page);
  assert.equal(await e.page.evaluate(() => document.activeElement?.getAttribute('name')), 'placement-name');
  assert.equal(await body.evaluate((element) => element.scrollTop), scrolled);
  await name(e.page).blur();
  await e.page.keyboard.press('Control+z');
  assert.equal(await name(e.page).inputValue(), 'Third save', 'Undo does not bring the old version back');

  await editName(e.page, 'After the update');
  await hostSave(e.page);
  await e.page.waitForFunction(() => !document.querySelector('.placement-workflow-content[inert]'));
  assert.deepEqual(e.saves.at(-1), { draftVersion: '4', name: 'After the update' });
  assert.equal(e.saves.length, 2);
  await e.look();
  assert.equal(await warning(e.page).count(), 0);
});

test('unsaved or open work keeps its place with the warning; once it is gone, the new version shows', {
  timeout: 120_000,
}, async (t) => {
  const version = (value: string) => {
    const next = named(value);
    Object.assign(required(frontOf(next).placements[0]), {
      customPlacementAllowed: true,
      movementRect: { centerX: 0.38, centerY: 0.315, width: 0.4, height: 0.4 },
    });
    return next;
  };
  const e = await secondTab(t, { published: true, first: version('Right chest') });
  const { page } = e;
  const closeDialog = async () => {
    const dialog = page.locator('s-modal:not(#discard-product-changes)');
    for (let attempt = 0; attempt < 20 && (await dialog.count()); attempt++) {
      await pressEscape();
      await page.waitForTimeout(100);
    }
    assert.equal(await dialog.count(), 0, 'the dialog closed');
  };
  const pressEscape = () => page.keyboard.press('Escape');
  const pageAction = async (label: string) => {
    await page
      .locator('#placement-page-actions s-button')
      .filter({ hasText: new RegExp(`^${label}$`) })
      .evaluate((element: HTMLElement) => element.click());
  };
  const itemAction = (label: string) =>
    page
      .locator('#placement-inspector-actions s-button')
      .filter({ hasText: new RegExp(`^${label}$`) })
      .evaluate((element: HTMLElement) => element.click());
  const position = page.locator('s-text-field[name="area-centerX"]').getByRole('textbox');
  const states: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
    ['unsaved text', () => editName(page, 'Typed here'), () => button(page, 'Undo').first().click()],
    ['a half-typed position', () => position.fill('4x'), () => button(page, 'Undo').first().click()],
    ['drawing', () => button(page, 'Draw area').click(), () => button(page, 'Cancel drawing').first().click()],
    ['measuring', () => button(page, 'Measure image').first().click(), pressEscape],
    [
      'an open movement area',
      () => button(page, 'Edit movement area').first().click(),
      () => button(page, 'Cancel').first().click(),
    ],
    ['the photo picker', () => page.locator('[data-outline-add-view]').click(), closeDialog],
    ['the methods dialog', () => button(page, 'Manage methods').first().click(), closeDialog],
    ['the remove question', () => itemAction('Remove placement'), closeDialog],
    ['Copy setup', () => pageAction('Copy setup to products'), closeDialog],
    ['Remove setup', () => pageAction('Remove setup'), closeDialog],
    ['Take off', () => pageAction('Take off customization'), closeDialog],
  ];
  let shown = 'Right chest';
  let going = true;
  for (const [index, [state, open, close]] of states.entries())
    await t.test(state, async () => {
      assert.ok(going, 'an earlier state failed');
      going = false;
      await open();
      const next = `Version ${index + 2}`;
      const kept = state === 'unsaved text' ? 'Typed here' : shown;
      e.otherTabSaves(version(next));
      await e.look();
      await warning(page).waitFor();
      assert.equal(await name(page).inputValue(), kept, 'nothing changes on the page');
      if (state === 'a half-typed position') assert.equal(await position.inputValue(), '4x');
      await close();
      await e.look();
      await nameBecomes(page, next);
      await assertQuiet(page);
      shown = next;
      going = true;
    });
});

test('an open publish review keeps the draft until the merchant closes it', { timeout: 45_000 }, async (t) => {
  const e = await secondTab(t, { first: named('Right chest') });
  // An ordinary publish goes straight through. A store still being set up needs a review.
  e.setStorePreparingUntil(new Date(Date.now() + 20 * 60_000).toISOString());
  await publish(e.page).evaluate((element: HTMLElement) => element.click());
  const review = e.page.locator('s-modal').filter({ hasText: 'Publish customization?' });
  await review.locator('[data-publish-wait]').waitFor();
  e.otherTabSaves(named('Other tab'));
  await e.look();
  await warning(e.page).waitFor();
  assert.equal(await name(e.page).inputValue(), 'Right chest');
  await review.getByRole('button', { name: 'Cancel', exact: true }).click();
  await review.waitFor({ state: 'hidden' });
  await e.look();
  await nameBecomes(e.page, 'Other tab');
  await assertQuiet(e.page);
});

test('a drag in progress is left alone, and then counts as unsaved', { timeout: 45_000 }, async (t) => {
  const e = await secondTab(t);
  const box = required(await e.page.locator('.placement-canvas canvas').first().boundingBox());
  const image = Math.min(box.width, box.height);
  const x = box.x + box.width / 2 + (0.38 - 0.5) * image;
  const y = box.y + box.height / 2 + (0.315 - 0.5) * image;
  const position = e.page.locator('s-text-field[name="area-centerX"]').getByRole('textbox');
  const before = await position.inputValue();
  await name(e.page).focus();
  await e.page.mouse.move(x, y);
  await e.page.mouse.down();
  await e.page.mouse.move(x + 40, y + 20, { steps: 4 });
  e.otherTabSaves(named('Other tab'));
  const read = e.page.waitForResponse((response) => response.url().endsWith('/products/111/config'));
  await e.look();
  await read;
  await e.page.waitForTimeout(300);
  assert.equal(await name(e.page).inputValue(), 'Right chest');
  assert.equal(await warning(e.page).count(), 0);
  await e.page.mouse.up();
  await e.page.waitForFunction(
    (old) =>
      document.querySelector<HTMLElementTagNameMap['s-text-field']>('s-text-field[name="area-centerX"]')?.value !== old,
    before,
  );
  await e.look();
  await warning(e.page).waitFor();
  assert.equal(await name(e.page).inputValue(), 'Right chest');
  assert.notEqual(await position.inputValue(), before, 'the drag is kept');
});

test('typing while the new version loads keeps the text and shows the warning', { timeout: 45_000 }, async (t) => {
  const e = await secondTab(t);
  let answer = () => {};
  const asked = new Promise<void>((resolve) => {
    void e.page.route(methodsPath, async (route) => {
      await new Promise<void>((release) => {
        answer = release;
        resolve();
      });
      return route.fulfill({ json: catalog });
    });
  });
  e.otherTabSaves(named('Other tab'));
  await e.look();
  await asked;
  assert.equal(await warning(e.page).count(), 0);
  await editName(e.page, 'Typed meanwhile');
  answer();
  await warning(e.page).waitFor();
  assert.equal(await name(e.page).inputValue(), 'Typed meanwhile');
});

test('a failed read or another currency keeps the warning', { timeout: 45_000 }, async (t) => {
  const e = await secondTab(t);
  let answer: { status?: number; json: unknown } = { status: 500, json: { error: 'Unavailable' } };
  await e.page.route(methodsPath, (route) => route.fulfill(answer));
  e.otherTabSaves(named('Other tab'));
  await e.look();
  await warning(e.page).waitFor();
  answer = { json: { ...catalog, currency: 'EUR' } };
  const read = e.page.waitForResponse((response) => response.url().includes('/api/admin/methods'));
  await e.look();
  await read;
  await e.page.waitForTimeout(200);
  assert.equal(await warning(e.page).count(), 1);
  assert.equal(await name(e.page).inputValue(), 'Right chest');
  answer = { json: catalog };
  await e.look();
  await nameBecomes(e.page, 'Other tab');
  await assertQuiet(e.page);
});

test('views, placements and methods another tab added or deleted show without an error', {
  timeout: 45_000,
}, async (t) => {
  const e = await secondTab(t);
  const embroidery = 'dd756ade-f50a-4f5c-94b7-fd320a7a75e6';
  const front = frontOf(draft);
  const chest = required(front.placements[0]);
  const added = structuredClone(draft);
  const addedSetup = setupOf(added);
  addedSetup.product.methods.push({ ...required(addedSetup.product.methods[0]), id: embroidery, name: 'Embroidery' });
  addedSetup.methodBindings[embroidery] = {
    ...structuredClone(required(Object.values(addedSetup.methodBindings)[0])),
    catalogMethodId: embroidery,
    name: { source: 'catalog', value: 'Embroidery' },
  };
  addedSetup.product.views.push({
    ...structuredClone(front),
    id: 'back',
    name: 'Back',
    placements: [{ ...structuredClone(chest), id: 'neck', name: 'Neck', methodIds: [embroidery] }],
  });
  const method = required(catalog.methods[0]);
  await e.page.route(methodsPath, (route) =>
    route.fulfill({
      json: {
        ...catalog,
        methods: [
          method,
          { ...method, configuration: { ...method.configuration, id: embroidery, name: 'Embroidery' } },
        ],
      },
    }),
  );
  e.otherTabSaves(added);
  await e.look();
  const outline = e.page.locator('#placement-outline');
  await outline.locator('[data-outline-select-view-id="back"]').waitFor();
  await assertQuiet(e.page);
  assert.equal(await e.page.locator('.placement-method-review').count(), 0, 'the new method is not a deleted one');
  assert.equal(await name(e.page).inputValue(), 'Right chest', 'the selected placement stays selected');

  await outline.locator('[data-outline-select-view-id="back"]').click();
  const viewName = e.page.getByRole('textbox', { name: /^View name/ });
  assert.equal(await viewName.inputValue(), 'Back');
  e.otherTabSaves(named('Only one left'));
  await e.look();
  await outline.locator('[data-outline-select-view-id="back"]').waitFor({ state: 'detached' });
  assert.equal(await viewName.inputValue(), 'Front', 'the first view shows instead');
  await assertQuiet(e.page);
  assert.equal(
    await publish(e.page).evaluate((element: HTMLElementTagNameMap['s-button']) => element.disabled),
    false,
    'Publish is not blocked',
  );
  await outline.locator('[data-outline-select-placement-id="chest"]').click();
  const moved = named('Sleeve');
  required(frontOf(moved).placements[0]).id = 'sleeve';
  e.otherTabSaves(moved);
  await e.look();
  await nameBecomes(e.page, 'Sleeve');
  await assertQuiet(e.page);
});

test('a save without an answer is not replaced by what another tab saved', { timeout: 60_000 }, async (t) => {
  const e = await secondTab(t);
  let down = true;
  await e.page.route('**/api/admin/products/111/config', (route) =>
    down && route.request().method() === 'PUT' ? route.abort('failed') : route.fallback(),
  );
  await editName(e.page, 'Not answered');
  await hostSave(e.page);
  await unsettledSave(e.page).waitFor();
  e.otherTabSaves(named('Other tab'));
  const read = e.page.waitForResponse((response) => response.url().endsWith('/products/111/config'));
  await e.look();
  await read;
  await e.page.waitForTimeout(300);
  assert.equal(await name(e.page).inputValue(), 'Not answered');
  assert.equal(await unsettledSave(e.page).count(), 1);
  assert.equal(await warning(e.page).count(), 0);
  down = false;
  await hostSave(e.page);
  await warning(e.page).waitFor();
  assert.equal(await name(e.page).inputValue(), 'Not answered');
});
