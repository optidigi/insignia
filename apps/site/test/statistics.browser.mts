import { strict as assert } from 'node:assert';
import test, { after, before, describe } from 'node:test';
import { deflateSync } from 'node:zlib';
import { type Browser, chromium, type Page } from 'playwright';
import { ADDRESS, buildSite, openSite } from './own-address.mts';

type Site = Awaited<ReturnType<typeof openSite>>;
const ours = [`${ADDRESS}/api/site/events`, `${ADDRESS}/api/site/choice`];
const names = (site: Site) => site.counted.map(([name]) => name);
const question = (page: Page) => page.getByRole('region', { name: 'Cookies' });
const stored = (page: Page) =>
  page.evaluate(() => [
    ...document.cookie.split('; ').map((entry) => entry.split('=')[0]),
    ...Object.keys(localStorage),
    ...Object.keys(sessionStorage),
  ]);
async function toQuestion(page: Page) {
  await page.locator('#features').scrollIntoViewIfNeeded();
  await question(page).waitFor();
}
/** In a browser the cookie of another tab can come a few milliseconds after its message. */
const delayCookies = (page: Page) =>
  page.evaluate(() => {
    const { get, set } = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
    let known = get!.call(document);
    const read = () => {
      known = get!.call(document);
    };
    setInterval(read, 200);
    Object.defineProperty(document, 'cookie', {
      get: () => known,
      set(value) {
        set!.call(document, value);
        read();
      },
    });
  });
