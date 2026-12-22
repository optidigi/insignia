import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { draft, editName, fixture, hostSave } from './support/selected-browser.mts';

// Built selected UI + real Polaris: a new store's Function wait (spec §6.2) is said before any publish.
// As shown: rounded up to a whole minute.
const time = (at: Date) => {
  const shown = Math.ceil(at.getTime() / 60_000) * 60_000;
  const zone = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
    .formatToParts(shown)
    .find((part) => part.type === 'timeZoneName')?.value;
  return `${new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(shown)} ${zone}`;
};
const publishButton = (page: Page) => page.locator('s-button[slot="primary-action"]').filter({ hasText: /^Publish$/ });

test('the editor says when a new store can publish as soon as it opens, before any publish', {
  timeout: 30000,
}, async (t) => {
  const readyAt = new Date(Date.now() + 20 * 60_000);
  const f = await fixture(t, { storePreparingUntil: readyAt.toISOString() });
  await f.open();
  const notice = f.page.locator('s-banner[tone="info"][data-store-preparing]');
  await notice.waitFor();
  assert.equal(
    (await notice.innerText()).trim(),
    `Your store is still being set up for product customization: Shopify needs some time to start Insignia in your cart and checkout. You can publish from ${time(readyAt)}.`,
  );
  assert.equal(await f.page.getByText(/nothing was published/).count(), 0);
  // A publish now would be refused (T1-2): the review opens and says so, and cannot be confirmed.
  await publishButton(f.page).evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  assert.match(await modal.locator('[data-publish-wait]').innerText(), /You can publish from /);
  const confirm = modal.locator('s-button[slot="primary-action"]');
  assert.equal(await confirm.evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled), true);
  assert.equal(f.mutations.length, 0);
});

test('during the wait the publish review still lists what is left to set up', { timeout: 30000 }, async (t) => {
  const initialDraft = structuredClone(draft);
  const placement = initialDraft.selectedSetup?.product.views[0]?.placements[0];
  assert.ok(placement);
  placement.name = '';
  const f = await fixture(t, {
    initialDraft,
    storePreparingUntil: new Date(Date.now() + 20 * 60_000).toISOString(),
  });
  await f.open();
  await publishButton(f.page).evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const modal = f.page.locator('s-modal').filter({ hasText: 'Finish setup' });
  assert.match(await modal.locator('[data-publish-wait]').innerText(), /You can publish from /);
  await modal.getByRole('button', { name: 'Edit placement name', exact: true }).waitFor();
});

test('the editor of a product that is not published starts the wait and says it when it opens', {
  timeout: 30000,
}, async (t) => {
  const readyAt = new Date(Date.now() + 30 * 60_000);
  const f = await fixture(t);
  await f.page.route('**/api/admin/products/111/config', (route) =>
    route.request().method() === 'POST' && route.request().postDataJSON().action === 'prepare'
      ? route.fulfill({ json: { storePreparingUntil: readyAt.toISOString() } })
      : route.fallback(),
  );
  await f.open();
  const notice = f.page.locator('s-banner[tone="info"][data-store-preparing]');
  await notice.waitFor();
  assert.ok((await notice.innerText()).includes(`You can publish from ${time(readyAt)}.`));
  assert.equal(f.mutations.length, 0);
});

// The answer the editor asked for when it opened may still be out, or have failed.
test('the first publish review asks for a wait the editor does not know, before it can be confirmed', {
  timeout: 30000,
}, async (t) => {
  const readyAt = new Date(Date.now() + 30 * 60_000);
  const f = await fixture(t);
  let answer: (() => void) | undefined;
  const asked = new Promise<void>((resolve) => {
    void f.page.route('**/api/admin/products/111/config', async (route) => {
      if (route.request().method() !== 'POST' || route.request().postDataJSON().action !== 'prepare')
        return route.fallback();
      await new Promise<void>((release) => {
        answer = release;
        resolve();
      });
      return route.fulfill({ json: { storePreparingUntil: readyAt.toISOString() } });
    });
  });
  await f.open();
  await publishButton(f.page).evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  const confirm = modal.locator('s-button[slot="primary-action"]');
  const disabled = () => confirm.evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled);
  await asked;
  assert.equal(await disabled(), true, 'while the answer is out');
  answer?.();
  await modal.locator('[data-publish-wait]').waitFor();
  assert.ok((await modal.locator('[data-publish-wait]').innerText()).includes(time(readyAt)));
  assert.equal(await disabled(), true);
  // The editor's status read does not know it either; the answer stays.
  await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
  await f.page.locator('s-banner[data-store-preparing]').waitFor();
  assert.equal(f.mutations.length, 0);
});

