import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium, type Page } from 'playwright';
import type { DesignerQuoteReview } from '../src/quote-review';

const root = fileURLToPath(new URL('../', import.meta.url));
const port = 4187;
const origin = `http://127.0.0.1:${port}`;
let vite: ChildProcess | undefined;
let browser: Browser;

before(async () => {
  vite = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url)),
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--strictPort',
      '--force',
    ],
    { cwd: root, stdio: 'ignore' },
  );
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await fetch(`${origin}/scripts/fixtures/customer-localization.html`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      // The local Vite server has not opened its port yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, 'local Vite fixture should start');
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  vite?.kill('SIGTERM');
});

async function openFixture(
  { width = 390, height = 844, colorScheme = 'light' } = {} as {
    width?: number;
    height?: number;
    colorScheme?: 'light' | 'dark';
  },
) {
  const page = await browser.newPage({
    viewport: { width, height },
    colorScheme,
  });
  await page.goto(`${origin}/scripts/fixtures/customer-localization.html`);
  await page.locator('.app').waitFor();
  await page.waitForFunction(() => Boolean(window.__customerLocalizationTest));
  return page;
}

async function setLocale(page: Page, locale: string) {
  await page.evaluate((value) => window.__customerLocalizationTest.setLocale(value), locale);
  await page.waitForFunction((value) => document.querySelector('.app')?.getAttribute('lang') === value, locale);
}

test('changing language while editing keeps focus, invalid input, and translated validation', async () => {
  const page = await openFixture();
  try {
    const quantity = page.locator('#quantity-white-small');
    await page.locator('.steps button').nth(1).click();
    await quantity.waitFor();
    await quantity.fill('1001');
    assert.equal(await quantity.getAttribute('aria-invalid'), 'true');
    await quantity.focus();

    await setLocale(page, 'en-XA');
    assert.equal(await quantity.inputValue(), '1001');
    assert.equal(await quantity.evaluate((input) => input === document.activeElement), true);
    assert.notEqual(
      await page.locator('.quantity-error').innerText(),
      'Use whole numbers from 0 to 999.',
      'validation text should render from the active catalog after the locale changes',
    );
  } finally {
    await page.close();
  }
});

test('the customer language picker retains edits, persists choices, and resets to the full host locale', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.goto(`${origin}/?scenario=classic&example=accordion&locale=de-CH`);
    await page.locator('.app').waitFor();
    const picker = page.locator('#customer-language');
    await picker.waitFor();
    assert.equal(await picker.inputValue(), '');
    assert.ok(await picker.getAttribute('aria-label'));
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');

    await page.locator('.steps button').nth(1).click();
    const quantity = page.locator('input[inputmode="numeric"]:enabled').first();
    await quantity.fill('3');
    await page.locator('.app').evaluate((node) => {
      node.dataset.localeIdentity = 'retained-design';
    });
    await picker.selectOption('it');
    await page.locator('.app[lang="it"]').waitFor();
    assert.equal(await picker.inputValue(), 'it');
    assert.equal(await page.locator('.app').getAttribute('data-locale-identity'), 'retained-design');
    assert.equal(await page.locator('.app').getAttribute('data-step'), '1');
    assert.equal(await quantity.inputValue(), '3');
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    assert.equal(await page.evaluate(() => localStorage.getItem('insignia.customer.language.v1')), 'it');

    await page.reload();
    await page.locator('.app[lang="it"]').waitFor();
    assert.equal(await page.locator('#customer-language').inputValue(), 'it');
    await page.locator('#customer-language').selectOption('');
    await page.locator('.app[lang="de"]').waitFor();
    assert.equal(await page.locator('#customer-language').inputValue(), '');
    assert.equal(await page.evaluate(() => localStorage.getItem('insignia.customer.language.v1')), null);
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  } finally {
    await page.close();
  }
});

test('language picker uses the exact customer wording locale and a 44px mobile target', async () => {
  const page = await openFixture({ width: 320, colorScheme: 'dark' });
  try {
    const picker = page.locator('#customer-language');
    await page.evaluate(() =>
      window.__customerLocalizationTest.setWordingOverlay({
        locale: 'en',
        messages: { 'customer:steps.quantities': { message: 'Merchant quantity heading' } },
      }),
    );
    await page.getByText('Merchant quantity heading').waitFor();
    await picker.selectOption('nl');
    await page.locator('.app[lang="nl"]').waitFor();
    assert.notEqual(await page.locator('.steps button').nth(1).innerText(), 'Merchant quantity heading');
    await picker.selectOption('');
    await page.getByText('Merchant quantity heading').waitFor();
    await page.waitForFunction(() => window.__customerLocalizationTest.languagePreferenceChanges().length === 2);
    assert.deepEqual(await page.evaluate(() => window.__customerLocalizationTest.languagePreferenceChanges()), [
      'nl',
      null,
    ]);
    const geometry = await picker.evaluate((select) => {
      const rect = select.getBoundingClientRect();
      const target = select.closest('.language-picker')!.getBoundingClientRect();
      return { width: rect.width, height: rect.height, targetWidth: target.width, targetHeight: target.height };
    });
    assert.ok(
      geometry.width >= 44 && geometry.height >= 44,
      `native picker target is too small: ${JSON.stringify(geometry)}`,
    );
    assert.ok(
      geometry.targetWidth >= 44 && geometry.targetHeight >= 44,
      `visible picker target is too small: ${JSON.stringify(geometry)}`,
    );
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const bounds = await page.evaluate(() => {
        const product = document.querySelector('.header-product')!.getBoundingClientRect();
        const actions = document.querySelector('.header-actions')!.getBoundingClientRect();
        const steps = document.querySelector('.steps')!;
        return {
          productRight: product.right,
          actionsLeft: actions.left,
          stepsClient: steps.clientWidth,
          stepsScroll: steps.scrollWidth,
          viewport: document.documentElement.clientWidth,
          document: document.documentElement.scrollWidth,
        };
      });
      assert.ok(
        bounds.productRight <= bounds.actionsLeft + 1,
        `${width}px product title region overlaps header actions: ${JSON.stringify(bounds)}`,
      );
      assert.ok(
        bounds.stepsScroll <= bounds.stepsClient + 1,
        `${width}px step navigation overflows: ${JSON.stringify(bounds)}`,
      );
      assert.ok(bounds.document <= bounds.viewport, `${width}px document overflows: ${JSON.stringify(bounds)}`);
    }
  } finally {
    await page.close();
  }
});

