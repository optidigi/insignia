import assert from 'node:assert/strict';
import { test } from 'node:test';
import { required } from './support/fixtures.mts';
import { draft, fixture, hostSave, methodId } from './support/selected-browser.mts';
import { methodsFixture, saveMethod } from './support/selected-methods-browser.mts';

// Saved amounts are dot text ("5.00") in every language; only what the field shows follows the language.

function germanDraft() {
  const initial = structuredClone(draft);
  const selected = required(initial.selectedSetup);
  const method = required(selected.product.methods[0]);
  method.pricing = 'product';
  method.amount = '';
  initial.pricingRules = [];
  required(required(selected.product.views[0]).placements[0]).sizes = [
    { id: 'small', name: 'Small', widthPercent: '62.5', prices: { [methodId]: '5.00' } },
  ];
  required(selected.methodBindings[methodId]).prices = {
    default: { source: 'product', value: '' },
    '["chest","small"]': { source: 'product', value: '5.00' },
  };
  return initial;
}

async function openGerman(t: Parameters<typeof fixture>[0]) {
  const f = await fixture(t, { initialDraft: germanDraft() });
  await f.open('de');
  return {
    ...f,
    price: f.page.locator('.placement-price-row').getByRole('textbox'),
    scale: f.page.locator('.placement-size-row').getByRole('textbox').nth(1),
    centerX: f.page.locator('s-text-field[name="area-centerX"]').getByRole('textbox'),
    size: () => required(f.read().selectedSetup?.product.views[0]?.placements[0]?.sizes[0]),
    async save() {
      const response = f.page.waitForResponse((item) => item.request().method() === 'PUT');
      await hostSave(f.page);
      assert.equal((await response).status(), 200);
    },
  };
}

test('German decimal fields show a comma and leave the saved values alone', { timeout: 30000 }, async (t) => {
  const f = await openGerman(t);
  assert.equal(await f.price.inputValue(), '5,00');
  assert.equal(await f.scale.inputValue(), '62,5');
  assert.equal(await f.centerX.inputValue(), '38');

  // Saving an unrelated change sends the untouched numbers exactly as they were.
  await f.page.locator('.placement-size-row').getByRole('textbox').first().fill('Klein');
  await f.save();
  assert.equal(f.size().prices[methodId], '5.00');
  assert.equal(f.size().widthPercent, '62.5');
});

for (const typed of ['7.50', '7,50', '7.5', '7,5'])
  test(`a German price typed as ${typed} stays as typed, settles to 7,50 and saves 7.50`, {
    timeout: 30000,
  }, async (t) => {
    const f = await openGerman(t);
    await f.price.click();
    await f.price.press('Control+A');
    await f.price.pressSequentially(typed);
    assert.equal(await f.price.inputValue(), typed, 'Typing is never rewritten under the caret');
    await f.price.blur();
    assert.equal(await f.price.inputValue(), '7,50');
    await f.save();
    assert.equal(f.size().prices[methodId], '7.50');
    assert.equal(f.read().selectedSetup?.methodBindings[methodId]?.prices['["chest","small"]']?.value, '7.50');
  });

test('a German price edited in place and saved without leaving the field keeps its size', {
  timeout: 30000,
}, async (t) => {
  const f = await openGerman(t);
  await f.price.click();
  await f.price.press('End');
  await f.price.press('Backspace');
  await f.price.press('5');
  assert.equal(await f.price.inputValue(), '5,05');
  await f.save();
  assert.equal(f.size().prices[methodId], '5.05');
});

test('retyping the same German number leaves nothing to save', { timeout: 30000 }, async (t) => {
  const f = await openGerman(t);
  const saveBar = (state: 'show' | 'hide') =>
    f.page.waitForFunction((last) => window.saveBarEvents.at(-1)?.[0] === last, state, { timeout: 5000 });
  for (const [field, digits] of [
    // One zero less is still the same price, so this removes both.
    [f.price, '00'],
    [f.scale, '5'],
    [f.centerX, '8'],
  ] as const) {
    await field.click();
    await field.press('End');
    for (const _ of digits) await field.press('Backspace');
    await saveBar('show');
    await field.pressSequentially(digits);
    await field.blur();
    await saveBar('hide');
  }
  assert.equal(await f.price.inputValue(), '5,00');
  assert.equal(await f.scale.inputValue(), '62,5');
});

test('German scale and position fields accept either separator', { timeout: 30000 }, async (t) => {
  const f = await openGerman(t);
  await f.scale.fill('47.5');
  await f.scale.blur();
  assert.equal(await f.scale.inputValue(), '47,5');
  await f.centerX.fill('40.5');
  await f.centerX.blur();
  assert.equal(await f.centerX.inputValue(), '40,5');
  await f.save();
  assert.equal(f.size().widthPercent, '47.5');
  assert.equal(f.read().selectedSetup?.product.views[0]?.placements[0]?.rect.centerX, 0.405);
});