test('when that check fails the publish can still be confirmed, and its refusal says when it can publish', {
  timeout: 30000,
}, async (t) => {
  const readyAt = new Date(Date.now() + 30 * 60_000);
  const f = await fixture(t);
  await f.page.route('**/api/admin/products/111/config', (route) => {
    const action = route.request().method() === 'POST' ? route.request().postDataJSON().action : null;
    if (action === 'prepare') return route.abort('timedout');
    if (action !== 'publish') return route.fallback();
    return route.fulfill({
      status: 422,
      json: {
        kind: 'invalid',
        code: 'STORE_PREPARING',
        noEffect: true,
        readyAt: readyAt.toISOString(),
        message: 'Your store is getting ready for customization.',
      },
    });
  });
  await f.open();
  await publishButton(f.page).evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  const confirm = modal.getByRole('button', { name: 'Publish', exact: true });
  await confirm.click({ trial: true });
  assert.equal(await modal.locator('[data-publish-wait]').count(), 0, 'nothing is claimed about a wait');
  await confirm.click();
  await modal.waitFor({ state: 'hidden' });
  const refusal = f.page.locator('[data-refusal-notice]');
  await refusal.waitFor();
  assert.ok((await refusal.innerText()).includes(`You can publish again from ${time(readyAt)}.`));
});

test('the editor shows no setup notice once the wait has passed or when the store is ready', {
  timeout: 30000,
}, async (t) => {
  for (const storePreparingUntil of [new Date(Date.now() - 60_000).toISOString(), undefined]) {
    const f = await fixture(t, storePreparingUntil ? { storePreparingUntil } : {});
    await f.open();
    await f.page.getByRole('textbox', { name: /^Placement name/ }).waitFor();
    assert.equal(await f.page.locator('[data-store-preparing]').count(), 0, String(storePreparingUntil));
    assert.equal(await f.page.getByText(/still being set up/).count(), 0);
  }
});

test('after the first draft save starts a new store’s setup, the notice appears without a reload', {
  timeout: 45000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.clock.install();
  await f.open();
  // Counted from before the save, so a status read at any point after the wait is named is seen.
  let counting = false;
  let rereads = 0;
  f.page.on('request', (request) => {
    if (counting && request.method() === 'GET' && request.url().endsWith('/api/admin/products/111/config')) rereads++;
  });
  await editName(f.page, 'First save');
  const saved = f.page.waitForResponse((entry) => entry.request().method() === 'PUT');
  await hostSave(f.page);
  assert.equal((await saved).status(), 200);
  const notice = f.page.locator('s-banner[tone="info"][data-store-preparing]');
  assert.equal(await notice.count(), 0, 'The save answered before background creation started');
  // The draft save started Function creation in the background; the editor's next status read names the wait.
  const readyAt = new Date(Date.now() + 35 * 60_000);
  f.setStorePreparingUntil(readyAt.toISOString());
  counting = true;
  await f.page.evaluate(() => Object.assign(window, { samePageForTest: true }));
  // The idle status read runs every 30 s; a tick that finds the save still settling skips, so allow a few.
  for (let tick = 0; tick < 3 && (await notice.count()) === 0; tick++) {
    await f.page.clock.runFor(31_000);
    await notice.waitFor({ timeout: 3000 }).catch(() => undefined);
  }
  assert.ok(rereads > 0, 'The notice came from the background status read, not a reload');
  await notice.waitFor();
  assert.equal(
    (await notice.innerText()).trim(),
    `Your store is still being set up for product customization: Shopify needs some time to start Insignia in your cart and checkout. You can publish from ${time(readyAt)}.`,
  );
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'First save');
  assert.equal(await f.page.evaluate(() => 'samePageForTest' in window), true, 'No reload');
});

