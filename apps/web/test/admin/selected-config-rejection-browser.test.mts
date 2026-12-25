import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page, Route } from 'playwright';
import type { ConfigRejectionCode } from '../../src/shared/config-rejection.ts';
import { editName, fixture, hostSave, storedIntent, unsettledSave } from './support/selected-browser.mts';

// Built selected UI + real Polaris; the authenticated provider answers with synthetic 422 rejections (#438).
const nameField = (page: Page) => page.getByRole('textbox', { name: /^Placement name/ });
const retry = (page: Page) => page.getByRole('button', { name: 'Retry', exact: true });
const discardAndReload = (page: Page) => page.getByRole('button', { name: 'Discard changes and reload', exact: true });

type Rejection = {
  code?: ConfigRejectionCode | 'FUTURE_CODE';
  message?: string;
  validationIssues?: { path: string; message: string }[];
};
function rejectSavesOnce(rejection: Rejection) {
  const keys: (string | undefined)[] = [];
  const rule = (route: Route) => {
    const request = route.request();
    if (request.method() !== 'PUT') return route.fallback();
    keys.push(request.headers()['idempotency-key']);
    if (keys.length > 1) return route.fallback();
    return route.fulfill({
      status: 422,
      json: {
        kind: 'invalid',
        noEffect: true,
        message: 'Review the configuration validation errors before saving or publishing.',
        ...rejection,
      },
    });
  };
  return { keys, rule };
}

async function saveRejected(page: Page, message: string) {
  const response = page.waitForResponse((entry) => entry.request().method() === 'PUT');
  await hostSave(page);
  assert.equal((await response).status(), 422);
  // The banner holds its text beside an action button, so the text is matched as a substring.
  await page.getByText(message).first().waitFor();
}

const actionable: [ConfigRejectionCode, Rejection, string][] = [
  [
    'DRAFT_SCHEMA_INVALID',
    {
      validationIssues: [
        { path: 'selectedSetup.product.views.0.name', message: 'String must contain at least 1 character' },
      ],
    },
    'A view in this setup isn’t valid. Correct it, then save again.',
  ],
  [
    'SETUP_CAPACITY_EXCEEDED',
    {},
    'This configuration is too large or exceeds the supported limits: 16 views, 32 placements, 32 methods, 64 decoration sizes, 250 variants, and 250 image or alignment overrides per view or placement.',
  ],
  [
    'SETUP_MEDIA_NOT_OWNED',
    {},
    'A view or option image isn’t one of this product’s Shopify images, or one image is used twice. Choose the product’s own images, then save again.',
  ],
  [
    'SETUP_SIZE_INVALID',
    {},
    'A decoration size must be more than 0% and at most 100% of the area. Correct the size, then save again.',
  ],
  [
    'PRICE_AMOUNT_INVALID',
    {},
    'A price has more decimal places than the shop currency allows, or isn’t a number. Prices are never rounded; correct the price, then save again.',
  ],
  [
    'LEAN_PRICING_INVALID',
    {},
    'Each price must be one final amount per item and cannot be negative. Correct the price, then save again.',
  ],
  [
    'GEOMETRY_INVALID',
    {},
    'A placement area doesn’t fit its view, or refers to a view or variant that no longer exists. Adjust the area, then save again.',
  ],
];
for (const [code, rest, text] of actionable)
  test(`a ${code} rejection says what to fix, offers no Retry, keeps the edit and lets a corrected save succeed`, {
    timeout: 30000,
  }, async (t) => {
    const f = await fixture(t);
    const rejecting = rejectSavesOnce({ code, ...rest });
    await f.page.route('**/api/admin/products/111/config', rejecting.rule);
    await f.open();
    await editName(f.page, 'Edit that the server rejected');
    await saveRejected(f.page, text);
    assert.equal(await retry(f.page).count(), 0, 'A rejection is deterministic; Retry would be rejected again');
    assert.equal(await unsettledSave(f.page).count(), 0);
    assert.equal(await f.page.getByRole('button', { name: 'Reload current draft' }).count(), 0);
    assert.equal(await discardAndReload(f.page).count(), 0, 'This rejection is fixed by editing, not reloading');
    assert.equal(await storedIntent(f.page), null, 'The rejected request leaves no pending write');
    assert.equal(await nameField(f.page).inputValue(), 'Edit that the server rejected', 'Edits stay in the editor');
    await editName(f.page, 'Corrected edit');
    const acknowledged = f.page.waitForResponse((entry) => entry.request().method() === 'PUT');
    await hostSave(f.page);
    assert.equal((await acknowledged).status(), 200);
    await f.page.getByText('Draft saved.', { exact: true }).first().waitFor();
    assert.equal(await f.page.getByText(text, { exact: true }).count(), 0, 'A successful save clears the rejection');
    assert.equal(f.read().selectedSetup?.product.views[0]?.placements[0]?.name, 'Corrected edit');
    assert.equal(rejecting.keys.length, 2);
    assert.ok(rejecting.keys[0] && rejecting.keys[1] && rejecting.keys[0] !== rejecting.keys[1], 'A new request');
    assert.equal(await storedIntent(f.page), null);
  });

