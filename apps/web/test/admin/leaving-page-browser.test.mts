import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { Page, Route } from 'playwright';
import { purchaseId } from './support/purchase-route.mts';
import { editName, fixture, hostSave, storedIntent, unsettledSave } from './support/selected-browser.mts';

// Built admin UI. Firefox cancels a page's requests as soon as a navigation starts, while the page is still on screen
// until the next one answers. Chromium does not, so these tests cancel the requests themselves at that moment.
type Cancelled = 'fetch' | 'token';
const next = '/admin/settings/billing';

/**
 * Opens `path` with its reads or their session tokens unanswered. `cancel` fails the reads, also one that the page only
 * starts after it; tokens fail on leaving.
 */
async function openWaiting(t: TestContext, path: string, kind: Cancelled) {
  const f = await fixture(t);
  const reads: Route[] = [];
  let cancelled = false;
  if (kind === 'token')
    await f.page.addInitScript(() => {
      const waiting: ((error: Error) => void)[] = [];
      window.shopify.idToken = () => new Promise((_resolve, reject) => waiting.push(reject));
      Object.assign(window, { waitingTokens: () => waiting.length });
      // Playwright cannot run script in a page that is being left, so the page does this itself.
      addEventListener('beforeunload', () =>
        setTimeout(() => {
          for (const reject of waiting.splice(0)) reject(new Error('The host went away'));
        }, 50),
      );
    });
  else await f.page.route('**/api/**', (route) => (cancelled ? route.abort('aborted') : void reads.push(route)));
  await f.page.goto(`${f.base}${path}?locale=en`);
  if (kind === 'token') await f.page.waitForFunction(() => Reflect.get(window, 'waitingTokens')() > 0);
  else while (!reads.length) await f.page.waitForTimeout(20);
  return {
    ...f,
    cancel: () => {
      cancelled = true;
      return Promise.all(reads.splice(0).map((route) => route.abort('aborted')));
    },
  };
}
/** Starts a navigation whose answer is held, as on a slow connection. */
async function startLeaving(page: Page) {
  let answer: Route | undefined;
  await page.route(`**${next}`, (route) => {
    answer = route;
  });
  const requested = page.waitForRequest(`**${next}`);
  await page.evaluate((href) => void setTimeout(() => location.assign(href)), next);
  await requested;
  return () => answer;
}

const pages = [
  { name: 'Orders', path: '/admin/orders', failure: "Couldn't load orders" },
  { name: 'Products', path: '/admin/products', failure: 'Products could not be loaded' },
  { name: 'Methods', path: '/admin/methods', failure: 'Methods could not be loaded.' },
  { name: 'Home', path: '/admin/home', failure: 'Orders couldn’t be loaded' },
  { name: 'Settings', path: '/admin/settings', failure: 'This setting couldn’t be loaded.' },
  { name: 'Translations', path: '/admin/settings/translations', failure: 'Translations couldn’t load' },
  { name: 'The order page', path: `/admin/orders/${purchaseId}`, failure: 'Could not load the order. Try again.' },
];

for (const { name, path, failure } of pages) {
  for (const kind of ['fetch', 'token'] as const)
    test(`${name} shows no load failure for a ${kind} cancelled because the merchant leaves`, {
      timeout: 30000,
    }, async (t) => {
      const f = await openWaiting(t, path, kind);
      const answer = await startLeaving(f.page);
      await f.cancel();
      // The failure used to appear within a few frames and stay until the next page arrived.
      await f.page.waitForTimeout(1000);
      // Playwright reads a page only when no navigation is pending; an empty answer ends it on the same page.
      await answer()?.fulfill({ status: 204 });
      assert.equal(await f.page.getByText(failure).count(), 0);
      assert.equal(new URL(f.page.url()).pathname, path);
    });
  test(`${name} shows a load failure at once when the merchant stays`, { timeout: 30000 }, async (t) => {
    const f = await openWaiting(t, path, 'fetch');
    await f.cancel();
    await f.page.getByText(failure).first().waitFor({ timeout: 2000 });
  });
}

test('A navigation that leads nowhere, such as a download, still ends in the load failure', {
  timeout: 30000,
}, async (t) => {
  const f = await openWaiting(t, '/admin/orders', 'fetch');
  const answer = await startLeaving(f.page);
  await f.cancel();
  await answer()?.fulfill({ status: 204 });
  await f.page.getByText("Couldn't load orders").waitFor({ timeout: 7000 });
});

test('A save without an answer after a cancelled "Leave page?" still reports its unknown outcome', {
  timeout: 40000,
}, async (t) => {
  const f = await fixture(t, { loseSaveReply: true });
  await f.open();
  await editName(f.page, 'Left chest');
  const asked = f.page.waitForEvent('dialog');
  await f.page.evaluate((href) => void setTimeout(() => location.assign(href)), next);
  await (await asked).dismiss();
  await hostSave(f.page);
  // The first failure is held back while the page may be leaving; then the save is sent once more.
  await unsettledSave(f.page).waitFor({ timeout: 12000 });
  assert.equal(f.mutations.length, 2);
  assert.ok(await storedIntent(f.page), 'the unresolved save keeps its identity');
});
