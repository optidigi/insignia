import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { browserFixture, preferences, routePolaris } from './support/selected-browser.mts';

/** Built Settings page against a synthetic preferences service: the "Email customers about missing artwork" switch. */

type Scenario = {
  enabled?: boolean;
  canEdit?: boolean;
  /** How the next save answers: saved (default), a server error, or a version conflict after another change. */
  save?: 'saved' | 'error' | 'conflict';
  /** Answers for the next saves, before falling back to `save`. */
  saveOutcomes?: ('saved' | 'error')[];
  /** Holds each save's answer until the test releases it. */
  hold?: { release?: () => void };
  /** Without Shopify's toast (no host), the page confirms in its own status text. */
  noToast?: boolean;
  readFails?: boolean;
  saves?: { key: string | null; body: unknown }[];
  locale?: string;
  unavailableLocale?: string;
};

async function openSettings(t: Parameters<typeof browserFixture>[0], scenario: Scenario = {}): Promise<Page> {
  const { source, server, browser } = await browserFixture(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'Settings must not throw unhandled browser errors'));
  await page.addInitScript((noToast) => {
    const toasts: string[] = [];
    Object.assign(window, { insigniaToasts: toasts });
    window.shopify = {
      config: { shop: 'selected-browser.myshopify.com' },
      idToken: async () => 'synthetic-settings',
      ...(!noToast && { toast: { show: (message: string) => toasts.push(message) } }),
    } as typeof window.shopify;
  }, scenario.noToast === true);
  await routePolaris(page, source);
  await page.route('https://cdn.shopify.com/shopifycloud/app-bridge.js', (route) => route.fulfill({ body: '' }));
  await page.route('https://cdn.shopify.com/static/fonts/**', (route) => route.fulfill({ body: '' }));
  if (scenario.unavailableLocale) {
    await page.route(`**/admin-${scenario.unavailableLocale}.*.js`, (route) => route.abort());
  }
  let view = {
    ...preferences,
    canEdit: scenario.canEdit ?? true,
    notificationsVersion: '3',
    notifications: { customerArtworkEmail: scenario.enabled ?? true },
  };
  await page.route('**/api/admin/preferences', async (route) => {
    const request = route.request();
    if (request.method() !== 'GET' && scenario.hold)
      await new Promise<void>((resolve) => {
        if (scenario.hold) scenario.hold.release = resolve;
      });
    if (request.method() === 'GET')
      return scenario.readFails
        ? route.fulfill({ status: 503, json: { error: 'Store preferences unavailable' } })
        : route.fulfill({ json: view });
    const body = request.postDataJSON() as { notifications: { customerArtworkEmail: boolean } };
    scenario.saves?.push({ key: request.headers()['idempotency-key'] ?? null, body });
    const outcome = scenario.saveOutcomes?.shift() ?? scenario.save;
    if (outcome === 'error') return route.fulfill({ status: 503, json: { error: 'Store preferences unavailable' } });
    if (outcome === 'conflict') {
      // Another staff member already turned it off.
      view = { ...view, notificationsVersion: '4', notifications: { customerArtworkEmail: false } };
      return route.fulfill({
        status: 409,
        json: { kind: 'conflict', message: 'Store preferences changed. Reload before saving again.' },
      });
    }
    view = {
      ...view,
      notificationsVersion: String(Number(view.notificationsVersion) + 1),
      notifications: body.notifications,
    };
    return route.fulfill({ json: { kind: 'saved', preferences: view } });
  });
  await page.goto(`${server.base}/admin/settings${scenario.locale ? `?locale=${scenario.locale}` : ''}`);
  return page;
}

const emailSwitch = (page: Page, name = 'Email customers about missing artwork') =>
  // Polaris renders the switch as a native checkbox in its shadow root.
  page.getByRole('checkbox', { name, exact: true });

