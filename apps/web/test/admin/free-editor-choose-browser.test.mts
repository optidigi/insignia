import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BillingView } from '@insignia/contracts';
import type { Page, Route } from 'playwright';
import { draft, editName, fixture, selectedConfigView, setup } from './support/selected-browser.mts';

// Staging (insignia-free958-1214): a published product that lost the Free slot to a product later deleted in Shopify
// could not be chosen again from its editor. With nothing to publish, the editor now says why customers can't order it
// and offers the same choice and confirmation as the Free refusal (#971), whoever holds the slot. Paid plans carry no
// Free fields and show nothing.

const notChosenText =
  'This product isn’t your Free product, so customers can’t buy it. To sell it, choose it for Free or upgrade your plan.';
const chosenLiveText = 'This product is now your Free product. Customers can customize it.';
const notice = (page: Page) => page.locator('s-banner[tone="info"]').filter({ hasText: notChosenText });
const chooseButton = (page: Page) =>
  notice(page).getByRole('button', { name: 'Choose this product for Free', exact: true });
const dialog = (page: Page) =>
  page.locator('s-modal').filter({ hasText: 'Free covers customization for one product: the one you choose' });

const freePlan = (free: Pick<BillingView, 'freeProductId' | 'freeProductDeleted'>): BillingView => ({
  status: 'active',
  observedAt: '2026-12-14T10:00:00.000Z',
  trialEndsAt: null,
  currentCycle: null,
  scheduledCancellation: false,
  pendingChange: false,
  newActionsAllowed: true,
  plan: { name: 'Insignia Free', monthlyAmount: '0.00' },
  productionTools: false,
  logoLater: false,
  standardPrice: null,
  recurringPrice: null,
  developmentTerms: false,
  managementUrl: null,
  ...free,
});
const isChoice = (route: Route) =>
  route.request().method() === 'POST' && route.request().postDataJSON()?.action === 'choose-free-product';

/** The editor of published product 111, with Billing answering `billing()` on each read. */
async function openPublished(
  t: Parameters<typeof fixture>[0],
  billing: () => BillingView,
  choose?: (expected: unknown) => { status: number; json: object },
  options: { newerChanges?: boolean } = {},
) {
  const f = await fixture(t, { billing: { productionTools: false, logoLater: false } });
  const billingReads = { count: 0 };
  await f.page.route('**/api/admin/billing', (route) => {
    billingReads.count++;
    return route.fulfill({ json: billing() });
  });
  const choices: unknown[] = [];
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (isChoice(route)) {
      const expected = route.request().postDataJSON().expectedProductId;
      choices.push(expected);
      const answer = choose?.(expected) ?? { status: 200, json: { selected: true } };
      return route.fulfill(answer);
    }
    if (route.request().method() !== 'GET') return route.fallback();
    const view = selectedConfigView(structuredClone(draft), '1', true, 'ACTIVE', setup);
    const { freeProductId, freeProductDeleted } = billing();
    // The server refuses a publish while another live product holds Free.
    if (view.config && freeProductId && freeProductId !== '111' && !freeProductDeleted)
      view.config.publishEligibility = { allowed: false, reason: 'Free is taken.', code: 'FREE_PRODUCT_TAKEN' };
    if (view.config && options.newerChanges) view.config.draftVersion = '2';
    return route.fulfill({ json: view });
  });
  await f.open();
  return { f, choices, billingReads };
}
/** The editor settled with its Billing read answered. */
async function settled(page: Page, reads: { count: number }) {
  await page.waitForFunction(() => document.documentElement.dataset.adminReady === 'true');
  await page.waitForFunction(() => !!document.querySelector('s-page'));
  for (let waited = 0; reads.count === 0; waited += 50) {
    if (waited >= 10000) throw new Error('The editor never read Billing');
    await page.waitForTimeout(50);
  }
  await page.waitForTimeout(300);
}

test('Free: a published product shows the not-chosen notice while no product is chosen for Free', {
  timeout: 30000,
}, async (t) => {
  const { f } = await openPublished(t, () => freePlan({ freeProductId: null }));
  await notice(f.page).waitFor();
  await chooseButton(f.page).waitFor();
});

test('Free: a published product shows the notice while a product marked deleted in Shopify holds Free', {
  timeout: 30000,
}, async (t) => {
  const { f } = await openPublished(t, () => freePlan({ freeProductId: '945', freeProductDeleted: true }));
  await notice(f.page).waitFor();
  // Nobody live loses Free, so the confirmation names no product that will stop.
  await chooseButton(f.page).click();
  await dialog(f.page).getByRole('button', { name: 'Use this product', exact: true }).waitFor();
  assert.equal(await dialog(f.page).getByText('still has customization on', { exact: false }).count(), 0);
});

