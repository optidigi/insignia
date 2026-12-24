import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { Page } from 'playwright';
import type { PublicationState } from '../../src/shared/admin-view.ts';
import { required } from './support/fixtures.mts';
import { draft, editName, fixture, hostSave, selectedConfigView, storedIntent } from './support/selected-browser.mts';

const progress = 'Taking customization off. This can take a minute or two; this page updates when it finishes.';
const done = 'Customization is off. Customers can buy this product normally.';
const failed = 'We couldn’t confirm that customization was taken off. Try again.';
const stopped = /^Taking customization off stopped before it finished\./;
const item = (page: Page) =>
  page.locator('#placement-page-actions s-button').filter({ hasText: /^Take off customization$/ });
const dialog = (page: Page) => page.locator('s-modal').filter({ hasText: 'Take off customization?' });
const banner = (page: Page, tone: string) => page.locator(`s-banner[tone="${tone}"]`);
type Answer = { status: number; json: object } | 'lost';

/** A published product. The server answers each take-off and its continuation when the test says so. */
async function publishedProduct(
  t: TestContext,
  initial: {
    state?: PublicationState;
    takingOff?: boolean;
    stillCustomizable?: boolean;
    quiet?: boolean;
    giftCard?: boolean;
  } = {},
  scenario: { readOnly?: boolean } = {},
  setup: typeof draft = draft,
) {
  const server = {
    state: initial.state ?? ('ACTIVE' as PublicationState),
    takingOff: initial.takingOff ?? false,
    quiet: initial.quiet ?? false,
    live: true,
    key: 'original:publish',
    version: 1,
    draft: structuredClone(setup),
    sent: [] as { key: string | undefined; body: Record<string, unknown> }[],
    answer: Promise.withResolvers<Answer>(),
    finish() {
      Object.assign(server, { state: 'DRAFT', takingOff: false, live: false });
    },
  };
  const f = await fixture(t, scenario);
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    const request = route.request();
    if (request.method() === 'GET') {
      const read = selectedConfigView(
        server.draft,
        String(server.version),
        true,
        'ACTIVE',
        server.live ? required(draft.selectedSetup) : null,
      );
      Object.assign(required(read.config).publication, {
        state: server.state,
        activeRevisionId: server.live ? 'revision-selected-111' : null,
        requestKey: server.key,
        sourceDraftVersion: '1',
        quiet: server.quiet,
        ...(server.takingOff ? { takingOff: true } : {}),
        ...(initial.stillCustomizable ? { stillCustomizable: true } : {}),
      });
      if (initial.giftCard) read.product = { ...read.product, isGiftCard: true };
      return route.fulfill({ json: read });
    }
    const body = JSON.parse(request.postData() ?? '{}');
    if (body.action === 'save') {
      server.draft = body.draft;
      server.version++;
      return route.fulfill({ json: { kind: 'saved', draftVersion: String(server.version) } });
    }
    server.sent.push({ key: request.headers()['idempotency-key'], body });
    server.key = required(request.headers()['idempotency-key']);
    const answer = await server.answer.promise;
    return answer === 'lost' ? route.abort('connectionreset') : route.fulfill(answer);
  });
  // Without a selected setup there is no editor to wait for.
  if (setup.selectedSetup) await f.open();
  else await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
  return { server, page: f.page };
}
async function confirm(page: Page) {
  await item(page).evaluate((button: HTMLElement) => button.click());
  await dialog(page)
    .locator('s-button[slot="primary-action"]')
    .evaluate((button: HTMLElement) => button.click());
}

