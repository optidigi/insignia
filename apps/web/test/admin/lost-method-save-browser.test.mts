import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { Page } from 'playwright';
import { busyWaits } from './support/busy-waits.mts';
import { methodId } from './support/selected-browser.mts';
import { methodsFixture } from './support/selected-methods-browser.mts';

// #1290: built admin UI against a server that does each request once per key and checks versions.
const failed = (page: Page) =>
  page.getByText('These methods could not be saved. Keep this page open and try again.', { exact: true });
/** After a try without an answer the page doesn't say that nothing was saved. The fixture answers 503 to the others. */
const notSettled = (page: Page, arrives: boolean) =>
  arrives
    ? page.getByText('Unable to confirm that your changes were saved. Try again.', {
        exact: true,
      })
    : failed(page);
const name = (page: Page) => page.getByRole('textbox', { name: /^Method name/ });
const saveButton = (page: Page) => page.locator('ui-save-bar button[variant="primary"]');
const click = (page: Page, selector: string) =>
  page.locator(selector).evaluate((element: HTMLElement) => element.click());
const save = (page: Page) => click(page, 'ui-save-bar button[variant="primary"]');
async function discard(page: Page) {
  await click(page, 'ui-save-bar button:not([variant="primary"])');
  await click(page, 's-modal#method-draft-save-bar-discard s-button[slot="primary-action"]:not([disabled])');
}
const idle = (page: Page) => page.waitForFunction(() => !document.querySelector('.method-workflow[aria-busy="true"]'));
async function methods(t: TestContext, path: string, empty = false) {
  const f = await methodsFixture(t, { empty });
  const pass = await busyWaits(f.page);
  await f.open(path);
  return { ...f, pass };
}
/** Asks to delete the open method; the answer is lost, and Cancel closes the dialog. */
async function loseDelete(f: Awaited<ReturnType<typeof methods>>, arrives: boolean) {
  f.lose(arrives);
  await click(f.page, 's-menu#method-detail-actions s-button[tone="critical"]');
  const modal = f.page.locator('s-modal').filter({ hasText: 'Delete Printing?' });
  await modal.getByRole('button', { name: 'Delete method', exact: true }).click();
  await f.pass(notSettled(f.page, arrives));
  await idle(f.page);
  await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
}

