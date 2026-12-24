import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import type { Locator, Page } from 'playwright';
import type { PublicationState } from '../../src/shared/admin-view.ts';
import { busyWaits } from './support/busy-waits.mts';
import { required } from './support/fixtures.mts';
import {
  draft,
  editName,
  fixture,
  hostSave,
  includes,
  product,
  selectedConfigView,
  storedIntent,
} from './support/selected-browser.mts';

const effect =
  'Its views, placements, prices and uploaded photos are removed. You can’t undo this. The product stays in Shopify.';
const effectMany =
  'Their views, placements, prices and uploaded photos are removed. You can’t undo this. The products stay in Shopify.';
const orders = 'Orders you’ve already received keep their design, production sheet and downloads.';
const carts = 'Customized items already in carts can still be ordered for up to two days.';
const live =
  'This product is live, so customization is taken off first. Customers can then buy it normally, without customization. While Insignia makes the change, nobody can order it for a moment.';
const publishing =
  'This product is still being published or was just published, so nothing was changed. Open it to see its status, then try again.';
const stillLive =
  'Customization couldn’t be taken off. The product is still published and its setup is kept. You can try again.';
const unfinished =
  'Taking customization off didn’t finish. The setup is kept, but the product may be unavailable in your store. Open it to see what to do.';
const kept =
  'Customization is off, so customers can buy the product normally. The setup couldn’t be removed and is kept. Try again.';
const stopped =
  'Customization is still being taken off, and the setup is kept. To remove it too, try again in a moment.';
const changed = 'This setup was changed in the meantime, so it wasn’t removed. Check it, then try again.';
const stay = 'Keep this page open until it’s done. If you stop or leave, the setup is kept.';
const stayMany = 'Keep this page open until it’s done. If you stop or leave, the remaining setups are kept.';
const stayLive =
  'The product being changed may be without customization by then, or stay unavailable in your store until you open it and continue.';
const takingOff = 'Taking customization off. This can take a minute or two.';
const dialog = (page: Page) => page.locator('s-modal[data-method-dialog]');
const confirm = (page: Page) => dialog(page).locator('s-button[slot="primary-action"]');
/** The footer button; the dialog's own × is always named Close. */
const cancel = (page: Page, name = 'Cancel') =>
  dialog(page)
    .locator('s-button[slot="secondary-actions"]')
    .filter({ hasText: new RegExp(`^${name}$`) });
const progress = (page: Page) => dialog(page).getByRole('status');
const notice = (page: Page, tone: string) => page.locator(`s-page > div[tabindex="-1"] > s-banner[tone="${tone}"]`);
/** The reason a listed product's setup is still there. */
const reason = (within: Locator, title: string) =>
  within
    .locator('s-list-item')
    .filter({ hasText: title })
    .evaluate((item) => item.textContent?.replace(/^.*?: /, ''));

type Item = {
  title: string;
  state: PublicationState;
  inEffect: boolean;
  takingOff?: boolean;
  quiet?: boolean;
  /** The saved draft's version, also in the list. */
  version?: string;
  /** Removed on the server, whatever the page was told. */
  gone?: boolean;
  /** What the server does with a take-off or its continuation; by default it finishes at once. */
  takeOff?: (item: Item) => Promise<Answer | undefined> | Answer | undefined;
  /** Answers a removal instead of the server's own rule. */
  remove?: () => Answer | undefined;
};
type Answer = { status: number; json: object } | 'lost';
const blank = MerchantDraftSchema.parse({
  ...draft,
  methods: [],
  placements: [],
  pricingRules: [],
  labels: undefined,
  selectedSetup: undefined,
});
const finish = (item: Item) => Object.assign(item, { state: 'DRAFT', inEffect: false, takingOff: false, quiet: false });
const open = new Set<PublicationState>(['REMOTE_PENDING', 'HELD_ACTIVATION_PENDING', 'OPERATOR_HOLD']);

