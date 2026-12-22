import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema, type VersionedMethodConfiguration } from '@insignia/contracts';
import type { Page, Request } from 'playwright';
import { reconcileSelectedMethodSetup } from '../../src/server/selected-method-reconciliation.ts';
import { required } from './support/fixtures.mts';
import {
  catalog,
  draft,
  editName,
  fixture,
  hostSave,
  methodId,
  preferences,
  storedIntent,
} from './support/selected-browser.mts';

async function acknowledgedSave(page: Page) {
  const response = page.waitForResponse(
    (response) => response.request().method() === 'PUT' && response.url().endsWith('/api/admin/products/111/config'),
  );
  await hostSave(page);
  return response;
}
async function openPublication(page: Page) {
  await page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: /^Publish$/ })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  return page.locator('s-modal').filter({ hasText: 'Publish setup' });
}
const draftConflictText =
  'This draft was saved elsewhere, for example in another tab. Your changes on this page are not saved. Reloading the current draft shows the saved version and discards them.';
/** #965: a failed write with nothing pending has no Retry, so it is not told to retry the original request. */
const nothingToRetryText =
  'Your changes could not be confirmed, and there is nothing to retry. Reloading the current draft shows the saved version and discards any changes on this page that aren’t saved.';
async function settleFrame(page: Page) {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
}

test('a publish paused by changed defaults shows the saved draft without an unsaved conflict', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    if (route.request().method() !== 'GET' || !f.mutations.some((entry) => entry.method === 'PUT'))
      return route.fallback();
    const view = f.view();
    const config = required(view.config);
    const savedDraft = MerchantDraftSchema.parse(config.draft);
    const binding = required(required(savedDraft.selectedSetup).methodBindings[methodId]);
    binding.prices.default = { ...required(binding.prices.default), value: '9.00' };
    config.draft = savedDraft;
    return route.fulfill({ json: view });
  });
  await f.open();
  await editName(f.page, 'Saved during publish review');
  const modal = await openPublication(f.page);
  await modal.locator('s-button[slot="primary-action"]').click();
  await f.page
    .locator('s-banner')
    .filter({ hasText: 'Inherited defaults changed. Review the saved changes before publishing again.' })
    .waitFor();
  assert.equal(await f.page.getByText(draftConflictText, { exact: true }).count(), 0);
  assert.equal(
    await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(),
    'Saved during publish review',
  );
  assert.equal(
    f.mutations.some((entry) => entry.method === 'POST'),
    false,
  );
  assert.equal(await storedIntent(f.page), null);
});

/** #914: the save stores each library-bound Method the way the server does, reconciled against `library`. */
async function reconcileSaves(page: Page, library: VersionedMethodConfiguration[]) {
  await page.route('**/api/admin/products/111/config', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    const body = route.request().postDataJSON();
    const saved = MerchantDraftSchema.parse(body.draft);
    let selected = required(saved.selectedSetup);
    for (const id of new Set(Object.values(selected.methodBindings).map((binding) => binding.catalogMethodId)))
      selected = reconcileSelectedMethodSetup(
        selected,
        id,
        library.find((entry) => entry.configuration.id === id) ?? null,
        saved.shopCurrency,
      );
    return route.fallback({ postData: JSON.stringify({ ...body, draft: { ...saved, selectedSetup: selected } }) });
  });
}
/** A first setup on a product with no configuration: one view, one placement, the library Method. Not saved. */
async function buildFirstSetup(page: Page) {
  await page.locator('[data-outline-add-view]').click();
  const picker = page.locator('s-modal').filter({ has: page.locator('.placement-image-picker') });
  const choice = picker.locator('button.placement-image-choice').first();
  await choice.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const input = document.querySelector('.placement-image-picker button.placement-image-choice');
    return input instanceof HTMLButtonElement && !input.disabled;
  });
  await choice.click();
  await picker.getByRole('button', { name: 'Add view', exact: true }).click();
  await picker.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Add placement', exact: true }).first().click();
  await page.getByRole('button', { name: 'Choose methods', exact: true }).click();
  const manager = page.locator('s-modal[data-method-dialog]').filter({ has: page.locator('.pm-manager') });
  await manager.getByRole('checkbox', { name: 'Printing', exact: true }).check();
  await manager.getByRole('button', { name: 'Done', exact: true }).click();
  await manager.waitFor({ state: 'detached' });
  await page.locator('.placement-canvas-ruler').getByRole('button', { name: 'Measure image', exact: true }).click();
  await page.getByText('Enter point coordinates').first().click();
  for (const [name, value] of [
    ['measurement-a-x', '10'],
    ['measurement-a-y', '10'],
    ['measurement-b-x', '60'],
    ['measurement-b-y', '10'],
    ['reference-length', '40'],
  ])
    await page
      .locator(`:is(s-number-field, s-text-field)[name="${name}"]`)
      .evaluate((field: HTMLInputElement, next) => {
        field.value = next;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }, value);
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await page.locator('.placement-measure-controls').waitFor({ state: 'detached' });
}

test('#914: publishing a new unsaved setup saves and publishes it with one confirm', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { absent: true });
  await reconcileSaves(f.page, catalog.methods);
  await f.open();
  await buildFirstSetup(f.page);
  assert.equal(f.mutations.length, 0);
  const modal = await openPublication(f.page);
  await modal.locator('s-button[slot="primary-action"]').click();
  await modal.waitFor({ state: 'hidden' });
  await f.page.waitForFunction(
    () =>
      sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ) === null,
  );
  assert.deepEqual(
    f.mutations.map((entry) => `${entry.method} ${JSON.parse(entry.body).action}`),
    ['POST create', 'PUT save', 'POST publish'],
  );
  assert.equal(
    await f.page.getByText('Inherited defaults changed. Review the saved changes before publishing again.').count(),
    0,
  );
  assert.equal(await storedIntent(f.page), null);
});

