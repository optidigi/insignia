import { strict as assert } from 'node:assert';
import test, { type TestContext } from 'node:test';
import { type BrowserContextOptions, chromium } from 'playwright';
import { startPreview, visit } from './preview.mts';

async function start(t: TestContext, path: string, options: BrowserContextOptions = {}) {
  const { origin, stop } = await startPreview();
  t.after(stop);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce', ...options });
  page.setDefaultTimeout(5000);
  await visit(page, origin + path);
  return {
    page,
    origin,
    summary: page.locator('header summary'),
    shopper: page.getByRole('link', { name: 'Try as a shopper' }),
    owner: page.getByRole('link', { name: 'Try as a store owner' }),
    designer: page.getByRole('dialog', { name: 'Insignia Designer' }),
    editor: page.getByRole('dialog', { name: 'Demo of the merchant editor' }),
    /** A demo is open for the Back button a moment after it shows. */
    back: async () => {
      await page.waitForFunction(() => history.state?.insigniaDesigner);
      await page.goBack();
    },
    focused: () => page.evaluate(() => document.activeElement?.id || document.activeElement?.textContent),
  };
}

test('Demo offers both demos by mouse, and a closed demo returns to it', async (t) => {
  const { page, origin, summary, shopper, owner, designer, editor, focused, back } = await start(t, '/');
  for (const [choice, demo] of [
    [shopper, designer],
    [owner, editor],
  ] as const) {
    await summary.click();
    await choice.click();
    await demo.waitFor();
    assert.equal(await shopper.isVisible(), false);
    await back();
    await demo.waitFor({ state: 'hidden' });
    assert.equal(await focused(), 'Demo');
    assert.equal(page.url(), origin + '/');
  }
  await summary.click();
  await page.mouse.click(20, 500);
  await shopper.waitFor({ state: 'hidden' });
});

test('Demo works by keyboard: Escape returns to it, and leaving closes it, also at once', async (t) => {
  const { page, summary, shopper, owner, editor, focused } = await start(t, '/');
  await summary.press('Enter');
  await shopper.waitFor();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Escape');
  await shopper.waitFor({ state: 'hidden' });
  assert.equal(await focused(), 'Demo');
  // In one go, so that the focus is gone before the page hears that the choice opened.
  await summary.evaluate((element: HTMLElement) => {
    element.click();
    document.querySelector<HTMLElement>('header .access')!.focus();
  });
  await page.waitForTimeout(100);
  assert.equal(await shopper.isVisible(), false);
  await summary.press('Enter');
  await owner.press('Enter');
  await editor.waitFor();
});

test('a demo opens from another page, and Back returns there', async (t) => {
  const { page, origin, summary, owner, editor } = await start(t, '/support');
  await summary.click();
  await owner.click();
  await editor.getByRole('button', { name: 'Publish' }).waitFor();
  assert.equal(page.url(), origin + '/#setup');
  await page.waitForFunction(() => history.state?.insigniaDesigner);
  await editor.getByRole('button', { name: 'Close demo' }).click();
  await editor.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !history.state?.insigniaDesigner);
  await page.goBack();
  await page.waitForURL('**/support');
  await visit(page, origin + '/?utm_source=news&demo=store#setup');
  await editor.waitFor();
  assert.equal(page.url(), origin + '/?utm_source=news#setup');
});

test('the menu on a phone is a list with both demos, and fits on a low screen', async (t) => {
  const { page, shopper, owner, editor, focused, back } = await start(t, '/', {
    viewport: { width: 390, height: 844 },
  });
  const menu = page.locator('#menu');
  await menu.click();
  for (const link of await page.locator('header nav').locator('a, summary').all())
    assert.ok((await link.boundingBox())!.height >= 44);
  await page.keyboard.press('Escape');
  await shopper.waitFor({ state: 'hidden' });
  assert.equal(await focused(), 'menu');
  await menu.click();
  await owner.click();
  await editor.waitFor();
  assert.equal(await shopper.isVisible(), false);
  await back();
  await editor.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 640, height: 320 });
  await menu.click();
  await page.getByRole('navigation').getByText('FAQ').click();
  await page.waitForURL('**/#faq');
});

test('the bar stays above the section that a link leads to, except on a low screen', async (t) => {
  const { page } = await start(t, '/privacy');
  const bar = () => page.locator('header').evaluate((element) => element.getBoundingClientRect().bottom);
  await page.getByRole('navigation', { name: 'Contents' }).getByRole('link').nth(4).click();
  await page.locator('.toc [aria-current]').waitFor();
  assert.equal(await bar(), 74);
  const top = await page.locator(':target').evaluate((element) => element.getBoundingClientRect().top);
  assert.ok(top >= 74 && top < 130);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByText('Pricing').click();
  await page.waitForURL('**/#pricing');
  await page.waitForFunction(() => scrollY > 500);
  assert.equal(await bar(), 74);
  assert.ok((await page.locator('#pricing h2').boundingBox())!.y > 74);
  await page.setViewportSize({ width: 640, height: 320 });
  assert.ok((await bar()) < 0);
});