test('undoing a typed position without leaving the field restores its exact value', { timeout: 30000 }, async (t) => {
  const initialDraft = germanDraft();
  const placement = required(required(initialDraft.selectedSetup).product.views[0]?.placements[0]);
  placement.rect.centerX = 0.38047;
  const f = await fixture(t, { initialDraft });
  await f.open('en');
  const centerX = f.page.locator('s-text-field[name="area-centerX"]').getByRole('textbox');
  await centerX.fill('45');
  await f.page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'show');
  // A touch can press the button while the field keeps focus.
  await f.page.locator('s-button[data-editor-control="undo"]').evaluate((button: HTMLElement) => button.click());
  await f.page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'hide');
  await centerX.blur();
  await f.page.waitForTimeout(300);
  assert.equal(await f.page.evaluate(() => window.saveBarEvents.at(-1)?.[0]), 'hide');
});

for (const [name, first, shown] of [
  ['centerX', '43.21', '43,2'],
  ['scale', '43.21', '43,21'],
  ['price', '7.25', '7,25'],
] as const)
  test(`the browser's own undo in a German ${name} field stores nothing new`, { timeout: 30000 }, async (t) => {
    const f = await openGerman(t);
    const field = f[name];
    const undo = f.page.locator('.placement-canvas-toolbar s-button[icon="undo"]').getByRole('button');
    const original = await field.inputValue();
    await field.click();
    await field.press('Control+A');
    await field.pressSequentially(first);
    await field.blur();
    assert.equal(await field.inputValue(), shown);
    await field.click();
    await field.press('Control+A');
    await field.pressSequentially('60');
    for (let attempt = 0; attempt < 5 && (await field.inputValue()) !== shown; attempt++)
      await field.press('Control+z');
    assert.equal(await field.inputValue(), shown, 'The browser restored the text it showed');
    await field.blur();
    assert.equal(await field.inputValue(), shown);
    await undo.click();
    await f.page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'hide', null, { timeout: 5000 });
    assert.equal(await field.inputValue(), original);
  });

/** A position the field shows rounded, as "43,2". */
async function openRoundedPosition(t: Parameters<typeof fixture>[0]) {
  const initialDraft = germanDraft();
  required(required(initialDraft.selectedSetup).product.views[0]?.placements[0]).rect.centerX = 0.43214;
  const f = await fixture(t, { initialDraft });
  await f.open('de');
  const centerX = f.page.locator('s-text-field[name="area-centerX"]').getByRole('textbox');
  assert.equal(await centerX.inputValue(), '43,2');
  const saveBar = (state: 'show' | 'hide') =>
    f.page.waitForFunction((last) => window.saveBarEvents.at(-1)?.[0] === last, state, { timeout: 5000 });
  return {
    page: f.page,
    centerX,
    saveBar,
    /** Saves an unrelated change and returns the position stored with it. */
    async savedCenterX() {
      await f.page.locator('.placement-size-row').getByRole('textbox').first().fill('Klein');
      await saveBar('show');
      const response = f.page.waitForResponse((item) => item.request().method() === 'PUT');
      await hostSave(f.page);
      assert.equal((await response).status(), 200);
      return f.read().selectedSetup?.product.views[0]?.placements[0]?.rect.centerX ?? Number.NaN;
    },
  };
}

for (const [name, leaveTyped, leaveUndone] of [
  ['after clicking back in', 'click', 'blur'],
  ['from the next field', 'Tab', 'blur'],
  ['after Enter', 'Enter', 'blur'],
  ['after Enter, saved without leaving', 'Enter', 'Control+s'],
] as const)
  test(`the browser's own undo ${name} restores the exact German position`, { timeout: 30000 }, async (t) => {
    const { page, centerX, saveBar, savedCenterX } = await openRoundedPosition(t);
    await centerX.click();
    await centerX.press('Control+A');
    await centerX.pressSequentially('60');
    if (leaveTyped === 'click') {
      await centerX.blur();
      await centerX.click();
    } else await centerX.press(leaveTyped);
    await saveBar('show');
    for (let attempt = 0; attempt < 5 && (await centerX.inputValue()) !== '43,2'; attempt++)
      await page.keyboard.press('Control+z');
    assert.equal(await centerX.inputValue(), '43,2', 'The browser restored the text it showed');
    if (leaveUndone === 'blur')
      await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    else await page.keyboard.press(leaveUndone);
    await saveBar('hide');
    assert.equal(await centerX.inputValue(), '43,2');
    assert.equal(await savedCenterX(), 0.43214);
  });