test('a status check still unanswered when a first publish is confirmed does not close the editor', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { absent: true });
  await reconcileSaves(f.page, catalog.methods);
  let armed = false;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held: ((request: Request) => void) | undefined;
  const heldRead = new Promise<Request>((resolve) => {
    held = resolve;
  });
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    const request = route.request();
    if (armed && request.method() === 'GET') {
      armed = false;
      // The server's answer as it stood before the create, delivered after it.
      const before = f.view();
      held?.(request);
      await gate;
      return route.fulfill({ json: before });
    }
    if (request.method() === 'PUT') {
      // The create has answered: deliver the old status answer and let the page handle it before the save answers.
      const stale = await heldRead;
      const answered = f.page.waitForResponse((response) => response.request() === stale);
      release?.();
      await (await answered).finished();
      await settleFrame(f.page);
    }
    return route.fallback();
  });
  await f.open();
  await buildFirstSetup(f.page);
  armed = true;
  await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await heldRead;
  assert.equal(f.mutations.length, 0, 'The status check is in flight before the publish is confirmed');
  const modal = await openPublication(f.page);
  await modal.locator('s-button[slot="primary-action"]').click();
  await modal.waitFor({ state: 'hidden' });
  await f.page.waitForFunction(
    () =>
      sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ) === null,
  );
  assert.deepEqual(
    f.mutations.map((entry) => `${entry.method} ${JSON.parse(entry.body).action}`),
    ['POST create', 'PUT save', 'POST publish'],
  );
  assert.equal(await f.page.locator('.placement-editor').count(), 1);
  assert.equal(await f.page.getByRole('button', { name: /^Reload/ }).count(), 0);
});

test('#914: a first publish whose save applies a changed library price still shows the review notice', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { absent: true });
  // The library price changed after the editor read it; the save applies the new inherited price.
  const changed = structuredClone(catalog.methods);
  const method = required(changed[0]);
  method.version = '2';
  method.configuration.amount = '4.00';
  await reconcileSaves(f.page, changed);
  await f.open();
  await buildFirstSetup(f.page);
  const modal = await openPublication(f.page);
  await modal.locator('s-button[slot="primary-action"]').click();
  await f.page
    .locator('s-banner')
    .filter({ hasText: 'Inherited defaults changed. Review the saved changes before publishing again.' })
    .waitFor();
  assert.deepEqual(
    f.mutations.map((entry) => `${entry.method} ${JSON.parse(entry.body).action}`),
    ['POST create', 'PUT save'],
  );
  assert.equal(await storedIntent(f.page), null);
});

test('a copied publication anchor shows the support refusal and keeps custody of the recorded intent', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    if (route.request().method() === 'GET') {
      const view = f.view();
      required(view.config).publication.state = 'ABANDONED_RESTORED';
      return route.fulfill({ json: view });
    }
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON();
    if (body.action === 'reconcile') return route.fulfill({ json: { kind: 'resolved', publicationRecorded: true } });
    if (body.action !== 'publish') return route.fallback();
    return route.fulfill({ status: 422, json: { kind: 'invalid', code: 'PUBLICATION_ANCHOR_CONFLICT' } });
  });
  await f.open();
  const restored = f.page.getByText('Publish again when you’re ready.', { exact: false });
  await restored.waitFor();
  const modal = await openPublication(f.page);
  await modal.locator('s-button[slot="primary-action"]').click();
  await f.page
    .getByText('Contact support to fix this product’s Insignia fields in Shopify before publishing.')
    .waitFor();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(await restored.count(), 0);
  assert.equal(await f.page.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
  assert.ok(await storedIntent(f.page));
});

test('unsupported historical advanced economics remain inaccessible to editing and cannot be silently repriced', {
  timeout: 20000,
}, async (t) => {
  const historical = MerchantDraftSchema.parse({
    ...draft,
    selectedSetup: undefined,
    pricingRules: [
      {
        id: 'historical',
        role: 'setup',
        scope: { kind: 'general' },
        rate: {
          kind: 'fixed',
          amount: { shopDecimal: '10.00', presentmentOverrides: [{ currency: 'EUR', decimal: '9.00' }] },
        },
      },
    ],
  });
  const f = await fixture(t, { initialDraft: historical });
  await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
  await f.page.locator('s-page[heading="Product could not be loaded"]').waitFor({ state: 'attached' });
  await f.page
    .getByText(
      'This configuration uses prices that this editor cannot represent safely. Its saved draft and published prices remain unchanged. Review the pricing before converting it.',
      { exact: true },
    )
    .waitFor();
  assert.equal(await f.page.getByText('Try reloading the page.', { exact: true }).count(), 0);
  assert.equal(await f.page.locator('.placement-editor').count(), 0);
  assert.equal(f.mutations.length, 0);
  assert.equal(f.read().pricingRules[0]?.role, 'setup');
  assert.equal(await storedIntent(f.page), null);
});

test('typed geometry reaches the selected owner before blur and remains exact after an unrelated render and save', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  const horizontal = f.page.getByRole('textbox', { name: 'Center X', exact: true });
  await horizontal.fill('40');
  await editName(f.page, 'Rerender without geometry loss');
  assert.equal(await horizontal.inputValue(), '40');
  assert.equal((await acknowledgedSave(f.page)).status(), 200);
  await f.page.waitForFunction(
    () =>
      !sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ),
  );
  assert.equal(f.read().selectedSetup?.product.views[0]?.placements[0]?.rect.centerX, 0.4);
  assert.equal(await horizontal.inputValue(), '40');
});

test('artwork dimensions explain the accepted range before applying the minimum', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  await f.open();
  await f.page.getByText('Width and height are kept between 2% and 100%.', { exact: true }).waitFor({ timeout: 3000 });
  const width = f.page.getByRole('textbox', { name: 'Width', exact: true });
  await width.fill('0');
  await width.press('Tab');
  assert.equal(await width.inputValue(), '2');
});

for (const invalid of ['-1', '1.001'])
  test(`selected price validation blocks ${invalid} and cannot dispatch a save`, { timeout: 20000 }, async (t) => {
    const f = await fixture(t);
    await f.open();
    await f.page.getByRole('button', { name: 'Edit Printing price', exact: true }).click();
    const modal = f.page.locator('s-modal').filter({ has: f.page.locator('[data-method-price-field]') });
    await modal.getByRole('textbox', { name: 'Price per placement per item', exact: true }).fill(invalid);
    const done = modal.getByRole('button', { name: 'Done', exact: true });
    await done.click();
    await modal
      .getByText('Enter a price from 0 to 999999999.99 with at most 2 decimals, without thousands separators.', {
        exact: true,
      })
      .waitFor();
    await f.page
      .locator('s-button[slot="primary-action"]')
      .filter({ hasText: /^Publish$/ })
      .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
    await f.page
      .locator('s-menu#placement-page-actions s-button')
      .filter({ hasText: 'Copy setup to products' })
      .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
    assert.equal(await modal.isVisible(), true);
    assert.equal(await f.page.locator('s-modal').filter({ hasText: 'Publish setup' }).count(), 0);
    assert.equal(f.mutations.length, 0);
    assert.equal(await storedIntent(f.page), null);
  });