/** The Products page over a server that, like the real one, refuses to remove a setup in effect or being published. */
async function productsPage(
  t: TestContext,
  items: Record<string, Item>,
  scenario: Parameters<typeof fixture>[1] = {},
  { locale = 'en', clock = false } = {},
) {
  const f = await fixture(t, scenario);
  const sent: string[] = [];
  let listReads = 0;
  await f.page.route('**/api/admin/products?*', (route) => {
    listReads++;
    return route.fulfill({
      json: {
        products: Object.entries(items).map(([number, { title, state, inEffect, takingOff, version = '1' }]) => ({
          ...product,
          // Shoppers can't order it while the server works on it.
          status: takingOff && open.has(state) ? 'DRAFT' : 'ACTIVE',
          id: `gid://shopify/Product/${number}`,
          title,
          configurationSummary: {
            state: inEffect && state === 'ACTIVE' ? 'published' : 'draft',
            methods: ['Printing'],
            locations: ['Chest'],
            draftVersion: version,
            ...(inEffect ? { inEffect } : {}),
          },
        })),
        nextCursor: null,
      },
    });
  });
  await f.page.route('**/api/admin/products/*/config', async (route) => {
    const request = route.request();
    const number = required(new URL(request.url()).pathname.split('/')[4]);
    const item = required(items[number]);
    if (request.method() === 'GET') {
      const view = selectedConfigView(item.gone ? blank : draft, item.version ?? '1', true, 'ACTIVE', null);
      view.product = { ...view.product, id: `gid://shopify/Product/${number}`, title: item.title };
      Object.assign(required(view.config).publication, {
        state: item.state,
        activeRevisionId: item.inEffect ? 'revision-live' : null,
        requestKey: 'original:publish',
        sourceDraftVersion: '1',
        quiet: item.quiet ?? false,
        ...(item.inEffect ? { inEffect: true } : {}),
        ...(item.takingOff ? { takingOff: true } : {}),
      });
      return route.fulfill({ json: view });
    }
    const { action, draftVersion } = request.postDataJSON();
    sent.push(`${action} ${number}`);
    let answer: Answer | undefined;
    if (action === 'remove') {
      answer = item.remove?.();
      if (!answer && (item.inEffect || open.has(item.state))) answer = { status: 409, json: { error: 'Live' } };
      if (!answer && draftVersion !== (item.version ?? '1'))
        answer = { status: 409, json: { error: 'Changed', code: 'SETUP_CHANGED' } };
      if (!answer) {
        delete items[number];
        answer = { status: 200, json: { removed: true } };
      }
    } else {
      answer = item.takeOff ? await item.takeOff(item) : void finish(item);
      answer ??= { status: 202, json: { kind: 'accepted', state: item.state, revisionId: 'revision-off' } };
    }
    return answer === 'lost' ? route.abort('connectionreset') : route.fulfill(answer);
  });
  if (clock) await f.page.clock.install();
  await f.page.goto(`${f.base}/admin/products?locale=${locale}`);
  await f.page.locator('.product-resource-identity s-link').first().waitFor();
  const checkbox = (title: string) => f.page.getByRole('checkbox', { name: `Select ${title}`, exact: true });
  return {
    page: f.page,
    sent,
    listReads: () => listReads,
    checkbox,
    button: f.page.locator('.resource-selection-desktop').getByRole('button', { name: 'Remove setup', exact: true }),
    async select(...titles: string[]) {
      for (const title of titles) await checkbox(title).check();
    },
  };
}
const liveItem = (title: string, rest: Partial<Item> = {}): Item => ({
  title,
  state: 'ACTIVE',
  inEffect: true,
  ...rest,
});
const draftItem = (title: string, rest: Partial<Item> = {}): Item => ({
  title,
  state: 'DRAFT',
  inEffect: false,
  ...rest,
});

test('the Products list removes the setup of a product that isn’t live, and says why when it can’t', {
  timeout: 60_000,
}, async (t) => {
  let answer: Answer | undefined = { status: 503, json: { error: 'Refused' } };
  const f = await productsPage(
    t,
    { 111: draftItem('Tee', { remove: () => answer }), 222: draftItem('Hoodie') },
    { billing: { includedProducts: includes('111') } },
  );
  const passWaits = await busyWaits(f.page);
  await f.select('Tee');
  const attempt = async () => {
    await f.button.click();
    await confirm(f.page).click();
    await passWaits(cancel(f.page, 'Close'));
    const text = await reason(dialog(f.page), 'Tee');
    await cancel(f.page, 'Close').click();
    await dialog(f.page).waitFor({ state: 'detached' });
    assert.equal(await reason(notice(f.page, 'warning'), 'Tee'), text, 'the page keeps the explanation');
    assert.equal(await f.checkbox('Tee').isChecked(), true, 'it stays selected');
    return text;
  };
  await f.button.click();
  for (const text of [
    effect,
    orders,
    'This product keeps its place in your plan until the store owner chooses other products.',
  ])
    await dialog(f.page).getByText(text, { exact: true }).waitFor();
  assert.equal(await dialog(f.page).getByText('Customization', { exact: false }).count(), 0);
  await cancel(f.page).click();
  await dialog(f.page).waitFor({ state: 'detached' });
  assert.deepEqual(f.sent, [], 'nothing before the merchant confirms');
  await f.button.and(f.page.locator(':focus')).waitFor();

  assert.equal(await attempt(), 'The setup couldn’t be removed. Try again.');
  // A busy Shopify answers 409 as well, but says nothing about this product.
  answer = { status: 409, json: { error: 'Shopify is busy', code: 'BUSY' } };
  assert.equal(await attempt(), 'Shopify is busy right now, so nothing was changed. Wait a few seconds and try again.');
  // Published in another tab meanwhile: customization is not taken off without asking.
  answer = { status: 409, json: { error: 'Live' } };
  assert.equal(await attempt(), publishing);
  assert.deepEqual(f.sent, Array(5).fill('remove 111'), 'a busy Shopify is asked three times');

  // An answer that got lost is asked for again.
  let lost = false;
  answer = undefined;
  const removal = f.page.waitForRequest((request) => request.postData()?.includes('remove') === true);
  await f.page.route('**/api/admin/products/111/config', (route) => {
    if (lost) return route.fallback();
    lost = true;
    return route.abort('connectionreset');
  });
  await f.button.click();
  await confirm(f.page).click();
  const key = (await removal).headers()['idempotency-key'];
  assert.match(required(key), /^[0-9a-f-]{36}$/);
  await notice(f.page, 'success').getByText('1 setup removed.', { exact: true }).waitFor();
  await f.page.getByRole('link', { name: 'Tee', exact: true }).waitFor({ state: 'detached' });
  await f.page.getByRole('link', { name: 'Hoodie', exact: true }).waitFor();
  await f.page.locator('div[tabindex="-1"]:focus').getByText('1 setup removed.').waitFor();
});