test('language change failure stays visible and recoverable at 320px in both themes', async () => {
  const output = fileURLToPath(new URL('../../../.m1-artifacts/frontend/customer-language/', import.meta.url));
  await mkdir(output, { recursive: true });
  for (const colorScheme of ['light', 'dark'] as const) {
    const page = await openFixture({ width: 320, colorScheme });
    try {
      await page.evaluate(() =>
        window.__customerLocalizationTest.setWordingOverlay({
          locale: 'en',
          messages: { 'customer:steps.quantities': { message: 'Incomplete {{missing}}' } },
        }),
      );
      const failure = page.locator('.language-picker-error');
      await failure.waitFor();
      assert.equal(await failure.innerText(), 'Language couldn’t be changed. Try again.');
      const bounds = await failure.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width };
      });
      assert.ok(
        bounds.left >= 0 && bounds.right <= 320,
        `${colorScheme} failure notice exceeds viewport: ${JSON.stringify(bounds)}`,
      );
      assert.ok(
        bounds.width > 0 && bounds.bottom > bounds.top,
        `${colorScheme} failure notice is not visible: ${JSON.stringify(bounds)}`,
      );
      await page.screenshot({ path: `${output}failure-320-${colorScheme}.png`, animations: 'disabled' });

      await page.locator('#customer-language').selectOption('de');
      await page.locator('.app[lang="de"]').waitFor();
      await failure.waitFor({ state: 'hidden' });
    } finally {
      await page.close();
    }
  }
});

test('a blocked language-preference write keeps the selection for the mounted session', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === window.localStorage && key === 'insignia.customer.language.v1') {
        throw new DOMException('Storage blocked', 'SecurityError');
      }
      return setItem.call(this, key, value);
    };
  });
  try {
    await page.goto(`${origin}/scripts/fixtures/customer-localization.html`);
    await page.locator('.app').waitFor();
    await page.waitForFunction(() => Boolean(window.__customerLocalizationTest));
    await page.locator('#customer-language').selectOption('fr');
    await page.locator('.app[lang="fr"]').waitFor();
    await page.locator('.steps button').nth(1).click();
    assert.equal(await page.locator('#customer-language').inputValue(), 'fr');
    assert.equal(await page.locator('.app').getAttribute('data-step'), '1');
  } finally {
    await page.close();
  }
});

test('header actions and centered steps do not overlap at intermediate desktop widths', {
  timeout: 180000,
}, async () => {
  for (const language of ['en', 'nl', 'de', 'fr', 'es', 'it']) {
    const page = await browser.newPage({ viewport: { width: 1024, height: 960 } });
    try {
      await page.goto(`${origin}/?scenario=classic&example=accordion&locale=${language}`);
      await page.locator(`.app[lang="${language}"]`).waitFor();
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        await page.waitForFunction((theme) => document.documentElement.dataset.theme === theme, colorScheme);
        for (const width of [800, 1024]) {
          await page.setViewportSize({ width, height: 960 });
          await page.evaluate(() => document.fonts.ready);
          const bounds = await page.evaluate(() => {
            const rect = (selector: string) => {
              const node = document.querySelector(selector);
              if (!node) return null;
              const box = node.getBoundingClientRect();
              return { left: box.left, right: box.right, width: box.width };
            };
            const lastStep = [...document.querySelectorAll('.steps button')].at(-1)?.getBoundingClientRect();
            const stepLabels = [...document.querySelectorAll('.steps button')].map((button) => {
              const label = button.querySelector('.step-label')!;
              const range = document.createRange();
              range.selectNodeContents(label);
              const buttonBounds = button.getBoundingClientRect();
              const textRects = [...range.getClientRects()];
              return {
                text: label.textContent,
                lineCount: textRects.length,
                inside: textRects.every((rect) => rect.left >= buttonBounds.left && rect.right <= buttonBounds.right),
              };
            });
            return {
              viewport: document.documentElement.clientWidth,
              scrollWidth: document.documentElement.scrollWidth,
              product: rect('.header-product'),
              steps: rect('.steps'),
              stepLabels,
              lastStepRight: lastStep?.right ?? null,
              actions: rect('.header-actions'),
            };
          });
          assert.ok(
            bounds.scrollWidth <= bounds.viewport,
            `${language} ${colorScheme} ${width}px header causes horizontal overflow: ${JSON.stringify(bounds)}`,
          );
          assert.ok(bounds.product && bounds.steps && bounds.actions, 'header regions should be present');
          assert.ok(
            bounds.product.right <= bounds.steps.left + 1,
            `${language} ${colorScheme} ${width}px product overlaps steps: ${JSON.stringify(bounds)}`,
          );
          assert.ok(
            bounds.lastStepRight !== null && bounds.lastStepRight <= bounds.actions.left + 1,
            `${language} ${colorScheme} ${width}px Review step overlaps header actions: ${JSON.stringify(bounds)}`,
          );
          for (const label of bounds.stepLabels) {
            assert.equal(
              label.lineCount,
              1,
              `${language} ${colorScheme} ${width}px step label wraps: ${JSON.stringify(label)}`,
            );
            assert.ok(
              label.inside,
              `${language} ${colorScheme} ${width}px step text escapes its button: ${JSON.stringify(label)}`,
            );
          }
        }
      }
    } finally {
      await page.close();
    }
  }
});

test('a pending cart request, failure, and retry retain design data and idempotency', async () => {
  const page = await openFixture();
  try {
    const quantity = page.locator('#quantity-white-small');
    await page.locator('.steps button').nth(1).click();
    await quantity.fill('5');
    await page.locator('.steps button').nth(2).click();
    await page.waitForFunction(() => document.querySelector('.app')?.getAttribute('data-step') === '2');
    await page.locator('.panel-footer .primary-button').click();
    await page.waitForFunction(() => window.__customerLocalizationTest.commitRequests().length === 1);
    const firstRequest = await page.evaluate(() => window.__customerLocalizationTest.commitRequests()[0]);

    await page.locator('#customer-language').selectOption('de');
    await page.locator('.app[lang="de"]').waitFor();
    assert.equal(await page.locator('.panel-footer .primary-button').getAttribute('aria-busy'), 'true');
    assert.equal((await page.evaluate(() => window.__customerLocalizationTest.commitRequests())).length, 1);

    await page.evaluate(() => window.__customerLocalizationTest.rejectCommit(0));
    await page.locator('.cart-submit-error').waitFor();
    const localizedError = await page.locator('.cart-submit-error').innerText();
    assert.notEqual(localizedError, 'Your cart could not be updated. Your customization is still here. Try again.');

    await page.locator('.panel-footer .back-button').click();
    await page.waitForFunction(() => document.querySelector('.app')?.getAttribute('data-step') === '1');
    assert.equal(await quantity.inputValue(), '5');
    await page.locator('.steps button').nth(2).click();
    await page.waitForFunction(() => document.querySelector('.app')?.getAttribute('data-step') === '2');
    await page.locator('.panel-footer .primary-button').click();
    await page.waitForFunction(() => window.__customerLocalizationTest.commitRequests().length === 2);
    const requests = await page.evaluate(() => window.__customerLocalizationTest.commitRequests());
    assert.notEqual(requests[0].requestId, requests[1].requestId);
    assert.equal(requests[0].idempotencyKey, firstRequest.idempotencyKey);
    assert.equal(requests[1].idempotencyKey, firstRequest.idempotencyKey);
  } finally {
    await page.close();
  }
});

