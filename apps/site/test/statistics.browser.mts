import { strict as assert } from 'node:assert';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, before, describe } from 'node:test';
import { deflateSync } from 'node:zlib';
import { BrowserErrorReportSchema } from '@insignia/contracts';
import type { Browser, Page } from 'playwright';
import { ADDRESS, buildSite, launch, openPostHog, openSite, POSTHOG } from './own-address.mts';

type Site = Awaited<ReturnType<typeof openSite>>;
const ours = [`${ADDRESS}/api/site/events`, `${ADDRESS}/api/site/choice`];
const names = (site: Site) => site.counted.map(([name]) => name);
const question = (page: Page) => page.getByRole('region', { name: /We use cookies|We gebruiken cookies/ });
const settings = (page: Page) => page.getByRole('dialog', { name: /Cookie settings|Cookie-instellingen/ });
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
async function reopen(page: Page) {
  await page.locator('footer').getByRole('button', { name: 'Cookies' }).click();
  return settings(page);
}
async function choose(page: Page, ...switches: string[]) {
  for (const name of switches) await settings(page).getByRole('switch', { name }).click();
  await settings(page).getByRole('button', { name: 'Allow selection' }).click();
}
/** What PostHog got that happened after this moment: what it got before can still be on its way then. */
const since = (site: Site, moment: number) =>
  site.posthog.flatMap(({ event, timestamp, properties }) => {
    const parts = properties.$snapshot_data as { timestamp: number }[] | undefined;
    const times = parts?.map((part) => part.timestamp) ?? [Date.parse(timestamp)];
    return times.some((time) => time > moment) ? [event] : [];
  });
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
    browser = await launch();
  });
  after(async () => {
    await browser?.close();
    await built?.remove();
  });
  async function open(options?: Parameters<typeof openSite>[2], path = '/', referer = ADDRESS) {
    const site = await openSite(browser, built.files, options);
    const page = await site.context.newPage();
    page.setDefaultTimeout(8000);
    const errors: unknown[] = [];
    site.context.on('weberror', (error) => errors.push(error.error()));
    site.context.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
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

    await question(page).getByRole('button', { name: 'Only necessary' }).click();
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
    await question(page).getByRole('button', { name: 'Allow all' }).click();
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
      '$web_vitals',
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
    assert.deepEqual((await stored(page)).map((name) => name.replace(`${number}_posthog`, '…')).sort(), [
      'insignia_choice',
      'insignia_visitor',
      'ph_…',
      'ph_…',
      'ph_…',
      'ph_…_cpm',
      'ph_…_primary_window_exists',
      'ph_…_session_registered_properties',
      'ph_…_window_id',
      'site-theme',
    ]);

    const panel = await reopen(page);
    assert.equal(await panel.getByRole('switch', { name: 'Necessary' }).isDisabled(), true);
    for (const [name, description] of [
      ['Preferences', /settings/],
      ['Statistics', /improve/],
      ['Marketing', /found us/],
    ] as const)
      assert.equal(await panel.getByRole('switch', { name, exact: true, description }).count(), 1, name);
    const sent = site.requests.length;
    await choose(page, 'Statistics');
    const no = Date.now();
    await until(() => site.withdrawn.includes(number!), 'the number was not withdrawn');
    await page.locator('#features').scrollIntoViewIfNeeded();
    await page.locator('.chooser h3 button').nth(1).click();
    await page.waitForTimeout(5000);
    await page.goto(`${ADDRESS}/terms`);
    await page.waitForTimeout(1000);
    assert.deepEqual(since(site, no), []);
    const deliveries = [`${POSTHOG}/e/`, `${POSTHOG}/s/`];
    const after = site.requests.slice(sent);
    assert.deepEqual(
      after.filter((address) => ![...ours, ...deliveries].includes(address)),
      [],
    );
    const clicks = site.posthog.filter(({ event }) => event === '$autocapture');
    assert.doesNotMatch(
      JSON.stringify(clicks),
      /Allow|Only necessary|Customise|cookies-title/,
      'the answer was counted',
    );
    assert.deepEqual(await stored(page), ['insignia_choice', 'site-theme']);
    assert.ok(site.counted.some(([, properties]) => (properties as { choice?: string }).choice === 'withdrawn'));
    assert.deepEqual(errors, []);
  });

  test('stops in every tab, and asks again once the number has expired', async () => {
    const { site, page, errors } = await open({}, '/support');
    const other = await site.context.newPage();
    await other.goto(ADDRESS);
    await toQuestion(other);
    await delayCookies(other);
    await question(page).getByRole('button', { name: 'Allow all' }).click();
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    await question(other).waitFor({ state: 'detached' });
    await other.goto(`${ADDRESS}/terms`);
    const from = (path: string) => site.posthog.filter(({ properties }) => properties.$pathname === path).length;
    await until(() => from('/terms') > 0, 'the other tab was not followed');

    await delayCookies(page);
    const panel = await reopen(other);
    await choose(other, 'Statistics');
    await panel.waitFor({ state: 'detached' });
    assert.deepEqual(site.withdrawn, site.agreed);
    await page.waitForTimeout(1000);
    const no = Date.now();
    await page.locator('footer').scrollIntoViewIfNeeded();
    await page.locator('h1').click();
    await page.waitForTimeout(5000);
    assert.deepEqual(since(site, no), []);
    assert.deepEqual(await stored(page), ['insignia_choice', 'site-theme']);

    await reopen(page);
    await choose(page, 'Statistics');
    await until(() => site.agreed.length === 2, 'the second yes was not told');
    await page.locator('h1').click();
    await page.waitForTimeout(3500);
    assert.deepEqual(since(site, no), [], 'followed before the next page');
    await page.goto(ADDRESS + '/terms');
    await until(
      () => site.posthog.some(({ properties }) => properties.distinct_id === site.agreed[1]),
      'nothing followed the second yes',
    );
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
    assert.deepEqual(await stored(page), ['insignia_choice'], 'Preferences stayed on');
    assert.deepEqual(errors, []);
  });

  for (const [what, answer] of [
    ['is refused only after', 1500],
    ['was refused before', 0],
  ] as const)
    test(`a no in another tab ends what ${what} it`, async () => {
      const { site, page } = await open({}, '/support');
      const other = await site.context.newPage();
      await other.goto(`${ADDRESS}/terms`);
      await question(page).getByRole('button', { name: 'Allow all' }).click();
      const from = (path: string) => site.posthog.filter(({ properties }) => properties.$pathname === path).length;
      await until(() => from('/support') > 0, 'nothing followed the yes');
      site.refusal = () => new Promise((resolve) => setTimeout(resolve, answer));
      const known = from('/support');
      await page.locator('h1').click();
      await until(() => from('/support') > known, 'nothing to refuse');
      await page.waitForTimeout(100);
      await reopen(other);
      await choose(other, 'Statistics');
      await page.waitForTimeout(answer + 500);
      const asked = () => site.requests.filter((address) => address.startsWith(POSTHOG)).length;
      const before = asked();
      // PostHog tries again within 8 seconds.
      await page.waitForTimeout(8000);
      assert.equal(asked(), before);
    });

  test('records nothing after a no, whatever the cookies say', async () => {
    const { site, page } = await open({}, '/support');
    await question(page).getByRole('button', { name: 'Allow all' }).click();
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    const yes = await site.context.cookies();
    await reopen(page);
    await choose(page, 'Statistics');
    await settings(page).waitFor({ state: 'detached' });
    await page.waitForTimeout(500);
    await site.context.addCookies(yes);
    const no = Date.now();
    await page.locator('h1').click();
    await page.waitForTimeout(5000);
    assert.deepEqual(since(site, no), []);
  });

  test('keeps telling a withdrawal and an objection that the server missed', async () => {
    const { site, page } = await open({}, '/support');
    await question(page).getByRole('button', { name: 'Allow all' }).click();
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    site.down = true;
    const panel = await reopen(page);
    await choose(page, 'Statistics');
    await panel.getByText("your choice hasn't reached us yet").waitFor();
    await page.goto(ADDRESS + '/privacy');
    await page.getByRole('switch', { name: 'Count my visits' }).click();
    await reopen(page);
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
    await question(page).getByRole('button', { name: 'Allow all' }).click();
    await until(() => site.agreed.length === 1, 'the yes was not told');
    site.slow = undefined;
    await page.goto(ADDRESS + '/terms');
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    const panel = await reopen(page);
    await choose(page, 'Statistics');
    await panel.waitFor({ state: 'detached' });
    arrive();
    await page.waitForTimeout(1000);
    assert.equal(await page.evaluate(() => document.cookie), 'insignia_choice=1.001');
  });

  test('makes one number when two tabs tell a missed yes', async () => {
    const { site, page } = await open({ serverDown: true }, '/support');
    await question(page).getByRole('button', { name: 'Allow all' }).click();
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

  test('says after 10 seconds that a withdrawal is not finished, and nothing after a new yes', async () => {
    const { site, page } = await open({}, '/support');
    await question(page).getByRole('button', { name: 'Allow all' }).click();
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    site.slow = new Promise(() => {});
    const panel = await reopen(page);
    await choose(page, 'Statistics');
    const message = panel.getByText("your choice hasn't reached us yet");
    await message.waitFor({ timeout: 15_000 });
    await page.setViewportSize({ width: 320, height: 568 });
    const [text, answers] = [(await message.boundingBox())!, (await panel.locator('.answers').boundingBox())!];
    assert.ok(text.y >= 0 && text.y + text.height <= answers.y, 'the answers cover the message');
    await choose(page, 'Statistics');
    await panel.waitFor({ state: 'detached' });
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
      const sizes = await question(page)
        .getByRole('button')
        .evaluateAll((buttons) => buttons.map((button) => [button.clientWidth, button.scrollWidth]));
      assert.ok(
        sizes.every(([wide, needed]) => needed! <= wide!),
        'a button is too small for its text',
      );
      // Refusing is as easy to see as allowing.
      if (width < 720) assert.ok(sizes[2]![0]! >= sizes[0]![0]! - 2, 'the no is smaller than the yes');
      for (const last of ['[data-cookies]', '.company'].map((place) => page.locator(`footer ${place}`).last())) {
        const box = (await last.boundingBox())!;
        assert.ok(box.y + box.height <= top, `${last} is behind the question`);
      }
      const panel = await reopen(page);
      await panel.evaluate((window) => Promise.all(window.getAnimations().map(({ finished }) => finished)));
      for (const button of await panel.getByRole('button').all()) {
        const { y, height: tall } = (await button.boundingBox())!;
        assert.ok(y >= 0 && y + tall <= height && tall >= 44, `${button} is not in view`);
      }
    });

  test('the question, the bar with its menu and the contents never cover each other', async () => {
    const { page } = await open({}, '/support');
    const box = async (place: string) => (await page.locator(place).boundingBox())!;
    for (const [width, height, path] of [
      [320, 400, '/support'],
      [390, 568, '/support'],
      [390, 844, '/support'],
      [640, 320, '/support'],
      [900, 401, '/support'],
      [1280, 320, '/support'],
      [1280, 480, '/privacy'],
    ] as const) {
      const size = `at ${width} × ${height}`;
      await page.setViewportSize({ width, height });
      await page.goto(ADDRESS + path);
      if (height < 400) await page.mouse.wheel(0, 300);
      await question(page).waitFor();
      const { y: top } = await box('.question');
      const bar = await box('header');
      assert.ok(bar.y + bar.height <= top, `the question covers the bar ${size}`);
      if (path === '/privacy') {
        await page.mouse.wheel(0, 600);
        await page.waitForTimeout(300);
        const contents = await box('.toc');
        assert.ok(contents.y >= bar.height && contents.y + contents.height <= top, `the contents are covered ${size}`);
      }
      await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
      await page.locator(width > 860 ? 'header summary' : '#menu').click();
      const list = await box(width > 860 ? '.demos' : 'header nav');
      const shown = await question(page).isVisible();
      assert.ok(!shown || list.y + list.height <= top, `the menu and the question cover each other ${size}`);
      await page.keyboard.press('Escape');
      await question(page).waitFor();
    }
  });

  for (const slow of ['visitor', 'home'])
    test(`counts a demo from the menu, also on arrival from another page with ${slow} loading last`, async () => {
      const { site, page, errors } = await open({}, '/support');
      await question(page).getByRole('button', { name: 'Customise' }).click();
      await choose(page, 'Statistics');
      await until(() => site.posthog.length > 0, 'nothing followed the yes');
      let held = 0;
      await page.route(new RegExp(`/${slow}\\.[^/]+\\.js$`), async (route) => {
        held++;
        // The address from before PostHog came is then underneath the open demo.
        if (slow === 'visitor') await page.waitForFunction(() => history.state?.insigniaDesigner);
        else await page.waitForTimeout(1500);
        await route.fallback();
      });
      const followed = (demo: string) =>
        site.posthog.filter(({ event, properties }) => event === 'web_demo_opened' && properties.demo === demo).length;
      const counted = (demo: string) =>
        site.counted.filter(
          ([name, properties]) => name === 'site_demo_opened' && (properties as { demo: string }).demo === demo,
        ).length;
      await page.goto(`${ADDRESS}/?utm_source=pigeon&demo=store#setup`, { referer: 'https://example.com/' });
      const editor = page.getByRole('dialog', { name: 'Demo of the merchant editor' });
      await editor.getByRole('button', { name: 'Publish' }).waitFor();
      await until(() => followed('editor') > 0, 'PostHog missed the demo that opened on arrival');
      await page.waitForFunction(() => history.state?.insigniaDesigner);
      await page.goBack();
      await editor.waitFor({ state: 'hidden' });
      assert.equal(page.url(), `${ADDRESS}/#setup`);

      await page.locator('header summary').click();
      await page.getByRole('link', { name: 'Try as a shopper' }).click();
      await until(() => followed('designer') > 0, 'PostHog missed the demo from the menu');
      await page.waitForTimeout(3500);
      assert.deepEqual(
        [held, followed('editor'), followed('designer'), counted('editor'), counted('designer')],
        [1, 1, 1, 1, 1],
      );
      // Without the links on the page: those of the menu have the demo in them.
      const sent = JSON.stringify(site.posthog, (name, value) =>
        /^(attributes|attr__href|\$elements.*|\$external_click_url)$/.test(name) ? undefined : value,
      );
      assert.doesNotMatch(sent, /pigeon|example\.com|demo=/);
      assert.deepEqual(errors, []);
    });

  test('counts the menu, the help links and our address when it is copied, each once', async () => {
    const { site, page, errors } = await open({ viewport: { width: 390, height: 844 } }, '/support');
    const values = (name: string) =>
      site.counted.filter(([one]) => one === name).map(([, properties]) => Object.values(properties as object)[0]);
    const copy = (place: string) =>
      page.evaluate((selector) => {
        getSelection()!.selectAllChildren(document.querySelector(selector)!);
        document.execCommand('copy');
      }, place);
    const menu = page.locator('#menu');
    for (let presses = 0; presses < 3; presses++) await menu.click();
    await page
      .locator('header')
      .getByRole('link', { name: 'Pricing' })
      .evaluate((link) => {
        link.addEventListener('click', (event) => event.preventDefault());
        (link as HTMLElement).click();
      });
    await page.locator('.theme').click();
    await copy('h1');
    await copy('.contact .guide-link');
    await copy('.contact .guide-link');
    await page.locator('a[data-link=help_start]').click();
    await page.waitForURL(`${ADDRESS}/#pricing`);
    await page.locator('#lang').click();
    await until(() => values('site_link_pressed').includes('language'), 'the language was not counted');
    assert.deepEqual(values('site_link_pressed'), ['menu_opened', 'menu_pricing', 'theme', 'help_start', 'language']);
    assert.deepEqual(values('site_button_pressed'), ['email_copied']);
    assert.deepEqual(errors, []);
  });

  for (const followed of [false, true])
    test(`counts each request button and the steps of the Designer demo ${followed ? 'also after a yes' : 'for everyone'}`, async () => {
      const { site, page, errors } = await open();
      if (followed) {
        await toQuestion(page);
        await question(page).getByRole('button', { name: 'Allow all' }).click();
        await until(() => site.posthog.length > 0, 'nothing followed the yes');
      }
      // No mail program opens.
      await page.evaluate(() => addEventListener('click', (event) => event.preventDefault()));
      const access = page.getByRole('link', { name: 'Request access' });
      for (let index = 0; index < (await access.count()); index++) await access.nth(index).click();
      for (const plan of ['Free', 'Standard', 'Pro'])
        await page.getByRole('link', { name: `Ask about ${plan}`, exact: true }).click();

      await page.locator('#demo .launch').click();
      const designer = page.frameLocator('dialog.designer iframe');
      const next = designer.locator('.panel-footer .primary-button');
      await next.click();
      await designer.locator('#quantity-0-M').fill('2');
      await next.click();
      await designer.locator('.cart-button').click();

      const buttons = ['request_access', 'ask_free', 'ask_standard', 'ask_pro'].map((button) => ({ button }));
      const steps = ['quantities', 'review', 'cart'].map((step) => ({ step }));
      const counted = (wanted: string) =>
        site.counted.filter(([name]) => name === wanted).map(([, properties]) => properties);
      const sent = (wanted: string, key: string) =>
        site.posthog.filter(({ event }) => event === wanted).map(({ properties }) => ({ [key]: properties[key] }));
      await until(() => counted('site_designer_reached').length === 3, 'not every step was counted');
      assert.deepEqual(counted('site_button_pressed'), buttons);
      assert.deepEqual(counted('site_designer_reached'), steps);
      if (followed) await until(() => sent('web_designer_reached', 'step').length === 3, 'not every step was sent');
      assert.deepEqual(sent('web_button_pressed', 'button'), followed ? buttons : []);
      assert.deepEqual(sent('web_designer_reached', 'step'), followed ? steps : []);
      assert.deepEqual(errors, []);
    });

  test('counts an address that does not exist, without the address', async () => {
    for (const [address, language, home] of [
      ['/secret-page', 'en', '/'],
      ['/nl/secret-page', 'nl', '/nl'],
    ] as const) {
      const { site, page } = await open({}, address);
      await until(() => site.counted.length > 0, 'not counted');
      assert.deepEqual(site.counted, [
        [
          'site_page_opened',
          {},
          { page: 'missing', language, source: 'own', consent: 'open', device: 'computer', country: null },
        ],
      ]);
      await page.locator('main a').click();
      await page.waitForURL(ADDRESS + home);
    }
  });

  test('keeps the address of a missing page from PostHog after a yes', async () => {
    const { site, page } = await open({}, '/support');
    await question(page).getByRole('button', { name: 'Allow all' }).click();
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    await page.goto(`${ADDRESS}/secret-page`);
    await until(() => JSON.stringify(site.counted).includes('"missing"'), 'not counted');
    await page.locator('main a').click();
    await page.waitForURL(`${ADDRESS}/`);
    await until(() => site.posthog.some(({ properties }) => properties.$pathname === '/'), 'not followed any more');
    assert.doesNotMatch(JSON.stringify(site.posthog), /secret-page/);
  });

  test('counts a demo that does not open', async () => {
    const { site, page } = await open();
    await page.route(/\/_astro\/(editor\.|designer-)[\w-]+\.js$/, (route) => route.abort());
    await page.getByRole('button', { name: 'Open Designer' }).first().click();
    const designer = page.locator('dialog.designer');
    await designer.getByRole('alert').waitFor();
    await designer.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: 'Try the editor' }).click();
    await page.locator('dialog.merchant').getByRole('alert').waitFor();
    const failed = () => site.counted.filter(([name]) => name === 'site_demo_failed').map(([, one]) => one);
    await until(() => failed().length === 2, 'not counted');
    assert.deepEqual(failed(), [{ demo: 'designer' }, { demo: 'editor' }]);
  });

  test('tells where a script of the page broke, and nothing of it after an objection', async () => {
    // The Designer is a page of its own, and the demo tells when it fails.
    const scripts = (await readdir(join(built.files, '_astro'))).filter((file) => /^(?!designer-).*\.js$/.test(file));
    const place = { type: 'Error', line: 1, column: 1 };
    assert.deepEqual(
      scripts.filter((file) => !BrowserErrorReportSchema.safeParse({ error: { ...place, file } }).success),
      [],
    );
    const { site, page } = await open({}, '/privacy');
    const navigation = scripts.find((file) => file.startsWith('navigation.'))!;
    const broken = await readFile(join(built.files, '_astro', navigation), 'utf8');
    const body = `${broken}\nsetTimeout(() => { throw new TypeError('secret') }, 500);`;
    await page.route(`**/${navigation}`, (route) => route.fulfill({ body, contentType: 'text/javascript' }));
    await page.reload();
    await until(() => site.crashes.length > 0, 'the crash was not told');
    assert.match(site.crashes.join(), /^page_crashed site at navigation\.js \d+$/);
    await page.getByRole('switch', { name: 'Count my visits' }).click();
    const crashed = page.waitForEvent('pageerror');
    await page.reload();
    await crashed;
    await page.waitForTimeout(500);
    assert.equal(site.crashes.length, 1);
  });

  test('takes Global Privacy Control as a no', async () => {
    const { site, page } = await open({ privacyControl: true });
    await page.locator('#pricing').scrollIntoViewIfNeeded();
    assert.equal(await question(page).count(), 0);
    const panel = await reopen(page);
    assert.equal(await panel.getByRole('switch', { name: 'Statistics' }).isDisabled(), true);
    assert.equal(await panel.getByRole('switch', { name: 'Marketing' }).isDisabled(), true);
    await panel.getByText('Your browser asks sites not to follow you').waitFor();
    assert.deepEqual(new Set(site.requests), new Set([ours[0]]));
    assert.ok(site.counted.every(([, , context]) => (context as { consent: string }).consent === 'no'));
    assert.deepEqual(await stored(page), ['']);
  });

  test('stops counting a visitor who objects on the privacy page, and shows a number only after a yes', async () => {
    const { site, page } = await open({}, '/privacy');
    const number = page.locator('#visitor-number');
    await number.getByText('none').waitFor();
    await question(page).getByRole('button', { name: 'Allow all' }).click();
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    await number.getByText(site.agreed[0]!).waitFor();
    const counting = page.getByRole('switch', { name: 'Count my visits' });
    assert.equal(await counting.isChecked(), true);
    await counting.click();
    await page.waitForFunction(() => /insignia_choice=1\.110(;|$)/.test(document.cookie));
    const counted = site.counted.length;
    await page.goto(ADDRESS);
    await page.locator('#faq').scrollIntoViewIfNeeded();
    await page.waitForTimeout(1000);
    assert.deepEqual([site.counted.length, site.withdrawn], [counted, []]);
    await page.goto(ADDRESS + '/privacy');
    assert.equal(await counting.isChecked(), false);
    await counting.click();
    await page.goto(ADDRESS);
    await until(() => site.counted.length > counted, 'not counted again');
  });

  test('tells a yes again when the server could not be reached', async () => {
    const { site, page } = await open({ serverDown: true }, '/support');
    await question(page).getByRole('button', { name: 'Allow all' }).click();
    await until(() => site.requests.includes(ours[1]!), 'the choice was not told');
    await page.waitForTimeout(500);
    assert.deepEqual([site.agreed, site.posthog], [[], []]);
    site.down = false;
    await page.goto(ADDRESS);
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    assert.equal(site.agreed.length, 1);
  });

  test('measures how long each part was looked at', async () => {
    const { site, page } = await open();
    await toQuestion(page);
    await question(page).getByRole('button', { name: 'Allow all' }).click();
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
    assert.ok(site.counted.some(([, properties]) => (properties as { choice?: string }).choice === 'statistics'));
  });

  test('tells that a visitor leaves and how long they looked, and nothing of that after a no', async () => {
    const posthog = await openPostHog();
    const leaving = await launch(posthog.port);
    try {
      const site = await openSite(leaving, built.files);
      const page = await site.context.newPage();
      await page.goto(ADDRESS);
      await toQuestion(page);
      await question(page).getByRole('button', { name: 'Allow all' }).click();
      await until(() => site.posthog.length > 0, 'nothing followed the yes');
      await page.locator('#pricing h2').hover();
      await page.waitForTimeout(2500);
      await page.goto(ADDRESS + '/support');
      const got = (name: string) => posthog.got.find(({ event }) => event === name)?.properties;
      await until(() => Boolean(got('$pageleave') && got('web_sections_read')), 'nothing told that they left');
      assert.deepEqual([got('$pageleave')!.distinct_id, got('$pageleave')!.$pathname], [site.agreed[0], '/']);
      assert.ok(Number(got('web_sections_read')!.seconds_pricing) >= 1);

      await until(() => site.posthog.some(({ properties }) => properties.$pathname === '/support'), 'not followed');
      await reopen(page);
      await choose(page, 'Statistics');
      await settings(page).waitFor({ state: 'detached' });
      await page.waitForTimeout(3500);
      const before = posthog.got.length;
      await page.goto(ADDRESS + '/terms');
      await page.waitForTimeout(1000);
      assert.equal(posthog.got.length, before);
    } finally {
      await leaving.close();
      posthog.close();
    }
  });

  test('can be used with a keyboard, in both languages', async () => {
    const { site, page } = await open({}, '/nl/privacy');
    await question(page).getByRole('heading', { name: 'We gebruiken cookies' }).waitFor();
    const focused = () => page.evaluate(() => document.activeElement?.textContent);
    for (const name of ['Privacy', 'Alles toestaan', 'Aanpassen']) {
      await page.keyboard.press('Tab');
      assert.equal(await focused(), name);
    }
    await page.keyboard.press('Enter');
    const on = (name: string) => settings(page).getByRole('switch', { name }).isChecked();
    assert.ok(
      await settings(page)
        .getByRole('switch', { name: 'Voorkeuren' })
        .evaluate((element) => element === document.activeElement),
    );
    // A screen reader only reads out a line that was there before its text.
    assert.equal(await settings(page).getByRole('status').count(), 2);
    assert.deepEqual(
      [await on('Noodzakelijk'), await on('Voorkeuren'), await on('Statistieken')],
      [true, false, false],
    );
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Space');
    assert.deepEqual([await on('Marketing'), await on('Statistieken')], [true, true]);
    await settings(page).getByText('Statistieken staat nu ook aan').waitFor();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Space');
    assert.deepEqual([await on('Marketing'), await on('Statistieken')], [false, false]);
    await page.keyboard.press('Escape');
    await settings(page).waitFor({ state: 'detached' });
    assert.equal(await focused(), 'Aanpassen');

    await page.locator('article [data-cookies]').focus();
    await page.keyboard.press('Enter');
    await settings(page).getByRole('button', { name: 'Alleen noodzakelijk' }).click();
    await settings(page).waitFor({ state: 'detached' });
    assert.equal(await question(page).count(), 0);
    assert.equal(await focused(), 'Cookie-instellingen');
    assert.deepEqual(site.agreed, []);
  });

  test('closing the settings without an answer leaves the question open and stores nothing', async () => {
    const { site, page } = await open({}, '/support');
    const customise = question(page).getByRole('button', { name: 'Customise' });
    const ways = [
      () => page.keyboard.press('Escape'),
      () => page.mouse.click(5, 5),
      () => settings(page).getByRole('button', { name: 'Close' }).click(),
    ];
    for (const leave of ways) {
      await customise.click();
      await settings(page).getByRole('switch', { name: 'Marketing' }).click();
      await leave();
      await settings(page).waitFor({ state: 'detached' });
    }
    await customise.click();
    await customise.evaluate((button: HTMLElement) => {
      document.querySelector<HTMLDialogElement>('dialog.cookies')!.close();
      button.click();
    });
    await page.waitForTimeout(300);
    assert.equal(await settings(page).count(), 1, 'not opened again right after it closed');
    await page.keyboard.press('Escape');
    await settings(page).waitFor({ state: 'detached' });
    await customise.dblclick();
    await page.waitForTimeout(300);
    assert.equal(await settings(page).count(), 1, 'closed by a double click');
    assert.equal(await settings(page).getByRole('switch', { name: 'Marketing' }).isChecked(), false);
    await page.keyboard.press('Escape');
    await question(page).waitFor();
    assert.deepEqual([await stored(page), site.requests.includes(ours[1]!)], [[''], false]);
  });

  test('closes after an answer in a browser that keeps nothing', async () => {
    const { page, errors } = await open({}, '/support');
    await page.addInitScript(() => {
      Object.defineProperty(Document.prototype, 'cookie', { get: () => '', set: () => {} });
      Object.defineProperty(window, 'localStorage', {
        get: () => {
          throw new DOMException('', 'SecurityError');
        },
      });
      LockManager.prototype.request = () => Promise.reject(new DOMException('', 'SecurityError'));
    });
    await page.reload();
    await question(page).getByRole('button', { name: 'Allow all' }).click();
    await question(page).waitFor({ state: 'detached' });
    await page.reload();
    await question(page).getByRole('button', { name: 'Customise' }).click();
    await choose(page, 'Marketing');
    await settings(page).waitFor({ state: 'detached' });
    assert.equal(await question(page).count(), 0);
    assert.deepEqual(errors, []);
  });

  test('without marketing keeps and sends nothing about where a visitor came from', async () => {
    const from = 'https://example.com/';
    const { site, page } = await open({}, '/?utm_source=pigeon&utm_campaign=pigeon', from);
    const kept = () =>
      page.evaluate(() => JSON.stringify([document.cookie, { ...localStorage }, { ...sessionStorage }, location.href]));
    await toQuestion(page);
    await question(page).getByRole('button', { name: 'Customise' }).click();
    await choose(page, 'Statistics');
    const got = (event: string, path: string) =>
      site.posthog.some((sent) => sent.event === event && sent.properties.$pathname === path);
    await until(() => got('$pageview', '/'), 'nothing followed the yes');
    await page.locator('#faq summary').first().click();
    await until(() => site.posthog.some(({ event }) => event === '$snapshot'), 'no recording');
    await until(() => got('web_question_opened', '/'), 'no event of ours');
    await until(() => got('$web_vitals', '/'), 'no loading times');
    assert.doesNotMatch(await kept(), /pigeon|example\.com/);
    await page.goto(`${ADDRESS}/terms`);
    await until(() => got('$pageview', '/terms'), 'the next page was not followed');
    await page.waitForTimeout(3500);
    const everything = JSON.stringify(site.posthog);
    assert.doesNotMatch(everything, /pigeon|example\.com|"source":"/);
    assert.match(everything, /\$session_entry_/);
    assert.doesNotMatch(await kept(), /pigeon|example\.com/);
    assert.deepEqual([site.agreed.length, site.marketing], [1, []]);
  });

  for (const marketing of [false, true])
    test(`cleans the address that Back returns to, ${marketing ? 'with' : 'without'} marketing`, async () => {
      const from = 'https://example.com/?q=secret';
      const { site, page } = await open({}, '/privacy?utm_source=pigeon&gclid=secret', from);
      await page.getByRole('navigation', { name: 'Contents' }).getByRole('link').nth(3).click();
      await question(page).getByRole('button', { name: 'Customise' }).click();
      await choose(page, marketing ? 'Marketing' : 'Statistics');
      await until(() => site.posthog.length > 0, 'nothing followed the yes');
      await page.goBack();
      await page.waitForFunction(() => !location.hash);
      assert.equal(page.url(), `${ADDRESS}/privacy${marketing ? '?utm_source=pigeon' : ''}`);
      await page.locator('h1').click();
      const got = (event: string, path: string) =>
        site.posthog.some((sent) => sent.event === event && sent.properties.$pathname === path);
      await until(() => got('$dead_click', '/privacy') && got('$web_vitals', '/privacy'), 'not all events after Back');
      await page.goto(`${ADDRESS}/terms`);
      await until(() => got('$pageview', '/terms'), 'the next page was not followed');
      await page.waitForTimeout(3500);
      const everything = JSON.stringify([
        site.posthog,
        await page.evaluate(() => [document.cookie, { ...localStorage }, { ...sessionStorage }]),
      ]);
      assert.doesNotMatch(everything, marketing ? /secret/ : /secret|pigeon|example\.com/);
      if (marketing) assert.match(everything, /privacy\?utm_source=pigeon"/);
    });

  test('a tab that wakes up after a change of marketing leaves the new number alone', async () => {
    const { site, page } = await open({}, '/support');
    await question(page).getByRole('button', { name: 'Allow all' }).click();
    await until(() => site.posthog.length > 0, 'nothing followed the yes');
    const asleep = await site.context.newPage();
    await asleep.addInitScript(() => Object.defineProperty(BroadcastChannel.prototype, 'onmessage', { set: () => {} }));
    await asleep.goto(`${ADDRESS}/terms`);
    const from = (number: string, path: string) =>
      site.posthog.some(({ properties }) => properties.distinct_id === number && properties.$pathname === path);
    await until(() => from(site.agreed[0]!, '/terms'), 'the other tab was not followed');
    await reopen(page);
    await choose(page, 'Marketing');
    await until(() => site.agreed.length === 2, 'no new number');
    await page.goto(`${ADDRESS}/support`);
    await until(() => from(site.agreed[1]!, '/support'), 'the new number was not followed');
    // PostHog writes it again soon, as a new visit.
    await page.evaluate((number) => {
      Object.assign(window, { wiped: [] });
      addEventListener('storage', ({ key, newValue }) => {
        if (key?.includes(number) && newValue === null) (window as unknown as { wiped: string[] }).wiped.push(key);
      });
    }, site.agreed[1]!);
    await asleep.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForTimeout(700);
    assert.deepEqual(await page.evaluate(() => (window as unknown as { wiped: string[] }).wiped), []);
  });

  test('ends the number with its campaign when only marketing goes off', async () => {
    const { site, page } = await open({}, '/support?utm_source=pigeon', 'https://example.com/');
    await question(page).getByRole('button', { name: 'Allow all' }).click();
    await until(() => JSON.stringify(site.posthog).includes('pigeon'), 'no campaign');
    const panel = await reopen(page);
    await choose(page, 'Marketing');
    const no = Date.now();
    await panel.waitFor({ state: 'detached' });
    assert.deepEqual(site.withdrawn, [site.agreed[0]]);
    await page.locator('h1').click();
    await page.waitForTimeout(3500);
    assert.deepEqual(since(site, no), [], 'followed after the withdrawal');
    const before = site.posthog.length;
    await page.goto(`${ADDRESS}/terms`);
    await until(() => site.posthog.length > before, 'the statistics did not go on');
    await page.waitForTimeout(3500);
    const after = site.posthog.slice(before);
    assert.ok(after.every(({ properties }) => properties.distinct_id === site.agreed[1]));
    assert.doesNotMatch(JSON.stringify(after), /pigeon|example\.com/);
    assert.equal(site.marketing.length, 1);
  });

  test('a new number never gets the campaign of the one before, also when the server is slow', async () => {
    const { site, page } = await open({}, '/support?utm_source=pigeon', 'https://example.com/');
    await question(page).getByRole('button', { name: 'Allow all' }).click();
    await until(() => JSON.stringify(site.posthog).includes('pigeon'), 'no campaign');
    await page.goto(`${ADDRESS}/privacy`);
    site.slow = new Promise((resolve) => setTimeout(resolve, 2500));
    await page.getByRole('switch', { name: 'Count my visits' }).click();
    await page.goto(`${ADDRESS}/support`);
    await reopen(page);
    await choose(page, 'Marketing');
    await until(() => site.agreed.length === 2, 'no new number');
    await settings(page).waitFor({ state: 'detached' });
    await page.goto(`${ADDRESS}/terms`);
    const after = () => site.posthog.filter(({ properties }) => properties.distinct_id === site.agreed[1]);
    await until(() => after().length > 0, 'the statistics did not go on');
    await page.waitForTimeout(3500);
    assert.doesNotMatch(JSON.stringify(after()), /pigeon|example\.com/);
    const names = (await stored(page)).filter((name) => name?.startsWith('ph_'));
    assert.ok(names.length > 0 && names.every((name) => name!.includes(site.agreed[1]!)), `kept ${names}`);
  });

  test('keeps light or dark for this visit, and only with Preferences for the next', async () => {
    const { site, page } = await open({ colorScheme: 'light' }, '/support');
    const theme = (tab: Page) => tab.evaluate(() => document.documentElement.dataset.theme);
    const nextVisit = async () => {
      await site.context.clearCookies({ name: 'site-theme' });
      await page.goto(ADDRESS + '/support');
      return theme(page);
    };
    await page.locator('header .theme').click();
    assert.equal(await theme(page), 'dark');
    const other = await site.context.newPage();
    await other.goto(ADDRESS + '/terms');
    assert.equal(await theme(other), 'dark', 'not in another tab of the same visit');
    await other.close();
    assert.equal(await nextVisit(), 'light', 'kept without an answer');

    await page.locator('header .theme').click();
    await question(page).getByRole('button', { name: 'Customise' }).click();
    await choose(page, 'Preferences');
    assert.equal(await nextVisit(), 'dark', 'not kept with Preferences on');
    assert.equal(await question(page).count(), 0);
    const panel = await reopen(page);
    assert.equal(await panel.getByRole('switch', { name: 'Preferences' }).isChecked(), true);
    await panel.getByRole('button', { name: 'Only necessary' }).click();
    await page.goto(ADDRESS + '/terms');
    assert.equal(await theme(page), 'dark', 'lost during the visit');
    assert.equal(await nextVisit(), 'light', 'kept after the withdrawal');
    assert.deepEqual([site.agreed, await stored(page)], [[], ['insignia_choice']]);
  });

  test('forgets a theme that was kept before the question existed after this visit', async () => {
    const { page } = await open({ colorScheme: 'light' }, '/support');
    await page.evaluate(() => localStorage.setItem('site-theme', 'dark'));
    await page.reload();
    await question(page).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    assert.equal(await page.evaluate(() => localStorage.getItem('site-theme')), null);
    await page.goto(ADDRESS + '/terms');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  });
});