test('a rejection code without its own wording points to support instead of showing the English server reason', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  const rejecting = rejectSavesOnce({
    code: 'CONFIG_POLICY_INVALID',
    validationIssues: [{ path: 'placements', message: 'Placement uses a method that is not allowed' }],
  });
  await f.page.route('**/api/admin/products/111/config', rejecting.rule);
  await f.open();
  await editName(f.page, 'Generic rejection');
  await saveRejected(
    f.page,
    'Insignia couldn’t accept this change. Reload the page and try again. If it keeps happening, contact support at insignia@optidigi.nl.',
  );
  assert.equal(await f.page.getByText('Placement uses a method that is not allowed').count(), 0);
  assert.equal(await retry(f.page).count(), 0);
  assert.equal(await nameField(f.page).inputValue(), 'Generic rejection');
  assert.equal(await storedIntent(f.page), null);
});

test('a 422 from a newer server with an unknown code is still a rejection, not a lost request', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  const rejecting = rejectSavesOnce({ code: 'FUTURE_CODE', message: 'A rule this page does not know' });
  await f.page.route('**/api/admin/products/111/config', rejecting.rule);
  await f.open();
  await editName(f.page, 'Unknown code');
  await saveRejected(
    f.page,
    'Insignia couldn’t accept this change. Reload the page and try again. If it keeps happening, contact support at insignia@optidigi.nl.',
  );
  assert.equal(await retry(f.page).count(), 0);
  assert.equal(await storedIntent(f.page), null);
});

const reloading: [ConfigRejectionCode, string][] = [
  [
    'SHOP_CURRENCY_CHANGED',
    'The shop currency changed after this draft was made. Reload to review your prices in the new currency. Reloading discards the changes you have not saved.',
  ],
  [
    'METHOD_LINKS_CHANGED',
    'The methods linked to this product changed after this draft was made. Reload to review them. Reloading discards the changes you have not saved.',
  ],
  [
    'PRODUCT_IDENTITY_CHANGED',
    'This draft belongs to a different product. Reload this page to open the right draft. Reloading discards the changes you have not saved.',
  ],
  [
    'MEDIA_URL_NOT_CANONICAL',
    'A product image in this draft is out of date. Reload to refresh the images. Reloading discards the changes you have not saved.',
  ],
];
for (const [code, text] of reloading)
  test(`a ${code} rejection keeps the edit until the merchant chooses a Reload that says it discards changes`, {
    timeout: 30000,
  }, async (t) => {
    const f = await fixture(t);
    const rejecting = rejectSavesOnce({ code });
    await f.page.route('**/api/admin/products/111/config', rejecting.rule);
    await f.open();
    await editName(f.page, 'Unsaved edit');
    await saveRejected(f.page, text);
    assert.equal(await retry(f.page).count(), 0);
    assert.equal(await nameField(f.page).inputValue(), 'Unsaved edit', 'No forced reload or discard');
    assert.equal(await storedIntent(f.page), null);
    const reload = discardAndReload(f.page);
    await reload.waitFor();
    await Promise.all([f.page.waitForEvent('load'), reload.click()]);
    await f.page.locator('.placement-editor').waitFor({ state: 'visible' });
    assert.equal(await nameField(f.page).inputValue(), 'Right chest', 'Reload shows the saved draft');
  });

