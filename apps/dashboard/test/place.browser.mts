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
async function placeOf(page: Page, what: Locator) {
  const { x, y } = (await what.boundingBox()) ?? { x: Number.NaN, y: Number.NaN };
  return { scroll: await page.evaluate(() => scrollY), left: Math.round(x), top: Math.round(y) };
}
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
        await number.evaluate((link) => link.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
        const was = await placeOf(page, number);
        assert.equal(was.scroll, from);
        await press(page, number);
        assert.equal(await number.getAttribute('aria-current'), 'true');
        assert.deepEqual(await placeOf(page, number), was, `number ${at + 1} from ${from}`);
      }
    await page.context().close();
  });

for (const javaScriptEnabled of [true, false])
  test(`on a phone the numbers are a row to swipe, ${javaScriptEnabled ? 'with' : 'without'} JavaScript`, async () => {
    for (const width of [320, 390, 480, 700]) {
      const page = await open({ viewport: { width, height: 844 }, hasTouch: true, javaScriptEnabled });
      for (const [path, chosen] of [
        ['/analytics', 0],
        ['/analytics?show=cart', 3],
        ['/website', null],
      ] as const) {
        await page.goto(app.base + path);
        const row = page.locator('.figures.five');
        const { x: start = 0, width: room = 0 } = (await row.boundingBox()) ?? {};
        const numbers = await Promise.all((await row.locator('> *').all()).map((number) => number.boundingBox()));
        const inView = numbers.map((box) => {
          const left = Math.max(box?.x ?? 0, start);
          const right = Math.min((box?.x ?? 0) + (box?.width ?? 0), start + room);
          return Math.max(0, right - left) / (box?.width ?? 1);
        });
        const at = `${path} at ${width}`;
        assert.equal(new Set(numbers.map((box) => box?.y)).size, 1, `${at}: one row`);
        if (chosen !== null && javaScriptEnabled)
          assert.ok((inView[chosen] ?? 0) > 0.99, `${at}: the chosen number, ${inView}`);
        assert.ok(
          inView.some((part) => part > 0.15 && part < 0.95),
          `${at}: a part of another number, ${inView}`,
        );
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `${at}: no wider page`);
      }
      await page.context().close();
    }
  });

test('on a phone a number that is half in view comes whole in view, pressed or with the keyboard', async () => {
  const page = await open(phone);
  await page.goto(`${app.base}/analytics`);
  const half = (await figures(page).nth(2).boundingBox()) ?? { x: 0, y: 0 };
  const opened = page.waitForEvent('load');
  await page.touchscreen.tap(half.x + 20, half.y + 20);
  await opened;
  assert.equal(new URL(page.url()).search, '?show=new');
  const { left } = await placeOf(page, figures(page).nth(2));
  assert.ok(left >= 0 && left + 148 <= 390, `the pressed number is at ${left}`);
  await page.goto(`${app.base}/analytics`);
  await figures(page).first().focus();
  for (const at of [1, 2, 3, 4]) {
    await page.keyboard.press('Tab');
    const { x = 0, width = 0 } = (await page.locator(':focus').boundingBox()) ?? {};
    assert.equal(
      await figures(page)
        .nth(at)
        .evaluate((link) => link === document.activeElement),
      true,
    );
    assert.ok(x >= 0 && x + width <= 390, `number ${at + 1} from ${x} to ${x + width}`);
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

test('on a phone another period leaves the swiped numbers where they are', async () => {
  const page = await open(phone);
  await page.goto(`${app.base}/website`);
  const left = () => page.locator('.figures.five').evaluate((row) => row.scrollLeft);
  await page.locator('.figures.five').evaluate((row) => row.scrollTo({ left: row.scrollWidth, behavior: 'instant' }));
  const was = await left();
  assert.ok(was > 100);
  await press(page, page.locator('.bar .period a:last-child'));
  assert.equal(await left(), was);
  await page.context().close();
});

test('a number stays when there is less below it', async () => {
  const page = await open(phone, 'one');
  await page.goto(`${app.base}/analytics`);
  await scrollPage(page, 10_000);
  const last = figures(page).nth(3);
  await last.evaluate((link) => link.scrollIntoView({ inline: 'nearest' }));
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

test('the list of visitors fits beside the menu at every width', async () => {
  const page = await open(computer);
  await page.goto(`${app.base}/website/visitors`);
  for (const width of [761, 768, 1000, 1001]) {
    await page.setViewportSize({ width, height: 900 });
    const [spill, place] = await page.evaluate(() => [
      document.documentElement.scrollWidth - innerWidth,
      document.querySelector('.people td')?.getBoundingClientRect().width ?? 0,
    ]);
    assert.equal(spill, 0, `${width} wide`);
    assert.ok(place && place > 150, `${width} wide: ${place} for the place`);
  }
  await page.context().close();
});