test('a CAS conflict preserves local edits and requires explicit reload of the winning saved draft', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  let conflict = false;
  let reads = 0;
  const winning = structuredClone(draft);
  required(required(required(winning.selectedSetup).product.views[0]).placements[0]).name = 'Winning saved name';
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    if (route.request().method() === 'PUT') {
      conflict = true;
      return route.fulfill({
        status: 409,
        json: { error: 'Draft changed. Reload and review the current version.', noEffect: true },
      });
    }
    if (conflict && route.request().method() === 'GET') {
      reads++;
      const view = f.view();
      required(view.config).draft = winning;
      required(view.config).draftVersion = '2';
      return route.fulfill({ json: view });
    }
    return route.fallback();
  });
  await f.open();
  await editName(f.page, 'My losing local name');
  assert.equal((await acknowledgedSave(f.page)).status(), 409);
  await f.page.getByRole('button', { name: 'Reload current draft', exact: true }).waitFor();
  // #506: one explanation of the conflict, not the unconfirmed-request wording without a Retry.
  await settleFrame(f.page);
  const body = await f.page.locator('body').innerText();
  assert.equal(body.split(draftConflictText).length - 1, 1, body);
  assert.equal(body.includes('Retry the original request'), false);
  assert.equal(await f.page.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'My losing local name');
  assert.equal(reads, 0, 'Conflict must not silently replace an unsaved edit');
  assert.equal(await storedIntent(f.page), null);
  assert.equal(f.reconciliations.length, 1, 'Known rejection is fenced without replacing the losing local edit');
  await f.page.getByRole('button', { name: 'Reload current draft', exact: true }).click();
  await f.page.getByRole('textbox', { name: /^Placement name/ }).waitFor();
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Winning saved name');
  assert.equal(reads, 1);
});

test('a draft saved elsewhere is explained as such before the first local save (#506)', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  let elsewhere = false;
  const winning = structuredClone(draft);
  required(required(required(winning.selectedSetup).product.views[0]).placements[0]).name = 'Saved in another tab';
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    if (elsewhere && route.request().method() === 'GET') {
      const view = f.view();
      required(view.config).draft = winning;
      required(view.config).draftVersion = '2';
      return route.fulfill({ json: view });
    }
    return route.fallback();
  });
  await f.open();
  await editName(f.page, 'Unsaved local name');
  elsewhere = true;
  await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await f.page.getByText(draftConflictText).first().waitFor();
  assert.equal((await f.page.locator('body').innerText()).includes('Retry the original request'), false);
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Unsaved local name');
  assert.equal(f.mutations.length, 0);
  await f.page.getByRole('button', { name: 'Reload current draft', exact: true }).click();
  await f.page.getByRole('textbox', { name: /^Placement name/ }).waitFor();
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Saved in another tab');
});

for (const denied of [401, 403])
  test(`current ${denied} authorization loss clears private selected state and dispatches no write`, {
    timeout: 20000,
  }, async (t) => {
    const f = await fixture(t);
    let revoked = false;
    let checks = 0;
    await f.page.route('**/api/admin/preferences', async (route) => {
      if (!revoked) return route.fallback();
      checks++;
      return route.fulfill({ status: denied, json: { error: 'Current authorization required' } });
    });
    await f.open();
    await editName(f.page, 'Must be cleared after denial');
    revoked = true;
    // A status check notices the lost session before any save.
    await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await f.page.locator('.placement-editor').waitFor({ state: 'detached' });
    assert.ok(checks >= 1);
    assert.equal(f.mutations.length, 0);
    assert.equal(await storedIntent(f.page), null);
    assert.equal(await f.page.getByText('Synthetic selected hoodie', { exact: true }).count(), 0);
  });

for (const denied of [401, 403])
  test(`#713: a save the server refuses with ${denied} clears private selected state and keeps only the operation identity`, {
    timeout: 20000,
  }, async (t) => {
    const f = await fixture(t);
    const sent: string[] = [];
    f.page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (path === '/api/admin/preferences' || path === '/api/admin/products/111/config')
        sent.push(`${request.method()} ${path.endsWith('/config') ? 'config' : 'preferences'}`);
    });
    // The server checks edit permission and setup authority on the write itself.
    await f.page.route('**/api/admin/products/111/config', async (route) => {
      if (route.request().method() !== 'PUT') return route.fallback();
      return route.fulfill({ status: denied, json: { error: 'Current authorization required' } });
    });
    await f.open();
    await editName(f.page, 'Must be cleared after denial');
    await settleFrame(f.page);
    sent.length = 0;
    await hostSave(f.page);
    await f.page.locator('.placement-editor').waitFor({ state: 'detached' });
    await settleFrame(f.page);
    assert.equal(sent[0], 'PUT config', 'the save is the first request after the click');
    assert.equal(sent.includes('GET preferences'), false);
    const marker = JSON.parse((await storedIntent(f.page))!);
    assert.equal(marker.requiresReconciliation, true);
    assert.equal('setup' in marker, false);
    assert.equal('draft' in marker, false);
    assert.equal(await f.page.getByText('Must be cleared after denial', { exact: true }).count(), 0);
    assert.equal(await f.page.getByText('Synthetic selected hoodie', { exact: true }).count(), 0);
  });

test('#713: a save refused for lost edit permission keeps the editor and its draft, read-only, with no custody', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  // Edit permission was revoked after load; read access remains. The route refuses before any effect.
  let revoked = false;
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    revoked = true;
    return route.fulfill({
      status: 403,
      json: { error: 'Edit permission required', code: 'EDIT_PERMISSION_REQUIRED' },
    });
  });
  // The refusal is verified once against the same setup authority, which now reports no edit permission.
  await f.page.route('**/api/admin/preferences', async (route) =>
    revoked ? route.fulfill({ json: { ...preferences, canEdit: false } }) : route.fallback(),
  );
  await f.open();
  await editName(f.page, 'Kept after permission loss');
  await settleFrame(f.page);
  await acknowledgedSave(f.page);
  await f.page.getByText(nothingToRetryText).waitFor();
  await settleFrame(f.page);
  assert.equal((await f.page.locator('body').innerText()).includes('Retry the original request'), false);
  assert.equal(await f.page.locator('.placement-editor').count(), 1, 'the editor is not disposed');
  assert.equal(
    await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(),
    'Kept after permission loss',
  );
  assert.equal(await storedIntent(f.page), null, 'nothing is left to reconcile');
  assert.equal(await f.page.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
  assert.equal(await f.page.locator('.placement-workflow-content[inert]').count(), 1, 'the editor is read-only');
});