test('Browse files keeps its visible name and follows the merchant upload description while open', async () => {
  const page = await openFixture();
  try {
    await page.locator('.artwork-choice').click();
    const browse = page.getByRole('button', { name: 'browse files', exact: true });
    await browse.focus();
    assert.equal(await browse.getAttribute('aria-description'), 'Upload artwork file');
    await page.evaluate(() =>
      window.__customerLocalizationTest.setWordingOverlay({
        locale: 'en',
        messages: { 'customer:artwork.uploadArtworkFile': { message: 'Upload your print design' } },
      }),
    );
    await browse.and(page.locator('[aria-description="Upload your print design"]')).waitFor({ timeout: 3000 });
    assert.equal(await browse.evaluate((button) => button === document.activeElement), true);
  } finally {
    await page.close();
  }
});

test('the artwork dialog tabs through visible controls and reopens the file chooser after cancel', {
  timeout: 30000,
}, async (t) => {
  const page = await openFixture();
  try {
    const opener = page.locator('.artwork-choice');
    await opener.click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    const browse = dialog.getByRole('button', { name: 'browse files', exact: true });
    const sample = dialog.getByRole('button', { name: 'fixture-logo.svg', exact: true });

    await page.keyboard.press('Tab');
    assert.equal(await browse.evaluate((button) => button === document.activeElement), true);
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => document.activeElement?.outerHTML);
    assert.equal(
      await sample.evaluate((button) => button === document.activeElement),
      true,
      `Tab after Browse files should focus the first artwork in the library. Focused element: ${focused}`,
    );
    await page.keyboard.press('Shift+Tab');
    assert.equal(await browse.evaluate((button) => button === document.activeElement), true);

    // Cancel in Chromium's chooser so the file input receives its native cancel event.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Page.enable');
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true, cancel: true });
    await page.evaluate(() => {
      document.addEventListener(
        'cancel',
        () => {
          document.body.dataset.chooserCanceled = 'true';
        },
        { capture: true, once: true },
      );
    });
    await page.keyboard.press('Space');
    await page.waitForFunction(() => document.body.dataset.chooserCanceled === 'true');
    assert.equal(await browse.evaluate((button) => button === document.activeElement), true);
    // Keep interception on the same connection and wait for Chromium to acknowledge the mode change.
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true, cancel: false });
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        cdp.once('Page.fileChooserOpened', () => resolve());
        t.signal.addEventListener('abort', () => reject(t.signal.reason), { once: true });
      }),
      page.keyboard.press('Enter'),
    ]);
    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'logo.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('fixture'),
    });
    await cdp.detach();
    const alert = dialog.getByRole('alert');
    await alert.waitFor();
    assert.equal(await alert.innerText(), 'Choose a PNG, JPG or SVG image.');

    await dialog.locator('.upload-zone').drop({
      files: { name: 'dropped-logo.png', mimeType: 'image/png', buffer: Buffer.from('fixture-image') },
    });
    await dialog.getByText('Opening file…').waitFor();
    await page.evaluate(() => window.__customerLocalizationTest.resolveUpload(0));
    await dialog.waitFor({ state: 'hidden' });
    await opener.getByText('dropped-logo.png', { exact: true }).waitFor();
    await page.waitForFunction(() => document.activeElement === document.querySelector('.artwork-choice'));
  } finally {
    await page.close();
  }
});

test('an upload pending state and failure follow the latest language without closing the dialog', async () => {
  const page = await openFixture();
  try {
    await page.locator('.artwork-choice').click();
    await page.locator('dialog[open]').waitFor();
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: 'browse files', exact: true }).press('Space'),
    ]);
    await chooser.setFiles({
      name: 'logo.png',
      mimeType: 'image/png',
      buffer: Buffer.from('fixture-image'),
    });
    await page.getByText('Opening file…').waitFor();
    await setLocale(page, 'en-XA');
    await page.evaluate(() => window.__customerLocalizationTest.rejectUpload(0));
    await page.locator('.upload-error').waitFor();
    assert.notEqual(
      await page.locator('.upload-error').innerText(),
      'We couldn’t open this image. Try another PNG, JPG or SVG.',
    );
    assert.equal(await page.locator('dialog[open]').count(), 1);

    await setLocale(page, 'en');
    assert.equal(
      await page.locator('.upload-error').innerText(),
      'We couldn’t open this image. Try another PNG, JPG or SVG.',
      'the stable upload failure reason should be rendered in the latest language',
    );
  } finally {
    await page.close();
  }
});

test('expanded customer copy fits 320px and 390px viewports in light and dark mode', async () => {
  const page = await openFixture({ width: 320 });
  try {
    await setLocale(page, 'en-XA');
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.waitForFunction((theme) => document.documentElement.dataset.theme === theme, colorScheme);
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 });
        const measurements = await page.evaluate(() => {
          const app = document.querySelector('.app');
          const steps = document.querySelector('.steps')!;
          const footer = document.querySelector('.panel-footer');
          return {
            viewport: document.documentElement.clientWidth,
            document: document.documentElement.scrollWidth,
            app: app ? { left: app.getBoundingClientRect().left, right: app.getBoundingClientRect().right } : null,
            steps: steps ? { client: steps.clientWidth, scroll: steps.scrollWidth } : null,
            footer: footer ? { client: footer.clientWidth, scroll: footer.scrollWidth } : null,
          };
        });
        assert.ok(
          measurements.document <= measurements.viewport,
          `${colorScheme} ${width}px document has horizontal overflow: ${JSON.stringify(measurements)}`,
        );
        assert.ok(
          !measurements.app || (measurements.app.left >= 0 && measurements.app.right <= width),
          `${colorScheme} ${width}px app exceeds viewport: ${JSON.stringify(measurements)}`,
        );
        assert.ok(
          !measurements.steps || measurements.steps.scroll <= measurements.steps.client + 1,
          `${colorScheme} ${width}px step navigation overflows: ${JSON.stringify(measurements)}`,
        );
        assert.ok(
          !measurements.footer || measurements.footer.scroll <= measurements.footer.client + 1,
          `${colorScheme} ${width}px footer overflows: ${JSON.stringify(measurements)}`,
        );
      }
    }
  } finally {
    await page.close();
  }
});

