import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { MerchantDraftSchema, type SelectedProductSetup } from '@insignia/contracts';
import type { Page } from 'playwright';
import type { PublicationState } from '../../src/shared/admin-view.ts';
import { required } from './support/fixtures.mts';
import { draft, editName, fixture, hostSave, selectedConfigView, storedIntent } from './support/selected-browser.mts';

const progress = 'Publishing. This can take a minute or two; this page updates when it finishes.';
const stopped =
  'Publishing stopped before it finished. Until it finishes, customers may not be able to buy this product.';
const placementName = (page: Page) => page.getByRole('textbox', { name: /^Placement name/ });
const focused = (page: Page, text: string) =>
  page.waitForFunction((value) => document.activeElement?.textContent?.includes(value) ?? false, text);
const planText = /^Your Insignia plan doesn’t include/;
const refusedPlan = {
  status: 422,
  json: { kind: 'invalid', code: 'PLAN_FEATURE_REQUIRED', message: 'Plan unavailable' },
};
const storeText = /Publishing isn’t available for this store right now/;
const refusedStore = {
  status: 422,
  json: { kind: 'invalid', code: 'PUBLICATION_UNAVAILABLE', message: 'Store not verified' },
};
async function publishSetup(page: Page) {
  await editName(page, 'Published name');
  await page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: /^Publish$/ })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  await page
    .locator('s-modal')
    .filter({ hasText: 'Publish setup' })
    .getByRole('button', { name: 'Publish', exact: true })
    .click();
}
const continueButton = (page: Page) => page.getByRole('button', { name: 'Continue publication', exact: true });

/** #1161: one server for several tabs of the same product. Its first publish is cut off halfway,
 * as when web restarts; the next one is held until the test releases its answer. */
function sharedServer(t: TestContext, initial: { state?: PublicationState; quiet?: boolean } = {}) {
  const server = {
    draft: structuredClone(draft),
    version: 1,
    state: initial.state ?? ('DRAFT' as PublicationState),
    quiet: initial.quiet ?? false,
    /** A request refused before its first step records nothing. */
    staysQuiet: false,
    refuseSave: false,
    /** The first publish is refused after it was recorded, instead of cut off. */
    refuseFirst: false,
    request: initial.state ? { key: 'original:publish', draftVersion: '1' } : null,
    published: null as SelectedProductSetup | null,
    sent: [] as { key: string | undefined; body: unknown }[],
    answer: Promise.withResolvers<{ status: number; json: object }>(),
  };
  const view = () => {
    const read = selectedConfigView(server.draft, String(server.version), true, 'DRAFT', server.published);
    const { publication } = required(read.config);
    if (server.request)
      Object.assign(publication, {
        state: server.state,
        revisionId: 'revision-selected-111',
        activeRevisionId: server.state === 'ACTIVE' ? 'revision-selected-111' : null,
        sourceDraftVersion: server.request.draftVersion,
        requestKey: server.request.key,
        quiet: server.quiet,
      });
    return read;
  };
  async function tab(scenario: { readOnly?: boolean } = {}) {
    const f = await fixture(t, scenario);
    await f.page.route('**/api/admin/products/111/config', async (route) => {
      const request = route.request();
      if (request.method() === 'GET') return route.fulfill({ json: view() });
      const body = JSON.parse(request.postData() ?? '{}');
      if (body.action === 'save') {
        assert.equal(body.draftVersion, String(server.version));
        if (server.refuseSave)
          return route.fulfill({
            status: 422,
            json: { kind: 'invalid', code: 'SETUP_SIZE_INVALID', message: 'Invalid size' },
          });
        server.draft = MerchantDraftSchema.parse(body.draft);
        server.version++;
        return route.fulfill({ json: { kind: 'saved', draftVersion: String(server.version) } });
      }
      if (body.action === 'prepare') return route.fulfill({ json: {} });
      if (body.action === 'reconcile')
        return route.fulfill({ json: { kind: 'resolved', publicationRecorded: !!server.request } });
      assert.equal(body.action, 'publish');
      server.sent.push({ key: request.headers()['idempotency-key'], body });
      if (!server.request) {
        server.request = {
          key: required(request.headers()['idempotency-key']),
          draftVersion: String(body.draftVersion),
        };
        server.state = 'REMOTE_PENDING';
        if (server.refuseFirst) return route.fulfill(refusedStore);
        return route.abort('connectionreset');
      }
      if (!server.staysQuiet) server.quiet = false;
      return route.fulfill(await server.answer.promise);
    });
    await f.open();
    return f;
  }
  return { server, tab };
}

