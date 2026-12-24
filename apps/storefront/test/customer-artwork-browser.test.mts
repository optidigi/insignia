import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type Browser, chromium } from 'playwright';
import { capability, openPortal } from './customer-artwork-portal.mts';

let browser: Browser;
before(async () => {
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
});
const chest = { id: 'chest', name: 'Chest' };
const back = { id: 'back', name: 'Back' };
const changeable = 'You can change it until the store downloads it.';
const taken = 'The store has already downloaded it. To change it, contact the store.';

test('post-order selected Designer scrubs capability, verifies upload and fills a missing slot without cart effects', async (t) => {
  const { order, page, errors, open, choose } = await openPortal(t, browser, [
    { title: 'Ordered T-shirt', places: [chest] },
  ]);
  // The first connection drops while the file is sent; the shopper does nothing about it.
  let puts = 0;
  await page.route('https://upload.example.test/**', (route) => {
    assert.equal(route.request().method(), 'PUT');
    return ++puts === 1 ? route.abort('connectionreset') : route.fallback();
  });
  // So does the first read of the order after the file was checked.
  let dropped = false;
  await page.route('**/api/customer-artwork/v1', (route) => {
    if (dropped || !order.actions.includes('preview') || route.request().postDataJSON().action !== 'view')
      return route.continue();
    dropped = true;
    return route.abort('connectionreset');
  });
  await page.clock.install();
  await open();
  await page.getByText('You can change your artwork until the store downloads it.', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '');
  await page.locator('button.artwork-choice').first().click();
  await choose('logo.svg');
  await page.getByRole('heading', { name: 'Artwork received', exact: true }).waitFor();
  await page.getByText(changeable, { exact: true }).waitFor();
  assert.deepEqual(order.attached, ['0:chest']);
  assert.equal(dropped, true);
  assert.equal(puts, 2, 'only the dropped file is sent again');
  assert(order.actions.includes('complete'));
  assert(order.actions.includes('status'));
  assert(order.authorizations.every((value) => value === `Bearer ${capability}`));
  const shown = page.locator('.print-overlay img');
  assert.match((await shown.getAttribute('src')) ?? '', /logo-1\.svg/);
  await page.clock.fastForward(61000);
  await page.locator('.print-overlay img[src*="logo-2.svg"]').waitFor();
  assert.deepEqual(order.attached, ['0:chest'], 'renewing the preview sends nothing again');
  assert.equal(await page.getByRole('button', { name: 'Add to cart', exact: true }).count(), 0);
  // Everything is with the store: closing asks nothing.
  await page.getByRole('button', { name: 'Close customizer', exact: true }).click();
  await page.getByText('Your artwork has been submitted.', { exact: true }).waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.deepEqual(errors, []);
});

test('the shopper changes the artwork until the store takes it, also when opening the link again', async (t) => {
  const { order, page, errors, open, choose } = await openPortal(t, browser, [
    { title: 'Ordered T-shirt', places: [chest] },
  ]);
  const change = page.getByRole('button', { name: 'Change artwork', exact: true });
  await open();
  await page.locator('button.artwork-choice').first().click();
  await choose('wrong.svg');
  await change.click();
  await choose('right.svg');
  await page.locator('dialog').waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.textContent === 'Change artwork');
  const right = order.sent.get('0:chest');
  assert.deepEqual(order.attached, ['0:chest', '0:chest']);

  await open();
  await page.getByText(changeable, { exact: true }).waitFor();
  assert.equal(await page.locator('.print-overlay img').count(), 1, 'the artwork is on the product');
  // The store takes it while the shopper chooses another file.
  await change.click();
  order.take('0:chest');
  const uploads = order.actions.filter((action) => action === 'begin').length;
  await choose('late.svg');
  await page.getByText(taken, { exact: true }).waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.equal(await change.count(), 0);
  assert.equal(order.actions.filter((action) => action === 'begin').length, uploads, 'nothing is uploaded');
  assert.equal(order.sent.get('0:chest'), right);

  await open();
  await page.getByText(taken, { exact: true }).waitFor();
  await page.getByRole('heading', { name: 'Artwork received', exact: true }).waitFor();
  assert.equal(await change.count(), 0);
  await page.locator('.print-overlay').click();
  assert.equal(await page.locator('dialog[open]').count(), 0, 'the artwork on the product opens nothing either');
  assert.deepEqual(errors, []);
});

