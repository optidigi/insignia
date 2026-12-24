import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertRetiredBeforeNavigation, methodId, watchLeavePrompts } from './support/selected-browser.mts';
import { methodsFixture, saveMethod } from './support/selected-methods-browser.mts';

test('real selected Method editing exposes Shopify save state and saves the exact current configuration', {
  timeout: 20000,
}, async (t) => {
  const f = await methodsFixture(t);
  await f.open(`/admin/methods/${methodId}`);
  await f.page.getByRole('textbox', { name: /^Method name/ }).fill('Screen printing');
  await f.page.waitForFunction(() => window.saveBarEvents.some(([kind]) => kind === 'show'));
  assert.equal((await saveMethod(f.page)).status(), 200);
  await f.page.getByText('Method saved.', { exact: true }).waitFor();
  assert.equal(f.writes.length, 1);
  assert.equal(f.records()[0]?.configuration.name, 'Screen printing');
  assert.equal(f.records()[0]?.configuration.productIds[0], '111');
});

test('selected Method cancel restores the saved name and reload keeps stored legacy product identities', {
  timeout: 20000,
}, async (t) => {
  const f = await methodsFixture(t);
  await f.open(`/admin/methods/${methodId}`);
  await f.page.getByRole('link', { name: 'Synthetic selected hoodie', exact: true }).waitFor();
  await f.page.getByRole('textbox', { name: /^Method name/ }).fill('Cancelled method name');
  await f.page
    .locator('ui-save-bar button')
    .nth(1)
    .evaluate((button: HTMLButtonElement) => button.click());
  const modal = f.page.locator('#method-draft-save-bar-discard');
  // The discard confirmation names Method changes, not product changes.
  await modal.getByText('Your unsaved method changes will be lost.', { exact: true }).waitFor();
  assert.equal(await modal.getByText(/product/i).count(), 0);
  await modal.getByRole('button', { name: 'Discard', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(await f.page.getByRole('textbox', { name: /^Method name/ }).inputValue(), 'Printing');
  assert.equal(f.writes.length, 0);
  await f.page.reload();
  await f.page.locator('.method-workflow').waitFor({ state: 'visible' });
  await f.page.getByRole('link', { name: 'Synthetic selected hoodie', exact: true }).waitFor();
  assert.equal(f.writes.length, 0);
  assert.equal(f.records()[0]?.configuration.productIds[0], '111');
});

test('selected Method translations use sparse defaults and persist merchant-authored names and descriptions', {
  timeout: 20000,
}, async (t) => {
  const f = await methodsFixture(t);
  await f.open(`/admin/methods/${methodId}`);
  const locale = f.page.getByRole('combobox', { name: 'Translation language', exact: true });
  await locale.selectOption('nl');
  const name = f.page.getByRole('textbox', { name: /^Method name/ });
  assert.equal(await name.inputValue(), '');
  assert.equal(await name.getAttribute('placeholder'), 'Printing');
  await name.fill('Bedrukking');
  await f.page.getByRole('textbox', { name: 'Description (optional)', exact: true }).fill('Volledige kleur');
  assert.equal((await saveMethod(f.page)).status(), 200);
  await f.page.getByText('Method saved.', { exact: true }).waitFor();
  assert.deepEqual(f.records()[0]?.configuration.translations?.nl, {
    name: 'Bedrukking',
    explanation: 'Volledige kleur',
  });
  assert.equal(f.records()[0]?.configuration.name, 'Printing');
  await locale.selectOption('de');
  assert.equal(await name.inputValue(), '');
  assert.equal(await name.getAttribute('placeholder'), 'Printing');
  assert.equal(f.writes.length, 1, 'Changing displayed language is not an authoring mutation');
});

test('selected Method delete confirmation cancels without a mutation and explicit deletion removes one exact version', {
  timeout: 20000,
}, async (t) => {
  const f = await methodsFixture(t);
  await f.open(`/admin/methods/${methodId}`);
  async function requestDeletion() {
    await f.page
      .locator('s-menu#method-detail-actions s-button[tone="critical"]')
      .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
    return f.page.locator('s-modal').filter({ hasText: 'Delete Printing?' });
  }
  let modal = await requestDeletion();
  // Deleting a library method removes it from every product; configured drafts keep a copy for keep/remove review.
  await modal.getByText('This method will no longer be available on any product.', { exact: false }).waitFor();
  await modal.getByText('require keep/remove review before publication', { exact: false }).waitFor();
  await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(f.writes.length, 0);
  modal = await requestDeletion();
  const receipt = f.page.waitForResponse((response) => response.request().method() === 'DELETE');
  await modal.getByRole('button', { name: 'Delete method', exact: true }).click();
  await receipt;
  await f.page.getByText('Method deleted.', { exact: true }).waitFor();
  assert.equal(f.writes.length, 1);
  assert.equal(f.records().length, 0);
});

test('a Method dialog stays operable while its deletion is pending, and Cancel never loses the confirmed delete', {
  timeout: 20000,
}, async (t) => {
  const f = await methodsFixture(t, { holdWrite: true });
  await f.open(`/admin/methods/${methodId}`);
  await f.page
    .locator('s-menu#method-detail-actions s-button[tone="critical"]')
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const modal = f.page.locator('s-modal').filter({ hasText: 'Delete Printing?' });
  await modal.getByRole('button', { name: 'Delete method', exact: true }).click();
  await f.writeStarted;
  // The page behind the dialog is inert while the write is pending; the dialog itself must not be.
  assert.equal(
    await f.page.locator('s-button[icon="duplicate"]').evaluate((button) => button.closest('[inert]') !== null),
    true,
  );
  // Playwright refuses to click inside an inert subtree, so this click proves the dialog sits outside it.
  await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  f.release();
  await f.page.getByText('Method deleted.', { exact: true }).waitFor();
  assert.equal(f.writes.length, 1, 'Cancel after confirmation sends no second command');
  assert.equal(f.records().length, 0);
  assert.equal(await f.page.getByText('Printing', { exact: true }).count(), 0);
});

test('lost selected Method create reply resumes its original exact command on reload without duplicate catalogue rows', {
  timeout: 20000,
}, async (t) => {
  const f = await methodsFixture(t, { empty: true, loseFirstReply: true });
  await f.open('/admin/methods/new');
  await f.page.getByRole('textbox', { name: /^Method name/ }).fill('Embroidery');
  await f.page.getByRole('textbox', { name: 'Price per placement per item', exact: true }).fill('4.50');
  await f.page.locator('ui-save-bar button[variant="primary"]').evaluate((button: HTMLButtonElement) => button.click());
  await f.page
    .getByText('Unable to confirm that your changes were saved. Try again.', {
      exact: true,
    })
    .waitFor();
  assert.equal(f.writes.length, 2);
  assert.equal(f.records().length, 1);
  await f.page.reload();
  await f.page.locator('.method-workflow').waitFor({ state: 'visible' });
  assert.equal(f.writes.length, 3);
  assert.deepEqual(f.writes[1], f.writes[0]);
  assert.deepEqual(f.writes[2], f.writes[0]);
  assert.equal(f.records().length, 1);
  assert.equal(f.records()[0]?.configuration.name, 'Embroidery');
});

test('selected Methods authority loss clears private editor state and a readonly actor cannot mutate through host callbacks', {
  timeout: 20000,
}, async (t) => {
  const f = await methodsFixture(t);
  await f.open(`/admin/methods/${methodId}`);
  await f.page.getByRole('textbox', { name: /^Method name/ }).fill('Denied method name');
  f.revoke();
  assert.equal((await saveMethod(f.page)).status(), 403);
  await f.page.locator('.method-workflow').waitFor({ state: 'detached' });
  assert.equal(await f.page.getByRole('textbox', { name: /^Method name/ }).count(), 0);
  const readonly = await methodsFixture(t, { readOnly: true });
  await readonly.open(`/admin/methods/${methodId}`);
  await readonly.page
    .locator('s-text-field[name="method-name"]')
    .evaluate((field: HTMLElementTagNameMap['s-text-field']) => {
      field.value = 'Forbidden';
      field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    });
  await readonly.page
    .locator('ui-save-bar button[variant="primary"]')
    .evaluate((button: HTMLButtonElement) => button.click());
  await readonly.page
    .locator('s-menu#method-detail-actions s-button[tone="critical"]')
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  await readonly.page
    .locator('s-button[icon="duplicate"]')
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  await readonly.page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
  assert.equal(readonly.writes.length, 0);
  assert.equal(readonly.records()[0]?.configuration.name, 'Printing');
});

test('a delayed Method save fences stale host actions and injected input from replacing the confirmed candidate', {
  timeout: 20000,
}, async (t) => {
  const f = await methodsFixture(t, { holdWrite: true });
  await f.open(`/admin/methods/${methodId}`);
  await f.page.getByRole('textbox', { name: /^Method name/ }).fill('Frozen method save');
  const acknowledged = saveMethod(f.page);
  await f.writeStarted;
  await f.page.locator('s-text-field[name="method-name"]').evaluate((field: HTMLElementTagNameMap['s-text-field']) => {
    field.value = 'Injected late name';
    field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  });
  await f.page.locator('ui-save-bar button[variant="primary"]').evaluate((button: HTMLButtonElement) => button.click());
  await f.page
    .locator('s-button[icon="duplicate"]')
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  await f.page
    .locator('s-menu#method-detail-actions s-button[tone="critical"]')
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  f.release();
  assert.equal((await acknowledged).status(), 200);
  await f.page.getByText('Method saved.', { exact: true }).waitFor();
  assert.equal(f.writes.length, 1);
  assert.equal(f.records()[0]?.configuration.name, 'Frozen method save');
  assert.equal(await f.page.getByRole('textbox', { name: /^Method name/ }).inputValue(), 'Frozen method save');
  assert.equal(await f.page.locator('s-modal[data-method-dialog]').count(), 0);
});

test('the method page says a library Method is available on all products, without an assignment step', {
  timeout: 20000,
}, async (t) => {
  const f = await methodsFixture(t);
  await f.open();
  await f.page.getByText('1 product', { exact: true }).first().waitFor();
  assert.equal(await f.page.getByText('Available on all products').count(), 0);
  assert.equal(await f.page.getByRole('combobox', { name: 'Assignment', exact: true }).count(), 0);
  await f.page.getByRole('link', { name: 'Printing', exact: true }).click();
  await f.page.getByRole('textbox', { name: /^Method name/ }).waitFor();
  await f.page.getByText("Available on every product. Add it to placements in each product's setup.").waitFor();
  await f.page.getByText('All products', { exact: true }).waitFor();
  await f.page.getByText('Used by 1 product', { exact: true }).waitFor();
  await f.page.getByRole('link', { name: 'Synthetic selected hoodie', exact: true }).waitFor();
  for (const removed of ['Choose products', 'Match by tags', 'Select products', 'Select from collections'])
    assert.equal(await f.page.getByText(removed, { exact: true }).count(), 0, removed);
  assert.equal(f.writes.length, 0);
});

test('selected Methods keeps catalogue names scannable and fits narrow screens before opening an editable detail', {
  timeout: 20000,
}, async (t) => {
  const f = await methodsFixture(t);
  await f.open();
  const method = f.page.getByRole('link', { name: 'Printing', exact: true });
  await method.waitFor();
  assert.equal(
    await f.page.getByRole('textbox', { name: /^Method name/ }).count(),
    0,
    'Catalogue search does not expose an editing form',
  );
  await f.page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await method.click();
  await f.page.getByRole('textbox', { name: /^Method name/ }).waitFor();
  assert.equal(f.writes.length, 0);
  assert.equal(new URL(f.page.url()).pathname, `/admin/methods/${methodId}`);
});

test('explicit same-amount Method review adopts the changed shop currency and survives reload without an implicit relabel', {
  timeout: 20000,
}, async (t) => {
  const f = await methodsFixture(t, { currency: 'EUR' });
  await f.open(`/admin/methods/${methodId}`);
  const price = f.page.getByRole('textbox', { name: 'Price per placement per item', exact: true });
  assert.equal(await price.inputValue(), '');
  assert.equal(f.records()[0]?.currency, 'USD');
  assert.equal(f.writes.length, 0);
  assert.equal(await f.page.locator('ui-save-bar button[variant="primary"]').isDisabled(), true);
  await price.fill('3.50');
  await f.page.waitForFunction(() => window.saveBarEvents.some(([kind]) => kind === 'show'));
  await f.page
    .locator('ui-save-bar button')
    .nth(1)
    .evaluate((button: HTMLButtonElement) => button.click());
  const discard = f.page.locator('#method-draft-save-bar-discard');
  await discard.getByRole('button', { name: 'Discard', exact: true }).click();
  await discard.waitFor({ state: 'hidden' });
  assert.equal(await price.inputValue(), '');
  assert.equal(await f.page.locator('ui-save-bar button[variant="primary"]').isDisabled(), true);
  assert.equal(f.writes.length, 0);
  await price.fill('3.50');
  await f.page
    .locator('s-link[slot="breadcrumb-actions"]')
    .evaluate((link: HTMLElementTagNameMap['s-link']) => link.click());
  const leave = f.page.locator('s-modal[data-method-dialog]');
  await leave.getByRole('button', { name: 'Keep editing', exact: true }).click();
  await leave.waitFor({ state: 'hidden' });
  assert.equal(new URL(f.page.url()).pathname, `/admin/methods/${methodId}`);
  assert.equal(f.writes.length, 0);
  assert.equal((await saveMethod(f.page)).status(), 200);
  await f.page.getByText('Method saved.', { exact: true }).waitFor();
  assert.equal(f.writes.length, 1);
  assert.equal(f.records()[0]?.configuration.amount, '3.50');
  assert.equal(f.records()[0]?.currency, 'EUR');
  await f.page.reload();
  await f.page.locator('.method-workflow').waitFor({ state: 'visible' });
  assert.equal(
    await f.page.getByRole('textbox', { name: 'Price per placement per item', exact: true }).inputValue(),
    '3.50',
  );
  assert.equal(f.writes.length, 1);
});

async function openDeletion(page: import('playwright').Page) {
  await page
    .locator('s-menu#method-detail-actions s-button[tone="critical"]')
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  return page.locator('s-modal[data-method-dialog]').filter({ hasText: 'Delete Printing?' });
}

test('Keep editing after a back navigation returns to the open delete dialog without writing', {
  timeout: 30000,
}, async (t) => {
  const f = await methodsFixture(t, { shopifyModal: true });
  await f.open();
  await f.page.getByRole('link', { name: 'Printing', exact: true }).click();
  const name = f.page.getByRole('textbox', { name: /^Method name/ });
  await name.fill('Unsaved method name');
  const deletion = await openDeletion(f.page);
  await deletion.waitFor({ state: 'visible' });
  await f.page.goBack();
  const leave = f.page.locator('s-modal[data-method-dialog]').filter({ hasText: 'Discard unsaved changes?' });
  await leave.waitFor({ state: 'visible' });
  await leave.getByRole('button', { name: 'Keep editing', exact: true }).click();
  await leave.waitFor({ state: 'detached' });
  await deletion.waitFor({ state: 'visible' });
  await deletion.getByRole('button', { name: 'Cancel', exact: true }).click();
  await deletion.waitFor({ state: 'detached' });
  await f.page.locator('[data-shopify-host-modal-scrim]').waitFor({ state: 'detached' });
  assert.equal(await name.inputValue(), 'Unsaved method name');
  assert.equal(f.writes.length, 0);
});

test('closing a Method dialog retires its Shopify backdrop so a real click reaches the host save bar', {
  timeout: 30000,
}, async (t) => {
  const f = await methodsFixture(t, { shopifyModal: true });
  await f.open(`/admin/methods/${methodId}`);
  await f.page.getByRole('textbox', { name: /^Method name/ }).fill('Screen printing');
  const deletion = await openDeletion(f.page);
  await deletion.waitFor({ state: 'visible' });
  await f.page.locator('[data-shopify-host-modal-scrim]').waitFor({ state: 'attached' });
  await deletion.getByRole('button', { name: 'Cancel', exact: true }).click();
  await deletion.waitFor({ state: 'detached' });
  await f.page.locator('[data-shopify-host-modal-scrim]').waitFor({ state: 'detached' });

  // A real pointer click: a leftover backdrop would intercept it.
  const response = f.page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && new URL(response.url()).pathname.startsWith('/api/admin/methods'),
  );
  await f.page.locator('[data-shopify-host-save-bar="method-draft-save-bar"] button', { hasText: 'Save' }).click();
  assert.equal((await response).status(), 200);
  await f.page.getByText('Method saved.', { exact: true }).waitFor();
  assert.equal(f.records()[0]?.configuration.name, 'Screen printing');
  // Stored legacy assignment values round-trip unchanged.
  assert.deepEqual(f.records()[0]?.configuration.productIds, ['111']);
});

test('discarding to leave the Method editor retires the dialog and save bar before navigating', {
  timeout: 30000,
}, async (t) => {
  const f = await methodsFixture(t, { shopifyModal: true });
  await f.open(`/admin/methods/${methodId}`);
  const dialogs = await watchLeavePrompts(f.page);
  await f.page.getByRole('textbox', { name: /^Method name/ }).fill('Unsaved method name');
  await f.page.locator('[data-shopify-host-save-bar="method-draft-save-bar"]').waitFor();
  await f.page.getByRole('link', { name: 'Synthetic selected hoodie', exact: true }).click();
  const leave = f.page.locator('s-modal[data-method-dialog]').filter({ hasText: 'Discard unsaved changes?' });
  await leave.waitFor({ state: 'visible' });
  const leaveId = await leave.getAttribute('id');
  await leave.getByRole('button', { name: 'Discard', exact: true }).click();
  await f.page.waitForURL((url) => url.pathname === '/admin/products/111/config');
  assert.equal(new URL(f.page.url()).searchParams.get('locale'), 'en', 'the next page keeps the host language');
  assertRetiredBeforeNavigation(
    await f.page.evaluate(() => window.previousPageSaveBarEvents),
    'method-draft-save-bar',
    leaveId,
  );
  assert.deepEqual(dialogs, []);
  assert.equal(f.writes.length, 0);
});

test('the Methods pages log no Polaris warning about an unnamed choice list', { timeout: 20000 }, async (t) => {
  const f = await methodsFixture(t);
  const unnamed: string[] = [];
  f.page.on('console', (message) => {
    if (message.text().includes('should have a name')) unnamed.push(message.text());
  });
  await f.open();
  await f.open(`/admin/methods/${methodId}`);
  await f.page.getByRole('link', { name: 'Synthetic selected hoodie', exact: true }).waitFor();
  assert.deepEqual(unnamed, []);
});

for (const [width, height] of [
  [390, 500],
  [390, 664],
  [1280, 500],
] as const)
  test(`a ${width}x${height} window shows the empty Method name that stopped a save`, { timeout: 20000 }, async (t) => {
    const f = await methodsFixture(t);
    await f.page.setViewportSize({ width, height });
    await f.open(`/admin/methods/${methodId}`);
    const name = f.page.locator('s-text-field[name="method-name"]').getByRole('textbox');
    const save = f.page.locator('ui-save-bar button[variant="primary"]');
    await name.fill('');
    for (const from of ['top', 'bottom']) {
      await f.page.evaluate((to) => scrollTo(0, to === 'top' ? 0 : document.body.scrollHeight), from);
      await name.evaluate((input) => (input as HTMLElement).blur());
      await save.evaluate((button: HTMLButtonElement) => button.click());
      await f.page.waitForFunction(() => document.activeElement?.getAttribute('name') === 'method-name');
      const box = await name.boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= height, `Saved from the ${from}: name at ${box?.y}px`);
    }
    assert.equal(f.writes.length, 0);
  });