test('#1161: another tab continues a stopped publish; its unsaved edits stay and are not published', {
  timeout: 90_000,
}, async (t) => {
  const { server, tab } = sharedServer(t);
  const first = await tab();
  await publishSetup(first.page);
  await first.page.getByText(progress, { exact: true }).first().waitFor();
  assert.equal(await continueButton(first.page).count(), 0, 'the tab that sent it has its own Retry');
  // Leave the editor, so this tab stops sending. The fixture still needs a page to photograph.
  await first.page.goto(new URL('/closed', first.page.url()).href);

  // While a request may still be running it, the second tab shows progress and offers nothing.
  const { page } = await tab();
  await page.getByText(progress, { exact: true }).waitFor();
  assert.equal(await continueButton(page).count(), 0);
  await editName(page, 'Unsaved name');
  server.quiet = true;
  const banner = page.locator('s-banner').filter({ hasText: stopped });
  await banner.waitFor();
  assert.equal(await banner.getAttribute('tone'), 'warning');

  await continueButton(page).press('Enter');
  await page.getByText(progress, { exact: true }).waitFor();
  await focused(page, progress);
  assert.equal(await banner.count(), 0);
  assert.equal(server.sent.length, 2);
  assert.deepEqual(server.sent[1], server.sent[0], 'the same request: key, configuration and draft version');
  server.state = 'ACTIVE';
  server.published = required(server.draft.selectedSetup);
  server.answer.resolve({
    status: 202,
    json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'revision-selected-111' },
  });
  await page.getByText(progress, { exact: true }).waitFor({ state: 'detached' });
  await page.locator('s-banner[tone="success"]').getByText('Published', { exact: true }).waitFor();
  assert.equal(await page.locator('s-banner:visible').count(), 1);
  await focused(page, 'Published');
  assert.equal(await placementName(page).inputValue(), 'Unsaved name');
  assert.equal(await storedIntent(page), null);
  // The edits are still this tab's to save, and saving publishes nothing.
  await hostSave(page);
  await page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'hide');
  // The outcome goes away with the next write; the editor's own "draft saved" message may still show.
  assert.equal(await page.locator('s-banner[tone="success"]').getByText('Published', { exact: true }).count(), 0);
  assert.equal(server.draft.selectedSetup?.product.views[0]?.placements[0]?.name, 'Unsaved name');
  assert.equal(server.published.product.views[0]?.placements[0]?.name, 'Published name');
  assert.equal(server.sent.length, 2);
});

for (const refuseFirst of [true, false])
  test(`the tab that published says that it stopped, as any other tab: ${refuseFirst ? 'refused' : 'cut off'}`, {
    timeout: 90_000,
  }, async (t) => {
    const { server, tab } = sharedServer(t);
    server.refuseFirst = refuseFirst;
    const { page } = await tab();
    await publishSetup(page);
    const modal = page.locator('s-modal').filter({ hasText: 'Publish setup' });
    await (refuseFirst
      ? page.getByText(/could not be confirmed/).first()
      : modal.getByText(progress, { exact: true })
    ).waitFor();
    assert.equal(await continueButton(page).count(), 0);
    server.quiet = true;
    const banner = page.locator('s-banner').filter({ hasText: stopped });
    await banner.waitFor();
    await modal.waitFor({ state: 'hidden' });
    assert.equal(await page.getByText(/could not be confirmed/).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
    assert.equal(await storedIntent(page), null);
    await page.reload();
    await banner.waitFor();
    assert.equal(await page.locator('s-banner:visible').count(), 1);

    server.staysQuiet = true;
    server.answer.resolve(refusedStore);
    await continueButton(page).click();
    await page.getByText(storeText).waitFor();
    await banner.waitFor();
    server.answer = Promise.withResolvers();
    await continueButton(page).click();
    server.state = 'ACTIVE';
    server.answer.resolve({
      status: 202,
      json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'revision-selected-111' },
    });
    await page.locator('s-banner[tone="success"]').getByText('Published', { exact: true }).waitFor();
    assert.equal(await page.getByText(storeText).count(), 0);
    assert.deepEqual(new Set(server.sent.map(({ key }) => key)).size, 1, 'always the same request');
  });

test('#1161: read-only staff see that a publish stopped, without the action', { timeout: 60_000 }, async (t) => {
  const { server, tab } = sharedServer(t, { state: 'REMOTE_PENDING', quiet: true });
  const { page } = await tab({ readOnly: true });
  await page.locator('s-banner').filter({ hasText: stopped }).waitFor();
  assert.equal(await continueButton(page).count(), 0);
  assert.equal(server.sent.length, 0);
});

