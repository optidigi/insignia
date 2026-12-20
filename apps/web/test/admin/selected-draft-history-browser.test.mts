import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { required } from './support/fixtures.mts';
import { draft, editName, fixture, hostSave, methodId } from './support/selected-browser.mts';

// Undo and Redo against what is saved: every step moves the product and its prices' origin together, the save bar
// compares both with the last saved draft, and saving keeps the steps while discarding ends them.

const name = (page: Page) => page.getByRole('textbox', { name: /^Placement name/ });
const history = (page: Page, direction: 'Undo' | 'Redo') =>
  page.locator('[data-placement-editor]').getByRole('button', { name: direction, exact: true });
const saveBar = (page: Page, state: 'show' | 'hide') =>
  page.waitForFunction((last) => window.saveBarEvents.at(-1)?.[0] === last, state, { timeout: 5000 });
async function nameBecomes(page: Page, value: string) {
  await page.waitForFunction(
    (expected) =>
      document.querySelector<HTMLElementTagNameMap['s-text-field']>('#placement-properties [data-editor-name-field]')
        ?.value === expected,
    value,
    { timeout: 5000 },
  );
}
async function save(f: Awaited<ReturnType<typeof fixture>>) {
  const response = f.page.waitForResponse((item) => item.request().method() === 'PUT');
  await hostSave(f.page);
  assert.equal((await response).status(), 200);
  await saveBar(f.page, 'hide');
}

test('Undo and Redo keep working across a save and follow the saved draft', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await f.open();
  assert.equal(await history(f.page, 'Undo').isDisabled(), true);
  await name(f.page).press('End');
  await name(f.page).pressSequentially(' one');
  await name(f.page).blur();
  await save(f);
  assert.equal(await history(f.page, 'Undo').isDisabled(), false, 'A save keeps the steps');

  await history(f.page, 'Undo').click();
  await nameBecomes(f.page, 'Right chest');
  await saveBar(f.page, 'show');
  assert.equal(await history(f.page, 'Undo').isDisabled(), true, 'Typing one name is one step');
  await history(f.page, 'Redo').click();
  await nameBecomes(f.page, 'Right chest one');
  await saveBar(f.page, 'hide');
  assert.equal(await history(f.page, 'Redo').isDisabled(), true);

  await history(f.page, 'Undo').click();
  await saveBar(f.page, 'show');
  await editName(f.page, 'Another name');
  assert.equal(await history(f.page, 'Redo').isDisabled(), true, 'A new edit replaces the undone steps');
  await history(f.page, 'Undo').click();
  await nameBecomes(f.page, 'Right chest');
  await save(f);
  assert.equal(f.read().selectedSetup?.product.views[0]?.placements[0]?.name, 'Right chest');
  assert.deepEqual(
    f.mutations.map((mutation) => mutation.method),
    ['PUT', 'PUT'],
    'Undo and Redo themselves write nothing',
  );
});

test('a price and where it comes from are undone, redone and discarded together', { timeout: 30000 }, async (t) => {
  const initialDraft = structuredClone(draft);
  const initial = required(initialDraft.selectedSetup);
  const method = required(initial.product.methods[0]);
  method.pricing = 'product';
  method.amount = '';
  initialDraft.pricingRules = [];
  const origins = {
    default: { source: 'catalog' as const, value: '' },
    '["chest","small"]': { source: 'catalog' as const, value: '' },
  };
  required(initial.methodBindings[methodId]).prices = structuredClone(origins);
  const f = await fixture(t, { initialDraft });
  await f.open();
  const price = f.page.getByRole('textbox', { name: 'Price for Small', exact: true });
  // A price typed here belongs to this product, no longer to the Method library.
  await price.fill('4.00');
  await price.blur();
  await saveBar(f.page, 'show');
  await history(f.page, 'Undo').click();
  await saveBar(f.page, 'hide');
  await history(f.page, 'Redo').click();
  await saveBar(f.page, 'show');
  await f.page.locator('ui-save-bar button:not([variant="primary"])').evaluate((button: HTMLElement) => button.click());
  await f.page.locator('s-modal#discard-product-changes').getByRole('button', { name: 'Discard', exact: true }).click();
  await saveBar(f.page, 'hide');
  for (const direction of ['Undo', 'Redo'] as const)
    assert.equal(await history(f.page, direction).isDisabled(), true, `${direction} ends with a discard`);
  assert.equal(f.mutations.length, 0);

  await editName(f.page, 'After discarding');
  await save(f);
  const saved = required(f.read().selectedSetup);
  assert.equal(saved.product.views[0]?.placements[0]?.sizes[0]?.prices[methodId] ?? '', '');
  assert.deepEqual(
    saved.methodBindings[methodId]?.prices,
    origins,
    'The discarded price leaves the Method library in charge',
  );
});

test('dragging a placement is one undo step, separate from the typing before it', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await f.open();
  await editName(f.page, 'Dragged');
  const canvas = f.page.locator('[data-placement-canvas]');
  const bounds = required(await canvas.boundingBox());
  const side = Math.min(bounds.width, bounds.height);
  const x = bounds.x + (bounds.width - side) / 2 + side * 0.38;
  const y = bounds.y + (bounds.height - side) / 2 + side * 0.315;
  const centerX = f.page.locator('s-text-field[name="area-centerX"]').getByRole('textbox');
  await f.page.mouse.move(x, y);
  await f.page.mouse.down();
  await f.page.mouse.move(x + 24, y + 12, { steps: 8 });
  await f.page.mouse.up();
  await f.page.waitForFunction(() => {
    const field = document.querySelector<HTMLElementTagNameMap['s-text-field']>('s-text-field[name="area-centerX"]');
    return !!field && Number(field.value) > 38;
  });
  await history(f.page, 'Undo').click();
  await f.page.waitForFunction(
    () =>
      document.querySelector<HTMLElementTagNameMap['s-text-field']>('s-text-field[name="area-centerX"]')?.value ===
      '38',
  );
  assert.equal(await centerX.inputValue(), '38');
  assert.equal(await name(f.page).inputValue(), 'Dragged');
  await history(f.page, 'Undo').click();
  await nameBecomes(f.page, 'Right chest');
  await saveBar(f.page, 'hide');
});