test('an edited method price says how many products it changes at once, and nothing when it changes none', {
  timeout: 40000,
}, async (t) => {
  const cases = [
    {
      livePrices: { changed: 40, own: 2 },
      locale: 'en',
      lines: [/^Applies to 40 products when you save\.$/, /^2 products with their own price won’t change\.$/],
    },
    {
      livePrices: { changed: 1, own: 1 },
      locale: 'en',
      lines: [/^Applies to 1 product when you save\.$/, /^1 product with its own price won’t change\.$/],
    },
    {
      livePrices: { changed: 1, own: 0 },
      locale: 'nl',
      lines: [/^Geldt voor 1 product zodra je opslaat\.$/],
    },
    { livePrices: { changed: 0, own: 2 }, locale: 'en', lines: [] },
  ];
  for (const { livePrices, locale, lines } of cases) {
    const f = await methodsFixture(t, { livePrices });
    await f.open(`/admin/methods/${methodId}`, locale);
    const field = f.page.locator('.method-price-field');
    const price = field.getByRole('textbox');
    const saved = await price.inputValue();
    const shown = field.locator('s-paragraph');
    const answer = f.page.waitForResponse((response) => response.url().includes('view=live-prices'));
    assert.equal(await shown.count(), 0, 'nothing before the price is edited');
    await price.fill('7.35');
    await answer;
    for (const line of lines) await field.getByText(line).waitFor();
    assert.equal(await shown.count(), lines.length);
    // The saved price again changes nothing.
    await price.fill(saved);
    await f.page.waitForFunction(() => !document.querySelector('.method-price-field s-paragraph'));
    if (livePrices.changed !== 40) continue;
    await price.fill('7.35');
    await field.getByText(/^Applies to/).waitFor();
    assert.equal((await saveMethod(f.page)).status(), 200);
    await f.page.getByText('Method saved.', { exact: true }).waitFor();
    await f.page.waitForFunction(() => !document.querySelector('.method-price-field s-paragraph'));
    assert.equal(f.records()[0]?.configuration.amount, '7.35');
  }
});
