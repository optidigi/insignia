import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type Browser, type BrowserContextOptions, chromium, type Locator, type Page } from 'playwright';
import { type App, startApp } from './app.mts';

let app: App;
let browser: Browser;
before(async () => {
  app = await startApp('astro.sample.config.ts');
  browser = await chromium.launch();
});
after(() => Promise.all([app?.stop(), browser?.close()]));

const computer = { viewport: { width: 1440, height: 600 } };
const phone = { viewport: { width: 390, height: 844 }, hasTouch: true };
async function open(options: BrowserContextOptions, sample = 'busy') {
  const page = await (await browser.newContext(options)).newPage();
  page.setDefaultTimeout(8000);
  await page.goto(`${app.base}/?sample=${sample}`);
  return page;
}
const placeOf = async (page: Page, what: Locator) => ({
  scroll: await page.evaluate(() => scrollY),
  top: Math.round((await what.boundingBox())?.y ?? Number.NaN),
});
const scrollPage = (page: Page, top: number) => page.evaluate((y) => scrollTo(0, y), top);
async function press(page: Page, link: Locator) {
  const opened = page.waitForEvent('load');
  await link.click();
  await opened;
}
const figures = (page: Page) => page.locator('#numbers .figures a');

for (const [name, options] of Object.entries({ computer, phone }))
  test(`each number of Analytics opens on the spot, on a ${name}`, async () => {
    const page = await open(options);
    for (const from of [0, 150])
      for (const at of [1, 2, 3, 0]) {
        await page.goto(`${app.base}/analytics${at ? '' : '?show=new'}`);
        await scrollPage(page, from);
        const number = figures(page).nth(at);
        const was = await placeOf(page, number);
        assert.equal(was.scroll, from);
        await press(page, number);
        assert.equal(await number.getAttribute('aria-current'), 'true');
        assert.deepEqual(await placeOf(page, number), was, `number ${at + 1} from ${from}`);
      }
    await page.context().close();
  });

test('a period, filter, tab and order leave the page where it is', async () => {
  const page = await open(phone);
  for (const [path, selector, from = 120] of [
    ['/analytics', '.bar .period a:last-child'],
    ['/stores', '.bar .period a:last-child'],
    ['/stores', 'th.named a'],
    ['/analytics?part=growth', '.bar .period a:last-child'],
    // Further down it is under the head.
    ['/analytics', '.tabs a:last-child', 60],
    ['/website', '.bar .period a:last-child'],
    ['/website', '.tabs a:last-child'],
    ['/website/visitors', '.heading .period a:last-child'],
    ['/errors', '.tabs a:last-child'],
  ] as [path: string, selector: string, from?: number][]) {
    await page.goto(app.base + path);
    await scrollPage(page, from);
    const link = page.locator(selector);
    const { top } = await placeOf(page, link);
    await press(page, link);
    assert.equal((await placeOf(page, link)).top, top, `${path} ${selector}`);
  }
  await page.goto(`${app.base}/analytics`);
  await scrollPage(page, 120);
  await press(page, figures(page).last());
  assert.equal(await page.evaluate(() => scrollY), 0, 'the income opens its own part at the top');
  await page.goto(`${app.base}/stores`);
  await page.locator('.listing-foot').scrollIntoViewIfNeeded();
  const scroll = await page.evaluate(() => scrollY);
  await press(page, page.locator('.listing-foot'));
  assert.equal(await page.evaluate(() => scrollY), scroll);
  await press(page, page.locator('.listing td a').first());
  assert.equal(await page.evaluate(() => scrollY), 0, 'another page opens at its top');
  await page.context().close();
});

test('a number stays when there is less below it', async () => {
  const page = await open(phone, 'one');
  await page.goto(`${app.base}/analytics`);
  await scrollPage(page, 10_000);
  const last = figures(page).nth(3);
  await last.evaluate((link) => scrollBy(0, link.getBoundingClientRect().top - 100));
  const was = await placeOf(page, last);
  await press(page, last);
  assert.deepEqual(await placeOf(page, last), was);
  await page.context().close();
});

test('the keyboard, Back and Forward, and a shared address keep their place', async () => {
  const page = await open(computer);
  await page.goto(`${app.base}/analytics`);
  await scrollPage(page, 150);
  await figures(page).nth(1).focus();
  const opened = page.waitForEvent('load');
  await page.keyboard.press('Enter');
  await opened;
  const address = page.url();
  assert.equal(address, `${app.base}/analytics?show=selling`);
  assert.equal(
    await figures(page)
      .nth(1)
      .evaluate((link) => link === document.activeElement),
    true,
  );
  await scrollPage(page, 60);
  await page.goBack();
  await page.waitForFunction(() => scrollY === 150);
  assert.equal(await figures(page).first().getAttribute('aria-current'), 'true');
  await page.goForward();
  await page.waitForFunction(() => scrollY === 60);
  await page.context().close();

  const plain = await open({ ...computer, javaScriptEnabled: false });
  await plain.goto(address);
  assert.equal(await figures(plain).nth(1).getAttribute('aria-current'), 'true');
  await press(plain, figures(plain).nth(2));
  assert.equal(await figures(plain).nth(2).getAttribute('aria-current'), 'true');
  assert.equal(await figures(plain).nth(2).isVisible(), true);
  await plain.context().close();
});

test('a filter pressed far down a long list shows the short one', async () => {
  const page = await open(computer);
  await page.goto(`${app.base}/stores?list=all`);
  await scrollPage(page, 10_000);
  await press(page, page.locator('.listing td a', { hasText: /^Free$/ }).last());
  const { y = 0, height = 0 } = (await page.locator('.listing').boundingBox()) ?? {};
  assert.ok(y + height > 200, `the list ends at ${y + height}`);
  await page.context().close();
});

test('a filter chosen with the keyboard puts the focus on nothing else', async () => {
  const page = await open(computer);
  await page.goto(`${app.base}/stores`);
  await page.locator('.add summary').focus();
  await page.keyboard.press('Enter');
  await page.locator('.add .menu a', { hasText: /^Pro$/ }).focus();
  const opened = page.waitForEvent('load');
  await page.keyboard.press('Enter');
  await opened;
  assert.equal(new URL(page.url()).search, '?plan=pro');
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'BODY');
  await page.context().close();
});

test('a page that was stopped leaves no place for another one', async () => {
  const page = await open(computer);
  await page.goto(`${app.base}/analytics`);
  await scrollPage(page, 100);
  await page.route('**/analytics?show=selling', () => {});
  const asked = page.waitForRequest('**/analytics?show=selling');
  await figures(page).nth(1).click({ noWaitAfter: true });
  await asked;
  await page.goto(`${app.base}/stores`);
  assert.equal(await page.evaluate(() => scrollY), 0);
  await page.context().close();
});
