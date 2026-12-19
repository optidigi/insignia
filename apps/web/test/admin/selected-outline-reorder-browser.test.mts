import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import type { Page } from 'playwright';
import { required } from './support/fixtures.mts';
import { draft, fixture, hostSave, imageUrl } from './support/selected-browser.mts';

// Scope: real built merchant UI/Polaris in an isolated browser with synthetic provider HTTP.
// These are not native Shopify observations.

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Order = Record<string, string[]>;

/** Front holds three placements (Right chest is open); Back holds one. */
function outlineDraft() {
  const value = structuredClone(draft);
  const setup = required(value.selectedSetup);
  const front = required(setup.product.views[0]);
  const chest = required(front.placements[0]);
  const { calibration } = front;
  // Saving derives the rules and geometry from this setup; only the order matters here.
  front.placements = [
    chest,
    { ...structuredClone(chest), id: 'left', name: 'Left chest', methodIds: [] },
    { ...structuredClone(chest), id: 'belly', name: 'Belly', methodIds: [] },
  ];
  setup.product.views.push({
    id: 'back',
    name: 'Back',
    imageUrl,
    imageWidth: 1000,
    imageHeight: 1000,
    calibration,
    placements: [{ ...structuredClone(chest), id: 'spine', name: 'Upper back', methodIds: [] }],
  });
  return MerchantDraftSchema.parse(value);
}

async function openOutline(t: Parameters<typeof fixture>[0]) {
  const f = await fixture(t, { initialDraft: outlineDraft() });
  await f.open();
  // Every row must be on screen to be a drop target.
  await f.page.getByRole('button', { name: 'Expand Back', exact: true }).click();
  assert.deepEqual(await shownOrder(f.page), { front: ['chest', 'left', 'belly'], back: ['spine'] });
  return f;
}

const handle = (page: Page, name: string) => page.getByRole('button', { name: `Reorder ${name}`, exact: true });
const focusedName = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute('aria-label'));

function shownOrder(page: Page): Promise<Order> {
  return page
    .locator('.placement-view-group')
    .evaluateAll((groups) =>
      Object.fromEntries(
        groups.map((group) => [
          group.querySelector('[data-outline-sort-kind="view"]')?.getAttribute('data-outline-sort-id'),
          Array.from(group.querySelectorAll('[data-outline-sort-kind="placement"]'), (row) =>
            row.getAttribute('data-outline-sort-id'),
          ),
        ]),
      ),
    );
}
/** Objects compare without key order, so the view order is asserted on its own. */
async function assertShown(page: Page, expected: Order) {
  const shown = await shownOrder(page);
  assert.deepEqual(shown, expected);
  assert.deepEqual(Object.keys(shown), Object.keys(expected));
}
async function assertRightChestOpen(page: Page) {
  assert.equal(await page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Right chest');
  assert.deepEqual(
    await page
      .locator('[data-outline-select-placement-id][aria-pressed="true"]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-outline-select-placement-id'))),
    ['chest'],
  );
}

/** Saves once and checks the order in the request, then again in the editor after a reload. */
async function assertSavedAndReloaded(f: Fixture, expected: Order) {
  const saved = f.page.waitForResponse((response) => response.request().method() === 'PUT');
  await hostSave(f.page);
  assert.equal((await saved).status(), 200);
  const writes = f.mutations.filter((entry) => entry.method === 'PUT');
  assert.equal(writes.length, 1);
  const sent = MerchantDraftSchema.parse(JSON.parse(required(writes[0]).body).draft);
  assert.deepEqual(
    required(sent.selectedSetup).product.views.map((view) => [view.id, view.placements.map((item) => item.id)]),
    Object.entries(expected),
  );
  await f.open();
  await assertShown(f.page, expected);
  await assertRightChestOpen(f.page);
}

/** Presses the source handle, moves to the upper or lower part of the target row and stays there. */
async function dragOver(page: Page, source: string, target: string, edge: 'before' | 'after') {
  const from = required(await handle(page, source).boundingBox());
  const to = required(await page.locator(`[data-outline-sort-id="${target}"]`).boundingBox());
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height * (edge === 'before' ? 0.2 : 0.8), { steps: 8 });
}