test('Free: what another tab saved does not replace the product behind the open question', {
  timeout: 45000,
}, async (t) => {
  const { f } = await openPublished(t, () => freePlan({ freeProductId: '945', freeProductDeleted: true }));
  await chooseButton(f.page).click();
  await dialog(f.page).getByRole('button', { name: 'Use this product', exact: true }).waitFor();
  const newer = structuredClone(draft);
  const placement = newer.selectedSetup?.product.views[0]?.placements[0];
  assert.ok(placement);
  placement.name = 'Other tab';
  await f.page.route('**/api/admin/products/111/config', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ json: { ...selectedConfigView(newer, '2', true, 'ACTIVE', setup) } })
      : route.fallback(),
  );
  const look = () => f.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const warning = f.page.locator('s-banner').filter({ hasText: 'This draft was saved elsewhere' });
  const name = f.page.getByRole('textbox', { name: /^Placement name/, includeHidden: true });
  await look();
  await warning.waitFor();
  assert.notEqual(await name.inputValue(), 'Other tab');
  await dialog(f.page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await look();
  await warning.waitFor({ state: 'detached' });
  assert.equal(await name.inputValue(), 'Other tab');
});

// Staging (insignia-s3-edit-1222, 23 December): after another product was chosen, this editor only said "Published".
test('Free: a published product shows the notice while a live product holds Free, and can take Free back', {
  timeout: 30000,
}, async (t) => {
  let free = freePlan({ freeProductId: '999', freeProductDeleted: false });
  let owner = false;
  const { f, choices } = await openPublished(
    t,
    () => free,
    () => {
      if (!owner) return { status: 403, json: { error: 'Store owner access required', code: 'STORE_OWNER_REQUIRED' } };
      free = freePlan({ freeProductId: '111', freeProductDeleted: false });
      return { status: 200, json: { selected: true } };
    },
  );
  await chooseButton(f.page).click();
  await dialog(f.page).getByText('customers can’t buy it until you choose it again', { exact: false }).waitFor();
  await dialog(f.page).getByRole('button', { name: 'Use this product', exact: true }).click();
  // The notice explains a refused choice itself: nothing was published, so no publish refusal shows.
  await notice(f.page).getByText('Only the store owner can choose the Free product.', { exact: true }).waitFor();
  assert.equal(await f.page.locator('[data-refusal-notice]').count(), 0);
  owner = true;
  await chooseButton(f.page).click();
  await dialog(f.page).getByRole('button', { name: 'Use this product', exact: true }).click();
  await f.page.getByText(chosenLiveText, { exact: true }).waitFor();
  assert.deepEqual(choices, ['999', '999']);
  await notice(f.page).waitFor({ state: 'detached' });
});

test('Free: choosing from the publish dialog of a published product with newer changes shows and focuses the outcome', {
  timeout: 45000,
}, async (t) => {
  let free = freePlan({ freeProductId: '999', freeProductDeleted: false });
  let owner = false;
  const { f } = await openPublished(
    t,
    () => free,
    () => {
      if (!owner) return { status: 403, json: { error: 'Store owner access required', code: 'STORE_OWNER_REQUIRED' } };
      free = freePlan({ freeProductId: '111', freeProductDeleted: false });
      return { status: 200, json: { selected: true } };
    },
    { newerChanges: true },
  );
  await f.page.setViewportSize({ width: 390, height: 844 });
  await notice(f.page).waitFor();
  const chooseFromDialog = async () => {
    await f.page
      .locator('s-button[slot="primary-action"]')
      .filter({ hasText: /^Publish$/ })
      .evaluate((button: HTMLElement) => button.click());
    await f.page
      .locator('[data-free-taken]')
      .getByRole('button', { name: 'Choose this product for Free', exact: true })
      .click();
    await dialog(f.page).getByRole('button', { name: 'Use this product', exact: true }).click();
  };
  const focused = (text: string) =>
    f.page.waitForFunction((value) => document.activeElement?.textContent?.includes(value) ?? false, text);
  await chooseFromDialog();
  await focused('Only the store owner can choose the Free product.');
  const top = await notice(f.page).evaluate((element) => element.getBoundingClientRect().top);
  assert.ok(top >= 0 && top < 844, `The notice is in view (${top})`);
  owner = true;
  await chooseFromDialog();
  // There is something to publish, so the outcome names that step instead of the live version.
  await focused('This product is now your Free product. You can publish it.');
});