test('the merchant takes customization off: the dialog says what happens, edits stay, and the page says it is done', {
  timeout: 90_000,
}, async (t) => {
  const { server, page } = await publishedProduct(t);
  await editName(page, 'Unsaved name');
  await item(page).evaluate((button: HTMLElement) => button.click());
  assert.equal(
    (await dialog(page).locator('s-paragraph').allInnerTexts()).join('\n'),
    'Customers can then buy this product without customization. Customized items in carts can’t be ordered anymore. Your setup is kept.',
  );
  // Closing it does nothing.
  await dialog(page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog(page).waitFor({ state: 'detached' });
  assert.equal(server.sent.length, 0);

  await confirm(page);
  await banner(page, 'info').getByText(progress, { exact: true }).waitFor();
  assert.equal(await item(page).evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled), true);
  assert.equal(server.sent.length, 1);
  assert.deepEqual(server.sent[0]?.body, { action: 'take-off', configId: 'cfg-selected-111', draftVersion: '1' });
  assert.match(required(server.sent[0]?.key), /^[0-9a-f-]{36}:publish$/);

  server.finish();
  server.answer.resolve({ status: 202, json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'revision-off' } });
  await banner(page, 'success').getByText(done, { exact: true }).waitFor();
  assert.equal(await page.locator('s-banner:visible').count(), 1);
  assert.equal(await item(page).count(), 0, 'Nothing is left to take off');
  assert.equal(await storedIntent(page), null);
  // The merchant's unsaved edit was not part of it and is still theirs to save.
  const name = page.getByRole('textbox', { name: /^Placement name/ });
  assert.equal(await name.inputValue(), 'Unsaved name');
  await hostSave(page);
  await page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'hide');
  assert.equal(await page.getByText(done, { exact: true }).count(), 0);
  assert.equal(server.sent.length, 1);
});

test('in a narrow window, buttons that don’t fit beside each other go below each other, and the window can be closed', {
  timeout: 90_000,
}, async (t) => {
  const { page } = await publishedProduct(t);
  await page.setViewportSize({ width: 320, height: 640 });
  const base = new URL(page.url()).origin;
  await page.goto(`${base}/admin/products/111/config?locale=fr`);
  const open = page.locator('#placement-page-actions s-button').filter({ hasText: 'Désactiver la personnalisation' });
  await open.evaluate((button: HTMLElement) => button.click());
  const window = page.locator('s-modal').filter({ hasText: 'Désactiver la personnalisation' });
  const boxes = [];
  for (const name of ['Annuler', 'Désactiver la personnalisation'])
    boxes.push(required(await window.getByRole('button', { name, exact: true }).boundingBox()));
  const [cancel, takeOff] = boxes.map(required);
  assert.ok(required(takeOff).y >= required(cancel).y + required(cancel).height, 'below each other');
  const close = window.getByRole('button').first();
  boxes.push(required(await close.boundingBox()));
  for (const box of boxes) assert.ok(box.x >= 16 && box.x + box.width <= 304, 'inside the window');
  await close.click();
  await window.waitFor({ state: 'detached' });
});

test('a published gift card can’t be changed or published, only taken off', { timeout: 60_000 }, async (t) => {
  const { server, page } = await publishedProduct(t, { giftCard: true });
  const notice = page.locator('[data-gift-card]');
  await notice.getByText('Shopify doesn’t support customizing gift cards', { exact: false }).waitFor();
  assert.equal(await page.locator('.placement-workflow-content').getAttribute('inert'), '');
  assert.equal(await page.locator('s-button').filter({ hasText: 'Preview in store' }).count(), 0);
  await notice
    .locator('s-button')
    .filter({ hasText: /^Take off customization$/ })
    .evaluate((button: HTMLElement) => button.click());
  await dialog(page)
    .locator('s-button[slot="primary-action"]')
    .evaluate((button: HTMLElement) => button.click());
  await banner(page, 'info').getByText(progress, { exact: true }).waitFor();
  assert.equal(server.sent[0]?.body.action, 'take-off');
  server.finish();
  server.answer.resolve({ status: 202, json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'revision-off' } });
  await banner(page, 'success').getByText(done, { exact: true }).waitFor();
  assert.equal(await notice.locator('s-button').count(), 0);
});

test('a take-off whose answer was lost shows what became of it', { timeout: 60_000 }, async (t) => {
  const { server, page } = await publishedProduct(t);
  // It never reached the server.
  server.answer.resolve('lost');
  await confirm(page);
  await banner(page, 'critical').getByText(failed, { exact: true }).waitFor();
  // The next one did, and finished.
  server.answer = Promise.withResolvers();
  await confirm(page);
  await banner(page, 'info').getByText(progress, { exact: true }).waitFor();
  server.finish();
  server.answer.resolve('lost');
  await banner(page, 'success').getByText(done, { exact: true }).waitFor();
  assert.notEqual(server.sent[1]?.key, server.sent[0]?.key);
});