test('one confirmation takes a live product’s customization off, waits until that has finished and then removes its setup', {
  timeout: 60_000,
}, async (t) => {
  const answered = Promise.withResolvers<void>();
  const tee = liveItem('Tee', {
    // Its answer is lost, and Shopify still works on it: only the later reads show that it finished.
    async takeOff(item) {
      await answered.promise;
      Object.assign(item, { state: 'HELD_ACTIVATION_PENDING', takingOff: true });
      return 'lost' as const;
    },
  });
  const f = await productsPage(t, { 111: tee });
  await f.select('Tee');
  await f.page.setViewportSize({ width: 390, height: 844 });
  await f.page
    .locator('#products-mobile-selection-actions s-button')
    .filter({ hasText: /^Remove setup$/ })
    .evaluate((button: HTMLElement) => button.click());
  for (const text of [live, effect, `${orders} ${carts}`])
    await dialog(f.page).getByText(text, { exact: true }).waitFor();
  assert.deepEqual(f.sent, []);
  await confirm(f.page).click();
  await progress(f.page).getByText(`Removing the setup. ${takingOff}`, { exact: true }).waitFor();
  await progress(f.page).getByText(`${stay} ${stayLive}`, { exact: true }).waitFor();
  assert.equal(await progress(f.page).evaluate((element) => element === document.activeElement), true);
  assert.equal(
    await f.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    true,
  );
  assert.equal(await confirm(f.page).count(), 0);
  answered.resolve();
  const read = () =>
    f.page.waitForResponse(
      (response) => response.request().method() === 'GET' && response.url().endsWith('/111/config'),
    );
  await read();
  assert.deepEqual(f.sent, ['take-off 111'], 'nothing is removed while it is still being taken off');
  finish(tee);
  await notice(f.page, 'success').getByText('1 setup removed.', { exact: true }).waitFor();
  assert.deepEqual(f.sent, ['take-off 111', 'remove 111']);
});

test('several products go one after another; what fails is named, kept and stays selected', {
  timeout: 60_000,
}, async (t) => {
  const undone = Promise.withResolvers<void>();
  const f = await productsPage(
    t,
    {
      111: draftItem('Tee'),
      222: liveItem('Hoodie', {
        // Stopped before any product field was written: the server puts the product back as it was.
        async takeOff(item) {
          await undone.promise;
          Object.assign(item, { state: 'ABANDONED_RESTORED', takingOff: true });
          return { status: 503, json: { error: 'Unavailable' } };
        },
      }),
      333: liveItem('Cap'),
      444: liveItem('Bag', { state: 'REMOTE_PENDING' }),
      555: draftItem('Mug'),
    },
    { billing: { includedProducts: includes('333') } },
  );
  await f.page.getByRole('checkbox', { name: 'Select all shown products on this page' }).first().check();
  const chips = f.page.locator('.resource-selection-desktop button');
  assert.deepEqual(
    await chips.allInnerTexts(),
    ['Choose products', 'Download summary', 'Remove setup'],
    'the preview is for one product',
  );
  await f.button.click();
  assert.equal(await dialog(f.page).getAttribute('heading'), 'Remove the setup of 5 products?');
  assert.deepEqual(await dialog(f.page).locator('s-list-item').allInnerTexts(), ['Tee', 'Hoodie', 'Cap', 'Bag', 'Mug']);
  for (const text of [
    '3 of these 5 products are live, so their customization is taken off first. Customers can then buy them normally, without customization. While Insignia changes a product, nobody can order it for a moment.',
    effectMany,
    'Cap keeps its place in your plan until the store owner chooses other products.',
  ])
    await dialog(f.page).getByText(text, { exact: true }).waitFor();
  await confirm(f.page).click();
  await progress(f.page).getByText(`Removing setup 2 of 5: Hoodie. ${takingOff}`, { exact: true }).waitFor();
  assert.deepEqual(f.sent, ['remove 111', 'take-off 222']);
  undone.resolve();
  await cancel(f.page, 'Close').waitFor();
  assert.deepEqual(f.sent, ['remove 111', 'take-off 222', 'take-off 333', 'remove 333', 'remove 555']);
  for (const text of ['3 setups removed.', '2 setups not removed:'])
    await progress(f.page).getByText(text, { exact: true }).waitFor();
  assert.equal(await reason(dialog(f.page), 'Hoodie'), stillLive);
  assert.equal(await reason(dialog(f.page), 'Bag'), publishing);
  assert.equal(await progress(f.page).evaluate((element) => element === document.activeElement), true);
  await cancel(f.page, 'Close').click();
  await notice(f.page, 'warning').waitFor();
  assert.equal(await f.page.locator('.product-resource-identity s-link').count(), 2);
  for (const title of ['Hoodie', 'Bag']) assert.equal(await f.checkbox(title).isChecked(), true);
  assert.equal(
    await notice(f.page, 'warning').locator('s-link').first().getAttribute('href'),
    '/admin/products/222/config',
  );
});