test('#713: a status read that sees edit permission revoked makes the editor read-only and keeps its draft', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  let revoked = false;
  await f.page.route('**/api/admin/preferences', async (route) => {
    if (!revoked) return route.fallback();
    return route.fulfill({ json: { ...preferences, canEdit: false } });
  });
  await f.open();
  await editName(f.page, 'Kept while read-only');
  assert.equal(await f.page.locator('.placement-workflow-content[inert]').count(), 0);
  revoked = true;
  await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await f.page.locator('.placement-workflow-content[inert]').waitFor({ state: 'attached' });
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Kept while read-only');
  assert.equal(f.mutations.length, 0);
});

for (const state of ['OPERATOR_HOLD', 'RESTORATION_CONFLICT', 'CONFLICT'] as const)
  test(`${state} prevents another selected publication even when stale eligibility is allowed`, {
    timeout: 20000,
  }, async (t) => {
    const f = await fixture(t);
    await f.page.route('**/api/admin/products/111/config', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const view = f.view();
      required(view.config).publication.state = state;
      required(view.config).publishEligibility = { allowed: true, reason: null };
      return route.fulfill({ json: view });
    });
    await f.open();
    const modal = await openPublication(f.page);
    if (await modal.isVisible()) {
      const publish = modal.getByRole('button', { name: 'Publish', exact: true });
      if (await publish.count()) await publish.evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
    }
    await settleFrame(f.page);
    assert.equal(f.mutations.length, 0);
    assert.equal(await storedIntent(f.page), null);
  });

test('unknown save results retain immutable custody across malformed success and exact retry', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  const writes: { key: string | undefined; body: string | null }[] = [];
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    writes.push({ key: route.request().headers()['idempotency-key'], body: route.request().postData() });
    return writes.length === 1
      ? route.fulfill({ status: 200, contentType: 'application/json', body: '{bad-json' })
      : route.fallback();
  });
  await f.open();
  await editName(f.page, 'Malformed success recovery');
  await hostSave(f.page);
  await f.page.getByRole('button', { name: 'Retry', exact: true }).waitFor();
  const original = await storedIntent(f.page);
  assert.ok(original);
  await f.page
    .locator('s-text-field[name="placement-name"]')
    .evaluate((field: HTMLElementTagNameMap['s-text-field']) => {
      field.value = 'Forbidden replacement';
      field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    });
  await f.page
    .locator('ui-save-bar button')
    .nth(1)
    .evaluate((button: HTMLButtonElement) => button.click());
  assert.equal(await storedIntent(f.page), original);
  const acknowledged = f.page.waitForResponse((response) => response.request().method() === 'PUT');
  await f.page.getByRole('button', { name: 'Retry', exact: true }).click();
  await acknowledged;
  await f.page.waitForFunction(
    () =>
      !sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ),
  );
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], writes[0]);
  assert.equal(
    await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(),
    'Malformed success recovery',
  );
});

/** A status check at once, with its product read answered and rendered. */
async function checkStatus(page: Page) {
  const read = page.waitForResponse(
    (response) => response.request().method() === 'GET' && response.url().endsWith('/api/admin/products/111/config'),
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await (await read).finished();
  await page.waitForTimeout(200);
}

test('a committed save whose reply was lost is not reported as saved elsewhere by a status check', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { loseSaveReply: true });
  await f.open();
  await editName(f.page, 'Saved but unconfirmed');
  await hostSave(f.page);
  const retry = f.page.getByRole('button', { name: 'Retry', exact: true });
  await retry.waitFor();
  await checkStatus(f.page);
  const body = await f.page.locator('body').innerText();
  assert.equal(body.includes(draftConflictText), false, body);
  assert.ok(body.includes('Retry the original request before saving different changes.'), body);
  await retry.click();
  await retry.waitFor({ state: 'detached' });
  assert.equal(f.mutations.length, 2);
  assert.deepEqual(f.mutations[1], f.mutations[0], 'Retry replays the original save');
  assert.equal(await storedIntent(f.page), null);
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Saved but unconfirmed');
  await checkStatus(f.page);
  assert.equal((await f.page.locator('body').innerText()).includes(draftConflictText), false);
});

test('Retry of an unconfirmed save reports a draft someone else saved meanwhile', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  let writes = 0;
  await f.page.route('**/api/admin/products/111/config', (route) => {
    const method = route.request().method();
    if (method === 'PUT')
      // The first save never reached the server; someone else saved before the retry.
      return ++writes === 1
        ? route.abort('failed')
        : route.fulfill({
            status: 409,
            json: { error: 'Draft changed. Reload and review the current version.', noEffect: true },
          });
    if (method !== 'GET' || !writes) return route.fallback();
    const view = f.view();
    required(view.config).draftVersion = '2';
    return route.fulfill({ json: view });
  });
  await f.open();
  await editName(f.page, 'My unconfirmed name');
  await hostSave(f.page);
  const retry = f.page.getByRole('button', { name: 'Retry', exact: true });
  await retry.waitFor();
  await checkStatus(f.page);
  await retry.click();
  await retry.waitFor({ state: 'detached' });
  await f.page.locator('s-banner').filter({ hasText: draftConflictText }).waitFor({ timeout: 3000 });
  assert.equal(await storedIntent(f.page), null);
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'My unconfirmed name');
});

for (const write of ['save', 'publish'] as const)
  test(`Retry reports a draft someone else saved on top of this page’s own unconfirmed ${write}`, {
    timeout: 30000,
  }, async (t) => {
    const f = await fixture(t, { loseSaveReply: true });
    let retried = false;
    await f.page.route('**/api/admin/products/111/config', (route) => {
      const method = route.request().method();
      if (method === 'PUT' && f.mutations.length) retried = true; // Answered with this page's stored save, version 2.
      if (method !== 'GET' || !retried) return route.fallback();
      const view = f.view();
      required(view.config).draftVersion = '3';
      return route.fulfill({ json: view });
    });
    await f.open();
    await editName(f.page, 'Saved, then replaced');
    if (write === 'save') await hostSave(f.page);
    else {
      const modal = await openPublication(f.page);
      await modal.getByRole('button', { name: 'Publish', exact: true }).click();
      await f.page.getByRole('button', { name: 'Retry', exact: true }).waitFor();
      await f.page.keyboard.press('Escape');
      await modal.waitFor({ state: 'hidden', timeout: 3000 });
    }
    await f.page.getByRole('button', { name: 'Retry', exact: true }).click();
    await f.page.locator('s-banner').filter({ hasText: draftConflictText }).waitFor({ timeout: 5000 });
    assert.equal(await f.page.getByText(nothingToRetryText).count(), 0);
  });