test('merchant wording updates the selected Designer without losing its quantity draft or focus', async () => {
  const page = await openFixture();
  try {
    await page.locator('.steps button').nth(1).click();
    const quantity = page.locator('#quantity-white-small');
    await quantity.fill('1001');
    await quantity.focus();
    await page.evaluate(() => {
      window.__customerLocalizationTest.setWordingOverlay({
        locale: 'nl',
        messages: {
          'customer:steps.quantities': { message: 'Aantallen' },
          'customer:quantities.useWholeNumbers': { message: 'Gebruik gehele getallen van 0 tot {{maxQuantity}}.' },
        },
      });
      window.__customerLocalizationTest.setLocale('nl');
    });
    await page.waitForFunction(() => document.querySelector('.app')?.getAttribute('lang') === 'nl');
    assert.equal(await quantity.inputValue(), '1001');
    assert.equal(await quantity.evaluate((input) => input === document.activeElement), true);
    assert.match(await page.locator('.steps button').nth(1).innerText(), /Aantallen/);
    assert.match(await page.locator('.quantity-error').innerText(), /Gebruik gehele getallen van 0 tot 999/);
    await page.evaluate(() => window.__customerLocalizationTest.setWordingOverlay(null));
    await page.waitForFunction(() =>
      document.querySelector('.quantity-error')?.textContent?.includes('Gebruik hele aantallen'),
    );
    assert.equal(await page.locator('.app').getAttribute('lang'), 'nl');
    assert.equal(await quantity.inputValue(), '1001');
    assert.equal(await quantity.evaluate((input) => input === document.activeElement), true);
    assert.match(await page.locator('.quantity-error').innerText(), /Gebruik hele aantallen/);
  } finally {
    await page.close();
  }
});

test('all bundled languages retain a design and fit the selected modal at supported widths', {
  timeout: 180000,
}, async () => {
  const output =
    process.env.INSIGNIA_CAPTURE_LANGUAGES === '1'
      ? fileURLToPath(new URL('../../insignia/.artifacts/languages-2026-11-04/customer/', import.meta.url))
      : null;
  if (output) await mkdir(output, { recursive: true });
  const captures = [];
  for (const language of ['nl', 'de', 'fr', 'es', 'it']) {
    const page = await openFixture();
    try {
      await page.locator('.steps button').nth(1).click();
      await page.locator('#quantity-white-small').fill('2');
      await setLocale(page, language);
      assert.equal(await page.locator('#quantity-white-small').inputValue(), '2');
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        await page.waitForFunction((theme) => document.documentElement.dataset.theme === theme, colorScheme);
        const files: Record<string, Record<string, string>> = { artwork: {}, quantities: {}, review: {} };
        for (const width of [1440, 390, 320]) {
          await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
          for (const [index, step] of ['artwork', 'quantities', 'review'].entries()) {
            await page.locator('.steps button').nth(index).click();
            await page.waitForFunction(
              (value) => document.querySelector('.app')?.getAttribute('data-step') === String(value),
              index,
            );
            await page.evaluate(() => document.fonts.ready);
            const bounds = await page.evaluate(() => ({
              viewport: innerWidth,
              document: document.documentElement.scrollWidth,
              steps: [document.querySelector('.steps')?.clientWidth, document.querySelector('.steps')?.scrollWidth],
              footer: [
                document.querySelector('.panel-footer')?.clientWidth,
                document.querySelector('.panel-footer')?.scrollWidth,
              ],
            }));
            assert.ok(
              bounds.document <= bounds.viewport + 1,
              `${language} ${colorScheme} ${step} ${width}: document overflow ${JSON.stringify(bounds)}`,
            );
            for (const region of ['steps', 'footer'] as const) {
              const [client, scroll] = bounds[region];
              assert.ok(
                client === undefined || (scroll !== undefined && scroll <= client + 1),
                `${language} ${colorScheme} ${step} ${width}: ${region} overflow ${JSON.stringify(bounds)}`,
              );
            }
            if (output) {
              const name = `customer-${language}-${colorScheme}-${step}-${width}.png`;
              await page.screenshot({ path: `${output}${name}`, animations: 'disabled', caret: 'hide' });
              files[step][width === 1440 ? 'desktop' : width === 390 ? 'mobile' : 'narrow'] = name;
            }
          }
        }
        for (const step of ['artwork', 'quantities', 'review'])
          captures.push({ language, colorScheme, step, ...files[step] });
      }
      await page.locator('.steps button').nth(1).click();
      assert.equal(await page.locator('#quantity-white-small').inputValue(), '2');
      assert.equal((await page.evaluate(() => window.__customerLocalizationTest.commitRequests())).length, 0);
    } finally {
      await page.close();
    }
  }
  if (output) await writeFile(`${output}manifest.json`, `${JSON.stringify(captures, null, 2)}\n`);
});

test('the actual customer preview forwards its language without remounting the design', async () => {
  const page = await browser.newPage();
  try {
    await page.goto(`${origin}/?scenario=classic&example=accordion&locale=de`);
    await page.locator('.app[lang="de"]').waitFor();
    await page.locator('.steps button').nth(1).click();
    await page.locator('input[inputmode="numeric"]:enabled').first().fill('3');
    await page.locator('.app').evaluate((node) => {
      node.dataset.localeIdentity = 'retained-design';
    });
    await page.evaluate(() => {
      const url = new URL(location.href);
      url.searchParams.set('locale', 'it');
      history.pushState({}, '', url);
      dispatchEvent(new PopStateEvent('popstate'));
    });
    await page.locator('.app[lang="it"]').waitFor();
    assert.equal(await page.locator('.app').getAttribute('data-locale-identity'), 'retained-design');
    assert.equal(await page.locator('.app').getAttribute('dir'), 'ltr');
    assert.equal(await page.locator('input[inputmode="numeric"]:enabled').first().inputValue(), '3');
  } finally {
    await page.close();
  }
});