test('more than five products are counted, not named', { timeout: 60_000 }, async (t) => {
  const items = Object.fromEntries(
    Array.from({ length: 6 }, (_, index) => [String(index + 1), draftItem(`Tee ${index}`)]),
  );
  const f = await productsPage(t, items);
  await f.page.getByRole('checkbox', { name: 'Select all shown products on this page' }).first().check();
  await f.button.click();
  await dialog(f.page).getByText(effectMany, { exact: true }).waitFor();
  assert.equal(await dialog(f.page).getAttribute('heading'), 'Remove the setup of 6 products?');
  assert.equal(await dialog(f.page).locator('s-list-item').count(), 0);
});

test('a take-off that doesn’t finish keeps the setup and says what the product is now', {
  timeout: 90_000,
}, async (t) => {
  const interrupted = { kind: 'invalid', code: 'STORE_SETUP_INTERRUPTED', noEffect: true, message: 'Interrupted' };
  for (const [scenario, expected, sent] of [
    [
      {
        takeOff: (item: Item) => {
          Object.assign(item, { state: 'OPERATOR_HOLD', takingOff: true });
          return { status: 503, json: { error: 'Unavailable' } };
        },
      },
      unfinished,
      ['take-off 111'],
    ],
    [{ takeOff: () => ({ status: 422, json: interrupted }) }, stillLive, ['take-off 111']],
    [{ remove: () => ({ status: 503, json: { error: 'Unavailable' } }) }, kept, ['take-off 111', 'remove 111']],
  ] satisfies [Partial<Item>, string, string[]][]) {
    const f = await productsPage(t, { 111: liveItem('Tee', scenario) });
    await f.select('Tee');
    await f.button.click();
    await confirm(f.page).click();
    await cancel(f.page, 'Close').waitFor();
    assert.equal(await reason(dialog(f.page), 'Tee'), expected);
    assert.deepEqual(f.sent, sent);
  }
});

test('a take-off that stopped earlier is continued with its own request, then the setup is removed', {
  timeout: 60_000,
}, async (t) => {
  const f = await productsPage(t, {
    111: liveItem('Tee', { state: 'HELD_ACTIVATION_PENDING', takingOff: true, quiet: true }),
  });
  const continued = f.page.waitForRequest((request) => request.postData()?.includes('publish') === true);
  await f.select('Tee');
  await f.button.click();
  await confirm(f.page).click();
  assert.equal((await continued).headers()['idempotency-key'], 'original:publish');
  await notice(f.page, 'success').waitFor();
  assert.deepEqual(f.sent, ['publish 111', 'remove 111']);
});

test('stopping or leaving halfway removes nothing more', { timeout: 60_000 }, async (t) => {
  const items = () => ({
    111: draftItem('Tee'),
    222: liveItem('Hoodie', { takeOff: () => done.promise }),
    333: draftItem('Cap'),
  });
  const done = Promise.withResolvers<Answer | undefined>();
  const start = async () => {
    const f = await productsPage(t, items());
    await f.select('Tee', 'Hoodie', 'Cap');
    await f.button.click();
    await confirm(f.page).click();
    await progress(f.page).getByText(takingOff).waitFor();
    return f;
  };
  const stop = await start();
  const away = await start();
  await cancel(stop.page, 'Stop').click();
  const said = notice(stop.page, 'warning');
  await said.getByText('1 setup removed.', { exact: true }).waitFor();
  assert.equal(await reason(said, 'Hoodie'), stopped);
  assert.equal(await reason(said, 'Cap'), 'You stopped before this product, so nothing was changed.');
  for (const title of ['Hoodie', 'Cap'])
    await stop.page.getByRole('link', { name: title, exact: true }).first().waitFor();

  await away.page.goto(new URL('/live', away.page.url()).href);
  done.resolve(undefined);
  await stop.page.waitForTimeout(3_500); // Longer than the time between two reads.
  for (const f of [stop, away]) assert.deepEqual(f.sent, ['remove 111', 'take-off 222']);
});