test('a refused take-off says why', { timeout: 60_000 }, async (t) => {
  const { server, page } = await publishedProduct(t);
  server.answer.resolve({
    status: 422,
    json: { kind: 'invalid', code: 'STORE_SETUP_INTERRUPTED', noEffect: true, message: 'Setup interrupted' },
  });
  await confirm(page);
  await page.locator('[data-refusal-notice]').waitFor();
  assert.equal(await page.getByText(failed, { exact: true }).count(), 0);
  assert.equal(await page.getByText(progress, { exact: true }).count(), 0);
  assert.equal(await item(page).count(), 1);
});

test('another tab finishes a stopped take-off with the same request, and never calls it published', {
  timeout: 60_000,
}, async (t) => {
  const { server, page } = await publishedProduct(t, {
    state: 'HELD_ACTIVATION_PENDING',
    takingOff: true,
    quiet: true,
  });
  await banner(page, 'warning').getByText(stopped).waitFor();
  await page.getByRole('button', { name: 'Finish taking off customization', exact: true }).click();
  await banner(page, 'info').getByText(progress, { exact: true }).waitFor();
  assert.deepEqual(server.sent, [
    { key: 'original:publish', body: { action: 'publish', configId: 'cfg-selected-111', draftVersion: '1' } },
  ]);
  server.finish();
  server.answer.resolve({ status: 202, json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'revision-off' } });
  await banner(page, 'success').getByText(done, { exact: true }).waitFor();
  assert.equal(await page.getByText('Published', { exact: true }).count(), 0);
});

test('an undone take-off says so, and read-only staff cannot take customization off', {
  timeout: 60_000,
}, async (t) => {
  const undone = await publishedProduct(t, { state: 'ABANDONED_RESTORED', takingOff: true });
  await undone.page
    .getByText('Taking customization off didn’t finish, so your product is back as it was. You can try again.', {
      exact: true,
    })
    .waitFor();
  assert.equal(
    await item(undone.page).evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled),
    false,
    'It can be tried again',
  );
  const live = await publishedProduct(t, {
    state: 'ABANDONED_RESTORED',
    takingOff: true,
    stillCustomizable: true,
  });
  await live.page.getByText(/back as it was and customers can still customize it\./).waitFor();
  const viewer = await publishedProduct(t, {}, { readOnly: true });
  assert.equal(await item(viewer.page).count(), 0);
});

test('customization comes off without reviewing a changed shop currency first', { timeout: 60_000 }, async (t) => {
  const { server, page } = await publishedProduct(t, {}, {}, { ...draft, shopCurrency: 'EUR' });
  await banner(page, 'warning').waitFor();
  await confirm(page);
  await banner(page, 'info').getByText(progress, { exact: true }).waitFor();
  server.finish();
  server.answer.resolve({ status: 202, json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'revision-off' } });
  await banner(page, 'success').getByText(done, { exact: true }).waitFor();
});

test('a setup with old pricing the editor cannot show can still be taken off', { timeout: 60_000 }, async (t) => {
  const { selectedSetup: _none, ...old } = structuredClone(draft);
  required(old.pricingRules[0]).role = 'setup';
  const { server, page } = await publishedProduct(t, {}, {}, old);
  await page.getByText(/^This configuration uses prices that this editor cannot represent safely\./).waitFor();
  const button = page.locator('s-page > s-button').filter({ hasText: /^Take off customization$/ });
  await button.evaluate((element: HTMLElement) => element.click());
  await dialog(page)
    .locator('s-button[slot="primary-action"]')
    .evaluate((element: HTMLElement) => element.click());
  await banner(page, 'info').getByText(progress, { exact: true }).waitFor();
  assert.deepEqual(server.sent[0]?.body, { action: 'take-off', configId: 'cfg-selected-111', draftVersion: '1' });
  server.finish();
  server.answer.resolve({ status: 202, json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'revision-off' } });
  await banner(page, 'success').getByText(done, { exact: true }).waitFor();
  assert.equal(await button.count(), 0);
});