test('artwork taken while the new file is on its way stays, and a cancelled order accepts nothing', async (t) => {
  const { order, page, errors, open, choose } = await openPortal(t, browser, [
    { title: 'Ordered T-shirt', places: [chest] },
  ]);
  await open();
  await page.locator('button.artwork-choice').first().click();
  await choose('first.svg');
  const change = page.getByRole('button', { name: 'Change artwork', exact: true });
  await change.click();
  order.before = (action) => {
    if (action === 'attach') order.take('0:chest');
  };
  await choose('late.svg');
  await page.getByText(taken, { exact: true }).waitFor();
  assert.deepEqual(order.attached, ['0:chest']);

  order.before = undefined;
  order.sent.clear();
  await open();
  await page.locator('button.artwork-choice').first().click();
  order.cancelled = true;
  await choose('first.svg');
  await page.getByText('This artwork request is unavailable or expired. Contact the store for help.').waitFor();
  assert.deepEqual(order.attached, ['0:chest']);
  assert.deepEqual(errors, []);
});

test('several places have one row each, with their own state and button', async (t) => {
  const { order, page, errors, open, choose } = await openPortal(t, browser, [
    { title: 'Ordered T-shirt', places: [chest, back] },
    { title: 'Ordered cap', places: [{ id: 'cap-front', name: 'Front' }] },
  ]);
  await open();
  await page.locator('button.artwork-choice').first().click();
  await choose('chest.svg');
  const row = (name: string) => page.locator('.received-artwork li').filter({ hasText: name });
  await row('Ordered T-shirt · Chest').getByText(changeable, { exact: true }).waitFor();
  await row('Ordered T-shirt · Back').getByText('Artwork needed', { exact: true }).waitFor();
  const heading = page.getByRole('heading', { name: 'Artwork received', exact: true });
  assert.equal(await heading.count(), 0, 'not while something is missing');
  // The store takes one file; the other places stay open.
  order.take('0:chest');
  await page.getByRole('button', { name: 'Choose Ordered T-shirt · Back', exact: true }).click();
  await choose('back.svg');
  await page.getByRole('button', { name: 'Change Ordered T-shirt · Back', exact: true }).waitFor();
  // Another design of the order opens with its own product.
  await page.getByRole('button', { name: 'Choose Ordered cap · Front', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Ordered cap', exact: true }).waitFor();
  await choose('cap.svg');
  await heading.waitFor();
  await page.locator('#design-controls:focus').waitFor();
  assert.deepEqual(order.attached, ['0:chest', '0:back', '1:cap-front']);

  await open();
  await heading.waitFor();
  await row('Chest').getByText(taken, { exact: true }).waitFor();
  assert.equal(await row('Chest').getByRole('button').count(), 0);
  await page.getByRole('button', { name: 'Change Ordered cap · Front', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Change Ordered T-shirt · Back', exact: true }).click();
  await choose('other-back.svg');
  await page.locator('dialog').waitFor({ state: 'detached' });
  assert.equal(order.attached.at(-1), '0:back');
  assert.deepEqual(errors, []);
});

test('the page shows what the store has when no answer to a change arrives', async (t) => {
  const { order, page, errors, open, choose } = await openPortal(t, browser, [
    { title: 'Ordered T-shirt', places: [chest] },
  ]);
  const change = page.getByRole('button', { name: 'Change artwork', exact: true });
  const files = page.locator('dialog[open]');
  await open();
  await page.locator('button.artwork-choice').first().click();
  await choose('first.svg');
  await files.waitFor({ state: 'detached' });
  const first = order.sent.get('0:chest')?.assetId;

  // The change arrives, but both answers get lost on the way back.
  let lost: string[] = ['attach'];
  await page.route('**/api/customer-artwork/v1', async (route) => {
    if (!lost.includes(route.request().postDataJSON().action)) return route.continue();
    await route.fetch();
    return route.abort('connectionreset');
  });
  await change.click();
  await choose('second.svg');
  await files.waitFor({ state: 'detached' });
  const second = order.sent.get('0:chest')?.assetId;
  assert.notEqual(second, first);
  lost = [];
  await change.click();
  await files.getByRole('button', { name: /first\.svg/ }).click();
  await files.waitFor({ state: 'detached' });
  assert.equal(order.sent.get('0:chest')?.assetId, first, 'the first file is sent again');

  // Without any answer the page shows no artwork, until the order can be read.
  await change.click();
  lost = ['attach'];
  order.before = (action) => {
    if (action === 'attach') lost = ['attach', 'view'];
  };
  await choose('third.svg');
  await page.getByText('This artwork request is unavailable or expired. Contact the store for help.').waitFor();
  const third = order.sent.get('0:chest')?.assetId;
  lost = [];
  order.before = undefined;
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await page.locator(`.print-overlay img[src*="${third}"]`).waitFor();
  assert.deepEqual(errors, []);
});

test('a change that the shopper cancels too late is shown', async (t) => {
  const { order, page, errors, open, choose } = await openPortal(t, browser, [
    { title: 'Ordered T-shirt', places: [chest] },
  ]);
  await open();
  await page.locator('button.artwork-choice').first().click();
  await choose('first.svg');
  await page.locator('dialog[open]').waitFor({ state: 'detached' });
  let sent = () => {};
  const sending = new Promise<void>((resolve) => {
    sent = resolve;
  });
  let release = () => {};
  const answer = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/customer-artwork/v1', async (route) => {
    if (route.request().postDataJSON().action !== 'attach') return route.continue();
    const response = await route.fetch();
    sent();
    await answer;
    return route.fulfill({ response }).catch(() => undefined);
  });
  await page.getByRole('button', { name: 'Change artwork', exact: true }).click();
  await choose('second.svg');
  await sending;
  await page.getByRole('button', { name: 'Cancel upload', exact: true }).click();
  release();
  await page.locator(`.print-overlay img[src*="${order.sent.get('0:chest')?.assetId}"]`).waitFor();
  assert.equal(order.attached.length, 2);
  assert.deepEqual(errors, []);
});

test('a late answer about a cancelled change does not replace a newer one', async (t) => {
  const { order, page, errors, open, choose } = await openPortal(t, browser, [
    { title: 'Ordered T-shirt', places: [chest] },
  ]);
  const change = page.getByRole('button', { name: 'Change artwork', exact: true });
  const files = page.locator('dialog[open]');
  await open();
  await page.locator('button.artwork-choice').first().click();
  await choose('first.svg');
  await files.waitFor({ state: 'detached' });

  let sent = () => {};
  const sending = new Promise<void>((resolve) => {
    sent = resolve;
  });
  let read = () => {};
  const reading = new Promise<void>((resolve) => {
    read = resolve;
  });
  let cancel = () => {};
  const cancelled = new Promise<void>((resolve) => {
    cancel = resolve;
  });
  let release = () => {};
  const newer = new Promise<void>((resolve) => {
    release = resolve;
  });
  let step: 'send' | 'read' | 'done' = 'send';
  await page.route('**/api/customer-artwork/v1', async (route) => {
    const { action } = route.request().postDataJSON();
    if (step === 'send' && action === 'attach') {
      step = 'read';
      const response = await route.fetch();
      sent();
      await cancelled;
      return route.fulfill({ response });
    }
    if (step === 'read' && action === 'view') {
      step = 'done';
      const response = await route.fetch();
      read();
      await newer;
      return route.fulfill({ response, headers: { ...response.headers(), 'x-late': '1' } });
    }
    return route.continue();
  });
  await change.click();
  await choose('second.svg');
  await sending;
  await page.getByRole('button', { name: 'Cancel upload', exact: true }).click();
  cancel();
  // The order is read with the second file in it, and that answer takes long.
  await reading;
  await choose('third.svg');
  await files.waitFor({ state: 'detached' });
  assert.equal(order.attached.length, 3);
  const shown = page.locator('.print-overlay img');
  const third = await shown.getAttribute('src');
  const late = page.waitForResponse((response) => response.headers()['x-late'] === '1');
  release();
  await (await late).finished();
  await page.waitForTimeout(300);
  assert.equal(await shown.getAttribute('src'), third);
  assert.deepEqual(errors, []);
});

test('choosing the artwork on screen sends it when another tab changed it meanwhile', async (t) => {
  const { order, page, errors, open, choose } = await openPortal(t, browser, [
    { title: 'Ordered T-shirt', places: [chest] },
  ]);
  await open();
  await page.locator('button.artwork-choice').first().click();
  await choose('first.svg');
  const files = page.locator('dialog[open]');
  await files.waitFor({ state: 'detached' });
  const first = order.sent.get('0:chest')?.assetId;
  order.sent.set('0:chest', { assetId: '22222222-2222-4222-8222-222222222222', taken: false });
  order.version++;
  await page.getByRole('button', { name: 'Change artwork', exact: true }).click();
  await files.getByRole('button', { name: /first\.svg/ }).click();
  await files.waitFor({ state: 'detached' });
  assert.equal(order.sent.get('0:chest')?.assetId, first);
  assert.equal(order.attached.length, 2);
  assert.deepEqual(errors, []);
});

test('a change that lost from another tab shows the file of that tab', async (t) => {
  const { order, page, errors, open, choose } = await openPortal(t, browser, [
    { title: 'Ordered T-shirt', places: [chest] },
  ]);
  await open();
  await page.locator('button.artwork-choice').first().click();
  await choose('first.svg');
  await page.locator('dialog[open]').waitFor({ state: 'detached' });
  const other = '22222222-2222-4222-8222-222222222222';
  order.before = (action) => {
    if (action !== 'attach') return;
    order.before = undefined;
    order.sent.set('0:chest', { assetId: other, taken: false });
    order.version++;
  };
  await page.getByRole('button', { name: 'Change artwork', exact: true }).click();
  await choose('second.svg');
  await page.locator(`.print-overlay img[src*="${other}"]`).waitFor();
  assert.equal(order.sent.get('0:chest')?.assetId, other);
  assert.equal(order.attached.length, 1, 'the refused file is not sent again');
  assert.deepEqual(errors, []);
});