test('stopping while Shopify is busy removes nothing, not even after the wait', { timeout: 60_000 }, async (t) => {
  const f = await productsPage(t, {
    111: draftItem('Tee', { remove: () => ({ status: 409, json: { error: 'Shopify is busy', code: 'BUSY' } }) }),
  });
  await f.page.clock.install();
  await f.select('Tee');
  await f.button.click();
  const busy = f.page.waitForEvent('requestfinished', (request) => request.postData()?.includes('remove') === true);
  await confirm(f.page).click();
  await busy;
  await cancel(f.page, 'Stop').click();
  const said = notice(f.page, 'warning');
  await said.waitFor();
  assert.equal(
    await reason(said, 'Tee'),
    'Shopify is busy right now, so nothing was changed. Wait a few seconds and try again.',
  );
  await f.page.clock.runFor(10_000);
  await f.page.waitForTimeout(200);
  assert.deepEqual(f.sent, ['remove 111']);
});

test('after stopping, the list shows the real state by itself once the take-off has finished', {
  timeout: 60_000,
}, async (t) => {
  const start = async () => {
    const tee = liveItem('Tee', {
      takeOff(item) {
        Object.assign(item, { state: 'HELD_ACTIVATION_PENDING', takingOff: true });
        return undefined;
      },
    });
    const f = await productsPage(t, { 111: tee, 222: draftItem('Hoodie') }, {}, { clock: true });
    await f.select('Tee');
    await f.button.click();
    const answered = f.page.waitForResponse((response) => response.request().method() === 'POST');
    await confirm(f.page).click();
    await answered;
    await cancel(f.page, 'Stop').click();
    await notice(f.page, 'warning').waitFor();
    const row = f.page.locator('tbody tr').filter({ hasText: 'Tee' });
    await row.getByText('Shopify: Draft', { exact: true }).waitFor();
    /** Lets the time between two reads of the list pass, this many times. */
    const wait = async (times: number) => {
      for (let time = 0; time < times; time++) {
        await f.page.clock.fastForward(5_000);
        await f.page.waitForTimeout(50);
      }
    };
    return { ...f, tee, row, wait };
  };
  const f = await start();
  await f.wait(2);
  await f.row.getByText('Shopify: Draft', { exact: true }).waitFor();
  await f.checkbox('Tee').uncheck();
  await f.checkbox('Hoodie').check();
  finish(f.tee);
  await f.wait(1);
  await f.row.getByText('Shopify: Active', { exact: true }).waitFor();
  assert.equal(await f.checkbox('Hoodie').isChecked(), true, 'the selection stays');
  assert.equal(await notice(f.page, 'warning').count(), 1, 'and so does the explanation');
  const reads = f.listReads();
  await f.wait(3);
  assert.equal(f.listReads(), reads, 'nothing is read any more');
  await f.checkbox('Hoodie').uncheck();
  await f.select('Tee');
  await f.button.click();
  await dialog(f.page).getByText(effect, { exact: true }).waitFor();
  assert.equal(await dialog(f.page).getByText(live, { exact: true }).count(), 0);

  // One that never finishes is not read for ever.
  const g = await start();
  const before = g.listReads();
  await g.wait(45);
  const after = g.listReads();
  assert.ok(after > before + 5 && after <= before + 36, `${after - before} reads`);
  await g.wait(5);
  assert.equal(g.listReads(), after);
});

test('a take-off whose answer is lost is followed until the server can no longer be working on it', {
  timeout: 60_000,
}, async (t) => {
  // The first read is too early: the server records the request only after it.
  const late = liveItem('Tee', { takeOff: () => 'lost' });
  const never = liveItem('Tee', { takeOff: () => 'lost' });
  const reads = (page: Page, count: number) => {
    let seen = 0;
    return page.waitForResponse(
      (response) => response.request().method() === 'GET' && response.url().endsWith('/config') && ++seen === count,
    );
  };
  const start = async (item: Item) => {
    const f = await productsPage(t, { 111: item }, {}, { clock: true });
    await f.select('Tee');
    await f.button.click();
    const second = reads(f.page, 2);
    await confirm(f.page).click();
    await second;
    await progress(f.page).getByText(takingOff).waitFor();
    return f;
  };
  const f = await start(late);
  Object.assign(late, { state: 'HELD_ACTIVATION_PENDING', takingOff: true });
  await reads(f.page, 1);
  finish(late);
  await notice(f.page, 'success').waitFor();
  assert.deepEqual(f.sent, ['take-off 111', 'remove 111']);

  const g = await start(never);
  assert.equal(await cancel(g.page, 'Close').count(), 0);
  await g.page.clock.fastForward('01:01');
  await cancel(g.page, 'Close').waitFor();
  assert.equal(await reason(dialog(g.page), 'Tee'), stillLive);
  assert.deepEqual(g.sent, ['take-off 111']);
});