for (const [typed, stored] of [
  ['43,2', 0.43214],
  ['43,20', 0.432],
] as const)
  test(`a position of 43.214 % typed as ${typed} stores ${stored}`, { timeout: 30000 }, async (t) => {
    const { centerX, savedCenterX } = await openRoundedPosition(t);
    await centerX.click();
    await centerX.press('Control+A');
    await centerX.pressSequentially(typed);
    await centerX.blur();
    assert.equal(await centerX.inputValue(), '43,2');
    assert.ok(Math.abs((await savedCenterX()) - stored) < 1e-9);
  });

test('a price and a size added while the field keeps focus are separate undo steps', { timeout: 30000 }, async (t) => {
  const f = await openGerman(t);
  const sizes = f.page.locator('.placement-size-row');
  const undo = () =>
    f.page.locator('s-button[data-editor-control="undo"]').evaluate((button: HTMLElement) => button.click());
  await f.price.click();
  await f.price.press('Control+A');
  await f.price.pressSequentially('7,5');
  // A touch presses the button while the field keeps focus.
  await f.page
    .locator('section:has(> .placement-size-row) s-button[icon="plus"]')
    .evaluate(async (button: HTMLElement) => {
      button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }));
      button.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, composed: true }));
      await Promise.resolve();
      button.click();
    });
  await sizes.nth(1).waitFor();
  await undo();
  await sizes.nth(1).waitFor({ state: 'detached' });
  assert.equal(await f.price.inputValue(), '7,50', 'Only the size is undone');
  await undo();
  await f.page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'hide', null, { timeout: 5000 });
  assert.equal(await f.price.inputValue(), '5,00', 'Typing the price was one step');
});

test('redoing a price undone while its field had focus shows it settled', { timeout: 30000 }, async (t) => {
  const f = await openGerman(t);
  const press = (control: 'undo' | 'redo') =>
    f.page.locator(`s-button[data-editor-control="${control}"]`).evaluate((button: HTMLElement) => button.click());
  await f.price.fill('7');
  await press('undo');
  await f.page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'hide', null, { timeout: 5000 });
  await f.price.blur();
  assert.equal(await f.price.inputValue(), '5,00');
  await press('redo');
  await f.page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'show', null, { timeout: 5000 });
  assert.equal(await f.price.inputValue(), '7,00');
});

test('a stored price without decimals is not rewritten when it is typed back', { timeout: 30000 }, async (t) => {
  const initialDraft = germanDraft();
  const selected = required(initialDraft.selectedSetup);
  required(selected.product.views[0]?.placements[0]?.sizes[0]).prices[methodId] = '5';
  required(selected.methodBindings[methodId]).prices['["chest","small"]'] = { source: 'product', value: '5' };
  const f = await fixture(t, { initialDraft });
  await f.open('de');
  const price = f.page.locator('.placement-price-row').getByRole('textbox');
  assert.equal(await price.inputValue(), '5');
  await price.fill('6');
  await f.page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'show');
  await price.fill('5');
  await price.blur();
  await f.page.waitForTimeout(300);
  assert.equal(await f.page.evaluate(() => window.saveBarEvents.at(-1)?.[0]), 'hide');
});

test('an unreadable German price is left as typed and cannot be saved', { timeout: 30000 }, async (t) => {
  const f = await openGerman(t);
  await f.price.fill('1.234,5');
  await f.price.blur();
  assert.equal(await f.price.inputValue(), '1.234,5');
  await f.price.fill('1.234');
  await f.price.blur();
  assert.equal(await f.price.inputValue(), '1.234', 'A refused price is not rewritten');
  await hostSave(f.page);
  await f.page.locator('[data-field-invalid="true"]').first().waitFor({ state: 'attached' });
  assert.equal(f.mutations.length, 0);
});

test('the German Method page shows and saves the same price', { timeout: 30000 }, async (t) => {
  const f = await methodsFixture(t);
  await f.page.goto(`${f.base}/admin/methods/${methodId}?locale=de`);
  const price = f.page.locator('s-text-field[name="method-amount"]').getByRole('textbox');
  await price.waitFor();
  assert.equal(await price.inputValue(), '3,50');
  await price.fill('4.25');
  await price.blur();
  assert.equal(await price.inputValue(), '4,25');
  assert.equal((await saveMethod(f.page)).status(), 200);
  assert.equal(f.records()[0]?.configuration.amount, '4.25');
});

test('in English (Netherlands) the price field shows the same amount as the summary', { timeout: 30000 }, async (t) => {
  const f = await methodsFixture(t);
  await f.page.goto(`${f.base}/admin/methods/${methodId}?locale=en-NL`);
  const price = f.page.locator('s-text-field[name="method-amount"]').getByRole('textbox');
  await price.waitFor();
  await price.fill('12,34');
  await price.blur();
  assert.equal(await price.inputValue(), '12.34');
  await f.page.getByText('US$12.34', { exact: false }).first().waitFor();
});
