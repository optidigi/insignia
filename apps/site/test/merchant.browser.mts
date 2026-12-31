import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import { type BrowserContextOptions, chromium, type Locator } from 'playwright';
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

test('undo stops at a saved setup, and the demo goes on without placements', async (t) => {
  const { page, origin, button, demo, value } = await start(t);
  await visit(page, origin);
  await button.click();
  const press = (name: string) => demo.getByRole('button', { name, exact: true }).press('Enter');
  const area = demo.getByRole('button', { name: 'Move artwork area: Centre front' });
  const focused = (locator: Locator) => locator.evaluate((element) => element === document.activeElement);
  const width = demo.getByRole('textbox', { name: 'Width', exact: true });
  await width.fill('24');
  await press('Save');
  await width.fill('30');
  await width.press('Tab');
  assert.ok(await focused(demo.getByRole('textbox', { name: 'Height', exact: true })));
  await width.fill('32');
  const widths = [];
  for (let i = 0; i < 3; i++) {
    await press('Undo');
    widths.push(await value('Width'));
  }
  assert.deepEqual(widths, ['30', '24', '36']);
  for (let i = 0; i < 3; i++) await press('Redo');
  assert.ok(await focused(area));

  await press('Remove placement');
  assert.ok(await focused(demo.locator('.board')));
  await demo
    .getByRole('button', { name: /^Left sleeve/ })
    .first()
    .click();
  await press('Remove placement');
  await demo.getByText('0 placements').waitFor();
  await press('Preview in store');
  await demo.getByRole('alert').getByText('Complete at least one artwork placement').waitFor();
  await press('Undo');
  await demo.getByText('1 placement').waitFor();
});

test('Preview in store leaves out what is not finished, and says so', async (t) => {
  const { page, origin, button, demo } = await start(t);
  await visit(page, origin);
  await button.click();
  const field = (name: string) => demo.getByRole('textbox', { name, exact: true });
  const preview = demo.getByRole('button', { name: 'Preview in store' });
  const designer = page.frameLocator('iframe');
  const leftOut = designer.getByText('Showing 1 of 2 placements; unfinished ones are left out.');
  const unfinished = [
    [field('Scale (%): Small'), '100', '50'],
    [field('Placement name'), '  ', 'Chest'],
    [field('Size name').first(), '  ', 'Small'],
    [field('Size name').first(), 'large', 'Small'],
  ] as const;
  for (const [input, wrong, right] of unfinished) {
    await input.fill(wrong);
    await preview.click();
    await leftOut.waitFor();
    await page.goBack();
    await page.locator('iframe').waitFor({ state: 'detached' });
    await input.fill(right);
  }
  await demo.getByRole('button', { name: 'Show all placements in Front' }).click();
  await field('View name').fill('  ');
  await preview.click();
  await demo.getByRole('alert').getByText('Name each product view before you preview.').waitFor();
  await field('View name').fill('Front');
  assert.equal(await demo.getByRole('alert').count(), 0);
  await preview.click();
  await designer.getByRole('button', { name: /Chest/ }).first().waitFor();
  assert.equal(await leftOut.count(), 0);
});

test('the demo leaves the design of the page and what was entered in the Designer alone', async (t) => {
  const { page, origin, button, demo } = await start(t);
  await visit(page, origin);
  const designer = page.locator('iframe').first().contentFrame();
  const open = page.getByRole('button', { name: 'Open Designer' });
  const quantity = designer.locator('#quantity-0-M');
  await open.click();
  await designer.getByRole('button', { name: 'Add artwork', exact: true }).click();
  await designer
    .getByRole('dialog')
    .getByRole('button', { name: /^Left sleeve/ })
    .click();
  await designer
    .getByRole('dialog')
    .getByRole('button', { name: /Ridgeline/ })
    .click();
  await designer.locator('.panel-footer .primary-button').click();
  await quantity.fill('12');
  await page.goBack();
  await page.locator('dialog.designer').waitFor({ state: 'hidden' });

  await button.click();
  await demo.getByRole('button', { name: 'Preview in store' }).click();
  await page.locator('iframe:visible').contentFrame().getByRole('button', { name: /Large/ }).first().waitFor();
  await page.goBack();
  await page.locator('dialog.designer').waitFor({ state: 'hidden' });
  const design = page.locator('.model .print img');
  const before = await design.getAttribute('src');
  const file = await readFile(new URL('../public/logo.png', import.meta.url), 'base64');
  const over = await page.evaluate(async (file) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(file), (c) => c.charCodeAt(0))], 'logo.png', { type: 'image/png' }));
    const send = (type: string) =>
      document.querySelector('dialog[open]')!.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true }));
    send('dragover');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const shown = document.querySelectorAll('.drop').length;
    send('drop');
    await new Promise((resolve) => setTimeout(resolve, 300));
    return shown;
  }, file);
  assert.equal(over, 0);
  assert.equal(await design.getAttribute('src'), before);

  await page.keyboard.press('Escape');
  await open.click();
  assert.equal(await quantity.inputValue(), '12');
  await designer.getByText('Left sleeve').first().waitFor();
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