test('after the time limit, one more read says how the take-off ended', { timeout: 60_000 }, async (t) => {
  for (const done of [true, false]) {
    const tee = liveItem('Tee', {
      takeOff(item) {
        Object.assign(item, { state: 'HELD_ACTIVATION_PENDING', takingOff: true });
        return 'lost' as const;
      },
    });
    const f = await productsPage(t, { 111: tee }, {}, { clock: true });
    await f.select('Tee');
    await f.button.click();
    const sent = f.page.waitForEvent('requestfailed');
    await confirm(f.page).click();
    await sent;
    await f.page.waitForResponse((response) => response.url().endsWith('/111/config'));
    if (done) finish(tee);
    await f.page.clock.fastForward('10:00'); // The computer slept.
    if (done) await notice(f.page, 'success').waitFor();
    else {
      await cancel(f.page, 'Close').waitFor();
      assert.equal(await reason(dialog(f.page), 'Tee'), unfinished);
    }
    assert.deepEqual(f.sent, done ? ['take-off 111', 'remove 111'] : ['take-off 111']);
  }
});

test('a computer that is not online yet when it wakes up after the time limit reads again', {
  timeout: 45_000,
}, async (t) => {
  const tee = liveItem('Tee', {
    takeOff(item) {
      Object.assign(item, { state: 'HELD_ACTIVATION_PENDING', takingOff: true });
      return 'lost' as const;
    },
  });
  const f = await productsPage(t, { 111: tee }, {}, { clock: true });
  await f.select('Tee');
  await f.button.click();
  const sent = f.page.waitForEvent('requestfailed');
  await confirm(f.page).click();
  await sent;
  await f.page.waitForResponse((response) => response.url().endsWith('/111/config'));
  finish(tee);
  let failures = 0;
  await f.page.route('**/api/admin/products/111/config', (route) =>
    route.request().method() === 'GET' && failures < 3
      ? (failures++, route.abort('internetdisconnected'))
      : route.fallback(),
  );
  await f.page.clock.fastForward('10:00');
  await notice(f.page, 'success').waitFor();
  assert.equal(failures, 3);
  assert.deepEqual(f.sent, ['take-off 111', 'remove 111']);
});

test('setups that a colleague already removed count as removed', { timeout: 45_000 }, async (t) => {
  const items = { 111: draftItem('Tee'), 222: liveItem('Hoodie') };
  const f = await productsPage(t, items);
  await f.select('Tee', 'Hoodie');
  for (const item of Object.values(items)) Object.assign(finish(item), { gone: true, version: '2' });
  await f.button.click();
  await confirm(f.page).click();
  await notice(f.page, 'success').getByText('2 setups removed.', { exact: true }).waitFor();
  assert.deepEqual(f.sent, ['remove 111', 'remove 222']);
});

test('while drafts are removed, nothing is said about products in the store', { timeout: 45_000 }, async (t) => {
  const answered = Promise.withResolvers<void>();
  const f = await productsPage(t, { 111: draftItem('Tee'), 222: draftItem('Hoodie') });
  await f.page.route('**/api/admin/products/*/config', async (route) => {
    await answered.promise;
    return route.fallback();
  });
  await f.select('Tee', 'Hoodie');
  await f.button.click();
  await confirm(f.page).click();
  await progress(f.page).getByText(stayMany, { exact: true }).waitFor();
  answered.resolve();
  await notice(f.page, 'success').getByText('2 setups removed.', { exact: true }).waitFor();
});

test('an unsettled save of the editor in the same tab doesn’t stop a removal, and stays', {
  timeout: 45_000,
}, async (t) => {
  const f = await productsPage(t, { 111: liveItem('Tee') });
  const stored = JSON.stringify({
    authority: 'a'.repeat(64),
    key: '6f1c1c6e-5f0b-4c53-9d0c-0c8f0d3f7a11',
    expiresAt: Date.now() + 3_600_000,
    publish: false,
    stage: 'save',
    configId: 'cfg-selected-111',
    draftVersion: '1',
    installationGeneration: '1',
    requiresReconciliation: true,
  });
  await f.page.evaluate(
    (value) =>
      sessionStorage.setItem(
        'insignia:selected-product-write:v1:selected-browser.myshopify.com:gid://shopify/Product/111',
        value,
      ),
    stored,
  );
  await f.select('Tee');
  await f.button.click();
  await confirm(f.page).click();
  await notice(f.page, 'success').waitFor();
  assert.deepEqual(f.sent, ['take-off 111', 'remove 111']);
  assert.equal(await storedIntent(f.page), stored);
});