async function openPanel(page: Page) {
  await page.locator('footer').getByRole('button', { name: 'Cookies' }).click();
  return page.getByRole('dialog', { name: 'Cookies and statistics' });
}
async function until(done: () => boolean, what: string) {
  for (let tries = 0; !done(); tries++) {
    assert.ok(tries < 120, what);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
/** A photo without colour that only this test makes. */
function picture() {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    let crc = ~0;
    for (const byte of body) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    sum.writeUInt32BE(~crc >>> 0);
    return Buffer.concat([size, body, sum]);
  };
  const header = Buffer.from([0, 0, 0, 64, 0, 0, 0, 64, 8, 0, 0, 0, 0]);
  const rows = Buffer.from(Array.from({ length: 64 * 65 }, (_, i) => (i % 65 ? (i * 37) % 251 : 0)));
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('statistics of the website', { concurrency: 3 }, () => {
  let browser: Browser;
  let built: Awaited<ReturnType<typeof buildSite>>;
  before(async () => {
    built = await buildSite();
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    await built?.remove();
  });
  async function open(options?: Parameters<typeof openSite>[2], path = '/', referer = ADDRESS) {
    const site = await openSite(browser, built.files, options);
    const page = await site.context.newPage();
    page.setDefaultTimeout(8000);
    const errors: Error[] = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.goto(ADDRESS + path, { referer });
    await page.locator('astro-island:not([ssr])').first().waitFor({ state: 'attached' });
    return { site, page, errors };
  }

  test('only counts before a choice and after a rejection', async () => {
    const { site, page, errors } = await open();
    await page.getByRole('button', { name: 'Ridgeline' }).click();
    await toQuestion(page);
    await page.locator('#faq summary').first().click();
    await until(() => names(site).includes('site_question_opened'), 'the question was not counted');
    assert.deepEqual(await stored(page), ['']);
    const contexts = () => new Set(site.counted.map(([, , context]) => (context as { consent: string }).consent));
    assert.deepEqual([...contexts()], ['open']);

    await question(page).getByRole('button', { name: 'Reject' }).click();
    await question(page).waitFor({ state: 'detached' });
    await until(() => site.requests.includes(ours[1]!), 'the choice was not told');
    await page.locator('footer').getByRole('link', { name: 'Privacy policy' }).click();
    await until(() => names(site).filter((name) => name === 'site_page_opened').length === 2, 'no second page');
    assert.equal(await question(page).count(), 0);
    assert.deepEqual(await stored(page), ['insignia_choice']);
    assert.deepEqual(site.counted.at(-1), [
      'site_page_opened',
      {},
      { page: 'privacy', language: 'en', source: 'own', consent: 'no', device: 'computer', country: null },
    ]);
    assert.deepEqual(
      site.counted.filter(([name]) => name === 'site_consent_chosen').map(([, properties]) => properties),
      [{ choice: 'none', place: 'banner', version: 1 }],
    );
    assert.deepEqual(new Set(site.requests), new Set(ours));
    assert.deepEqual([site.agreed, errors], [[], []]);
  });

  test('follows a visitor after a yes without their logo or text, and stops at once', async () => {
    const address = '/?name=secret-name&utm_source=letter&gclid=secret-click';
    const { site, page, errors } = await open({}, address, 'https://example.com/?q=secret-search');
    await toQuestion(page);
    await question(page).getByRole('button', { name: 'Accept' }).click();
    const events = () => site.posthog.map(({ event }) => event);
    await until(() => events().includes('$pageview'), 'nothing followed the yes');

    const logo = picture();
    await page.locator('input[type=file]').setInputFiles({
      name: 'secret-logo.png',
      mimeType: 'image/png',
      buffer: logo,
    });
    await page.locator('.model .print img[src^="data:"]').waitFor();
    await page.locator('#sheet').click();
    const sheet = page.getByRole('dialog', { name: 'Sample order' });
    await sheet.getByText('secret-logo.png').click();
    await sheet.locator('.file img').click();
    await sheet.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: 'Open Designer' }).first().click();
    const designer = page.frameLocator('dialog.designer iframe');
    await designer
      .getByRole('button', { name: /secret-logo/ })
      .first()
      .waitFor();
    await designer.getByRole('button', { name: 'Close customizer' }).click();
    await page.getByRole('button', { name: 'Try the editor' }).click();
    const editor = page.locator('dialog.merchant');
    await editor.getByRole('button', { name: 'Add placement' }).click();
    await editor.getByRole('textbox').first().fill('secret-words');
    await editor.getByText('secret-words').first().click();
    await editor.getByRole('button', { name: 'Close demo' }).click();
    for (const step of [0, 2, 1]) await page.locator('.chooser h3 button').nth(step).click();
    await page.locator('#pricing').scrollIntoViewIfNeeded();
    const wanted = [
      '$snapshot',
      '$autocapture',
      '$$heatmap',
      'web_demo_opened',
      'web_editor_reached',
      'web_section_seen',
    ];
    await until(() => wanted.every((name) => events().includes(name)), `not all of ${wanted} in ${events()}`);
    await page.waitForTimeout(3000);

    const [number] = site.agreed;
    assert.ok(site.posthog.every(({ properties }) => properties.distinct_id === number));
    assert.ok(!events().includes('$exception') && !events().includes('$feature_flag_called'));
    const everything = JSON.stringify(site.posthog);
    assert.match(everything, /Your products\./);
    assert.match(everything, /sun\.webp/);
    assert.match(everything, /insigniacustomizer\.com\/\?utm_source=letter"/);
    assert.match(everything, /"https:\/\/example\.com\/"/);
    assert.doesNotMatch(everything, /secret/);
    assert.ok(!everything.includes(logo.toString('base64').slice(60, 90)));
    assert.ok(!everything.includes('data:image/png'));
    assert.deepEqual(
      new Set(site.counted.map(([name]) => name).filter((name) => !name.startsWith('site_'))),
      new Set(),
    );
    assert.ok(!JSON.stringify(site.counted).includes(number!));
    assert.deepEqual((await stored(page)).map((name) => name.replace('phc_test', '…')).sort(), [
      'insignia_choice',
      'insignia_visitor',
      'ph_…_posthog',
      'ph_…_posthog',
      'ph_…_posthog',
      'ph_…_posthog_cpm',
      'ph_…_primary_window_exists',
      'ph_…_session_registered_properties',
      'ph_…_window_id',
    ]);

    const panel = await openPanel(page);
    await panel.getByText(number!).waitFor();
    await panel.getByRole('switch', { name: /Statistics/ }).click();
    assert.equal(await panel.getByRole('switch', { name: /Recordings/ }).isChecked(), false);
    await panel.getByRole('button', { name: 'Save' }).click();
    await until(() => site.withdrawn.includes(number!), 'the number was not withdrawn');
    const before = site.posthog.length;
    const sent = site.requests.length;
    await page.locator('#features').scrollIntoViewIfNeeded();
    await page.locator('.chooser h3 button').nth(1).click();
    await page.waitForTimeout(5000);
    await page.goto(`${ADDRESS}/terms`);
    await page.waitForTimeout(1000);
    assert.equal(site.posthog.length, before);
    assert.ok(site.requests.slice(sent).every((address) => ours.includes(address)));
    assert.deepEqual(await stored(page), ['insignia_choice']);
    assert.ok(site.counted.some(([, properties]) => (properties as { choice?: string }).choice === 'withdrawn'));
    assert.deepEqual(errors, []);
  });

  test('stops in every tab, and asks again once the number has expired', async () => {
    const { site, page } = await open({}, '/support');
    const other = await site.context.newPage();
    await other.goto(ADDRESS);
    await toQuestion(other);
    await delayCookies(other);
    await question(page).getByRole('button', { name: 'Accept' }).click();
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    await question(other).waitFor({ state: 'detached' });
    await other.goto(`${ADDRESS}/terms`);
    const from = (path: string) => site.posthog.filter(({ properties }) => properties.$pathname === path).length;
    await until(() => from('/terms') > 0, 'the other tab was not followed');

    await delayCookies(page);
    const panel = await openPanel(other);
    await panel.getByRole('switch', { name: /Statistics/ }).click();
    await panel.getByRole('button', { name: 'Save' }).click();
    await panel.waitFor({ state: 'detached' });
    assert.deepEqual(site.withdrawn, site.agreed);
    await page.waitForTimeout(1000);
    const before = site.posthog.length;
    await page.locator('footer').scrollIntoViewIfNeeded();
    await page.locator('h1').click();
    await page.waitForTimeout(5000);
    assert.equal(site.posthog.length, before);
    assert.deepEqual(await stored(page), ['insignia_choice']);

    await openPanel(page);
    await page.getByRole('switch', { name: /Statistics/ }).click();
    await page.getByRole('button', { name: 'Save' }).click();
    await until(() => site.agreed.length === 2, 'the second yes was not told');
    await page.goto(ADDRESS + '/terms');
    await until(() => site.posthog.length > before, 'nothing followed the second yes');
    await page.waitForTimeout(3500);
    await site.context.clearCookies({ name: 'insignia_visitor' });
    const held = site.posthog.length;
    await page.locator('h1').click();
    await page.waitForTimeout(3500);
    assert.equal(site.posthog.length, held, 'sent without the cookie');
    await page.goto(ADDRESS + '/terms');
    await question(page).waitFor();
    await page.waitForTimeout(1000);
    assert.deepEqual([site.posthog.length, site.agreed.length], [held, 2]);
  });

  test('keeps telling a withdrawal and an objection that the server missed', async () => {
    const { site, page } = await open({}, '/support');
    await question(page).getByRole('button', { name: 'Accept' }).click();
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    site.down = true;
    const panel = await openPanel(page);
    await panel.getByRole('switch', { name: /Statistics/ }).click();
    await panel.getByRole('switch', { name: /Counting/ }).click();
    await panel.getByRole('button', { name: 'Save' }).click();
    await panel.getByText("your choice hasn't reached us yet").waitFor();
    await page.goto(ADDRESS + '/terms');
    await openPanel(page);
    await panel.getByText("your choice hasn't reached us yet").waitFor();
    assert.deepEqual(site.withdrawn, []);
    site.down = false;
    const counted = site.counted.length;
    await until(() => site.withdrawn.length === 1, 'the withdrawal was not told again');
    await panel.getByText("your choice hasn't reached us yet").waitFor({ state: 'detached' });
    assert.deepEqual(site.withdrawn, site.agreed);
    assert.match(await page.evaluate(() => document.cookie), /^insignia_choice=1\.000$/);
    assert.equal(site.counted.length, counted);
  });

  test('never takes the late answer to a yes after a withdrawal', async () => {
    const { site, page } = await open({}, '/support');
    let arrive = () => {};
    site.slow = new Promise((resolve) => {
      arrive = resolve;
    });
    await question(page).getByRole('button', { name: 'Accept' }).click();
    await until(() => site.agreed.length === 1, 'the yes was not told');
    site.slow = undefined;
    await page.goto(ADDRESS + '/terms');
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    const panel = await openPanel(page);
    await panel.getByRole('switch', { name: /Statistics/ }).click();
    await panel.getByRole('button', { name: 'Save' }).click();
    await panel.waitFor({ state: 'detached' });
    arrive();
    await page.waitForTimeout(1000);
    assert.equal(await page.evaluate(() => document.cookie), 'insignia_choice=1.001');
  });

  test('makes one number when two tabs tell a missed yes', async () => {
    const { site, page } = await open({ serverDown: true }, '/support');
    await question(page).getByRole('button', { name: 'Accept' }).click();
    const other = await site.context.newPage();
    await other.goto(ADDRESS + '/terms');
    const told = () => site.requests.filter((address) => address === ours[1]).length;
    await until(() => told() >= 2, 'the other tab did not tell the yes');
    await page.waitForTimeout(300);
    site.down = false;
    site.slow = new Promise((resolve) => setTimeout(resolve, 1000));
    for (const tab of [page, other])
      await tab.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    await page.waitForTimeout(1500);
    assert.equal(site.agreed.length, 1);
  });

  test('says that a choice is not finished only after something was switched off', async () => {
    const { site, page } = await open({}, '/support');
    const panel = page.getByRole('dialog', { name: 'Cookies and statistics' });
    const change = async (...names: RegExp[]) => {
      if (!(await panel.isVisible())) await openPanel(page);
      for (const name of names) await panel.getByRole('switch', { name }).click();
      await panel.getByRole('button', { name: 'Save' }).click();
    };
    await change(/Statistics/);
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    site.down = true;
    await change(/Counting/);
    await panel.waitFor({ state: 'detached' });
    await change(/Recordings/);
    await panel.waitFor({ state: 'detached' });
    site.down = false;
    await page.goto(ADDRESS + '/terms');
    await page.waitForFunction(() => /insignia_choice=1\.110(;|$)/.test(document.cookie));
    site.slow = new Promise(() => {});
    await change(/Recordings/);
    await panel.getByText("your choice hasn't reached us yet").waitFor({ timeout: 15_000 });
  });

  for (const [width, height] of [
    [320, 568],
    [390, 844],
    [720, 450],
  ] as const)
    test(`leaves the end of the page free at ${width} pixels`, async () => {
      const { page } = await open({ viewport: { width, height } }, '/support');
      await question(page).waitFor();
      const shifted = await page.evaluate(
        () =>
          new Promise<number>((resolve) => {
            new PerformanceObserver((list) =>
              resolve(list.getEntries().reduce((sum, entry) => sum + (entry as unknown as { value: number }).value, 0)),
            ).observe({ type: 'layout-shift', buffered: true });
            setTimeout(resolve, 500, 0);
          }),
      );
      assert.equal(shifted, 0);
      await page.evaluate(() => scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
      await page.waitForTimeout(200);
      const top = (await question(page).boundingBox())!.y;
      for (const last of ['[data-cookies]', '.company'].map((place) => page.locator(`footer ${place}`).last())) {
        const box = (await last.boundingBox())!;
        assert.ok(box.y + box.height <= top, `${last} is behind the question`);
      }
      await page.locator('footer').getByRole('button', { name: 'Cookies' }).click();
      await page.getByRole('dialog', { name: 'Cookies and statistics' }).waitFor();
    });

  test('takes Global Privacy Control as a no', async () => {
    const { site, page } = await open({ privacyControl: true });
    await page.locator('#pricing').scrollIntoViewIfNeeded();
    const panel = await openPanel(page);
    assert.equal(await question(page).count(), 0);
    assert.equal(await panel.getByRole('switch', { name: /Statistics/ }).isDisabled(), true);
    await panel.getByText('Global Privacy Control').waitFor();
    assert.deepEqual(new Set(site.requests), new Set([ours[0]]));
    assert.ok(site.counted.every(([, , context]) => (context as { consent: string }).consent === 'no'));
    assert.deepEqual(await stored(page), ['']);
  });

  test('stops counting a visitor who objects', async () => {
    const { site, page } = await open({}, '/support');
    const panel = await openPanel(page);
    await panel.getByRole('switch', { name: /Counting/ }).click();
    await panel.getByRole('button', { name: 'Save' }).click();
    await until(() => site.requests.includes(ours[1]!), 'the choice was not told');
    const counted = site.counted.length;
    await page.goto(ADDRESS);
    await page.locator('#faq').scrollIntoViewIfNeeded();
    await page.waitForTimeout(1000);
    assert.equal(site.counted.length, counted);
    assert.equal(site.requests.at(-1), ours[1]);
    assert.equal(await question(page).count(), 0);
  });

  test('tells a yes again when the server could not be reached', async () => {
    const { site, page } = await open({ serverDown: true }, '/support');
    await question(page).getByRole('button', { name: 'Accept' }).click();
    await until(() => site.requests.includes(ours[1]!), 'the choice was not told');
    await page.waitForTimeout(500);
    assert.deepEqual([site.agreed, site.posthog], [[], []]);
    site.down = false;
    await page.goto(ADDRESS);
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    assert.equal(site.agreed.length, 1);
  });

  test('measures time without a recording when only statistics are on', async () => {
    const { site, page } = await open();
    const panel = await openPanel(page);
    await panel.getByRole('switch', { name: /Statistics/ }).click();
    await panel.getByRole('button', { name: 'Save' }).click();
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    await page.locator('#pricing h2').hover();
    await page.waitForTimeout(2500);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const time = () => site.posthog.find(({ event }) => event === 'web_sections_read')?.properties;
    await until(() => time() !== undefined, 'no time was sent');
    assert.ok(Number(time()!.seconds_pricing) >= 1);
    assert.equal(time()!.last_section, 'pricing');
    await page.waitForTimeout(3000);
    assert.ok(site.posthog.every(({ event }) => event !== '$snapshot'));
    assert.ok(site.counted.some(([, properties]) => (properties as { choice?: string }).choice === 'statistics'));
  });

  test('can be used with a keyboard, in both languages', async () => {
    const { site, page } = await open({}, '/nl/privacy');
    await question(page).waitFor();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Accepteren');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    const panel = page.getByRole('dialog', { name: 'Cookies en statistieken' });
    await panel.getByRole('switch', { name: /Opnames/ }).focus();
    await page.keyboard.press('Space');
    assert.equal(await panel.getByRole('switch', { name: /Statistieken/ }).isChecked(), true);
    await panel.getByText('Die staan nu ook aan').waitFor();
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    assert.equal(await question(page).count(), 1);
    assert.deepEqual(site.requests.includes(ours[1]!), false);
  });
});