test('the store choice is on by default and turning it off saves only that choice', { timeout: 30000 }, async (t) => {
  const saves: { key: string | null; body: unknown }[] = [];
  const page = await openSettings(t, { saves });
  // The section host has no box of its own; its heading is drawn by Polaris.
  await page.locator('s-section[heading="Customer emails"]').waitFor({ state: 'attached' });
  const control = emailSwitch(page);
  await control.click({ trial: true });
  assert.equal(await control.isChecked(), true);
  await page.getByText('open the order and copy the customer upload link', { exact: false }).waitFor();
  await control.click();
  await page.waitForFunction(() => {
    const host = document.querySelector('#customer-artwork-email') as (HTMLElement & { disabled?: boolean }) | null;
    return host && !host.disabled;
  });
  assert.equal(await control.isChecked(), false);
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0]?.body, {
    action: 'notifications',
    authority: preferences.authority,
    expectedVersion: '3',
    notifications: { customerArtworkEmail: false },
  });
  assert.match(saves[0]?.key ?? '', /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/);
  assert.equal(
    await page
      .getByRole('status')
      .filter({ hasText: /couldn’t|changed/ })
      .count(),
    0,
  );
});

test('a failed save puts the switch back and says so', { timeout: 30000 }, async (t) => {
  const page = await openSettings(t, { save: 'error' });
  const control = emailSwitch(page);
  await control.click({ trial: true });
  await control.click();
  await page.getByText('Your change couldn’t be saved. Try again.', { exact: true }).waitFor();
  assert.equal(await control.isChecked(), true, 'The confirmed store choice is shown again');
});

test('a change made elsewhere is shown instead of the attempted one', { timeout: 30000 }, async (t) => {
  const page = await openSettings(t, { save: 'conflict' });
  const control = emailSwitch(page);
  await control.click({ trial: true });
  await control.click();
  await page
    .getByText('This setting was changed somewhere else. The current setting is shown.', { exact: true })
    .waitFor();
  await page.waitForFunction(() => {
    const host = document.querySelector('#customer-artwork-email') as (HTMLElement & { disabled?: boolean }) | null;
    return host && !host.disabled;
  });
  assert.equal(await control.isChecked(), false, 'The re-read store choice is shown');
});

test('staff without edit access see the choice but cannot change it', { timeout: 30000 }, async (t) => {
  const page = await openSettings(t, { canEdit: false, enabled: false });
  await page.getByText('Only staff who can edit Insignia can change this.', { exact: false }).waitFor();
  const control = emailSwitch(page);
  assert.equal(await control.isChecked(), false);
  assert.equal(await control.isDisabled(), true);
});

test('an unreadable store choice is explained instead of guessed', { timeout: 30000 }, async (t) => {
  const page = await openSettings(t, { readFails: true });
  await page.getByText('This setting couldn’t be loaded. Reload the page to try again.', { exact: true }).waitFor();
  assert.equal(await emailSwitch(page).count(), 0);
});

test('the choice reads in the merchant language', { timeout: 30000 }, async (t) => {
  const page = await openSettings(t, { locale: 'nl' });
  // The section host has no box of its own; its heading is drawn by Polaris.
  await page.locator('s-section[heading="E-mails aan klanten"]').waitFor({ state: 'attached' });
  const control = emailSwitch(page, 'Klanten mailen als er een ontwerp ontbreekt');
  await control.click({ trial: true }); // enabled once the store choice is read
  assert.equal(await control.isChecked(), true);
});

test('changing app language downloads its catalog and keeps the current language if the next catalog is unavailable', {
  timeout: 30000,
}, async (t) => {
  const page = await openSettings(t, { locale: 'en' });
  const catalog = page.waitForResponse((response) => /\/admin-nl\.[^/]+\.js$/.test(new URL(response.url()).pathname));
  await page.getByRole('combobox', { name: 'App language', exact: true }).selectOption('nl');
  assert.equal((await catalog).ok(), true);
  await emailSwitch(page, 'Klanten mailen als er een ontwerp ontbreekt').waitFor();
  await page.route('**/admin-de.*.js', (route) => route.abort());
  await page.getByRole('combobox', { name: 'Apptaal', exact: true }).selectOption('de');
  await page.getByText('De taal kon niet worden gewijzigd. Probeer het opnieuw.', { exact: true }).waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), 'nl');
  assert.equal(await page.evaluate(() => localStorage.getItem('insignia.admin.language.v1')), 'nl');
});

