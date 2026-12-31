import { strict as assert } from 'node:assert';
import test, { type TestContext } from 'node:test';
import { type BrowserContextOptions, chromium } from 'playwright';
import { startPreview, visit } from './preview.mts';

async function start(t: TestContext, options: BrowserContextOptions = {}) {
  const { origin, stop } = await startPreview();
  t.after(stop);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, ...options });
  page.setDefaultTimeout(5000);
  const requests: string[] = [];
  page.on('request', (request) => requests.push(`${request.method()} ${request.url()}`));
  const button = page.getByRole('button', { name: 'Try the editor' });
  const demo = page.getByRole('dialog', { name: 'Demo of the merchant editor' });
  const value = (name: string) => demo.getByRole('textbox', { name, exact: true }).inputValue();
  return { page, origin, requests, button, demo, value };
}

test('the button and the picture open the demo, and every way out returns to the button', async (t) => {
  const { page, origin, requests, button, demo } = await start(t);
  await visit(page, origin);
  await button.scrollIntoViewIfNeeded();
  await page.waitForLoadState('networkidle');
  const files = () => requests.filter((request) => /_astro\/(editor|merchant|inter)/.test(request));
  assert.deepEqual(files(), []);
  await button.hover();
  await page.waitForLoadState('networkidle');
  assert.equal(files().length, 2, 'pointing at the button fetches the script and the stylesheet');

  const picture = page.getByRole('img', { name: /^The product editor in Insignia/ });
  const ways = [
    [button, () => page.goBack()],
    [picture, () => page.keyboard.press('Escape')],
    [button, () => demo.getByRole('button', { name: 'Close demo' }).click()],
  ] as const;
  for (const [opener, leave] of ways) {
    await opener.click();
    await demo.getByRole('button', { name: 'Publish' }).waitFor();
    await leave();
    await demo.waitFor({ state: 'hidden' });
    assert.ok(await button.evaluate((element) => element === document.activeElement));
    assert.equal(page.url(), origin + '/');
  }
});

test('what a visitor sets up arrives in Preview in store, and nothing is sent', async (t) => {
  const { page, origin, requests, button, demo, value } = await start(t);
  await visit(page, origin);
  await button.click();
  const area = demo.getByRole('button', { name: 'Move artwork area: Centre front' });
  const box = (await area.boundingBox())!;
  assert.equal(await value('Center X'), '50');
  await page.mouse.move(box.x + 50, box.y + 50);
  await page.mouse.down();
  await page.mouse.move(box.x + 90, box.y + 80, { steps: 4 });
  await page.mouse.up();
  const across = Number(await value('Center X'));
  assert.ok(across > 50 && Number(await value('Center Y')) > 41);
  await area.press('ArrowRight');
  assert.equal(Number(await value('Center X')), across + 1);

  await page.mouse.move(box.x + box.width + 40, box.y + box.height + 30);
  await demo.getByRole('textbox', { name: 'Width', exact: true }).fill('24');
  await demo.getByRole('textbox', { name: 'Height', exact: true }).fill('24');
  assert.ok((await area.boundingBox())!.width < box.width);
  await demo.getByRole('textbox', { name: 'Size name' }).last().fill('Extra large');
  await demo.getByRole('textbox', { name: 'Screen print: Price for Extra large' }).fill('12.50');

  const sent = requests.length;
  await demo.getByRole('button', { name: 'Save' }).click();
  await demo.getByRole('button', { name: 'Publish' }).click();
  await demo.getByText('Published', { exact: true }).filter({ visible: true }).waitFor();
  assert.deepEqual(requests.slice(sent), []);

  await demo.getByRole('button', { name: 'Preview in store' }).click();
  const designer = page.frameLocator('iframe');
  await designer.getByRole('button', { name: /Extra large.*12\.50/s }).waitFor();
  await designer.getByText('18 × 18 cm').first().waitFor();
  await page.goBack();
  await page.getByRole('dialog', { name: 'Insignia Designer' }).waitFor({ state: 'hidden' });
  assert.equal(await value('Width'), '24');
  assert.equal(
    await demo
      .getByRole('textbox', { name: /Price for Extra large/ })
      .first()
      .inputValue(),
    '12.50',
  );
  assert.deepEqual(
    requests.filter((request) => !request.startsWith(`GET ${origin}/`) && !/^GET (data|blob|about):/.test(request)),
    [],
  );
});

test('the picture straightens on scrolling, but not with less movement', async (t) => {
  const { page, origin } = await start(t);
  await visit(page, origin);
  const tilt = () => page.locator('.stage picture').evaluate((picture) => getComputedStyle(picture).transform);
  assert.match(await tilt(), /^matrix3d/);
  await page.locator('#pricing').scrollIntoViewIfNeeded();
  await page.waitForFunction(
    () => new DOMMatrix(getComputedStyle(document.querySelector('.stage picture')!).transform).isIdentity,
  );
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  assert.equal(await tilt(), 'none');
});

test('without scripts the picture stays, without a button that does nothing', async (t) => {
  const { page, origin, button } = await start(t, { javaScriptEnabled: false });
  await page.goto(origin);
  const picture = page.getByRole('img', { name: /^The product editor in Insignia/ });
  await picture.scrollIntoViewIfNeeded();
  assert.equal(await button.isVisible(), false);
  assert.equal(await picture.evaluate((element) => getComputedStyle(element).cursor), 'auto');
});