// Blind review (staging, 2026-12-14): with the setup notice shown, the canvas's Measure image button sat below the
// viewport. The editor was one viewport high beneath the host's notices, so the page scrolled by the notice's height.
for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
]) {
  test(`the canvas controls stay in view at ${viewport.width}×${viewport.height}, with or without the setup notice`, {
    timeout: 45000,
  }, async (t) => {
    for (const storePreparingUntil of [new Date(Date.now() + 20 * 60_000).toISOString(), undefined]) {
      const f = await fixture(t, storePreparingUntil ? { storePreparingUntil } : {});
      await f.page.setViewportSize(viewport);
      await f.open();
      if (storePreparingUntil) await f.page.locator('[data-store-preparing]').waitFor();
      const ruler = f.page.locator('.placement-canvas-ruler');
      await ruler.waitFor();
      const zoom = f.page.locator('.placement-zoom-controls');
      const label = storePreparingUntil ? 'with the notice' : 'without the notice';
      for (const control of [ruler, zoom]) {
        const box = await control.boundingBox();
        assert.ok(box, label);
        assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, `${label}: ${JSON.stringify(box)}`);
      }
      assert.deepEqual(
        await f.page.evaluate(() => ({ scrollY, overflow: document.documentElement.scrollHeight - innerHeight })),
        { scrollY: 0, overflow: 0 },
        `${label}: the editor page does not scroll`,
      );
    }
  });
}

test('a wait that becomes known while the publish review is open is said there, and Publish waits', {
  timeout: 45000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.clock.install();
  await f.open();
  await publishButton(f.page).evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  await modal.waitFor();
  const wait = modal.locator('[data-publish-wait]');
  assert.equal(await wait.count(), 0);
  const readyAt = new Date(Date.now() + 35 * 60_000);
  f.setStorePreparingUntil(readyAt.toISOString());
  for (let tick = 0; tick < 3 && (await wait.count()) === 0; tick++) {
    await f.page.clock.runFor(31_000);
    await wait.waitFor({ timeout: 3000 }).catch(() => undefined);
  }
  assert.match(await wait.innerText(), /You can publish from /);
  const confirm = modal.locator('s-button[slot="primary-action"]');
  assert.equal(await confirm.evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled), true);
  assert.equal(f.mutations.length, 0);
});

// Staging 16, 21 December 2026: the publish saved the draft, and the saved view said that publishing isn't possible now.
// Nothing was unconfirmed, but the editor said so in red beside the setup notice, and Publish stayed off until a reload.
test('a publish that stops after its save because the store is still set up shows only when it can publish', {
  timeout: 45000,
}, async (t) => {
  const readyAt = new Date(Date.now() + 20 * 60_000);
  const f = await fixture(t);
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    if (route.request().method() !== 'GET' || !f.mutations.length) return route.fallback();
    const read = f.view();
    return route.fulfill({
      json: {
        ...read,
        storePreparingUntil: readyAt.toISOString(),
        config: {
          ...read.config,
          publishEligibility: { allowed: false, reason: 'Unavailable', refusalCode: 'PUBLICATION_UNAVAILABLE' },
        },
      },
    });
  });
  await f.open();
  await editName(f.page, 'Stopped after the save');
  await publishButton(f.page).evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  await modal.getByRole('button', { name: 'Publish', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  await f.page
    .locator('[data-refusal-notice]')
    .getByText(/You can publish again from /)
    .waitFor();
  assert.deepEqual(
    f.mutations.map(({ body }) => JSON.parse(body).action),
    ['save'],
    'no publish was sent',
  );
  assert.deepEqual(await f.page.locator('s-banner[tone="critical"]:visible').allInnerTexts(), []);
  assert.equal(await f.page.getByText(/still being set up/).count(), 1);
});