test('Retry of a first setup reports a draft someone else saved after the create', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { absent: true });
  let creates = 0;
  let refused = false;
  await f.page.route('**/api/admin/products/111/config', (route) => {
    const request = route.request();
    if (request.method() === 'POST' && request.postDataJSON().action === 'create' && ++creates === 1)
      return route.abort('failed');
    if (request.method() === 'PUT') {
      refused = true;
      return route.fulfill({
        status: 409,
        json: { error: 'Draft changed. Reload and review the current version.', noEffect: true },
      });
    }
    if (request.method() !== 'GET' || !refused) return route.fallback();
    const view = f.view();
    required(view.config).draftVersion = '2';
    return route.fulfill({ json: view });
  });
  await f.open();
  await buildFirstSetup(f.page);
  await hostSave(f.page);
  await f.page.getByRole('button', { name: 'Retry', exact: true }).click();
  await f.page.locator('s-banner').filter({ hasText: draftConflictText }).waitFor({ timeout: 5000 });
  assert.equal(creates, 2);
  assert.equal(await f.page.getByText(nothingToRetryText).count(), 0);
});

test('Retry that confirms the save does not report a refused publish as saved elsewhere', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { loseSaveReply: true });
  let publishes = 0;
  await f.page.route('**/api/admin/products/111/config', (route) => {
    const request = route.request();
    if (request.method() !== 'POST' || request.postDataJSON().action !== 'publish') return route.fallback();
    publishes++;
    return route.fulfill({
      status: 409,
      json: { error: 'Another publication is already in progress.', noEffect: true },
    });
  });
  await f.open();
  await editName(f.page, 'Saved, then refused');
  const modal = await openPublication(f.page);
  await modal.getByRole('button', { name: 'Publish', exact: true }).click();
  const retry = f.page.getByRole('button', { name: 'Retry', exact: true });
  await retry.waitFor();
  assert.equal(publishes, 0, 'The save reply was lost before publishing');
  await f.page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden', timeout: 3000 });
  await retry.click();
  await f.page.getByText(nothingToRetryText).waitFor({ timeout: 5000 });
  assert.equal(publishes, 1);
  assert.equal((await f.page.locator('body').innerText()).includes(draftConflictText), false);
});

// App Store requirement 1.1.1: Chrome denies Web Storage to the embedded admin when third-party cookies are
// blocked. The editor then keeps its write custody in page memory instead of refusing to load.
test('session storage denial still opens selected authoring with page-only custody', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  await f.page.addInitScript(() =>
    Object.defineProperty(window, 'sessionStorage', {
      get() {
        throw new DOMException('Denied', 'SecurityError');
      },
    }),
  );
  await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
  await f.page.locator('.placement-editor').first().waitFor();
  assert.equal(await f.page.locator('s-page[heading="Product could not be loaded"]').count(), 0);
  assert.equal(f.mutations.length, 0);
});

test('an answered publish failure exposes Retry for the same request', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  const publishes: { key: string | undefined; body: string | null }[] = [];
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    const request = route.request();
    if (request.method() === 'POST' && request.postDataJSON().action === 'publish') {
      publishes.push({ key: request.headers()['idempotency-key'], body: request.postData() });
      return publishes.length === 1
        ? route.fulfill({ status: 503, json: { error: 'Admin service unavailable' } })
        : route.fulfill({ json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'retried-revision' } });
    }
    if (publishes.length === 2 && request.method() === 'GET') {
      const view = f.view();
      const config = required(view.config);
      config.publication = {
        ...config.publication,
        state: 'ACTIVE',
        revisionId: 'retried-revision',
        activeRevisionId: 'retried-revision',
        sourceDraftVersion: config.draftVersion,
        requestKey: required(publishes[0]?.key),
      };
      config.publishedSetup = structuredClone(required(draft.selectedSetup));
      return route.fulfill({ json: view });
    }
    return route.fallback();
  });
  await f.open();
  const modal = await openPublication(f.page);
  await modal.getByRole('button', { name: 'Publish', exact: true }).click();
  await f.page.getByText('Your changes could not be confirmed.', { exact: false }).waitFor();
  await modal.waitFor({ state: 'hidden', timeout: 3000 });
  assert.ok(await storedIntent(f.page), 'The original request must stay available for Retry');
  await f.page.getByRole('button', { name: 'Retry', exact: true }).click();
  await f.page.waitForFunction(
    () =>
      !sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ),
  );
  assert.equal(publishes.length, 2);
  assert.ok(publishes[0]?.key);
  assert.deepEqual(publishes[1], publishes[0]);
});

test('an older ACTIVE revision cannot settle a newer selected publication intent', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  let publishing = false;
  let current = false;
  const publishes: { key: string | undefined; body: string | null }[] = [];
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    const request = route.request();
    if (request.method() === 'POST' && request.postDataJSON().action === 'publish') {
      publishing = true;
      publishes.push({ key: request.headers()['idempotency-key'], body: request.postData() });
      return route.fulfill({
        status: 202,
        json: { kind: 'accepted', state: 'REMOTE_PENDING', revisionId: 'new-revision' },
      });
    }
    if (publishing && request.method() === 'GET') {
      const view = f.view();
      const config = required(view.config);
      config.publication = {
        ...config.publication,
        state: 'ACTIVE',
        revisionId: current ? 'new-revision' : 'older-revision',
        sourceDraftVersion: current ? '2' : '1',
        requestKey: current ? 'm5pub_cfg-selected-111_2_1' : 'm5pub_cfg-selected-111_1_1',
        activeRevisionId: current ? 'new-revision' : 'older-revision',
      };
      config.publishedSetup = structuredClone(required(draft.selectedSetup));
      return route.fulfill({ json: view });
    }
    return route.fallback();
  });
  await f.open();
  const modal = await openPublication(f.page);
  await modal.getByRole('button', { name: 'Publish', exact: true }).click();
  await f.page
    .getByText('Publication is still processing. Continue the original request to check its status.', { exact: true })
    .waitFor();
  assert.ok(await storedIntent(f.page), 'Older ACTIVE revision must not erase newer custody');
  assert.equal(await f.page.getByText('Published', { exact: true }).count(), 0);
  await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  current = true;
  const response = f.page.waitForResponse((response) => response.request().method() === 'POST');
  await f.page.getByRole('button', { name: 'Retry', exact: true }).click();
  await response;
  await f.page.waitForFunction(
    () =>
      !sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ),
  );
  assert.equal(publishes.length, 2);
  assert.deepEqual(publishes[1], publishes[0]);
});

