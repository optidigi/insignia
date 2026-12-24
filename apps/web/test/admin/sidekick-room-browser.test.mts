import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, methodId } from './support/selected-browser.mts';
import { methodsFixture, saveMethod } from './support/selected-methods-browser.mts';

// Shopify's floating bar covers the bottom left and middle of an embedded page.
const failure = 'These methods could not be saved. Keep this page open and try again.';

test('a saved method shows as Shopify’s own message, a problem as a red notice at the top of the page', {
  timeout: 60000,
}, async (t) => {
  const f = await methodsFixture(t);
  await f.page.addInitScript(() => {
    const toasts: string[] = [];
    Object.assign(window, { toasts });
    Object.assign(window.shopify, { toast: { show: (message: string) => toasts.push(message) } });
  });
  let fail = false;
  await f.page.route(/\/api\/admin\/methods(?:\/[^/?]+)?(?:\?.*)?$/, (route) =>
    fail && route.request().method() !== 'GET'
      ? route.fulfill({ status: 422, json: { error: 'Not stored' } })
      : route.fallback(),
  );
  const toasts = () => f.page.evaluate(() => (window as unknown as { toasts: string[] }).toasts);
  for (const width of [320, 1280]) {
    fail = false;
    await f.page.setViewportSize({ width, height: 700 });
    await f.open(`/admin/methods/${methodId}`);
    const name = f.page.getByRole('textbox', { name: /^Method name/ });
    await name.fill(`Screen printing ${width}`);
    assert.equal((await saveMethod(f.page)).status(), 200);
    await f.page.waitForFunction(() => (window as unknown as { toasts: string[] }).toasts.length > 0);
    assert.deepEqual(await toasts(), ['Method saved.']);
    assert.equal(await f.page.getByText('Method saved.', { exact: true }).count(), 0, 'said once');

    fail = true;
    await name.fill('Not saved');
    await f.page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    assert.equal((await saveMethod(f.page)).status(), 422);
    const notice = f.page.locator('s-banner[tone="critical"]').filter({ hasText: failure });
    await notice.waitFor();
    await f.page.waitForFunction(() => scrollY < 40);
    const box = await f.page.locator('[role="status"]').filter({ hasText: failure }).boundingBox();
    const field = await name.boundingBox();
    assert.ok(box && field && box.y >= 0 && box.y + box.height < field.y, `${width}: above the form`);
    assert.deepEqual(await toasts(), ['Method saved.'], 'a problem is not a passing message');
  }
});

test('a delete that fails closes its dialog and shows the notice, and the method stays', {
  timeout: 60000,
}, async (t) => {
  const f = await methodsFixture(t);
  await f.page.route(/\/api\/admin\/methods\/[^/?]+(?:\?.*)?$/, (route) =>
    route.request().method() === 'DELETE'
      ? route.fulfill({ status: 422, json: { error: 'Not stored' } })
      : route.fallback(),
  );
  await f.page.setViewportSize({ width: 1280, height: 500 });
  await f.open(`/admin/methods/${methodId}`);
  await f.page.getByRole('textbox', { name: /^Method name/ }).waitFor();
  await f.page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await f.page
    .locator('s-menu#method-detail-actions s-button[tone="critical"]')
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const dialog = f.page.locator('s-modal').filter({ hasText: 'Delete Printing?' });
  await dialog.getByRole('button', { name: 'Delete method', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  const notice = f.page.locator('[role="status"]').filter({ hasText: failure });
  await notice.waitFor();
  await f.page.waitForFunction(() => scrollY < 40);
  const box = await notice.boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= 500, 'in view');
  await f.open('/admin/methods');
  await f.page.getByRole('link', { name: 'Printing', exact: true }).waitFor();
});

test('zoom, help and the ruler stand together at the bottom right of the canvas', { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  for (const width of [320, 800, 1280]) {
    await f.page.setViewportSize({ width, height: 700 });
    await f.open();
    await f.page.locator('.placement-canvas-ruler').waitFor();
    const { canvas, controls } = await f.page.evaluate(() => {
      const box = (selector: string) => {
        const { left, right, top, bottom } = (document.querySelector(selector) as HTMLElement).getBoundingClientRect();
        return { left, right, top, bottom };
      };
      return {
        canvas: box('.placement-canvas-component'),
        controls: ['.placement-zoom-controls', '.placement-canvas-help', '.placement-canvas-ruler'].map(box),
      };
    });
    const [zoom, help, ruler] = controls;
    assert.ok(zoom && help && ruler);
    assert.ok(
      zoom.left >= canvas.left && zoom.right <= help.left && help.right <= ruler.left,
      `${width}: side by side`,
    );
    assert.ok(canvas.right - ruler.right <= 13 && controls.every(({ bottom }) => bottom <= canvas.bottom), `${width}`);
    if (width > 800) assert.ok(zoom.left > (canvas.left + canvas.right) / 2, 'free of the bar on the left');
  }
});