test('an unavailable first catalog leaves Settings usable in English', { timeout: 30000 }, async (t) => {
  const page = await openSettings(t, { locale: 'de', unavailableLocale: 'de' });
  await emailSwitch(page).click({ trial: true });
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
});

const toasts = (page: Page) =>
  page.evaluate(() => (window as unknown as { insigniaToasts: string[] }).insigniaToasts.slice());
const status = (page: Page) => page.locator('[data-customer-email-status]');

test('a change shows Saving… while it is saved and Shopify confirms it once', { timeout: 30000 }, async (t) => {
  const hold: { release?: () => void } = {};
  const page = await openSettings(t, { hold });
  const control = emailSwitch(page);
  await control.click({ trial: true });
  // Screen readers hear the progress because the polite status region exists before its text changes.
  await status(page).waitFor({ state: 'attached' });
  assert.equal(await status(page).getAttribute('role'), 'status');
  assert.equal((await status(page).innerText()).trim(), '');
  const region = await status(page).elementHandle();
  await control.click();
  await status(page).filter({ hasText: 'Saving…' }).waitFor();
  assert.equal(await region?.evaluate((node) => node.isConnected), true, 'the same live region announces each change');
  assert.equal(await control.isDisabled(), true, 'one save at a time');
  assert.deepEqual(await toasts(page), []);
  hold.release?.();
  await page.waitForFunction(() => (window as unknown as { insigniaToasts: string[] }).insigniaToasts.length === 1);
  assert.deepEqual(await toasts(page), ['Setting saved.']);
  assert.equal((await status(page).innerText()).trim(), '', 'the toast is the confirmation');
  assert.equal(await control.isChecked(), false);
  // Keyboard users keep their place on the switch after the save.
  await page.waitForFunction(() => document.activeElement?.id === 'customer-artwork-email');
});

test('without Shopify toast the page confirms the save in its own status text', { timeout: 30000 }, async (t) => {
  const page = await openSettings(t, { noToast: true });
  const control = emailSwitch(page);
  await control.click({ trial: true });
  await control.click();
  await status(page).filter({ hasText: 'Setting saved.' }).waitFor();
});

test('a failed save offers Try again, which resumes only the unresolved change', { timeout: 30000 }, async (t) => {
  const saves: { key: string | null; body: unknown }[] = [];
  const scenario: Scenario = { save: 'error', saves };
  const page = await openSettings(t, scenario);
  const control = emailSwitch(page);
  await control.click({ trial: true });
  await control.click();
  await page.getByText('Your change couldn’t be saved. Try again.', { exact: true }).waitFor();
  assert.deepEqual(await toasts(page), []);
  // The resumed write saves; any further new write would fail, so a second write would report a false failure.
  scenario.saveOutcomes = ['saved'];
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await page.waitForFunction(() => (window as unknown as { insigniaToasts: string[] }).insigniaToasts.length === 1);
  assert.equal(await control.isChecked(), false);
  assert.equal(await page.getByText('Your change couldn’t be saved. Try again.', { exact: true }).count(), 0);
  // The retry button leaves with its banner; focus returns to the switch instead of the document.
  await page.waitForFunction(() => document.activeElement?.id === 'customer-artwork-email');
  // Try again resends the unresolved first write with its original key, and nothing else.
  assert.deepEqual(
    saves.map((save) => (save.body as { notifications: unknown }).notifications),
    [{ customerArtworkEmail: false }, { customerArtworkEmail: false }],
  );
  assert.equal(saves[1]?.key, saves[0]?.key);
});