for (const [state, text] of [
  ['FAILED', /Publishing didn’t finish\. Publish again/],
  ['CONFLICT', /something else changed this product’s Insignia fields in Shopify/],
] as const)
  test(`#1161: ${state} keeps its own text and offers no way to continue`, { timeout: 60_000 }, async (t) => {
    const { page } = await sharedServer(t, { state, quiet: true }).tab();
    await page.locator('s-banner').filter({ hasText: text }).waitFor();
    assert.equal(await page.getByText(stopped).count(), 0);
    assert.equal(await continueButton(page).count(), 0);
  });

test('#1161: after a reinstall the refusal says so once, and continuing is no longer offered', {
  timeout: 60_000,
}, async (t) => {
  const { server, tab } = sharedServer(t, { state: 'REMOTE_PENDING', quiet: true });
  const { page } = await tab();
  server.answer.resolve({
    status: 422,
    json: { kind: 'invalid', code: 'INSTALLATION_CHANGED', message: 'Publication belongs to a prior installation' },
  });
  await continueButton(page).click();
  server.quiet = true;
  await page.getByText(/^Insignia was reinstalled after this publish started/).waitFor();
  // Longer than one poll: the state read still says stopped, the refusal stands.
  await page.waitForTimeout(6_000);
  assert.equal(await continueButton(page).count(), 0);
  assert.equal(server.sent.length, 1);
});

test('#1161: an answer that did not come leaves the publish to continue again', { timeout: 60_000 }, async (t) => {
  const { server, tab } = sharedServer(t, { state: 'REMOTE_PENDING', quiet: true });
  const { page } = await tab();
  server.answer.resolve({ status: 503, json: { error: 'Admin service unavailable' } });
  await continueButton(page).click();
  server.quiet = true;
  await page.locator('s-banner').filter({ hasText: stopped }).waitFor();
  await continueButton(page).waitFor();
  assert.equal(server.sent.length, 1);
});

test('#1161: a refusal that can pass keeps Continue next to its reason, and a double click sends one request', {
  timeout: 60_000,
}, async (t) => {
  const { server, tab } = sharedServer(t, { state: 'REMOTE_PENDING', quiet: true });
  server.staysQuiet = true;
  const { page } = await tab();
  await page.setViewportSize({ width: 1280, height: 800 });
  // As tall as the spacer App Bridge ends the page with.
  await page.evaluate(() => {
    document.body.style.paddingBottom = '66px';
  });
  await continueButton(page).evaluate((button: HTMLElement) => {
    button.click();
    button.click();
  });
  await page.getByText(progress, { exact: true }).waitFor();
  server.answer.resolve(refusedPlan);
  await page.getByText(planText).waitFor();
  await page.waitForFunction(() => document.activeElement?.matches('[data-refusal-notice]'));
  assert.equal(await page.evaluate(() => scrollY), 0, 'Both banners stay in view');
  assert.equal(server.sent.length, 1);
  await page.locator('s-banner').filter({ hasText: stopped }).waitFor();
  // Longer than one poll: both stay.
  await page.waitForTimeout(6_000);
  assert.equal(await page.getByText(planText).count(), 1);

  server.answer = Promise.withResolvers();
  await continueButton(page).click();
  await page.getByText(planText).waitFor({ state: 'detached' });
  server.state = 'ACTIVE';
  server.answer.resolve({
    status: 202,
    json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'revision-selected-111' },
  });
  await page.locator('s-banner[tone="success"]').getByText('Published', { exact: true }).waitFor();
  assert.equal(server.sent.length, 2);
  assert.deepEqual(server.sent[1], server.sent[0]);
});

test('#1161: the refusal goes away once another tab finished the publish', { timeout: 60_000 }, async (t) => {
  const { server, tab } = sharedServer(t, { state: 'REMOTE_PENDING', quiet: true });
  server.staysQuiet = true;
  const { page } = await tab();
  server.answer.resolve(refusedPlan);
  await continueButton(page).click();
  await page.getByText(planText).waitFor();
  server.state = 'ACTIVE';
  await page.getByText(planText).waitFor({ state: 'detached' });
  assert.equal(await continueButton(page).count(), 0);
  await focused(page, 'Published');
  assert.equal(server.sent.length, 1);
});

test('#1161: while Continue waits for a server that is stopping, the tab keeps showing progress', {
  timeout: 60_000,
}, async (t) => {
  const { server, tab } = sharedServer(t, { state: 'REMOTE_PENDING', quiet: true });
  server.staysQuiet = true;
  const { page } = await tab();
  const first = server.answer;
  await continueButton(page).click();
  await page.getByText(progress, { exact: true }).waitFor();
  server.answer = Promise.withResolvers();
  first.resolve({
    status: 202,
    json: { kind: 'resend', minimumValidityMs: 30_000, retryAfterMs: 8_000, message: 'Still in progress.' },
  });
  // Longer than one poll, which still reads a quiet publish.
  await page.waitForTimeout(6_500);
  assert.equal(server.sent.length, 1, 'still waiting');
  assert.equal(await page.getByText(progress, { exact: true }).count(), 1);
  assert.equal(await page.getByText(stopped).count(), 0);
  assert.equal(await continueButton(page).count(), 0);
  server.state = 'ACTIVE';
  server.answer.resolve({
    status: 202,
    json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'revision-selected-111' },
  });
  await page.locator('s-banner[tone="success"]').getByText('Published', { exact: true }).waitFor();
});

