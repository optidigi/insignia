import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { chromium } from 'playwright';

const require = createRequire(new URL('../../../../frontend/admin/package.json', import.meta.url));
const { build } = require('esbuild');
const admin = new URL('../../../../frontend/admin/', import.meta.url).pathname;

// Bundle the actual component in memory: no shared build artifacts are changed.
async function fixture(t: import('node:test').TestContext) {
  const bundle = await build({
    stdin: {
      contents: `
      import { h, render } from 'preact';
      import Dialog from './src/placement/placement-setup-copy-dialog.tsx';
      class Modal extends HTMLElement {
        onshow = null;
        showOverlay() { queueMicrotask(() => { this.dispatchEvent(new Event('show')); this.dispatchEvent(new Event('aftershow')); }); }
        hideOverlay() { queueMicrotask(() => { this.dispatchEvent(new Event('hide')); this.dispatchEvent(new Event('afterhide')); }); }
      }
      customElements.define('s-modal', Modal);
      customElements.define('s-checkbox', class extends HTMLElement { checked = false; disabled = false; });
      const source = { id: 'source', title: 'Current editor source', images: [], methods: [], views: [
        { id: 'front', name: 'Front', imageUrl: '', imageWidth: 800, imageHeight: 800, placements: [] },
        { id: 'back', name: 'Back view', imageUrl: '', imageWidth: 800, imageHeight: 800, placements: [] }
      ] };
      const target = { id: 'gid://shopify/Product/222', title: 'Target', images: [], methods: [], views: [] };
      window.reads = []; window.writes = 0;
      window.picks = 0;
      window.shopify = { resourcePicker: async () => { window.picks++; return [{ id: 'gid://shopify/Product/222', title: 'Target' }]; } };
      const ports = { scope: () => null, reportStorage: null,
        load: async () => {},
        hydrate: (ids, signal) => new Promise((resolve, reject) => window.reads.push({
          signal, resolve: () => resolve([{ id: target.id, product: target }]), reject: () => reject(Error('old read'))
        })),
        inspect: product => ({ product, readiness: 'ready' }),
        save: async () => { window.writes++; }
      };
      window.openDialog = () => render(h(Dialog, { ports, source, onClose: () => render(null, document.body) }), document.body);
      window.openDialog();
    `,
      resolveDir: admin,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    jsxImportSource: 'preact',
  });
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('http://localhost/', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' }),
  );
  await page.goto('http://localhost/');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const click = async (selector: string) => page.locator(selector).evaluate((el: HTMLElement) => el.click());
  const reading = (count: number) => page.waitForFunction((n) => (window as any).reads.length === n, count);
  // Pressing Copy opened the picker, which answered; the review reads the chosen product.
  await reading(1);
  return { page, reading, change: () => click('s-button[slot="secondary-actions"]') };
}

for (const settlement of ['resolve', 'reject'] as const) {
  test(`Choosing again retires dispatched hydration; old ${settlement} cannot settle a newer Review`, async (t) => {
    const f = await fixture(t);
    await f.change();
    await f.reading(2);
    assert.equal(await f.page.evaluate(() => (window as any).reads[0].signal.aborted), true);
    await f.page.evaluate((method) => (window as any).reads[0][method](), settlement);
    await f.page.waitForTimeout(100);
    assert.equal(await f.page.locator('.placement-setup-copy').getAttribute('aria-busy'), 'true');
    await f.page.evaluate(() => (window as any).reads[1].resolve());
    await f.page.locator('.placement-setup-copy__review').getByText('Target', { exact: true }).waitFor();
    assert.equal(await f.page.locator('.placement-setup-copy').getAttribute('aria-busy'), 'false');
    assert.equal(await f.page.evaluate(() => (window as any).writes), 0);
  });
}

test('Review failure keeps the chosen targets; retry retains view selection and editor source', async (t) => {
  const f = await fixture(t);
  await f.page.evaluate(() => (window as any).reads[0].resolve());
  const views = f.page.locator('s-checkbox[name="copySetupViews"]');
  await views.first().waitFor({ state: 'attached' });
  await views.nth(1).evaluate((el: any) => {
    el.checked = false;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await f.change();
  await f.reading(2);
  await f.page.evaluate(() => (window as any).reads[1].reject());
  await f.page.locator('s-banner[tone="critical"] s-button').evaluate((el: HTMLElement) => el.click());
  await f.reading(3);
  await f.page.evaluate(() => (window as any).reads[2].resolve());
  await f.page.locator('.placement-setup-copy__review').getByText('Target', { exact: true }).waitFor();
  assert.equal(await f.page.evaluate(() => (window as any).picks), 2, 'reading again needs no new choice');
  assert.equal(await views.nth(1).evaluate((el: any) => el.checked), false);
  assert.match(await f.page.locator('.placement-setup-copy').innerText(), /Current editor source/);
  assert.equal(await f.page.evaluate(() => (window as any).writes), 0);
});

test('Close and reopen fences late hydration and gives the new modal a distinct identity', async (t) => {
  const f = await fixture(t);
  const id = await f.page.locator('s-modal').getAttribute('id');
  await f.page.locator('s-modal').evaluate((modal: any) => modal.hideOverlay());
  await f.page.locator('s-modal').waitFor({ state: 'detached' });
  // Preact runs effect cleanup after the next paint, so the abort follows the removal.
  await f.page.waitForFunction(() => (window as any).reads[0].signal.aborted, undefined, { timeout: 5_000 });
  await f.page.evaluate(() => (window as any).openDialog());
  await f.reading(2);
  assert.notEqual(await f.page.locator('s-modal').getAttribute('id'), id);
  await f.page.evaluate(() => (window as any).reads[0].reject());
  await f.page.waitForTimeout(100);
  assert.equal(await f.page.locator('s-banner[tone="critical"]').count(), 0);
  assert.equal(await f.page.locator('.placement-setup-copy').getAttribute('aria-busy'), 'true');
  await f.page.evaluate(() => (window as any).reads[1].resolve());
  await f.page.locator('.placement-setup-copy__review').waitFor();
  assert.equal(await f.page.evaluate(() => (window as any).writes), 0);
});

for (const newerFails of [false, true]) {
  test(`retired hydration cannot replace newer ${newerFails ? 'error' : 'review results'}`, async (t) => {
    const f = await fixture(t);
    await f.change();
    await f.reading(2);
    await f.page.evaluate((fails) => (window as any).reads[1][fails ? 'reject' : 'resolve'](), newerFails);
    const expected = f.page.locator(newerFails ? 's-banner[tone="critical"]' : '.placement-setup-copy__review');
    await expected.waitFor();
    const text = await expected.innerText();
    await f.page.evaluate((fails) => (window as any).reads[0][fails ? 'resolve' : 'reject'](), newerFails);
    await f.page.waitForTimeout(100);
    assert.equal(await expected.innerText(), text);
    assert.equal(await f.page.locator('.placement-setup-copy').getAttribute('aria-busy'), 'false');
    assert.equal(await f.page.evaluate(() => (window as any).writes), 0);
  });
}