test('Free: a choice made elsewhere replaces the notice at the next status read', { timeout: 30000 }, async (t) => {
  let free = freePlan({ freeProductId: '999', freeProductDeleted: false });
  const { f, billingReads } = await openPublished(t, () => free);
  await notice(f.page).waitFor();
  const reads = billingReads.count;
  const readStatus = async () => {
    const answered = f.page.waitForResponse('**/api/admin/products/111/config');
    await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await answered;
  };
  await readStatus();
  await f.page.waitForTimeout(300);
  assert.equal(billingReads.count, reads, 'An unchanged status reads Billing no more');
  free = freePlan({ freeProductId: '111', freeProductDeleted: false });
  await readStatus();
  await notice(f.page).waitFor({ state: 'detached' });
  free = freePlan({ freeProductId: '999', freeProductDeleted: false });
  await readStatus();
  await notice(f.page).waitFor();
});

test('Free: back on the tab, a choice made in another one replaces the notice of a deleted holder', {
  timeout: 30000,
}, async (t) => {
  // The server allows the publish before and after the choice, so only Billing knows of it.
  let free = freePlan({ freeProductId: '945', freeProductDeleted: true });
  const { f } = await openPublished(t, () => free);
  await notice(f.page).waitFor();
  free = freePlan({ freeProductId: '111', freeProductDeleted: false });
  await f.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await notice(f.page).waitFor({ state: 'detached' });
});

test('Free: no notice when this product is the Free product', { timeout: 30000 }, async (t) => {
  const free = freePlan({ freeProductId: '111', freeProductDeleted: false });
  const { f, billingReads } = await openPublished(t, () => free);
  await settled(f.page, billingReads);
  assert.equal(await notice(f.page).count(), 0);
});

test('a paid plan shows no Free notice, even with a pending change to Free', { timeout: 30000 }, async (t) => {
  const { freeProductId: _id, freeProductDeleted: _deleted, ...rest } = freePlan({ freeProductId: null });
  const standard: BillingView = { ...rest, plan: { name: 'Insignia Standard', monthlyAmount: '49.99' } };
  let billing: BillingView = standard;
  const { f, billingReads } = await openPublished(t, () => billing);
  await settled(f.page, billingReads);
  assert.equal(await notice(f.page).count(), 0);
  assert.equal(await f.page.getByRole('button', { name: 'Choose this product for Free' }).count(), 0);
  // Billing carries the Free choice for a pending move to Free, but checkout follows the current plan, which still
  // lets every published product be ordered with a customization.
  billing = {
    ...standard,
    pendingChange: true,
    pendingPlan: { name: 'Insignia Free', monthlyAmount: '0.00' },
    freeProductId: null,
  };
  billingReads.count = 0;
  await f.page.reload();
  await settled(f.page, billingReads);
  assert.equal(await notice(f.page).count(), 0);
});