test('the actual mobile artwork toolbar keeps view names readable beside the preview control', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    for (const language of ['nl', 'de', 'fr', 'es', 'it']) {
      await page.goto(`${origin}/?scenario=classic&example=accordion&locale=${language}`);
      await page.locator(`.app[lang="${language}"]`).waitFor();
      await page.locator('.print-card .artwork-choice').first().click();
      await page.locator('dialog[open] .artwork-library button').filter({ hasText: 'North outdoor club.svg' }).click();
      await page.locator('dialog[open]').waitFor({ state: 'hidden' });
      const control = page.locator('.inline-preview-toggle');
      await control.waitFor();
      assert.ok(await control.getAttribute('aria-label'), 'icon-only control keeps its translated accessible name');
      assert.equal(await control.locator('span').isVisible(), false);
      const views = page.locator('.view-tabs button');
      assert.deepEqual(await views.allTextContents(), ['Front', 'Back', 'Sleeve']);
      await views.nth(1).click();
      assert.equal(await views.nth(1).getAttribute('aria-pressed'), 'true');
    }
  } finally {
    await page.close();
  }
});

test('automatic customer language follows Shopify; browser fallback is only used without valid host context', async () => {
  const context = await browser.newContext({ locale: 'nl-BE' });
  const page = await context.newPage();
  try {
    await page.goto(`${origin}/?scenario=classic&example=accordion&locale=fr-CA`);
    await page.locator('.app[lang="fr"]').waitFor();
    assert.equal(await page.locator('#customer-language').inputValue(), '');
    await page.goto(`${origin}/?scenario=classic&example=accordion&locale=el-GR`);
    await page.locator('.app[lang="en"]').waitFor();
    await page.evaluate(() => localStorage.setItem('insignia.admin.language.v1', 'de'));
    await page.goto(`${origin}/?scenario=classic&example=accordion`);
    await page.locator('.app[lang="nl"]').waitFor();
    assert.equal(await page.locator('#customer-language').inputValue(), '');
    await page.locator('#customer-language').selectOption('it');
    await page.locator('.app[lang="it"]').waitFor();
    await page.reload();
    await page.locator('.app[lang="it"]').waitFor();
    await page.locator('#customer-language').selectOption('');
    await page.locator('.app[lang="nl"]').waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('insignia.admin.language.v1')), 'de');
    assert.equal(await page.locator('html').getAttribute('lang'), 'en', 'the Shopify host document is not rewritten');
  } finally {
    await context.close();
  }
});

test('returning to the active language supersedes older preparation and commits only the latest manual choice', async () => {
  const page = await browser.newPage();
  try {
    await page.goto(`${origin}/scripts/fixtures/customer-language-probe.html`);
    await page.locator('#active-locale').waitFor();
    const picker = page.locator('#customer-language');
    await picker.selectOption('de');
    await page.waitForFunction(() => window.__languageProbe.preparations().includes('de'));
    assert.equal(await page.locator('#active-locale').innerText(), 'en');
    await picker.selectOption('en');
    await page.waitForFunction(
      () => window.__languageProbe.preparations().filter((value) => value === 'en').length === 1,
    );
    await page.evaluate(() => window.__languageProbe.releaseGerman());
    await page.waitForFunction(() => document.querySelector('#preference-status')?.textContent === 'ready');
    assert.equal(await page.locator('#active-locale').innerText(), 'en');
    assert.equal(await picker.inputValue(), 'en');
    assert.deepEqual(await page.evaluate(() => window.__languageProbe.changes()), ['en']);
    assert.equal(await page.evaluate(() => localStorage.getItem('insignia.customer.language.v1')), 'en');
  } finally {
    await page.close();
  }
});

test('a storefront locale refresh retains pending manual intent and persists it once', async () => {
  const page = await browser.newPage();
  try {
    await page.goto(`${origin}/scripts/fixtures/customer-language-probe.html`);
    await page.locator('#active-locale').waitFor();
    const picker = page.locator('#customer-language');
    await picker.selectOption('de');
    await page.waitForFunction(
      () => window.__languageProbe.preparations().filter((value) => value === 'de').length === 1,
    );
    await page.evaluate(() => window.__languageProbe.setHostLocale('fr-CA'));
    await page.waitForFunction(
      () => window.__languageProbe.preparations().filter((value) => value === 'de').length === 2,
    );
    await page.evaluate(() => window.__languageProbe.releaseGerman());
    await page.waitForFunction(() => document.querySelector('#active-locale')?.textContent === 'de');
    assert.deepEqual(await page.evaluate(() => window.__languageProbe.changes()), ['de']);
    await picker.selectOption('');
    await page.waitForFunction(() => document.querySelector('#active-locale')?.textContent === 'fr');
    assert.equal(await page.locator('#active-locale').getAttribute('data-format-locale'), 'fr-CA');
    assert.deepEqual(await page.evaluate(() => window.__languageProbe.changes()), ['de', null]);
    assert.equal(await page.evaluate(() => localStorage.getItem('insignia.customer.language.v1')), null);
  } finally {
    await page.close();
  }
});

const reviewedDesigns: Omit<DesignerQuoteReview, 'intentId'> = {
  currency: 'EUR',
  exponent: 2,
  totalMinor: '8087',
  customizedQuantity: 7,
  currentGroupId: 'current-design',
  groups: [
    { id: 'current-design', label: 'Current shirt', quantity: 2, totalMinor: '2213', editable: true },
    { id: 'other-design', label: 'Other shirt', quantity: 5, totalMinor: '5874', editable: true },
  ],
};

async function openQuoteReview() {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`${origin}/scripts/fixtures/customer-localization.html?quote-review`);
  await page.waitForFunction(() => Boolean(window.__customerLocalizationTest));
  await page.locator('.steps button').nth(1).click();
  await page.locator('#quantity-white-small').fill('2');
  await page.locator('.steps button').nth(2).click();
  await page.waitForFunction(() => window.__customerLocalizationTest.reviewRequests() > 0);
  await page.evaluate((review) => window.__customerLocalizationTest.setQuoteReview(review), reviewedDesigns);
  return page;
}

function euro(minor: number) {
  return new Intl.NumberFormat('en', { style: 'currency', currency: 'EUR' }).format(minor / 100);
}