test('the publish confirmation action stays disabled while its publication is in flight and pending (#504)', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  let answer: (() => void) | undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let publishing = false;
  let posted: (() => void) | undefined;
  const postReceived = new Promise<void>((resolve) => {
    posted = resolve;
  });
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    const request = route.request();
    if (request.method() === 'POST' && request.postDataJSON().action === 'publish') {
      posted?.();
      await answered;
      publishing = true;
      return route.fulfill({
        status: 202,
        json: { kind: 'accepted', state: 'REMOTE_PENDING', revisionId: 'new-revision' },
      });
    }
    if (publishing && request.method() === 'GET') {
      const view = f.view();
      required(view.config).publication = { ...required(view.config).publication, state: 'REMOTE_PENDING' };
      return route.fulfill({ json: view });
    }
    return route.fallback();
  });
  await f.open();
  const modal = await openPublication(f.page);
  const action = modal.locator('s-button[slot="primary-action"]');
  await action.click();
  await postReceived;
  await f.page.waitForFunction(() =>
    document.querySelector('s-modal s-button[slot="primary-action"][variant="primary"][loading]'),
  );
  assert.equal(await action.evaluate((button) => button.hasAttribute('disabled')), true, 'in flight');
  answer?.();
  await f.page.getByText('Publishing. This can take a minute or two', { exact: false }).first().waitFor();
  assert.equal(await action.evaluate((button) => button.hasAttribute('disabled')), true, 'pending');
  assert.equal(await action.evaluate((button) => button.hasAttribute('loading')), true, 'pending');
});

test('Shopify save state and confirmed discard restore the selected draft without dispatching a write', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  await editName(f.page, 'Unsaved placement');
  await f.page.waitForFunction(() => window.saveBarEvents.some(([kind]) => kind === 'show'));
  const discard = f.page.locator('ui-save-bar button').nth(1);
  await discard.evaluate((button: HTMLButtonElement) => button.click());
  const modal = f.page.locator('#discard-product-changes');
  await modal.getByRole('button', { name: 'Keep editing', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Unsaved placement');
  await discard.evaluate((button: HTMLButtonElement) => button.click());
  await modal.getByRole('button', { name: 'Discard', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Right chest');
  assert.equal(f.mutations.length, 0);
  assert.equal(await storedIntent(f.page), null);
  assert.equal(await f.page.locator('ui-save-bar button[variant="primary"]').isDisabled(), true);
});

test('cancelled dirty selected navigation preserves local edits and the current usable workspace', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  await editName(f.page, 'Keep before leaving');
  await f.page
    .locator('s-link[slot="breadcrumb-actions"]')
    .evaluate((link: HTMLElementTagNameMap['s-link']) => link.click());
  const modal = f.page.locator('s-modal').filter({ hasText: 'Leave without saving?' });
  await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(new URL(f.page.url()).pathname, '/admin/products/111/config');
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Keep before leaving');
  assert.equal(await f.page.locator('#admin-route-content').evaluate((element: HTMLElement) => element.inert), false);
  assert.equal(f.mutations.length, 0);
});

test('a currency change preserves the original amounts until explicit merchant review adopts the current shop currency', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.route('**/api/admin/methods?view=catalog', (route) =>
    route.fulfill({ json: { ...catalog, currency: 'EUR' } }),
  );
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const view = f.view();
    const config = required(view.config);
    config.currentShopCurrency = 'EUR';
    config.publishEligibility = {
      allowed: MerchantDraftSchema.parse(config.draft).shopCurrency === 'EUR',
      reason: MerchantDraftSchema.parse(config.draft).shopCurrency === 'EUR' ? null : 'Shop currency changed',
      ...(MerchantDraftSchema.parse(config.draft).shopCurrency === 'EUR'
        ? {}
        : { refusalCode: 'SHOP_CURRENCY_CHANGED' as const }),
    };
    return route.fulfill({ json: view });
  });
  await f.open();
  await f.page.getByRole('button', { name: 'Review prices in the shop currency', exact: true }).waitFor();
  assert.match(
    await f.page
      .locator('s-banner')
      .filter({ hasText: /The shop currency is now EUR/ })
      .innerText(),
    /^The shop currency is now EUR/,
  );
  assert.equal(f.read().shopCurrency, 'USD');
  assert.equal(f.read().selectedSetup?.product.methods[0]?.amount, '3.50');
  await hostSave(f.page);
  assert.equal(f.mutations.length, 0);
  await f.page.getByRole('button', { name: 'Review prices in the shop currency', exact: true }).click();
  await editName(f.page, 'Explicit EUR price review');
  assert.equal((await acknowledgedSave(f.page)).status(), 200);
  await f.page.waitForFunction(
    () =>
      !sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ),
  );
  assert.equal(f.read().shopCurrency, 'EUR');
  assert.equal(f.read().selectedSetup?.product.methods[0]?.amount, '3.50');
  assert.equal(f.read().selectedSetup?.methodBindings[methodId]?.prices.default?.source, 'product');
});

for (const readback of ['failed', 'stale'] as const)
  test(`a ${readback} read after acknowledged save cannot authorize selected publication`, {
    timeout: 20000,
  }, async (t) => {
    const f = await fixture(t);
    let saved = false;
    await f.page.route('**/api/admin/products/111/config', (route) => {
      if (route.request().method() === 'PUT') {
        saved = true;
        return route.fallback();
      }
      if (saved && route.request().method() === 'GET') {
        if (readback === 'failed') return route.fulfill({ status: 503, json: { error: 'Saved readback unavailable' } });
        const view = f.view();
        required(view.config).draftVersion = '999';
        return route.fulfill({ json: view });
      }
      return route.fallback();
    });
    await f.open();
    await editName(f.page, 'Save is acknowledged, read is unverified');
    await acknowledgedSave(f.page);
    await f.page.getByRole('button', { name: 'Reload current draft', exact: true }).waitFor();
    assert.equal(await storedIntent(f.page), null, 'Known committed save is not another pending mutation');
    if (readback === 'failed') {
      // #965: the save may have committed, so the banner claims neither outcome; it offers the reload, not a retry.
      await settleFrame(f.page);
      const body = await f.page.locator('body').innerText();
      assert.equal(body.split(nothingToRetryText).length - 1, 1, body);
      assert.equal(body.includes('Retry the original request'), false);
      assert.equal(await f.page.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
    }
    assert.equal(
      await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(),
      'Save is acknowledged, read is unverified',
    );
    assert.equal(
      await f.page
        .locator('s-button[slot="primary-action"]')
        .filter({ hasText: /^Publish$/ })
        .evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled),
      true,
      'Unverified settlement cannot offer a new publication',
    );
    const modal = await openPublication(f.page);
    if (await modal.isVisible()) {
      const publish = modal.getByRole('button', { name: 'Publish', exact: true });
      if (await publish.count()) await publish.evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
    }
    await settleFrame(f.page);
    assert.equal(f.mutations.filter((entry) => JSON.parse(entry.body).action === 'publish').length, 0);
  });