test('Free: choosing from the notice, confirmed once, makes this the Free product', { timeout: 30000 }, async (t) => {
  let free = freePlan({ freeProductId: '945', freeProductDeleted: true });
  const { f, choices } = await openPublished(
    t,
    () => free,
    () => {
      free = freePlan({ freeProductId: '111', freeProductDeleted: false });
      return { status: 200, json: { selected: true } };
    },
  );
  await chooseButton(f.page).click();
  // Cancelling sends nothing.
  await dialog(f.page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog(f.page).waitFor({ state: 'hidden' });
  assert.deepEqual(choices, []);
  await chooseButton(f.page).click();
  await dialog(f.page)
    .getByRole('button', { name: 'Use this product', exact: true })
    .evaluate((element: HTMLElement) => {
      element.click();
      element.click();
    });
  await f.page.getByText(chosenLiveText, { exact: true }).waitFor();
  assert.deepEqual(choices, ['945'], 'One choice, expecting the deleted product the page read');
  await notice(f.page).waitFor({ state: 'detached' });
  await f.page.waitForFunction((text) => document.activeElement?.textContent?.includes(text) ?? false, chosenLiveText);
});

test('Free: a choice made meanwhile changes nothing and the notice says so', { timeout: 30000 }, async (t) => {
  let free = freePlan({ freeProductId: null });
  const { f, choices, billingReads } = await openPublished(
    t,
    () => free,
    () => {
      // Another staff member chose a live product meanwhile.
      free = freePlan({ freeProductId: '888', freeProductDeleted: false });
      return { status: 409, json: { error: 'Free product changed. Reload and try again.' } };
    },
  );
  await chooseButton(f.page).click();
  const reads = billingReads.count;
  await dialog(f.page).getByRole('button', { name: 'Use this product', exact: true }).click();
  await f.page
    .getByText('Another product was chosen for Free in the meantime, so nothing was changed.', { exact: false })
    .waitFor();
  assert.deepEqual(choices, [null]);
  // Billing is read twice after this choice, for the choice and for the product that now reads as Free taken. The button
  // is disabled during each read, and a press then is lost.
  while (billingReads.count < reads + 2) await f.page.waitForTimeout(50);
  // The next choice expects the new holder, and the confirmation now says a live product stops.
  await chooseButton(f.page).click();
  await dialog(f.page)
    .getByText(
      'If the product now chosen for Free still has customization on, customers can’t buy it until you choose it again or upgrade your plan.',
      { exact: true },
    )
    .waitFor();
});

test('Free: staff without owner access are told only the store owner can choose', { timeout: 30000 }, async (t) => {
  const { f } = await openPublished(
    t,
    () => freePlan({ freeProductId: null }),
    () => ({ status: 403, json: { error: 'Store owner access required', code: 'STORE_OWNER_REQUIRED' } }),
  );
  await chooseButton(f.page).click();
  await dialog(f.page).getByRole('button', { name: 'Use this product', exact: true }).click();
  await notice(f.page).getByText('Only the store owner can choose the Free product.', { exact: true }).waitFor();
});

test('Free: a failed choice can be tried again when Billing cannot be read after it', { timeout: 30000 }, async (t) => {
  let failing = true;
  const { f, choices } = await openPublished(
    t,
    () => freePlan({ freeProductId: null }),
    () => (failing ? { status: 503, json: { error: 'Unavailable' } } : { status: 200, json: { selected: true } }),
  );
  await chooseButton(f.page).waitFor();
  let failedReads = 0;
  await f.page.route('**/api/admin/billing', (route) => {
    failedReads++;
    return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
  });
  await chooseButton(f.page).click();
  await dialog(f.page).getByRole('button', { name: 'Use this product', exact: true }).click();
  await notice(f.page)
    .getByText('Could not select the Free product. Check the current plan and try again.', { exact: true })
    .waitFor();
  while (failedReads === 0) await f.page.waitForTimeout(50);
  failing = false;
  await chooseButton(f.page).click({ timeout: 5000 });
  await dialog(f.page).getByRole('button', { name: 'Use this product', exact: true }).click({ timeout: 5000 });
  await f.page.getByText(chosenLiveText, { exact: true }).waitFor();
  assert.deepEqual(choices, [null, null]);
});

// Staging (insignia-s8fresh-1214): on Free with no product chosen, a first publish takes the Free slot in its own
// transaction. The editor's Billing read predates it, so the notice claimed the product that now holds Free wasn't
// the Free product. After an accepted publish on Free, this product is the Free product, and Billing is read again.
test('Free: a publish that takes the empty Free slot shows no notice and reads Billing again', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { shopifyModal: true, billing: { productionTools: false, logoLater: false } });
  const server = { freeProductId: null as string | null, billingReads: 0 };
  await f.page.route('**/api/admin/billing', (route) => {
    server.billingReads++;
    return route.fulfill({ json: freePlan({ freeProductId: server.freeProductId }) });
  });
  await f.page.route('**/api/admin/products/111/config', (route) => {
    const request = route.request();
    // The accepted publish records this product as the Free choice, as the publish command does.
    if (request.method() === 'POST' && request.postDataJSON()?.action === 'publish') server.freeProductId = '111';
    return route.fallback();
  });
  await f.open();
  while (server.billingReads === 0) await f.page.waitForTimeout(50);
  await editName(f.page, 'First publish on Free');
  await f.page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: /^Publish$/ })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const review = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  const readsBefore = server.billingReads;
  // From the moment the publish is accepted, the notice never appears.
  await f.page.evaluate(
    (text) => {
      window.freeNoticeSeen = false;
      new MutationObserver(() => {
        if (document.body.innerText.includes(text)) window.freeNoticeSeen = true;
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    },
    notChosenText.slice(0, 40),
  );
  await review.getByRole('button', { name: 'Publish', exact: true }).click();
  await review.waitFor({ state: 'hidden' });
  await f.page.getByText('Published', { exact: false }).filter({ visible: true }).first().waitFor();
  for (let waited = 0; server.billingReads === readsBefore; waited += 50) {
    if (waited >= 10000) break;
    await f.page.waitForTimeout(50);
  }
  await f.page.waitForTimeout(500);
  assert.equal(await notice(f.page).count(), 0, 'The product that took Free is not told it is not the Free product');
  assert.equal(await f.page.evaluate(() => window.freeNoticeSeen), false, 'The notice never flashed');
  assert.equal(server.billingReads, readsBefore + 1, 'Billing is read again once after the publish');
});