test('a rejected first dispatch leaves no pending write even when the fence request cannot be sent', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  const rejecting = rejectSavesOnce({ code: 'SETUP_SIZE_INVALID' });
  let fences = 0;
  await f.page.route('**/api/admin/products/111/config', (route) => {
    const request = route.request();
    if (request.method() === 'POST' && request.postDataJSON().action === 'reconcile') {
      fences++;
      return route.fulfill({ status: 503, json: { error: 'Service unavailable' } });
    }
    return rejecting.rule(route);
  });
  await f.open();
  await editName(f.page, 'Fence unavailable');
  await saveRejected(
    f.page,
    'A decoration size must be more than 0% and at most 100% of the area. Correct the size, then save again.',
  );
  assert.equal(fences, 1);
  assert.equal(await retry(f.page).count(), 0);
  assert.equal(await storedIntent(f.page), null);
  assert.equal(await nameField(f.page).inputValue(), 'Fence unavailable');
});

test('a rejection while publishing closes the review and shows what to fix, keeping the edit', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { shopifyModal: true });
  const rejecting = rejectSavesOnce({ code: 'SETUP_SIZE_INVALID' });
  await f.page.route('**/api/admin/products/111/config', rejecting.rule);
  await f.open();
  await editName(f.page, 'Rejected while publishing');
  await f.page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: /^Publish$/ })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish customization?' });
  await modal.getByRole('button', { name: 'Publish', exact: true }).click();
  await f.page
    .getByText(
      'A decoration size must be more than 0% and at most 100% of the area. Correct the size, then save again.',
      {
        exact: true,
      },
    )
    .first()
    .waitFor();
  assert.equal(await f.page.getByText('Your browser could not publish this preview.', { exact: false }).count(), 0);
  assert.equal(await retry(f.page).count(), 0);
  assert.equal(await storedIntent(f.page), null);
  assert.equal(await nameField(f.page).inputValue(), 'Rejected while publishing');
  // The save stored nothing: the edit is still unsaved, so the save bar stays.
  assert.equal(rejecting.keys.length, 1);
  assert.equal(await f.page.locator('[data-shopify-host-save-bar]').count(), 1);
  await f.page.waitForTimeout(500);
  assert.equal(await f.page.locator('[data-shopify-host-save-bar]').count(), 1);
});

async function confirmPublish(page: Page) {
  await page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: /^Publish$/ })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const modal = page.locator('s-modal').filter({ hasText: 'Publish customization?' });
  await modal.getByRole('button', { name: 'Publish', exact: true }).click();
  return modal;
}
const publishRequest = (route: Route) =>
  route.request().method() === 'POST' && route.request().postDataJSON().action === 'publish';

test('a rejection of the publish request itself closes the review with the specific message and no pending write', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.route('**/api/admin/products/111/config', (route) =>
    publishRequest(route)
      ? route.fulfill({
          status: 422,
          json: {
            kind: 'invalid',
            code: 'PUBLICATION_INCOMPLETE',
            noEffect: true,
            message: 'Setup is not ready to publish.',
            validationIssues: [
              {
                path: 'selectedSetup',
                code: 'placement-incomplete',
                message: 'Configure methods and decoration sizes.',
              },
            ],
          },
        })
      : route.fallback(),
  );
  await f.open();
  await editName(f.page, 'Incomplete at publish');
  const modal = await confirmPublish(f.page);
  await f.page
    .getByText('This setup isn’t ready to publish: Choose methods and add decoration sizes for every placement.')
    .first()
    .waitFor();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(await retry(f.page).count(), 0);
  assert.equal(await storedIntent(f.page), null);
  assert.equal(await nameField(f.page).inputValue(), 'Incomplete at publish');
});

type SelectedFixture = Awaited<ReturnType<typeof fixture>>;
/** Answer the save with its view (#931), in the server's stored form: #914 fills Method fields the editor's copy may
 * leave out. `refusePublish` then refuses the publish request itself. */
