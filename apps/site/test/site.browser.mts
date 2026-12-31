import { strict as assert } from 'node:assert';
import test from 'node:test';
import { chromium, firefox, type Page } from 'playwright';
import { startPreview, visit } from './preview.mts';

for (const engine of [chromium, firefox]) {
  test(engine.name() + ' keeps the design local across the hero, Designer, language and order preview', async (t) => {
    const { origin, stop } = await startPreview();
    t.after(stop);
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 940 },
        reducedMotion: 'reduce',
        colorScheme: 'light',
      });
      page.setDefaultTimeout(3500);
      const errors: string[] = [];
      page.on('pageerror', (e) => {
        errors.push(e.message);
        console.error(e.message);
      });
      const requests: string[] = [];
      page.on('request', (r) => {
        if (!/^https?:/.test(r.url())) return;
        const url = new URL(r.url());
        requests.push(url.pathname);
        if (
          url.origin !== origin ||
          r.method() !== 'GET' ||
          url.search ||
          !/^\/(?:assets\/[a-z.-]+[0-9]?|_astro\/[\w.-]+\.(?:js|css)|[a-z]+\.png)?$/.test(url.pathname)
        )
          errors.push(r.url());
      });
      await visit(page, origin);
      const designerFiles = () =>
        requests.filter((path) => /^\/_astro\/designer(?:-[\w-]+\.js|-frame\.[\w-]+\.css)$/.test(path));
      assert.deepEqual(designerFiles(), []);
      const preloaded = await page
        .locator('link[rel=modulepreload]')
        .evaluateAll((links) => links.map((link) => link.getAttribute('href')));
      const scripts = requests.filter((path) => path.endsWith('.js'));
      assert.ok(scripts.length > 0);
      assert.deepEqual(
        scripts.filter((path) => !preloaded.includes(path)),
        [],
      );

      const logo = page.getByRole('button', { name: /Move artwork/ });
      await logo.focus();
      const box = await logo.boundingBox();
      assert.ok(box);
      await page.keyboard.press('ArrowDown');
      assert.ok((await logo.boundingBox())!.y > box.y);
      const start = await logo.boundingBox();
      assert.ok(start);
      await page.mouse.move(start.x + 10, start.y + 15);
      await page.mouse.down();
      await page.mouse.move(start.x + 28, start.y + 58, { steps: 5 });
      await page.mouse.up();
      assert.ok((await logo.boundingBox())!.x > start.x + 10);
      assert.ok((await logo.boundingBox())!.y > start.y + 35);
      await page.getByRole('button', { name: 'Open Designer' }).first().click();
      const frame = page.frameLocator('iframe');
      await frame.getByRole('button', { name: /Move.*Sun Club/i }).waitFor();
      assert.equal(designerFiles().length, 2);
      await page.keyboard.press('Escape');
      await page.locator('dialog').waitFor({ state: 'hidden' });
      await page.setViewportSize({ width: 320, height: 780 });
      await page.locator('#menu').focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.activeElement?.textContent === 'Demo', null, { timeout: 1000 });
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Ridgeline' }).click();
      await page.getByRole('button', { name: '12 cm' }).click();
      await page.getByRole('button', { name: 'Mint' }).click();
      await page.locator('#sheet').click();
      const modal = page.getByRole('dialog');
      assert.match(await modal.innerText(), /12 × 9.1 cm/);
      assert.match(await modal.innerText(), /Mint/);
      await page.keyboard.press('Escape');
      await page.evaluate(() => {
        const file = new File(
          [
            Uint8Array.from(
              atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='),
              (v) => v.charCodeAt(0),
            ),
          ],
          'local.png',
          { type: 'image/png' },
        );
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(file);
        document.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
      });
      await page.getByText('Low resolution', { exact: true }).waitFor();
      await page.locator('#sheet').click();
      assert.match(await modal.innerText(), /local.png/);
      await page.keyboard.press('Escape');
      await page
        .locator('input')
        .setInputFiles({ name: 'invalid.png', mimeType: 'image/png', buffer: Buffer.from('bad') });
      await page.getByRole('alert').waitFor();
      await page.locator('input').setInputFiles(new URL('../public/logo.png', import.meta.url).pathname);
      await page.getByRole('alert').waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'Open Designer' }).first().click();
      await frame.getByRole('button', { name: /Move.*logo.png/i }).waitFor();
      await frame.getByRole('button', { name: 'Close preview' }).click();
      await page.locator('#lang').click();
      await page.getByRole('button', { name: 'Donkere modus' }).click();
      await page.locator('.compare summary').click();
      await page.locator('#faq summary').first().click();
      for (const width of [320, 360, 375, 390, 620, 730, 861, 1060, 1280, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        const cutOff = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>('button,a,summary,table')]
            .filter(
              (el) =>
                el.offsetWidth &&
                (el.getBoundingClientRect().right > innerWidth + 1 || el.getBoundingClientRect().left < -1),
            )
            .map((el) => el.textContent),
        );
        assert.deepEqual(cutOff, [], width + 'px ' + cutOff);
      }
      await page.getByRole('button', { name: 'Demo herstellen' }).click();
      await page.getByRole('button', { name: 'Designer openen' }).first().click();
      await frame.getByText('Klassiek T-shirt').first().waitFor();
      assert.equal(new URL(page.url()).pathname, '/nl');
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });
}