test('a publish on a paid plan reads Billing no more than before', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { shopifyModal: true, billing: { productionTools: false, logoLater: false } });
  const { freeProductId: _id, freeProductDeleted: _deleted, ...rest } = freePlan({ freeProductId: null });
  const standard: BillingView = { ...rest, plan: { name: 'Insignia Standard', monthlyAmount: '49.99' } };
  let billingReads = 0;
  await f.page.route('**/api/admin/billing', (route) => {
    billingReads++;
    return route.fulfill({ json: standard });
  });
  await f.open();
  while (billingReads === 0) await f.page.waitForTimeout(50);
  await editName(f.page, 'Publish on Standard');
  await f.page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: /^Publish$/ })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const review = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  const readsBefore = billingReads;
  await review.getByRole('button', { name: 'Publish', exact: true }).click();
  await review.waitFor({ state: 'hidden' });
  await f.page.getByText('Published', { exact: false }).filter({ visible: true }).first().waitFor();
  await f.page.waitForTimeout(1000);
  assert.equal(billingReads, readsBefore);
});

declare global {
  interface Window {
    freeNoticeSeen: boolean;
  }
}

test('Free: taking customization off the Free product says that it stays the Free product', {
  timeout: 45000,
}, async (t) => {
  const stays = 'This product stays your Free product until you choose another one.';
  let free = freePlan({ freeProductId: '111', freeProductDeleted: false });
  const { f, billingReads } = await openPublished(t, () => free);
  const question = f.page.locator('s-modal').filter({ hasText: 'Take off customization?' });
  const ask = () =>
    f.page
      .locator('#placement-page-actions s-button')
      .filter({ hasText: /^Take off customization$/ })
      .evaluate((button: HTMLElement) => button.click());
  await settled(f.page, billingReads);
  await ask();
  await question.getByText(stays, { exact: true }).waitFor();
  // On a paid plan the earlier choice means nothing.
  const plan = freePlan({ freeProductId: '111', freeProductDeleted: false });
  free = { ...plan, plan: { name: 'Insignia Pro', monthlyAmount: '49.99' } };
  billingReads.count = 0;
  await f.page.reload();
  await settled(f.page, billingReads);
  await ask();
  await question.waitFor();
  assert.equal(await question.getByText(stays, { exact: true }).count(), 0);
});

const openReview = (page: Page) =>
  page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: /^Publish$/ })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());

/** The publish dialog of a draft that the server refuses for Free, as the editor read says. */
async function openTaken(
  t: Parameters<typeof fixture>[0],
  choose: () => { status: number; json: object },
  holder: string | null = '999',
) {
  const f = await fixture(t, { shopifyModal: true, billing: { productionTools: false, logoLater: false } });
  const server = { holder, publishes: 0, choices: [] as unknown[] };
  await f.page.route('**/api/admin/billing', (route) =>
    route.fulfill({ json: freePlan({ freeProductId: server.holder, freeProductDeleted: false }) }),
  );
  await f.page.route('**/api/admin/products/111/config', (route) => {
    const request = route.request();
    if (isChoice(route)) {
      server.choices.push(request.postDataJSON().expectedProductId);
      const answer = choose();
      if (answer.status === 200) server.holder = '111';
      return route.fulfill(answer);
    }
    if (request.method() !== 'GET') {
      if (request.method() === 'POST' && request.postDataJSON()?.action === 'publish') server.publishes++;
      return route.fallback();
    }
    const view = selectedConfigView(structuredClone(draft), '1', true, 'DRAFT', null);
    if (view.config)
      view.config.publishEligibility =
        server.holder === '111'
          ? { allowed: true, reason: null }
          : {
              allowed: false,
              reason: 'Taken',
              code: 'FREE_PRODUCT_TAKEN',
              refusalCode: 'FREE_PRODUCT_TAKEN',
              ...(server.holder ? { freeProductTitle: 'Spare Cap' } : {}),
            };
    return route.fulfill({ json: view });
  });
  await f.open();
  await f.page.waitForTimeout(300);
  await openReview(f.page);
  const review = f.page.locator('s-modal[data-method-dialog]');
  await review.locator('[data-free-taken]').waitFor();
  return { f, server, review };
}
const takenText =
  'Free covers customization for one product, and that is now “Spare Cap”. To publish this product, choose it for Free or upgrade in Billing.';