function storedFormSave(
  f: SelectedFixture,
  options: {
    ineligible?: string;
    refusePublish?: boolean;
  },
) {
  return f.page.route('**/api/admin/products/111/config', (route) => {
    const request = route.request();
    if (options.refusePublish && publishRequest(route))
      return route.fulfill({
        status: 422,
        json: { kind: 'invalid', code: 'PLAN_FEATURE_REQUIRED', noEffect: true, message: 'Plan feature required' },
      });
    if (request.method() !== 'PUT' || request.headers()['x-insignia-save-result'] !== 'view') return route.fallback();
    const view = f.view();
    assert.ok(view.config);
    const draft = JSON.parse(request.postData() ?? '{}').draft;
    for (const method of draft.selectedSetup.product.methods) {
      const binding = draft.selectedSetup.methodBindings[method.id];
      method.explanation ??= binding?.explanation.value;
      method.translations ??= {};
    }
    const publishEligibility = options.ineligible
      ? { allowed: false, refusalCode: 'PLAN_FEATURE_REQUIRED' as const, reason: options.ineligible }
      : view.config.publishEligibility;
    const saved = { ...view, config: { ...view.config, draft, draftVersion: '2', publishEligibility } };
    return route.fulfill({ json: { kind: 'saved', draftVersion: '2', view: saved } });
  });
}

test('a publish refused after its save committed leaves the saved draft clean', {
  timeout: 30000,
}, async (t) => {
  // The publish request itself is refused (a plan feature) after its draft save committed.
  const f = await fixture(t, { shopifyModal: true });
  await storedFormSave(f, { refusePublish: true });
  await f.open();
  await editName(f.page, 'Saved, then refused');
  await f.page.locator('[data-shopify-host-save-bar]').waitFor({ state: 'attached' });
  const modal = await confirmPublish(f.page);
  await f.page
    .getByText('Your Insignia plan doesn’t include everything this setup uses.', { exact: false })
    .first()
    .waitFor();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(await storedIntent(f.page), null);
  assert.equal(await nameField(f.page).inputValue(), 'Saved, then refused');
  await f.page.locator('[data-shopify-host-save-bar]').waitFor({ state: 'detached' });
});

test('a publish the saved view makes ineligible leaves the saved draft clean', { timeout: 30000 }, async (t) => {
  // Staging 13 Dec: the save's view says the plan cannot publish this product.
  const f = await fixture(t, { shopifyModal: true });
  const reason = 'The current plan does not include this setup.';
  await storedFormSave(f, { ineligible: reason });
  await f.open();
  await editName(f.page, 'Saved, then not eligible');
  await f.page.locator('[data-shopify-host-save-bar]').waitFor({ state: 'attached' });
  const modal = await confirmPublish(f.page);
  // The view's code is said in the merchant's language; its English reason is never shown.
  await f.page
    .getByText('Your Insignia plan doesn’t include everything this setup uses', { exact: false })
    .first()
    .waitFor();
  assert.equal(await f.page.getByText(reason, { exact: false }).count(), 0);
  await modal.waitFor({ state: 'hidden' });
  assert.equal(await storedIntent(f.page), null);
  assert.equal(await nameField(f.page).inputValue(), 'Saved, then not eligible');
  await f.page.locator('[data-shopify-host-save-bar]').waitFor({ state: 'detached' });
});

test('a rejection after the publication was recorded keeps the review open on its pending state', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (publishRequest(route))
      return route.fulfill({
        status: 422,
        json: { kind: 'invalid', code: 'SHOP_CURRENCY_CHANGED', noEffect: true, message: 'Shop currency changed.' },
      });
    if (route.request().method() === 'POST' && route.request().postDataJSON().action === 'reconcile')
      return route.fulfill({ json: { kind: 'resolved', publicationRecorded: true } });
    return route.fallback();
  });
  await f.open();
  await editName(f.page, 'Recorded before the rejection');
  const modal = await confirmPublish(f.page);
  await modal
    .getByText('Publication is still processing. Continue the original request to check its status.')
    .waitFor();
  assert.equal(await modal.isVisible(), true);
  assert.ok(await storedIntent(f.page), 'The recorded publication stays in custody');
  await retry(f.page).first().waitFor();
});

test('a first publish preflight refusal still shows its message when the reconciliation request fails', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (publishRequest(route))
      return route.fulfill({
        status: 422,
        json: { kind: 'invalid', code: 'PUBLICATION_UNAVAILABLE', noEffect: true, message: 'Publish refused' },
      });
    if (route.request().method() === 'POST' && route.request().postDataJSON().action === 'reconcile')
      return route.fulfill({ status: 503, json: { error: 'Reconciliation unavailable' } });
    return route.fallback();
  });
  await f.open();
  await editName(f.page, 'Definite refusal');
  const modal = await confirmPublish(f.page);
  await f.page.getByText('Publishing isn’t available for this store right now', { exact: false }).first().waitFor();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(await retry(f.page).count(), 0);
  assert.equal(await storedIntent(f.page), null);
});