test('arrow keys on a reorder handle move placements and views, and the saved order survives a reload', {
  timeout: 30000,
}, async (t) => {
  const f = await openOutline(t);
  const { page } = f;

  await handle(page, 'Right chest').focus();
  await page.keyboard.press('ArrowDown');
  await assertShown(page, { front: ['left', 'chest', 'belly'], back: ['spine'] });
  await page.getByRole('status').filter({ hasText: 'Placement moved down' }).waitFor({ state: 'attached' });
  assert.equal(await focusedName(page), 'Reorder Right chest');
  await page.keyboard.press('ArrowDown');
  await assertShown(page, { front: ['left', 'belly', 'chest'], back: ['spine'] });
  await page.keyboard.press('ArrowDown');
  await page.getByRole('status').filter({ hasText: 'already last' }).waitFor({ state: 'attached' });
  await assertShown(page, { front: ['left', 'belly', 'chest'], back: ['spine'] });
  assert.equal(await focusedName(page), 'Reorder Right chest');

  await handle(page, 'Back').focus();
  await page.keyboard.press('ArrowUp');
  const expected = { back: ['spine'], front: ['left', 'belly', 'chest'] };
  await assertShown(page, expected);
  assert.equal(await focusedName(page), 'Reorder Back');
  await assertRightChestOpen(page);
  await assertSavedAndReloaded(f, expected);
});

test('dragging a reorder handle moves placements and views, and the saved order survives a reload', {
  timeout: 30000,
}, async (t) => {
  const f = await openOutline(t);
  const { page } = f;

  await dragOver(page, 'Right chest', 'belly', 'after');
  assert.equal(await page.locator('.placement-sort-ghost').count(), 1);
  assert.match((await page.locator('[data-outline-sort-id="chest"]').getAttribute('class')) ?? '', /is-dragging/);
  assert.match((await page.locator('[data-outline-sort-id="belly"]').getAttribute('class')) ?? '', /is-drop-after/);
  await page.mouse.up();
  await assertShown(page, { front: ['left', 'belly', 'chest'], back: ['spine'] });
  assert.equal(await page.locator('.placement-sort-ghost, .is-dragging, .is-drop-before, .is-drop-after').count(), 0);
  assert.equal(await focusedName(page), 'Reorder Right chest');
  await assertRightChestOpen(page);

  await dragOver(page, 'Back', 'front', 'before');
  await page.mouse.up();
  const expected = { back: ['spine'], front: ['left', 'belly', 'chest'] };
  await assertShown(page, expected);
  await assertSavedAndReloaded(f, expected);
});

test('Escape, leaving the window, a drop in another view and collapsing the view leave the order unchanged', {
  timeout: 30000,
}, async (t) => {
  const f = await openOutline(t);
  const { page } = f;
  const unchanged = { front: ['chest', 'left', 'belly'], back: ['spine'] };
  const dragMarks = page.locator('.placement-sort-ghost, .is-dragging, .is-drop-before, .is-drop-after');

  await dragOver(page, 'Right chest', 'belly', 'after');
  assert.equal(await dragMarks.count(), 3);
  await page.keyboard.press('Escape');
  assert.equal(await dragMarks.count(), 0);
  await page.mouse.up();
  await assertShown(page, unchanged);

  await dragOver(page, 'Right chest', 'belly', 'after');
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  assert.equal(await dragMarks.count(), 0, 'Leaving the window ends the drag');
  await page.mouse.up();
  await assertShown(page, unchanged);

  await dragOver(page, 'Right chest', 'spine', 'after');
  assert.equal(await page.locator('.is-drop-before, .is-drop-after').count(), 0, 'Another view is no drop target');
  await page.mouse.up();
  await assertShown(page, unchanged);

  await dragOver(page, 'Right chest', 'belly', 'after');
  await page
    .getByRole('button', { name: 'Collapse Front', exact: true })
    .evaluate((button: HTMLButtonElement) => button.click());
  assert.equal(await dragMarks.count(), 0, 'Collapsing the view ends the drag');
  await page.mouse.up();
  await assertShown(page, unchanged);
  await assertRightChestOpen(page);
  assert.equal(f.mutations.length, 0);
});