const refusalNotice = '[data-refusal-notice]';
/** The refusal banner has focus and is inside the viewport, and keeps focus a few frames later. */
async function refusalShown(page: Page, height: number) {
  await page.waitForFunction((selector) => document.activeElement?.matches(selector), refusalNotice);
  // Nothing (a closing review, a late re-render) takes focus back afterwards.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 200)))),
  );
  assert.equal(await page.evaluate((selector) => document.activeElement?.matches(selector), refusalNotice), true);
  const box = await page.locator(refusalNotice).boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= height, `In view: ${JSON.stringify(box)}`);
}
/** Scrolls to the bottom of a frame short enough that the editor's minimum height makes the page scroll. */
async function scrollDown(page: Page) {
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  assert.ok((await page.evaluate(() => scrollY)) > 0, 'The merchant is looking further down the page');
}
const short = { width: 1280, height: 480 };

// Blind review (staging, 2026-12-14): Publish › Publish during the store's setup closed the review and the refusal
// appeared at the top of the page, out of view, so nothing seemed to happen.
test('a publish refused while the store is set up brings its one explanation into view and focus, each time', {
  timeout: 45000,
}, async (t) => {
  const readyAt = new Date(Date.now() + 20 * 60_000);
  // The editor does not know the wait yet (a restart forgets it, spec §6.2), so Publish is enabled and refused.
  const f = await fixture(t, { shopifyModal: true });
  // Without the wait's notice above the editor the page is shorter, so the frame is too.
  const shorter = { width: 1280, height: 360 };
  await f.page.setViewportSize(shorter);
  let publishes = 0;
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (route.request().method() !== 'POST' || route.request().postDataJSON().action !== 'publish')
      return route.fallback();
    publishes++;
    return route.fulfill({
      status: 422,
      json: {
        kind: 'invalid',
        code: 'STORE_PREPARING',
        noEffect: true,
        readyAt: readyAt.toISOString(),
        message: 'Your store is getting ready for customization.',
      },
    });
  });
  await f.open();
  await editName(f.page, 'Refused while preparing');
  await f.page.locator('[data-shopify-host-save-bar]').waitFor({ state: 'attached' });
  const text = `Your store is still being set up for product customization, so nothing was published. You can publish again from ${time(readyAt)}.`;
  for (const attempt of [1, 2]) {
    // The merchant goes back to editing before trying again, so the second refusal has to move focus itself.
    await f.page.getByRole('textbox', { name: /^Placement name/ }).focus();
    await scrollDown(f.page);
    assert.equal(await f.page.evaluate((selector) => document.activeElement?.matches(selector), refusalNotice), false);
    await publishButton(f.page).evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
    const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
    await modal.getByRole('button', { name: 'Publish', exact: true }).click();
    await modal.waitFor({ state: 'hidden' });
    await refusalShown(f.page, shorter.height);
    assert.equal(publishes, attempt);
    assert.equal((await f.page.locator(refusalNotice).innerText()).trim(), text, `attempt ${attempt}`);
    assert.equal(
      await f.page.getByText(/still being set up/).count(),
      1,
      'One message: the refusal replaces the notice',
    );
  }
  assert.equal(publishes, 2);
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Refused while preparing');
});

test('a save refused from the save bar brings its explanation into view and focus', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { storePreparingUntil: new Date(Date.now() + 20 * 60_000).toISOString() });
  await f.page.setViewportSize(short);
  await f.page.route('**/api/admin/products/111/config', (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({
          status: 422,
          json: {
            kind: 'invalid',
            code: 'CONFIG_POLICY_INVALID',
            noEffect: true,
            message: 'Review the configuration validation errors before saving or publishing.',
            validationIssues: [{ path: 'placements', message: 'Placement uses a method that is not allowed' }],
          },
        })
      : route.fallback(),
  );
  await f.open();
  await editName(f.page, 'Refused save');
  await scrollDown(f.page);
  const response = f.page.waitForResponse((entry) => entry.request().method() === 'PUT');
  await hostSave(f.page);
  assert.equal((await response).status(), 422);
  await refusalShown(f.page, short.height);
  assert.match(
    await f.page.locator(refusalNotice).innerText(),
    /Insignia couldn’t accept this change\. Reload the page and try again\./,
  );
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Refused save');
});