/** GET reads of the product configuration or merchant preferences: what a background status check requests. */
function countStatusReads(page: Page) {
  let count = 0;
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && (path === '/api/admin/preferences' || path === '/api/admin/products/111/config'))
      count++;
  });
  return () => count;
}

test('#713: focus during a save starts no status check; a session lost during the save still clears private state', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  let announce: (() => void) | undefined;
  let release: (() => void) | undefined;
  const received = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The session ends while the save is in flight: the save itself is refused.
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    announce?.();
    await gate;
    return route.fulfill({ status: 403, json: { error: 'Current authorization required' } });
  });
  await f.open();
  await editName(f.page, 'Pending private value');
  await hostSave(f.page);
  await received;
  const reads = countStatusReads(f.page);
  // Clicking the Shopify save bar fires focus; so does returning to the tab.
  await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await f.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(reads(), 0, 'no permission check or product read runs alongside the save');
  try {
    release?.();
    await f.page.locator('.placement-editor').waitFor({ state: 'detached' });
    await settleFrame(f.page);
    assert.equal(await f.page.locator('.placement-editor').count(), 0);
    assert.equal(await f.page.getByText('Pending private value', { exact: true }).count(), 0);
    // The refused save had an unknown outcome when the session ended: only its operation identity is kept.
    const marker = JSON.parse((await storedIntent(f.page))!);
    assert.equal(marker.requiresReconciliation, true);
    assert.equal('setup' in marker, false);
    assert.equal('draft' in marker, false);
    assert.equal(reads(), 0);
  } finally {
    release?.();
  }
});

test('#713: the Shopify save bar focuses the frame before its Save click; that focus reads nothing alongside the save', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  const requests: string[] = [];
  f.page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/admin/preferences' || path === '/api/admin/products/111/config')
      requests.push(`${request.method()} ${path.endsWith('/config') ? 'config' : 'preferences'}`);
  });
  await f.open();
  await editName(f.page, 'Saved from the Shopify save bar');
  await settleFrame(f.page);
  requests.length = 0;
  const saved = f.page.waitForResponse((response) => response.request().method() === 'PUT');
  // The host focuses the app frame, then relays the Save click as a separate message.
  await f.page.evaluate(async () => {
    window.dispatchEvent(new Event('focus'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    document.querySelector<HTMLButtonElement>('ui-save-bar button[variant="primary"]')?.click();
  });
  await saved;
  await f.page.waitForFunction(
    () =>
      !sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ),
  );
  await new Promise((resolve) => setTimeout(resolve, 900));
  // Only the save and its readback: the server checks permission and setup authority on the save itself.
  assert.deepEqual(requests, ['PUT config', 'GET config']);
  assert.equal(
    await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(),
    'Saved from the Shopify save bar',
  );
});

test('#713: a focus with no save after it still checks the product status', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  await f.open();
  await settleFrame(f.page);
  const reads = countStatusReads(f.page);
  await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await f.page.waitForRequest(
    (request) => request.method() === 'GET' && request.url().endsWith('/products/111/config'),
  );
  assert.equal(reads(), 2, 'the permission check and the product read');
});

test('a status read begun before a save and answered after it is discarded, not reported as a conflict', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t, { holdSave: true });
  let gate: Promise<void> | undefined;
  let release: (() => void) | undefined;
  let held: (() => void) | undefined;
  const heldRead = new Promise<void>((resolve) => {
    held = resolve;
  });
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    if (gate && route.request().method() === 'GET') {
      const waiting = gate;
      gate = undefined;
      // The server's answer as it stood before the save, delivered after it.
      const before = f.view();
      held?.();
      await waiting;
      return route.fulfill({ json: before });
    }
    return route.fallback();
  });
  await f.open();
  await editName(f.page, 'Saved while a read was in flight');
  gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await heldRead;
  await hostSave(f.page);
  await f.saveReceived;
  const saved = f.page.waitForResponse((response) => response.request().method() === 'PUT');
  f.release();
  await saved;
  await f.page.waitForFunction(
    () =>
      !sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ),
  );
  // The read was answered with the draft from before the save; it must not be taken for another session's change.
  release?.();
  await settleFrame(f.page);
  assert.equal(await f.page.getByRole('button', { name: /^Reload/ }).count(), 0);
  assert.equal(
    await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(),
    'Saved while a read was in flight',
  );
});

/** The status reads (permission check, product read) and writes of the product, in the order the page sent them.
 * `read` resolves at the first product read sent after the publish request, or with `next`, at the first one. */
function statusSequence(page: Page, next = false) {
  const sequence: string[] = [];
  let resolve: (() => void) | undefined;
  const read = new Promise<void>((done) => {
    resolve = done;
  });
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path !== '/api/admin/preferences' && path !== '/api/admin/products/111/config') return;
    const entry = `${request.method()} ${path.endsWith('/config') ? 'config' : 'preferences'}`;
    sequence.push(entry);
    if (entry === 'GET config' && (next || sequence.includes('POST config'))) resolve?.();
  });
  return { sequence, read };
}
function within<T>(promise: Promise<T>, ms: number, what: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms);
    }),
  ]);
}

test('#656: a publish settled from its 202 ACTIVE answer reads the product status at once', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  await settleFrame(f.page);
  const modal = await openPublication(f.page);
  const confirm = modal.getByRole('button', { name: 'Publish', exact: true });
  // The review first asks whether the store is still being set up; its own request is not part of the sequence.
  await confirm.click({ trial: true });
  const status = statusSequence(f.page);
  await confirm.click();
  // Long before the 30-second idle poll.
  await within(status.read, 5000, 'a status read after the publish');
  assert.deepEqual(status.sequence, ['PUT config', 'GET config', 'POST config', 'GET preferences', 'GET config']);
  assert.equal(await storedIntent(f.page), null);
});