const RAW_REASON = 'Subscription verification unavailable';
for (const pause of [
  'inherited defaults',
  'publication eligibility',
  'publication eligibility code unknown',
] as const) {
  test(`publish paused for ${pause} leaves the confirmed draft clean`, { timeout: 30000 }, async (t) => {
    const f = await fixture(t, { shopifyModal: true });
    await f.page.route('**/api/admin/products/111/config', (route) => {
      const view = f.view();
      const saved = structuredClone(f.read());
      if (route.request().method() !== 'GET' || view.config?.draftVersion !== '2' || !saved.selectedSetup)
        return route.fallback();
      if (pause !== 'inherited defaults')
        return route.fulfill({
          json: {
            ...view,
            config: {
              ...view.config,
              publishEligibility: {
                allowed: false,
                reason: RAW_REASON,
                refusalCode: pause === 'publication eligibility' ? 'PUBLICATION_UNAVAILABLE' : 'FROM_A_NEWER_SERVER',
              },
            },
          },
        });
      const [first] = saved.selectedSetup.product.views;
      assert.ok(first);
      first.name = 'Saved with inherited defaults';
      return route.fulfill({ json: { ...view, config: { ...view.config, draft: saved } } });
    });
    await f.open();
    await editName(f.page, 'Saved before review');
    const modal = await confirmPublish(f.page);
    // The server's English reason is never shown: its code is said in the merchant's language, and a code this
    // page does not know (a newer server) gets the general wording.
    const message = {
      'inherited defaults': 'Inherited defaults changed.',
      'publication eligibility': 'Publishing isn’t available for this store right now',
      'publication eligibility code unknown': 'Publishing isn’t possible for this product right now',
    }[pause];
    await f.page.getByText(message, { exact: false }).first().waitFor();
    assert.equal(await f.page.getByText(RAW_REASON, { exact: false }).count(), 0);
    await modal.waitFor({ state: 'hidden' });
    assert.equal(await storedIntent(f.page), null);
    assert.equal(f.mutations.filter((mutation) => JSON.parse(mutation.body).action === 'publish').length, 0);
    assert.equal(await nameField(f.page).inputValue(), 'Saved before review');
    await f.page.locator('[data-shopify-host-save-bar]').waitFor({ state: 'detached' });
  });
}

for (const [name, lose] of [
  ['a 503', (route: Route) => route.fulfill({ status: 503, json: { error: 'Admin service unavailable' } })],
  ['a network failure', (route: Route) => route.abort('timedout')],
] as const)
  test(`${name} stays an unconfirmed write: saving again sends the original request, with its identity kept`, {
    timeout: 30000,
  }, async (t) => {
    const f = await fixture(t);
    const writes: { key: string | undefined; body: string | null }[] = [];
    await f.page.route('**/api/admin/products/111/config', (route) => {
      const request = route.request();
      if (request.method() !== 'PUT') return route.fallback();
      writes.push({ key: request.headers()['idempotency-key'], body: request.postData() });
      return writes.length <= 2 ? lose(route) : route.fallback();
    });
    await f.open();
    await editName(f.page, 'Lost response');
    await hostSave(f.page);
    await unsettledSave(f.page).waitFor();
    assert.equal(await retry(f.page).count(), 0);
    assert.ok(await storedIntent(f.page), 'The unresolved write stays in custody');
    assert.equal(await f.page.getByText('Insignia couldn’t accept this change', { exact: false }).count(), 0);
    const acknowledged = f.page.waitForResponse((entry) => entry.request().method() === 'PUT');
    await hostSave(f.page);
    assert.equal((await acknowledged).status(), 200);
    await f.page.waitForFunction(
      () =>
        !sessionStorage.getItem(
          'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
        ),
    );
    assert.deepEqual(writes[1], writes[0]);
    assert.deepEqual(writes[2], writes[0]);
    assert.equal(f.read().selectedSetup?.product.views[0]?.placements[0]?.name, 'Lost response');
  });