test('review separates exact multi-design totals from per-item costs and only links other editable designs', async () => {
  const page = await openQuoteReview();
  try {
    await page.evaluate(() =>
      window.__customerLocalizationTest.resolveReview(new Date(Date.now() + 60_000).toISOString()),
    );
    const totals = page.getByRole('region', { name: 'Totals per customization' });
    await totals.waitFor();
    await page.waitForFunction(() => document.querySelector('.review-group-total')?.textContent?.trim() === '€22.13');
    assert.deepEqual(await totals.locator('.review-group-total').allTextContents(), [euro(2213), euro(5874)]);
    assert.equal(await totals.getByText('2 items', { exact: true }).count(), 1);
    assert.equal(await totals.getByText('5 items', { exact: true }).count(), 1);
    assert.equal(await totals.getByText('Current customization', { exact: true }).count(), 1);
    assert.equal(await totals.getByRole('button').count(), 1);
    assert.equal(await totals.getByRole('button', { name: /Current shirt/ }).count(), 0);
    await totals.getByRole('button', { name: /Other shirt/ }).click();
    assert.deepEqual(await page.evaluate(() => window.__customerLocalizationTest.selectedQuoteGroups()), [
      'other-design',
    ]);
    await page.locator('.review-pricing summary').click();
    assert.equal(await page.locator('.review-pricing summary bdi').innerText(), euro(1200));
    assert.deepEqual(await page.locator('.review-pricing dd').allTextContents(), [euro(1000), euro(200)]);
    assert.equal(await page.locator('.review-pricing').getByText('Other shirt').count(), 0);
    assert.ok((await page.locator('.panel-footer').innerText()).includes(euro(8087)));
    // The main figure stays the open design's, as at Quantities; the cart's total is a line of its own.
    assert.equal(await page.locator('.footer-price > span').innerText(), '2 items');
    assert.equal(await page.locator('.footer-price strong').innerText(), euro(2213));
    assert.deepEqual(await page.locator('.footer-cart-total dd').allTextContents(), [euro(8087)]);
    assert.equal(await page.locator('.footer-cart-total dt').innerText(), 'All customized items (7)');

    await page.evaluate(
      (review) =>
        window.__customerLocalizationTest.setQuoteReview({
          ...review,
          customizedQuantity: 2,
          totalMinor: '2213',
          groups: [review.groups[0]!],
        }),
      reviewedDesigns,
    );
    await totals.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.review-pricing').getByText('Current shirt').count(), 0);
    assert.ok((await page.locator('.panel-footer').innerText()).includes(euro(2213)));
    assert.equal(await page.locator('.footer-price > span').innerText(), '2 items');
  } finally {
    await page.close();
  }
});

test('a design identical to one already in the cart shows the total of both, and says so', async () => {
  const page = await openQuoteReview();
  try {
    // The quote prices equal designs as one group: the 2 items here and the 3 already in the cart.
    await page.evaluate(
      (review) =>
        window.__customerLocalizationTest.setQuoteReview({
          ...review,
          customizedQuantity: 5,
          totalMinor: '5533',
          groups: [{ ...review.groups[0]!, quantity: 5, totalMinor: '5533' }],
        }),
      reviewedDesigns,
    );
    await page.evaluate(() =>
      window.__customerLocalizationTest.resolveReview(new Date(Date.now() + 60_000).toISOString()),
    );
    await page
      .locator('.footer-price strong')
      .filter({ hasText: euro(5533) })
      .waitFor();
    assert.equal(await page.locator('.footer-price > span').innerText(), 'All customized items (5)');
    assert.equal(await page.locator('.footer-cart-total').count(), 0);
  } finally {
    await page.close();
  }
});

async function openPricedReview(
  prints: number[],
  quantity: number,
  options: { currency?: string; locale?: string } = {},
) {
  const { currency = 'EUR', locale = 'en' } = options;
  const page = await browser.newPage({ viewport: { width: 320, height: 844 } });
  const query = new URLSearchParams({ 'quote-review': '', currency });
  // The fixture's own print costs 200.
  prints.forEach((price, index) => {
    query.append('print', `${index % 2 ? 'Rückseite' : 'Linke Brustseite außen'}|${price}`);
  });
  await page.goto(`${origin}/scripts/fixtures/customer-localization.html?${query}`);
  await page.waitForFunction(() => Boolean(window.__customerLocalizationTest));
  await page.evaluate((value) => window.__customerLocalizationTest.setLocale(value), locale);
  await page.locator(`.app[lang="${locale}"]`).waitFor();
  await page.locator('.steps button').nth(1).click();
  await page.locator('#quantity-white-small').fill(String(quantity));
  await page.locator('.steps button').nth(2).click();
  await page.waitForFunction(() => window.__customerLocalizationTest.reviewRequests() > 0);
  const unit = prints.reduce((sum, price) => sum + price, 200);
  const show = async ({ off = 0, items = quantity } = {}) => {
    const total = String((1000 + unit) * items + off);
    const review: Omit<DesignerQuoteReview, 'intentId'> = {
      currency,
      exponent: currency === 'JPY' ? 0 : 2,
      totalMinor: total,
      customizedQuantity: items,
      currentGroupId: 'open',
      groups: [{ id: 'open', quantity: items, totalMinor: total, baseTotalMinor: String(1000 * items) }],
    };
    await page.evaluate((value) => {
      window.__customerLocalizationTest.setQuoteReview(value);
      window.__customerLocalizationTest.resolveReview(new Date(Date.now() + 60_000).toISOString());
    }, review);
    const shown = new Intl.NumberFormat(locale, { style: 'currency', currency });
    const amount = shown.format(Number(total) / 10 ** review.exponent);
    await page.locator('.footer-price strong').filter({ hasText: amount }).waitFor();
  };
  const costs = () =>
    page
      .locator('.review-artwork')
      .evaluateAll((all) =>
        all.map((row) => [...row.querySelectorAll('bdi')].map((cost) => cost.textContent?.replaceAll('\u00a0', ' '))),
      );
  return { page, show, costs };
}

test('review shows what each print costs for all items, in the currency of the quote', async () => {
  for (const [prints, quantity, options, expected] of [
    [[], 1, {}, [['€2.00']]],
    [[700], 1, {}, [['€2.00'], ['€7.00']]],
    [[0], 25, {}, [['€50.00', '25 × €2.00'], ['Included']]],
    [
      [0, 1234567, 99, 500, 700],
      25,
      { locale: 'de' },
      [
        ['50,00 €', '25 × 2,00 €'],
        ['Inbegriffen'],
        ['308.641,75 €', '25 × 12.345,67 €'],
        ['24,75 €', '25 × 0,99 €'],
        ['125,00 €', '25 × 5,00 €'],
        ['175,00 €', '25 × 7,00 €'],
      ],
    ],
    [
      [1250],
      25,
      { currency: 'USD' },
      [
        ['$50.00', '25 × $2.00'],
        ['$312.50', '25 × $12.50'],
      ],
    ],
    [
      [850],
      25,
      { currency: 'JPY' },
      [
        ['¥5,000', '25 × ¥200'],
        ['¥21,250', '25 × ¥850'],
      ],
    ],
  ] as [number[], number, { currency?: string; locale?: string }, string[][]][]) {
    const { page, show, costs } = await openPricedReview(prints, quantity, options);
    try {
      await show();
      assert.deepEqual(await costs(), expected);
      const cut = await page
        .locator('.review-artwork-head, .review-artwork-head > *')
        .evaluateAll((all) => all.filter((part) => part.scrollWidth > part.clientWidth + 1 && part.clientWidth).length);
      assert.equal(cut, 0, `${JSON.stringify(options)}: nothing is cut off at 320 px`);
    } finally {
      await page.close();
    }
  }
});