test('#656: a status read asked for while another is in flight runs when that one ends', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  let armed = false;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held: (() => void) | undefined;
  const heldRead = new Promise<void>((resolve) => {
    held = resolve;
  });
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    if (armed && route.request().method() === 'GET') {
      armed = false;
      // The server's answer as it stood before the publish, delivered after it.
      const before = f.view();
      held?.();
      await gate;
      return route.fulfill({ json: before });
    }
    return route.fallback();
  });
  await f.open();
  await settleFrame(f.page);
  armed = true;
  await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await heldRead;
  const modal = await openPublication(f.page);
  await modal.getByRole('button', { name: 'Publish', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  await f.page.waitForFunction(
    () =>
      !sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ),
  );
  await settleFrame(f.page);
  // The publish settled while the earlier read was out; its status read waits for that read.
  const status = statusSequence(f.page, true);
  release?.();
  await within(status.read, 5000, 'a status read after the in-flight one');
  assert.deepEqual(status.sequence, ['GET preferences', 'GET config']);
  assert.equal(await f.page.getByRole('button', { name: /^Reload/ }).count(), 0);
});

test('adding a real catalogue Method changes only the unsaved selected product and records explicit inheritance', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  const importedId = '3c251e0d-26b6-49dd-9564-61eaac0321df';
  const imported = {
    version: '1',
    currency: 'USD',
    configuration: {
      id: importedId,
      name: 'Embroidery',
      explanation: 'Stitched decoration',
      pricing: 'fixed',
      amount: '4.50',
      assignment: 'manual',
      productIds: ['111'],
      tags: [],
      tagMatch: 'any',
    },
  };
  await f.page.route('**/api/admin/methods?view=catalog', (route) =>
    route.fulfill({ json: { ...catalog, methods: [...catalog.methods, imported] } }),
  );
  await f.open();
  await f.page.getByRole('button', { name: 'Manage methods', exact: true }).click();
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.pm-manager') });
  await dialog.getByRole('checkbox', { name: 'Embroidery', exact: true }).check();
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await f.page.getByRole('button', { name: 'Edit Embroidery price', exact: true }).waitFor();
  assert.equal(f.mutations.length, 0);
  assert.equal(f.read().selectedSetup?.product.methods.length, 1, 'The server draft remains untouched until Save');
  assert.equal((await acknowledgedSave(f.page)).status(), 200);
  await f.page.waitForFunction(
    () =>
      !sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ),
  );
  assert.equal(f.read().selectedSetup?.methodBindings[importedId]?.prices.default?.source, 'catalog');
  assert.equal(f.read().selectedSetup?.methodBindings[importedId]?.prices.default?.value, '4.50');
});

test('dragging the real selected canvas updates typed geometry and the saved product without changing its economic price', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  const canvas = f.page.locator('[data-placement-canvas]');
  const bounds = required(await canvas.boundingBox());
  const side = Math.min(bounds.width, bounds.height);
  const x = bounds.x + (bounds.width - side) / 2 + side * 0.38,
    y = bounds.y + (bounds.height - side) / 2 + side * 0.315;
  await f.page.mouse.move(x, y);
  await f.page.mouse.down();
  await f.page.mouse.move(x + 24, y + 12, { steps: 8 });
  await f.page.mouse.up();
  await f.page.waitForFunction(() => {
    const field = document.querySelector<HTMLElementTagNameMap['s-text-field']>('s-text-field[name="area-centerX"]');
    return !!field && Number(field.value) > 38;
  });
  const horizontal = Number(await f.page.getByRole('textbox', { name: 'Center X', exact: true }).inputValue());
  assert.ok(horizontal > 38 && horizontal < 45);
  assert.equal((await acknowledgedSave(f.page)).status(), 200);
  await f.page.waitForFunction(
    () =>
      !sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ),
  );
  const placed = f.read().selectedSetup?.product.views[0]?.placements[0];
  assert.ok(placed && placed.rect.centerX > 0.38 && placed.rect.centerX < 0.45);
  assert.equal(f.read().selectedSetup?.product.methods[0]?.amount, '3.50');
});

test('a blank product-specific cell is not offered while explicit zero is an exact free choice', {
  timeout: 20000,
}, async (t) => {
  const initial = structuredClone(draft);
  const selected = required(initial.selectedSetup);
  const method = required(selected.product.methods[0]);
  method.pricing = 'product';
  method.amount = '';
  initial.pricingRules = [];
  const binding = required(selected.methodBindings[methodId]);
  binding.prices = { default: { source: 'product', value: '' }, '["chest","small"]': { source: 'product', value: '' } };
  const f = await fixture(t, { initialDraft: initial });
  await f.open();
  const price = f.page.getByRole('textbox', { name: 'Price for Small', exact: true });
  assert.equal(await price.inputValue(), '');
  assert.equal(await price.getAttribute('placeholder'), 'Not offered');
  await price.fill('0');
  assert.equal(f.mutations.length, 0);
  assert.equal((await acknowledgedSave(f.page)).status(), 200);
  await f.page.waitForFunction(
    () =>
      !sessionStorage.getItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
      ),
  );
  assert.equal(f.read().selectedSetup?.product.views[0]?.placements[0]?.sizes[0]?.prices[methodId], '0.00');
  assert.equal(f.read().selectedSetup?.methodBindings[methodId]?.prices['["chest","small"]']?.source, 'product');
  await f.page.reload();
  await f.page.locator('.placement-editor').waitFor({ state: 'visible' });
  assert.equal(await f.page.getByRole('textbox', { name: 'Price for Small', exact: true }).inputValue(), '0.00');
});

test('a different authoring scope cannot replay or silently replace a previous installation pending intent', {
  timeout: 20000,
}, async (t) => {
  const f = await fixture(t, { loseSaveReply: true });
  await f.open();
  await editName(f.page, 'Previous authority intent');
  await hostSave(f.page);
  await f.page.getByRole('button', { name: 'Retry', exact: true }).waitFor();
  const original = await storedIntent(f.page);
  assert.ok(original);
  const next = 'b'.repeat(64);
  await f.page.route('**/api/admin/preferences', (route) =>
    route.fulfill({ json: { ...preferences, authority: next } }),
  );
  await f.page.route('**/api/admin/methods?view=catalog', (route) =>
    route.fulfill({ json: { ...catalog, authority: next } }),
  );
  const reconciliations: unknown[] = [];
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON();
    if (body.action === 'prepare') return route.fulfill({ json: {} });
    assert.deepEqual(body, { action: 'reconcile', stage: 'save', operationKey: JSON.parse(original).key });
    assert.equal(route.request().headers()['x-insignia-setup-authority'], next);
    reconciliations.push(body);
    return route.fulfill({ json: { kind: 'resolved' } });
  });
  await f.page.reload();
  await f.page.locator('.placement-editor').waitFor({ state: 'visible' });
  assert.equal(f.mutations.length, 1, 'Previous save is never replayed under new authority');
  assert.equal(reconciliations.length, 1);
  assert.equal(
    await storedIntent(f.page),
    null,
    'Current-authority receipt/fence closes the previous identity before accepting new edits',
  );
});