test('Free: the publish dialog says beforehand that another product holds Free, and choosing makes room', {
  timeout: 45000,
}, async (t) => {
  const { f, server, review } = await openTaken(t, () => ({ status: 200, json: { selected: true } }));
  await review.getByText(takenText, { exact: true }).waitFor();
  assert.equal(await review.getByText('Shoppers will be able to', { exact: false }).count(), 0, 'no promise');
  await review.getByRole('link', { name: 'See plans in Billing' }).waitFor();
  const publish = review.locator('s-button[slot="primary-action"]');
  assert.equal(await publish.evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled), true);
  await review.getByRole('button', { name: 'Choose this product for Free', exact: true }).click();
  await review.waitFor({ state: 'detached' });
  await dialog(f.page).getByText('If “Spare Cap” still has customization on', { exact: false }).waitFor();
  await dialog(f.page).getByRole('button', { name: 'Use this product', exact: true }).click();
  await f.page.getByText('This product is now your Free product. You can publish it.', { exact: true }).waitFor();
  assert.deepEqual(server.choices, ['999']);
  // The same dialog now asks to publish.
  await openReview(f.page);
  await review.getByText('Shoppers will be able to', { exact: false }).waitFor();
  assert.equal(await publish.evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled), false);
  assert.equal(server.publishes, 0);
});

test('Free: a choice from the publish dialog that is refused says why, and cancelling it says nothing', {
  timeout: 45000,
}, async (t) => {
  const { f, review } = await openTaken(t, () => ({
    status: 403,
    json: { error: 'Store owner access required', code: 'STORE_OWNER_REQUIRED' },
  }));
  const choose = review.getByRole('button', { name: 'Choose this product for Free', exact: true });
  await choose.click();
  await dialog(f.page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog(f.page).waitFor({ state: 'hidden' });
  assert.equal(await f.page.getByText(takenText, { exact: false }).count(), 0);
  await openReview(f.page);
  await choose.click();
  await dialog(f.page).getByRole('button', { name: 'Use this product', exact: true }).click();
  const refusal = f.page.locator('s-banner[tone="critical"]').filter({ hasText: takenText });
  await refusal.getByText('Only the store owner can choose the Free product.', { exact: true }).waitFor();
});

const noneChosenText =
  'Free covers customization for one product, and you haven’t chosen it yet. To publish this product, choose it for Free or upgrade in Billing.';
test('Free: with no product chosen yet, the publish dialog and the confirmation speak of no holder', {
  timeout: 45000,
}, async (t) => {
  let owner = false;
  const { f, server, review } = await openTaken(
    t,
    () =>
      owner
        ? { status: 200, json: { selected: true } }
        : { status: 403, json: { error: 'Store owner access required', code: 'STORE_OWNER_REQUIRED' } },
    null,
  );
  await review.getByText(noneChosenText, { exact: true }).waitFor();
  const publish = review.locator('s-button[slot="primary-action"]');
  assert.equal(await publish.evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled), true);
  await review.getByRole('button', { name: 'Choose this product for Free', exact: true }).click();
  await review.waitFor({ state: 'detached' });
  const confirm = dialog(f.page).getByRole('button', { name: 'Use this product', exact: true });
  await confirm.waitFor();
  assert.equal(await dialog(f.page).getByText('still has customization on', { exact: false }).count(), 0);
  await confirm.click();
  // The refusal's banner names no holder either.
  const refusal = f.page.locator('s-banner[tone="critical"]').filter({ hasText: noneChosenText });
  await refusal.getByText('Only the store owner can choose the Free product.', { exact: true }).waitFor();
  assert.equal(await f.page.getByText('that is now another product', { exact: false }).count(), 0);
  owner = true;
  await refusal.getByRole('button', { name: 'Choose this product for Free', exact: true }).click();
  await confirm.click();
  await f.page.getByText('This product is now your Free product. You can publish it.', { exact: true }).waitFor();
  assert.deepEqual(server.choices, [null, null]);
});