test('review shows no price per print when the server charges another amount or for more items', async () => {
  const { page, show, costs } = await openPricedReview([700], 2);
  try {
    await show();
    assert.deepEqual(await costs(), [
      ['€4.00', '2 × €2.00'],
      ['€14.00', '2 × €7.00'],
    ]);
    for (const off of [1, -1]) {
      await show({ off });
      assert.deepEqual(await costs(), [[], []]);
    }
    // The same design already in the cart: the server sends one amount for the items together.
    await show({ items: 5 });
    assert.deepEqual(await costs(), [[], []]);
  } finally {
    await page.close();
  }
});

test('a phone held sideways reads items, customization, own total and then the cart total, without growing', async () => {
  const page = await openQuoteReview();
  try {
    await page.setViewportSize({ width: 844, height: 390 });
    const review = {
      ...reviewedDesigns,
      groups: reviewedDesigns.groups.map((group) => ({ ...group, baseTotalMinor: '2000' })),
    };
    const footer = page.locator('.panel-footer');
    const show = async (shown: typeof review) => {
      await page.evaluate((value) => window.__customerLocalizationTest.setQuoteReview(value), shown);
      await footer.locator('.footer-quote-breakdown').waitFor();
      return (await footer.boundingBox())?.height ?? Infinity;
    };
    await page.evaluate(() =>
      window.__customerLocalizationTest.resolveReview(new Date(Date.now() + 60_000).toISOString()),
    );
    const alone = await show({
      ...review,
      customizedQuantity: 2,
      totalMinor: '2213',
      groups: review.groups.slice(0, 1),
    });
    const both = await show(review);
    await footer.locator('.footer-cart-total').waitFor();
    assert.ok(both <= alone, `footer grows from ${alone}px to ${both}px`);
    const top = async (selector: string) => (await footer.locator(selector).boundingBox())?.y ?? NaN;
    const tops = [
      await top('.footer-quote-breakdown'),
      await top('.footer-price strong'),
      await top('.footer-cart-total'),
    ];
    assert.deepEqual(
      tops,
      [...tops].sort((a, b) => a - b),
    );
  } finally {
    await page.close();
  }
});

test('pending and unavailable reviews mask stale group totals and per-item prices', async () => {
  const page = await openQuoteReview();
  try {
    const totals = page.getByRole('region', { name: 'Totals per customization' });
    await totals.waitFor();
    await page.locator('.review-pricing summary').click();
    const amounts = page.locator('.review-group-total, .review-pricing bdi');
    await page.waitForFunction(() =>
      document.querySelector('.review-group-total')?.textContent?.includes('Calculating'),
    );
    const pending = await amounts.allTextContents();
    assert.equal(pending.length, 5);
    assert.ok(
      pending.every((text) => text.trim() === 'Calculating quote…'),
      JSON.stringify(pending),
    );
    await page.evaluate(() => window.__customerLocalizationTest.rejectReview());
    await page.waitForFunction(
      () => document.querySelector('.review-group-total')?.textContent?.trim() === 'Unavailable',
    );
    assert.ok((await amounts.allTextContents()).every((text) => text.trim() === 'Unavailable'));
    assert.equal((await totals.innerText()).includes(euro(2213)), false);
    assert.equal((await totals.innerText()).includes(euro(5874)), false);
  } finally {
    await page.close();
  }
});

test('a cart over the signed-set capacity names the limit in every language instead of Unavailable (#335)', async () => {
  const page = await openQuoteReview();
  try {
    await page.evaluate(() => window.__customerLocalizationTest.rejectReview('CAPACITY_EXCEEDED'));
    const alert = page.locator('.cart-submit-error');
    await alert.waitFor();
    const messages = new Set<string>();
    for (const [language, quantity] of [
      ['en', '10,000'],
      ['nl', '10.000'],
      ['de', '10.000'],
      ['fr', '10\u202f000'],
      ['es', '10.000'],
      ['it', '10.000'],
    ]) {
      await setLocale(page, language);
      const text = await alert.innerText();
      assert.ok(text.includes('32') && text.includes(quantity), `${language} names both limits: ${text}`);
      assert.doesNotMatch(
        text,
        /Unavailable|Niet beschikbaar|Nicht verfügbar|Indisponible|No disponible|Non disponibile/,
      );
      if (language === 'de') assert.match(text, /\bSie\b/, 'German uses formal Sie');
      messages.add(text);
    }
    assert.equal(messages.size, 6, 'each language has its own message');
  } finally {
    await page.close();
  }
});

test('design totals retain translated labels and fit narrow and desktop review layouts', async () => {
  const page = await openQuoteReview();
  try {
    await page.evaluate(() =>
      window.__customerLocalizationTest.resolveReview(new Date(Date.now() + 60_000).toISOString()),
    );
    const labels = [
      ['en', 'Totals per customization', 'Current customization'],
      ['nl', 'Totalen per personalisatie', 'Huidige personalisatie'],
      ['de', 'Summen je Personalisierung', 'Aktuelle Personalisierung'],
      ['fr', 'Totaux par personnalisation', 'Personnalisation actuelle'],
      ['es', 'Totales por personalización', 'Personalización actual'],
      ['it', 'Totali per personalizzazione', 'Personalizzazione attuale'],
    ];
    for (const [language, heading, current] of labels) {
      await setLocale(page, language);
      assert.equal(await page.locator('.review-design-totals h3').innerText(), heading);
      assert.equal(await page.locator('.review-design-totals').getByText(current, { exact: true }).count(), 1);
      for (const width of [320, 1440]) {
        await page.setViewportSize({ width, height: 1000 });
        const geometry = await page.locator('.review-design-totals').evaluate((section) => ({
          client: section.clientWidth,
          scroll: section.scrollWidth,
          rows: [...section.querySelectorAll('.review-group-row')].map((row) => ({
            infoRight: row.querySelector('.review-group-info')!.getBoundingClientRect().right,
            totalLeft: row.querySelector('.review-group-total')!.getBoundingClientRect().left,
            height: row.getBoundingClientRect().height,
          })),
        }));
        assert.ok(geometry.scroll <= geometry.client + 1, `${language} ${width}: totals overflow`);
        assert.ok(
          geometry.rows.every((row) => row.infoRight < row.totalLeft && row.height >= 44),
          `${language} ${width}: totals overlap or have small targets`,
        );
      }
    }
    await setLocale(page, 'en');
    await page.setViewportSize({ width: 390, height: 844 });
    const output = fileURLToPath(new URL('../../../.m1-artifacts/frontend/customer-language/', import.meta.url));
    await mkdir(output, { recursive: true });
    await page.locator('.review-design-totals').screenshot({ path: `${output}review-design-totals-390.png` });
  } finally {
    await page.close();
  }
});