test('a setup that a colleague saved meanwhile is not removed, nor its customization taken off', {
  timeout: 45_000,
}, async (t) => {
  const items = {
    111: draftItem('Tee'),
    222: liveItem('Hoodie'),
    333: liveItem('Cap', {
      takeOff: (item) => {
        finish(item);
        item.version = '2';
        return undefined;
      },
    }),
  };
  const f = await productsPage(t, items);
  await f.select('Tee', 'Hoodie', 'Cap');
  for (const number of [111, 222] as const) items[number].version = '2';
  await f.button.click();
  await confirm(f.page).click();
  await cancel(f.page, 'Close').waitFor();
  assert.equal(await reason(dialog(f.page), 'Tee'), changed);
  assert.equal(await reason(dialog(f.page), 'Hoodie'), changed);
  assert.equal(
    await reason(dialog(f.page), 'Cap'),
    `Customization is off. Customers can buy this product normally. ${changed}`,
  );
  assert.deepEqual(f.sent, ['remove 111', 'take-off 333', 'remove 333']);
});

test('a removal without any answer is looked up before it is called failed', { timeout: 45_000 }, async (t) => {
  const items = {
    111: draftItem('Tee', {
      remove() {
        items[111].gone = true;
        return 'lost';
      },
    }),
    222: draftItem('Hoodie', { remove: () => 'lost' }),
  };
  const f = await productsPage(t, items);
  await f.select('Tee', 'Hoodie');
  await f.button.click();
  await confirm(f.page).click();
  await cancel(f.page, 'Close').waitFor();
  await progress(f.page).getByText('1 setup removed.', { exact: true }).waitFor();
  assert.equal(await dialog(f.page).locator('s-list-item').count(), 1);
  assert.equal(await reason(dialog(f.page), 'Hoodie'), 'The setup couldn’t be removed. Try again.');
  assert.deepEqual(f.sent, ['remove 111', 'remove 111', 'remove 222', 'remove 222']);
});

test('the dialog fits a phone in every language', { timeout: 60_000 }, async (t) => {
  /** Everything the dialog shows lies inside it, and nothing in it scrolls sideways. */
  const fits = (page: Page) =>
    dialog(page)
      .getByRole('dialog')
      .evaluate((box) => {
        const { left, right } = box.getBoundingClientRect();
        const host = document.querySelector('s-modal[data-method-dialog]')!;
        const shown = [...host.querySelectorAll('*')].map((element) => element.getBoundingClientRect());
        return (
          left >= 0 &&
          right <= innerWidth &&
          shown.some((rect) => rect.width > 0) &&
          shown.every((rect) => !rect.width || (rect.left >= left && rect.right <= right)) &&
          [box, ...box.querySelectorAll('*')].every(
            (element) =>
              element.scrollWidth <= element.clientWidth ||
              !element.clientWidth ||
              getComputedStyle(element).overflowX === 'visible',
          )
        );
      });
  for (const [locale, stop, close] of [
    ['en', 'Stop', 'Close'],
    ['nl', 'Stoppen', 'Sluiten'],
    ['de', 'Anhalten', 'Schließen'],
    ['fr', 'Arrêter', 'Fermer'],
    ['es', 'Detener', 'Cerrar'],
    ['it', 'Interrompi', 'Chiudi'],
  ] as const) {
    const answer = Promise.withResolvers<void>();
    const f = await productsPage(
      t,
      {
        111: liveItem('Heavyweight organic cotton hoodie with embroidered sleeves', {
          async takeOff(item) {
            await answer.promise;
            Object.assign(item, { state: 'OPERATOR_HOLD', takingOff: true });
            return { status: 503, json: { error: 'Unavailable' } };
          },
        }),
        222: liveItem('Donaudampfschifffahrtsgesellschaftskapitän', { state: 'REMOTE_PENDING' }),
      },
      {},
      { locale },
    );
    await f.page.locator('th').getByRole('checkbox').first().check();
    await f.page.setViewportSize({ width: 390, height: 844 });
    await f.page
      .locator('#products-mobile-selection-actions s-button[tone="critical"]')
      .evaluate((button: HTMLElement) => button.click());
    await confirm(f.page).waitFor();
    assert.equal(await fits(f.page), true, `${locale}: the question`);
    await confirm(f.page).click();
    await cancel(f.page, stop).waitFor();
    assert.equal(await fits(f.page), true, `${locale}: the progress`);
    answer.resolve();
    await cancel(f.page, close).waitFor();
    assert.equal(await dialog(f.page).locator('s-list-item').count(), 2);
    assert.equal(await fits(f.page), true, `${locale}: the result`);
  }
});