for (const arrives of [true, false]) {
  const lost = arrives ? 'whose answer was lost' : 'that never arrived';
  test(`after a save ${lost}, the next save stores what is on the screen`, { timeout: 45_000 }, async (t) => {
    const f = await methods(t, `/admin/methods/${methodId}`);
    f.lose(arrives);
    await name(f.page).fill('Printing A');
    await save(f.page);
    await f.pass(notSettled(f.page, arrives));
    await idle(f.page);
    // Still offline: the edit stays and Save can be pressed again.
    await name(f.page).fill('Printing B');
    await save(f.page);
    await f.page.waitForFunction(() => !!document.querySelector('.method-workflow[aria-busy="true"]'));
    await f.pass(f.page.locator('.method-workflow[aria-busy="false"]'));
    assert.equal(await name(f.page).inputValue(), 'Printing B');
    assert.equal(await saveButton(f.page).isDisabled(), false);
    f.up();
    await save(f.page);
    await f.page.getByText('Method saved.', { exact: true }).waitFor();
    assert.deepEqual(f.names(), ['Printing B']);
    assert.equal(await name(f.page).inputValue(), 'Printing B');
    assert.equal(await saveButton(f.page).isDisabled(), true);
  });

  test(`after a new price ${lost}, the next price is saved`, { timeout: 45_000 }, async (t) => {
    const f = await methods(t, `/admin/methods/${methodId}`);
    const price = f.page.locator('.method-price-field').getByRole('textbox');
    const stored = () => f.records()[0]?.configuration.amount;
    const before = stored();
    f.lose(arrives);
    await price.fill('7.35');
    await save(f.page);
    await f.pass(notSettled(f.page, arrives));
    await idle(f.page);
    assert.equal(await failed(f.page).count(), arrives ? 0 : 1);
    assert.equal(stored(), arrives ? '7.35' : before);
    f.up();
    await price.fill('8.00');
    await save(f.page);
    await f.page.getByText('Method saved.', { exact: true }).waitFor();
    assert.equal(stored(), '8.00');
  });

  test(`after a save ${lost}, Save stays active for the old text and Discard restores it`, {
    timeout: 45_000,
  }, async (t) => {
    const f = await methods(t, `/admin/methods/${methodId}`);
    f.lose(arrives);
    await name(f.page).fill('Printing A');
    await save(f.page);
    await f.pass(notSettled(f.page, arrives));
    await idle(f.page);
    await name(f.page).fill('Printing');
    assert.equal(await saveButton(f.page).isDisabled(), false);
    f.up();
    await discard(f.page);
    await notSettled(f.page, arrives).waitFor({ state: 'detached' });
    await idle(f.page);
    assert.deepEqual(f.names(), ['Printing']);
    assert.equal(await saveButton(f.page).isDisabled(), true);
    await f.page.reload();
    await name(f.page).waitFor();
    assert.equal(await name(f.page).inputValue(), 'Printing');
    assert.deepEqual(f.names(), ['Printing']);
  });

  test(`after a create ${lost}, a new name or a Discard without an answer makes one method`, {
    timeout: 45_000,
  }, async (t) => {
    const f = await methods(t, '/admin/methods/new', true);
    f.lose(arrives);
    await name(f.page).fill('Embroidery');
    await f.page.getByRole('textbox', { name: 'Price per placement per item', exact: true }).fill('4.50');
    await save(f.page);
    await f.pass(notSettled(f.page, arrives));
    await idle(f.page);
    // The Discard finishes the create, and the answer to its delete is lost: the edits stay.
    f.up();
    f.lose(true, 1);
    await discard(f.page);
    await f.page.waitForFunction(() => !!document.querySelector('.method-workflow[aria-busy="true"]'));
    await f.pass(f.page.locator('.method-workflow[aria-busy="false"]'));
    assert.equal(await name(f.page).inputValue(), 'Embroidery');
    f.up();
    await name(f.page).fill('Flock');
    await save(f.page);
    await f.page.getByText('Method created.', { exact: true }).waitFor();
    assert.deepEqual(f.names(), ['Flock']);
    assert.equal(new URL(f.page.url()).pathname, `/admin/methods/${f.records()[0]?.configuration.id}`);
    await click(f.page, 's-link[slot="breadcrumb-actions"]');
    await f.page.getByText('Flock', { exact: true }).waitFor();
    assert.equal(await f.page.getByText('Embroidery', { exact: true }).count(), 0);
  });

  test(`a confirmed delete ${lost} stands: saving another method works, the deleted one can't come back`, {
    timeout: 45_000,
  }, async (t) => {
    const other = await methods(t, `/admin/methods/${methodId}`);
    await loseDelete(other, arrives);
    other.up();
    // Leaving asks first, as with unsaved changes.
    await click(other.page, 's-link[slot="breadcrumb-actions"]');
    const leave = other.page.locator('s-modal[data-method-dialog]').filter({ hasText: 'Discard unsaved changes?' });
    await leave.getByRole('button', { name: 'Discard', exact: true }).click();
    await click(other.page, 's-page s-button[slot="primary-action"]');
    await name(other.page).fill('Flock');
    await other.page.getByRole('textbox', { name: 'Price per placement per item', exact: true }).fill('4.50');
    await save(other.page);
    await other.page.getByText('Method created.', { exact: true }).waitFor();
    assert.deepEqual(other.names(), ['Flock']);
    await click(other.page, 's-link[slot="breadcrumb-actions"]');
    await other.page.getByText('Flock', { exact: true }).waitFor();
    assert.equal(await other.page.getByText('Printing', { exact: true }).count(), 0);

    const same = await methods(t, `/admin/methods/${methodId}`);
    await loseDelete(same, arrives);
    same.up();
    await name(same.page).fill('Printing B');
    for (let press = 0; press < 2; press++) {
      await save(same.page);
      await idle(same.page);
      await failed(same.page).waitFor();
      assert.deepEqual(same.names(), []);
      assert.equal(await name(same.page).inputValue(), 'Printing B');
    }
    await discard(same.page);
    await name(same.page).waitFor({ state: 'detached' });
    assert.equal(new URL(same.page.url()).pathname, '/admin/methods');
    assert.ok(same.writes.every((write) => write.method === 'DELETE'));
  });

  test(`a save ${lost} lets the page load while it still can't be finished`, { timeout: 45_000 }, async (t) => {
    const f = await methods(t, `/admin/methods/${methodId}`);
    f.lose(arrives);
    await name(f.page).fill('Printing A');
    await save(f.page);
    await f.pass(notSettled(f.page, arrives));
    await idle(f.page);
    const sent = f.writes.length;
    await f.page.reload();
    await f.pass(name(f.page));
    assert.equal(f.writes.length, sent + 2);
    assert.equal(await name(f.page).inputValue(), arrives ? 'Printing A' : 'Printing');
    f.up();
    await name(f.page).fill('Printing C');
    await save(f.page);
    await f.page.getByText('Method saved.', { exact: true }).waitFor();
    assert.deepEqual(f.names(), ['Printing C']);
  });
}

test('an unfinished save older than 30 minutes does not keep the page from loading', { timeout: 45_000 }, async (t) => {
  const f = await methods(t, `/admin/methods/${methodId}`);
  f.lose(false);
  await name(f.page).fill('Printing A');
  await save(f.page);
  await f.pass(failed(f.page));
  await idle(f.page);
  const sent = f.writes.length;
  await f.page.clock.fastForward(31 * 60 * 1000);
  await f.page.reload();
  await f.pass(name(f.page));
  assert.equal(f.writes.length, sent);
  assert.equal(await name(f.page).inputValue(), 'Printing');
});

test('a copy whose answer was lost says so in its dialog, and trying again makes one copy', {
  timeout: 45_000,
}, async (t) => {
  const f = await methods(t, `/admin/methods/${methodId}`);
  f.lose(true);
  await click(f.page, 's-button[icon="duplicate"]');
  const dialog = f.page.locator('s-modal').filter({ hasText: 'Duplicate method' });
  const duplicate = dialog.getByRole('button', { name: 'Duplicate', exact: true });
  await duplicate.click();
  await f.pass(dialog.getByText('Unable to confirm that your changes were saved. Try again.', { exact: true }));
  assert.equal(await dialog.getByText('Your browser could not save this copy.', { exact: false }).count(), 0);
  await idle(f.page);
  f.up();
  await duplicate.click();
  await f.page.getByText('Method duplicated.', { exact: true }).waitFor();
  assert.equal(f.names().length, 2);
});