test('#1161: the refusal goes away once another tab runs the publish again', { timeout: 60_000 }, async (t) => {
  const { server, tab } = sharedServer(t, { state: 'REMOTE_PENDING', quiet: true });
  server.staysQuiet = true;
  const { page } = await tab();
  server.answer.resolve(refusedPlan);
  const read = page.waitForResponse(
    (entry) => entry.request().method() === 'GET' && entry.url().endsWith('/config') && server.sent.length === 1,
  );
  await continueButton(page).click();
  await page.getByText(planText).waitFor();
  await read;
  server.quiet = false;
  await page.getByText(progress, { exact: true }).waitFor();
  assert.equal(await page.getByText(planText).count(), 0);
  assert.equal(await continueButton(page).count(), 0);
});

test('#1161: a refusal that comes while the merchant types elsewhere leaves focus there, and stays', {
  timeout: 60_000,
}, async (t) => {
  const { server, tab } = sharedServer(t, { state: 'REMOTE_PENDING', quiet: true });
  const { page } = await tab();
  const first = server.answer;
  await continueButton(page).click();
  await page.getByText(progress, { exact: true }).waitFor();
  server.answer = Promise.withResolvers();
  server.answer.resolve(refusedPlan);
  first.resolve({
    status: 202,
    json: { kind: 'accepted', state: 'REMOTE_PENDING', revisionId: 'revision-selected-111' },
  });
  await placementName(page).fill('');
  await page.keyboard.type('Typed');
  const field = await page.evaluateHandle(() => document.activeElement);
  await page.getByText(planText).waitFor();
  // The second send's own steps are less than a minute old, so the publish is not quiet: the reason stays all the same.
  await page.waitForTimeout(6_000);
  assert.equal(await page.getByText(planText).count(), 1);
  assert.equal(await page.evaluate((before) => document.activeElement === before, field), true);
  await page.keyboard.type(' name');
  assert.equal(await placementName(page).inputValue(), 'Typed name');
  assert.equal(server.sent.length, 2);
});

test('#1161: a publish that finishes while the merchant is outside the app takes no focus', {
  timeout: 60_000,
}, async (t) => {
  const { server, tab } = sharedServer(t, { state: 'REMOTE_PENDING', quiet: true });
  const { page } = await tab();
  await continueButton(page).click();
  await focused(page, progress);
  // As when the merchant clicked an empty spot and then the Shopify admin's search.
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    document.hasFocus = () => false;
  });
  server.state = 'ACTIVE';
  server.answer.resolve({
    status: 202,
    json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'revision-selected-111' },
  });
  await page.locator('s-banner[tone="success"]').getByText('Published', { exact: true }).waitFor();
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
});

test('#1161: after Continue lost access, Retry offers to continue again', { timeout: 60_000 }, async (t) => {
  const { server, tab } = sharedServer(t, { state: 'REMOTE_PENDING', quiet: true });
  server.staysQuiet = true;
  const { page } = await tab();
  server.answer.resolve({ status: 403, json: { error: 'Forbidden' } });
  await continueButton(page).click();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await page.locator('s-banner').filter({ hasText: stopped }).waitFor();
  await continueButton(page).waitFor();
});

test("#1161: a refused Continue leaves the tab's own refused save on screen", { timeout: 60_000 }, async (t) => {
  const { server, tab } = sharedServer(t, { state: 'REMOTE_PENDING', quiet: true });
  server.staysQuiet = true;
  server.refuseSave = true;
  const { page } = await tab();
  const saveText = /^A decoration size must be more than 0%/;
  await editName(page, 'Unsaved name');
  await hostSave(page);
  await page.getByText(saveText).waitFor();
  server.answer.resolve(refusedPlan);
  const refused = page.waitForResponse((entry) => entry.request().method() === 'POST' && entry.status() === 422);
  await continueButton(page).click();
  await refused;
  await continueButton(page).waitFor();
  assert.equal(await page.getByText(saveText).count(), 1);
  assert.equal(await page.getByText(planText).count(), 0);
  assert.equal(await placementName(page).inputValue(), 'Unsaved name');
});