test('the editor removes a setup that isn’t live and leaves for the Products list, unsaved edits included', {
  timeout: 45_000,
}, async (t) => {
  const f = await fixture(t);
  const sent: unknown[] = [];
  await f.page.route('**/api/admin/products/111/config', (route) => {
    const body = route.request().postDataJSON();
    if (body?.action !== 'remove') return route.fallback();
    sent.push(body);
    return route.fulfill({ json: { removed: true } });
  });
  const asked: string[] = [];
  f.page.on('dialog', (leave) => {
    asked.push(leave.type());
    void leave.accept();
  });
  await f.open();
  // It names the draft this page saved last.
  await editName(f.page, 'Saved name');
  await hostSave(f.page);
  await f.page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'hide');
  await editName(f.page, 'Unsaved name');
  const item = f.page.locator('#placement-page-actions s-button').filter({ hasText: /^Remove setup$/ });
  await item.evaluate((button: HTMLElement) => button.click());
  await dialog(f.page).getByText(effect, { exact: true }).waitFor();
  await confirm(f.page).evaluate((button: HTMLElement) => button.click());
  await f.page.waitForURL((url) => url.pathname === '/admin/products');
  assert.deepEqual(sent, [{ action: 'remove', draftVersion: '2' }]);
  assert.deepEqual(asked, [], 'no question about unsaved changes after this one');
});

test('the editor asks about the live product whenever the publication is in effect, also in an earlier revision', {
  timeout: 45_000,
}, async (t) => {
  for (const inEffect of [true, false]) {
    const f = await fixture(t);
    await f.page.route('**/api/admin/products/111/config', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const view = selectedConfigView(draft, '1', true, 'ACTIVE', null);
      Object.assign(required(view.config).publication, {
        activeRevisionId: 'earlier-revision',
        ...(inEffect ? { inEffect } : {}),
      });
      return route.fulfill({ json: view });
    });
    await f.open();
    const item = f.page.locator('#placement-page-actions s-button').filter({ hasText: /^Remove setup$/ });
    await item.evaluate((button: HTMLElement) => button.click());
    await dialog(f.page).getByText(effect, { exact: true }).waitFor();
    assert.equal(await dialog(f.page).getByText(live, { exact: true }).count(), inEffect ? 1 : 0);
  }
});

test('the editor takes a live product’s customization off and removes its setup; stopping keeps it', {
  timeout: 60_000,
}, async (t) => {
  // Stopped early: the server says that it takes customization off only some reads later.
  for (const stop of [false, true, 'early']) {
    const f = await fixture(t);
    const sent: string[] = [];
    const answered = Promise.withResolvers<void>();
    let asked = false;
    let off = false;
    await f.page.route('**/api/admin/products/111/config', async (route) => {
      if (route.request().method() === 'GET') {
        const view = selectedConfigView(draft, '1', true, 'ACTIVE', off ? null : required(draft.selectedSetup));
        Object.assign(
          required(view.config).publication,
          off
            ? { state: 'DRAFT', activeRevisionId: null }
            : { inEffect: true, ...(asked ? { state: 'HELD_ACTIVATION_PENDING', takingOff: true } : {}) },
        );
        return route.fulfill({ json: view });
      }
      const { action } = route.request().postDataJSON();
      if (action === 'prepare') return route.fallback();
      sent.push(action);
      if (action === 'remove') return route.fulfill({ json: { removed: true } });
      if (stop === 'early') setTimeout(() => (asked = true), 2_000);
      else asked = true;
      await answered.promise;
      off = true;
      return route.fulfill({ status: 202, json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'revision-off' } });
    });
    await f.open();
    const item = f.page.locator('#placement-page-actions s-button').filter({ hasText: /^Remove setup$/ });
    await item.evaluate((button: HTMLElement) => button.click());
    await confirm(f.page).evaluate((button: HTMLElement) => button.click());
    await progress(f.page).getByText(`Removing the setup. ${takingOff}`, { exact: true }).waitFor();
    if (stop) {
      await cancel(f.page, 'Stop').click();
      await dialog(f.page).waitFor({ state: 'detached' });
      const kept = f.page.getByText('Your setup is kept, so you can publish it again at any time.', { exact: true });
      await kept.waitFor();
      await f.page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await kept.isVisible(), true);
      assert.equal(
        await f.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
        true,
      );
    }
    answered.resolve();
    if (!stop) {
      await f.page.waitForURL((url) => url.pathname === '/admin/products');
      assert.deepEqual(sent, ['take-off', 'remove']);
      continue;
    }
    await f.page.waitForTimeout(3_500); // Longer than the time between two reads.
    assert.deepEqual(sent, ['take-off']);
    assert.equal(new URL(f.page.url()).pathname, '/admin/products/111/config');
  }
});

test('the editor offers no removal without a saved setup or without edit rights', { timeout: 45_000 }, async (t) => {
  for (const scenario of [{ absent: true }, { readOnly: true }]) {
    const f = await fixture(t, { ...scenario, initialDraft: draft });
    await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
    await f.page.locator('[data-placement-editor]').waitFor();
    assert.equal(await f.page.getByText('Remove setup', { exact: true }).count(), 0);
  }
});