test('a chosen design slides to the shirt and on to the order, which keeps the old one until then', async (t) => {
  const { origin, stop } = await startPreview();
  t.after(stop);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  page.setDefaultTimeout(3500);
  await visit(page, origin);
  const card = page.locator('.mini');
  const visible = () =>
    card
      .locator('.print img')
      .evaluateAll((logos) =>
        logos.filter((logo) => getComputedStyle(logo).opacity !== '0').map((logo) => logo.getAttribute('src')),
      );
  const choose = async (name: string, at: number) => {
    await page.getByRole('button', { name, exact: true }).click();
    await page.locator('.arriving').waitFor({ state: 'attached' });
    await page.evaluate((time) => {
      for (const slide of document.getAnimations()) {
        slide.pause();
        slide.currentTime = time;
      }
    }, at);
  };
  const arrive = async () => {
    await page.evaluate(() => {
      for (const slide of document.getAnimations()) slide.finish();
    });
    await page.locator('.arriving').waitFor({ state: 'detached' });
  };

  await choose('Ridgeline', 290);
  assert.deepEqual(await visible(), ['/assets/sun.webp']);
  assert.match(await card.innerText(), /28 × 28 cm/);
  await arrive();
  assert.deepEqual(await visible(), ['/assets/ridge.svg']);
  assert.match(await card.innerText(), /28 × 21\.2 cm/);

  await choose('Good Days', 290);
  await choose('Sun Club', 290);
  assert.deepEqual(await visible(), ['/assets/ridge.svg']);
  await arrive();
  assert.deepEqual(await visible(), ['/assets/sun.webp']);

  await page.setViewportSize({ width: 390, height: 500 });
  await page.evaluate(() => scrollTo(0, 0));
  await page.getByRole('button', { name: 'Ridgeline', exact: true }).click();
  await page.locator('.arriving').waitFor({ state: 'attached' });
  assert.equal(
    await card
      .locator('.print img')
      .evaluateAll((logos) => logos.reduce((count, logo) => count + logo.getAnimations().length, 0)),
    0,
  );
  await arrive();
  assert.deepEqual(await visible(), ['/assets/ridge.svg']);
});