test('an expired reviewed quote keeps its last totals and an enabled Add to cart', async () => {
  const page = await openQuoteReview();
  try {
    await page.evaluate((review) => {
      const expiresAt = new Date(Date.now() + 600).toISOString();
      window.__customerLocalizationTest.setQuoteReview({ ...review, expiresAt });
      window.__customerLocalizationTest.resolveReview(expiresAt);
    }, reviewedDesigns);
    await page.waitForFunction(() => document.querySelector('.review-group-total')?.textContent?.trim() === '€22.13');
    await page.waitForTimeout(900);
    assert.deepEqual(await page.locator('.review-group-total').allTextContents(), [euro(2213), euro(5874)]);
    assert.equal(await page.getByText('Unavailable', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Add to cart', exact: true }).isEnabled(), true);
  } finally {
    await page.close();
  }
});

test('single-method details wrap naturally and empty artwork uses an actionable 44px target in both themes', async () => {
  for (const colorScheme of ['light', 'dark'] as const) {
    const page = await openFixture({ width: 320, colorScheme });
    try {
      assert.equal(await page.locator('.fixed-method-detail strong').innerText(), 'Screen printing');
      assert.equal(await page.locator('.fixed-method-detail p').isVisible(), false);
      await page.locator('.fixed-method-detail summary').click();
      assert.equal(await page.locator('.fixed-method-detail p').innerText(), 'Vivid colors and fine detail');
      await page.locator('.fixed-method-detail summary').press('Enter');
      assert.equal(await page.locator('.fixed-method-detail p').isVisible(), false);
      assert.equal(await page.locator('.fixed-method-detail').evaluate((el) => el.scrollWidth <= el.clientWidth), true);
      await page.getByRole('button', { name: 'Remove artwork', exact: true }).click();
      await page.getByRole('button', { name: 'Add artwork', exact: true }).click();
      // The window listens for keys once its title has the focus.
      await page.locator('#dialog-title:focus').waitFor();
      await page.keyboard.press('Escape');
      const target = page.getByRole('button', { name: 'Add artwork for Front print', exact: true });
      const box = await target.boundingBox();
      assert.equal(box?.width, 44);
      assert.equal(box?.height, 44);
      assert.equal(
        await target.locator('span').evaluate((el) => getComputedStyle(el).color),
        await target.evaluate((el) => getComputedStyle(el).color),
      );
      await target.click();
      await page.getByRole('dialog', { name: 'Artwork for Front print' }).waitFor();
      await page.getByRole('button', { name: 'fixture-logo.svg', exact: true }).click();
      assert.equal(await page.locator('.empty-print-target').count(), 0);
      assert.equal(await page.locator('.print-overlay img').count(), 1);
    } finally {
      await page.close();
    }
  }
});

test('long method copy is available on request without truncation', async () => {
  const page = await openFixture({ width: 320, colorScheme: 'dark' });
  try {
    const name = 'Full-colour printing with detailed artwork preparation';
    const description =
      'Our team checks fine lines and small lettering before printing. Choose this method for artwork with several colours, gradients or detailed illustrations.\n\nThe final result depends on the material and the quality of the artwork you provide. We will contact you if changes are needed before production.';
    await page.evaluate(
      ({ label, description }) => window.__customerLocalizationTest.setMethod({ label, description }),
      { label: name, description },
    );
    await page.getByText(name, { exact: true }).waitFor();
    assert.equal(await page.getByText(description, { exact: true }).isVisible(), false);
    await page.locator('.fixed-method-detail summary').click();
    assert.equal(await page.getByText(description, { exact: true }).isVisible(), true);
    assert.equal(await page.locator('.fixed-method-detail').evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    await page.locator('.fixed-method-detail summary').press('Enter');
    assert.equal(await page.getByText(description, { exact: true }).isVisible(), false);
    await page.evaluate(() =>
      window.__customerLocalizationTest.setMethod({ label: 'Screen printing', description: '' }),
    );
    await page.locator('.fixed-method-detail strong').filter({ hasText: 'Screen printing' }).waitFor();
    assert.equal(
      await page.locator('.fixed-method-detail summary').count(),
      0,
      'a method without an explanation has no empty disclosure',
    );
  } finally {
    await page.close();
  }
});

test('position precision tools open on request and preserve nudge and undo behavior', async () => {
  const page = await browser.newPage({ viewport: { width: 320, height: 844 } });
  try {
    await page.goto(`${origin}/scripts/fixtures/customer-localization.html?movable=1`);
    const right = page.getByRole('button', { name: 'Move artwork right', exact: true });
    assert.equal(await right.isVisible(), false);
    const before = await page.locator('.inline-artwork').getAttribute('style');
    await page.locator('.position-adjustments summary').click();
    await right.click();
    const moved = await page.locator('.inline-artwork').getAttribute('style');
    assert.notEqual(moved, before);
    await page.getByRole('button', { name: 'Undo position change', exact: true }).click();
    assert.equal(await page.locator('.inline-artwork').getAttribute('style'), before);
    await page.locator('.position-adjustments summary').click();
    assert.equal(await right.isVisible(), false);
  } finally {
    await page.close();
  }
});

test('each review artwork control is named by its visible text in reading order, then the action', async () => {
  const page = await openFixture();
  try {
    await page.locator('.steps button').nth(1).click();
    await page.locator('#quantity-white-small').fill('1');
    await page.locator('.steps button').nth(2).click();
    const control = page.locator('.review-edit').first();
    await control.waitFor();
    for (const language of ['en', 'nl', 'de', 'fr', 'es', 'it']) {
      await setLocale(page, language);
      const visible = [
        await control.locator('strong').innerText(),
        await control.locator('.review-artwork-head > span').innerText(),
        (await control.locator('.file-name').getAttribute('title'))!,
      ].join(' ');
      // The snapshot reads `- button "name"`, with the name as a JSON string.
      const snapshot = await control.ariaSnapshot();
      const name = JSON.parse(snapshot.slice(snapshot.indexOf('"'), snapshot.lastIndexOf('"') + 1)) as string;
      assert.ok(name.startsWith(`${visible} `), `${language}: "${name}" should start with "${visible}"`);
      assert.ok(name.length > visible.length + 1, `${language}: the action follows the visible text`);
    }
  } finally {
    await page.close();
  }
});