/** Skips to the end of everything that moves, then finds the designs that aren't exactly in their own place. */
async function misplaced(page: Page) {
  await page.evaluate(() => {
    for (const animation of document.getAnimations()) animation.finish();
  });
  return page.locator('.print img').evaluateAll((logos) =>
    logos
      .filter((logo) => {
        const at = logo.getBoundingClientRect();
        const place = logo.parentElement!.getBoundingClientRect();
        const off = [at.x - place.x, at.y - place.y, at.width - place.width, at.height - place.height];
        return getComputedStyle(logo).opacity !== '1' || off.some((pixels) => Math.abs(pixels) > 1);
      })
      .map((logo) => logo.closest('.model, .mini, .scene, .collection')?.className),
  );
}
const designs = (page: Page, place: string) =>
  page.locator(place + ' .print img').evaluateAll((logos) => logos.map((logo) => logo.getAttribute('src')));

for (const width of [1440, 390]) {
  test('the design ends up in its place at ' + width + ' pixels, also after quick presses', async (t) => {
    const { origin, stop } = await startPreview();
    t.after(stop);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 850 } });
    page.setDefaultTimeout(3500);
    await visit(page, origin);
    for (const name of ['Ridgeline', 'Good Days', 'Sun Club', 'Good Days'])
      await page.getByRole('button', { name, exact: true }).click();
    await misplaced(page);
    await page.locator('.arriving').waitFor({ state: 'detached' });
    assert.deepEqual(await designs(page, '.model'), ['/assets/flower.svg']);
    assert.deepEqual(await designs(page, '.mini'), ['/assets/flower.svg']);

    await page.locator('.scene[data-waiting]').waitFor({ state: 'attached' });
    for (const picture of ['.scene', '.collection']) await page.locator(picture).scrollIntoViewIfNeeded();
    await page.locator('[data-waiting]').first().waitFor({ state: 'detached' });
    assert.deepEqual(await misplaced(page), []);

    const steps = page.locator('.chooser h3 button');
    for (const step of [1, 2, 0, 1]) await steps.nth(step).click();
    assert.deepEqual(await misplaced(page), []);
    assert.deepEqual(await designs(page, '.scene'), Array(3).fill('/assets/flower.svg'));
  });
}

test('the design is in its place at once with less movement and without scripts', async (t) => {
  const { origin, stop } = await startPreview();
  t.after(stop);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const calm = await browser.newPage({ reducedMotion: 'reduce' });
  await visit(calm, origin);
  await calm.locator('.chooser h3 button').nth(2).click();
  assert.equal(await calm.evaluate(() => document.getAnimations().length), 0);
  assert.equal(await calm.locator('[data-waiting]').count(), 0);
  assert.deepEqual(await misplaced(calm), []);

  const plain = await browser.newPage({ javaScriptEnabled: false });
  await plain.goto(origin);
  assert.deepEqual(await misplaced(plain), []);
});

test('a swipe up or down on the logo leaves it in place, and a finger drags it sideways', async (t) => {
  const { origin, stop } = await startPreview();
  t.after(stop);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 410, height: 780 }, hasTouch: true, isMobile: true });
  page.setDefaultTimeout(3500);
  await visit(page, origin);
  const logo = page.locator('.model .print');
  const touch = await page.context().newCDPSession(page);
  const swipe = async (across: number, down: number) => {
    const box = await logo.boundingBox();
    assert.ok(box);
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await logo.evaluate((element) => {
      element.dataset.moves = '0';
      new MutationObserver((changes) => {
        element.dataset.moves = String(Number(element.dataset.moves) + changes.length);
      }).observe(element, { attributeFilter: ['style'] });
    });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let step = 1; step <= 10; step++) {
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x + (across * step) / 10, y: y + (down * step) / 10 }],
      });
      await page.evaluate(() => new Promise(requestAnimationFrame));
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    return Number(await logo.getAttribute('data-moves'));
  };
  assert.equal(await swipe(6, -200), 0);
  assert.ok((await page.evaluate(() => scrollY)) > 100);
  assert.ok((await swipe(40, 6)) > 0);
});
