import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { type BrowserType, chromium, firefox, type Page } from 'playwright';
import { designerProduct, designerScripts, openShop, placedLogo } from './designer-support.mts';

/** A second colour so the product page's selected variant can choose the Designer's starting colour (#499). */
const twoColours = {
  ...designerProduct,
  colors: [...designerProduct.colors, { ...designerProduct.colors[0], id: 'navy', name: 'Navy' }],
  variantMatrix: [
    ...designerProduct.variantMatrix,
    { rowId: 'navy', columnId: 'small', variantId: '102', available: true },
  ],
};

/** The theme's trigger opens the Designer, as the storefront element does. */
async function openProductPage(
  t: TestContext,
  engine: BrowserType,
  options: { artwork?: boolean; hidden?: boolean; resume?: boolean; productVariant?: string },
) {
  const frameOptions = JSON.stringify({
    config: options.productVariant ? twoColours : designerProduct,
    locale: 'en',
    ...(options.artwork || options.resume ? placedLogo : {}),
    ...(options.resume ? { resumeDraft: { id: 'draft', prints: placedLogo.initialPrints, quantities: {} } } : {}),
    ...(options.hidden ? { initiallyHidden: true } : {}),
  });
  const html = `<!doctype html><html><body><p>Shopify product page</p><a href="#top" id="before">Page link</a><button id="trigger" type="button">Customize this product</button><a href="#end" id="after">Later page link</a><script type="module">
 import {createDesignerFrame} from '/host.js';
 window.designerClosed=0;
 window.productVariant=${JSON.stringify(options.productVariant ?? null)};
 const ports={artwork:{upload:()=>new Promise(()=>{})},cart:{commit:()=>new Promise(()=>{})}};
 const create=()=>createDesignerFrame({...${frameOptions},ports,productPageSelection:()=>window.productVariant?{variantId:window.productVariant,quantity:window.productQuantity??1}:undefined,onClose(){window.designerClosed++}});
 ${options.hidden ? 'window.liveFrame=create();' : ''}
 document.getElementById('trigger').addEventListener('click',()=>{if(window.liveFrame)window.liveFrame.open();else window.liveFrame=create()});
 </script></body></html>`;
  const { browser, origin } = await openShop(t, engine, html, await designerScripts());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(`${origin}/products/shirt`);
  return page;
}

/** Where keyboard focus is, as a keyboard user would learn it: the host element and the one inside the frame. */
const focusState = (page: Page) =>
  page.evaluate(() => {
    const iframe = document.querySelector('dialog > iframe');
    const inner = iframe instanceof HTMLIFrameElement ? iframe.contentDocument : null;
    const active = inner?.activeElement;
    const style = active && inner?.defaultView ? inner.defaultView.getComputedStyle(active) : null;
    return {
      host: document.activeElement?.tagName.toLowerCase() ?? null,
      hostId: document.activeElement?.id ?? null,
      frameFocused: Boolean(inner?.hasFocus()),
      inApp: Boolean(active?.closest('.app')),
      inDialog: Boolean(active?.closest('dialog')),
      inFrame: Boolean(active && active !== inner?.body && active !== inner?.documentElement),
      name: active?.textContent?.trim().slice(0, 40) ?? null,
      tag: active?.tagName.toLowerCase() ?? null,
      outline: style && style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0,
    };
  });
const waitForClosed = (page: Page, closed: number) =>
  page.waitForFunction(
    (expected) => Reflect.get(window, 'designerClosed') === expected && !document.querySelector('dialog[open]'),
    closed,
  );
async function openWithKeyboard(page: Page) {
  await page.locator('#trigger').focus();
  await page.keyboard.press('Enter');
  await page.frameLocator('dialog > iframe').locator('.app').waitFor({ timeout: 10000 });
  await page.waitForFunction(() =>
    document.querySelector<HTMLIFrameElement>('dialog > iframe')?.contentDocument?.hasFocus(),
  );
}

for (const engine of [chromium, firefox]) {
  test(`${engine.name()}: opening the Designer focuses its first control with a visible ring, and Escape returns focus`, async (t) => {
    const page = await openProductPage(t, engine, {});
    await openWithKeyboard(page);
    // Wait for the open focus to settle rather than sleeping.
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLIFrameElement>('dialog > iframe')?.contentDocument?.activeElement?.tagName === 'A',
      undefined,
      { timeout: 2000 },
    );
    const state = await focusState(page);
    assert.equal(state.tag, 'a');
    assert.equal(state.name, 'Skip to customization controls');
    assert.equal(state.frameFocused, true);
    assert.equal(state.outline, true, 'the focused control shows a visible ring');
    await page.keyboard.press('Escape');
    await waitForClosed(page, 1);
    assert.equal((await focusState(page)).hostId, 'trigger');
  });

  test(`${engine.name()}: a pointer-opened Designer takes focus without popping the skip link over its header`, async (t) => {
    const page = await openProductPage(t, engine, {});
    await page.locator('#trigger').click();
    await page.frameLocator('dialog > iframe').locator('.app').waitFor({ timeout: 10000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector<HTMLIFrameElement>('dialog > iframe')
          ?.contentDocument?.activeElement?.classList.contains('app'),
      undefined,
      { timeout: 2000 },
    );
    const skipTop = () =>
      page.evaluate(() => {
        const inner = document.querySelector<HTMLIFrameElement>('dialog > iframe')?.contentDocument;
        const link = inner?.querySelector('.skip-link');
        return link ? link.getBoundingClientRect().bottom : Number.NaN;
      });
    const state = await focusState(page);
    assert.equal(state.host, 'iframe');
    assert.equal(state.frameFocused, true);
    assert.equal(state.outline, false, 'the Designer itself shows no ring');
    assert.ok((await skipTop()) <= 0, 'the skip link stays off screen');
    // The keyboard still starts inside the Designer: the first Tab reaches the skip link, now visible.
    await page.keyboard.press('Tab');
    const next = await focusState(page);
    assert.equal(next.name, 'Skip to customization controls');
    assert.equal(next.outline, true);
    assert.ok((await skipTop()) > 0, 'the focused skip link is shown');
  });

  test(`${engine.name()}: a reopened Designer takes focus like a first opening (#1115)`, async (t) => {
    const page = await openProductPage(t, engine, {});
    const frame = page.frameLocator('dialog > iframe');
    await openWithKeyboard(page);
    await frame.locator('.skip-link:focus').waitFor({ timeout: 2000 });
    await page.keyboard.press('Escape');
    await waitForClosed(page, 1);
    await openWithKeyboard(page);
    await frame.locator('.skip-link:focus').waitFor({ timeout: 2000 });
    await page.keyboard.press('Escape');
    await waitForClosed(page, 2);
    await page.locator('#trigger').click();
    await frame.locator('.app:focus').waitFor({ timeout: 2000 });
  });

  test(`${engine.name()}: a prepared hidden Designer does not take focus until it is opened`, async (t) => {
    const page = await openProductPage(t, engine, { hidden: true });
    await page.locator('#trigger').focus();
    await page.frameLocator('dialog > iframe').locator('.app').waitFor({ state: 'attached', timeout: 10000 });
    await page.waitForFunction(() => Reflect.get(window, 'liveFrame')?.initialized);
    assert.equal((await focusState(page)).hostId, 'trigger');
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLIFrameElement>('dialog > iframe')?.contentDocument?.activeElement?.tagName === 'A',
      undefined,
      { timeout: 2000 },
    );
    assert.equal((await focusState(page)).name, 'Skip to customization controls');
  });

  for (const artwork of [false, true])
    test(`${engine.name()}: Tab and Shift+Tab stay inside the Designer ${artwork ? 'with artwork placed' : 'on the empty Artwork step'}`, async (t) => {
      const page = await openProductPage(t, engine, { artwork });
      await openWithKeyboard(page);
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLIFrameElement>('dialog > iframe')?.contentDocument?.activeElement?.tagName === 'A',
        undefined,
        { timeout: 2000 },
      );
      const inside = async (step: string) => {
        const state = await focusState(page);
        assert.equal(state.host, 'iframe', `${step}: the page behind the dialog never takes focus`);
        assert.equal(state.inApp, true, `${step}: a control inside the Designer has focus (${JSON.stringify(state)})`);
        return state;
      };
      const first = await inside('open');
      // Forwards through every control and one past the last: focus wraps to the first control.
      const seen: string[] = [];
      for (let i = 0; i < 80; i++) {
        await page.keyboard.press('Tab');
        const state = await inside(`Tab ${i + 1}`);
        seen.push(`${state.tag}:${state.name}`);
        if (state.name === first.name && state.tag === first.tag) break;
      }
      assert.ok(seen.length > 2 && seen.length < 80, `Tab wrapped to the first control after ${seen.length} presses`);
      const last = seen.at(-2) ?? '';
      // Backwards from the first control: focus wraps to the last control.
      await page.keyboard.press('Shift+Tab');
      const state = await inside('Shift+Tab');
      assert.equal(`${state.tag}:${state.name}`, last);
    });

  test(`${engine.name()}: Tab and Shift+Tab from the title of the artwork window stay in that window (#1298)`, async (t) => {
    const page = await openProductPage(t, engine, {});
    await openWithKeyboard(page);
    const frame = page.frameLocator('dialog > iframe');
    const focused = (name: string) =>
      frame.getByRole('button', { name, exact: true }).and(frame.locator(':focus')).waitFor({ timeout: 2000 });
    await frame.locator('#add-first-artwork').press('Enter');
    await frame.locator('#dialog-title:focus').waitFor();
    await page.keyboard.press('Shift+Tab');
    await focused('browse files');
    await frame.locator('#dialog-title').focus();
    await page.keyboard.press('Tab');
    await focused('Close dialog');
  });

  test(`${engine.name()}: dialogs inside the Designer keep their own focus and trap Tab`, async (t) => {
    // The resume prompt (§8.2): Continue has focus, and the opening focus does not take it over.
    const resume = await openProductPage(t, engine, { resume: true });
    await openWithKeyboard(resume);
    const prompt = resume
      .frameLocator('dialog > iframe')
      .getByRole('heading', { name: 'Continue your customization?' });
    await prompt.waitFor();
    await resume.waitForFunction(
      () =>
        document.querySelector<HTMLIFrameElement>('dialog > iframe')?.contentDocument?.activeElement?.tagName ===
        'BUTTON',
    );
    assert.equal((await focusState(resume)).name, 'Continue');
    for (const key of ['Tab', 'Tab', 'Tab']) {
      await resume.keyboard.press(key);
      const state = await focusState(resume);
      assert.equal(
        state.host === 'iframe' && state.inDialog,
        true,
        `Tab stays in the prompt: ${JSON.stringify(state)}`,
      );
    }

    // An edited design: Escape asks "Close without adding to cart?" with focus on Keep customizing (#350).
    const page = await openProductPage(t, engine, { artwork: true });
    await openWithKeyboard(page);
    const frame = page.frameLocator('dialog > iframe');
    await page.keyboard.press('Escape');
    await frame.getByRole('heading', { name: 'Close without adding to cart?', exact: true }).waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLIFrameElement>('dialog > iframe')?.contentDocument?.activeElement?.tagName ===
        'BUTTON',
    );
    assert.equal((await focusState(page)).name, 'Keep customizing');
    for (let press = 0; press < 5; press++) {
      await page.keyboard.press('Tab');
      const state = await focusState(page);
      assert.equal(
        state.host === 'iframe' && state.inDialog,
        true,
        `Tab stays in the decision: ${JSON.stringify(state)}`,
      );
    }
    await page.keyboard.press('Escape');
    await frame
      .getByRole('heading', { name: 'Close without adding to cart?', exact: true })
      .waitFor({ state: 'detached' });
    // The Designer restores focus on the next frame; wait for that state rather than a delay.
    await page.waitForFunction(() => {
      const inner = document.querySelector<HTMLIFrameElement>('dialog > iframe')?.contentDocument;
      return Boolean(inner?.activeElement && inner.activeElement !== inner.body);
    });
    const after = await focusState(page);
    assert.equal(after.host === 'iframe' && after.inFrame, true, 'focus stays inside the Designer');
  });

  test(`${engine.name()}: advancing a step by keyboard moves focus to the new step's content (#502)`, async (t) => {
    const page = await openProductPage(t, engine, { artwork: true });
    await openWithKeyboard(page);
    const frame = page.frameLocator('dialog > iframe');
    await frame.locator('.skip-link:focus').waitFor();
    await frame.getByRole('button', { name: 'Choose quantities', exact: true }).focus();
    await page.keyboard.press('Enter');
    await frame.getByRole('textbox', { name: 'White Small quantity' }).waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLIFrameElement>('dialog > iframe')?.contentDocument?.activeElement?.id ===
        'design-controls',
    );
    await page.keyboard.press('Tab');
    assert.equal(
      await frame
        .getByRole('textbox', { name: 'White Small quantity' })
        .evaluate((input) => input === document.activeElement),
      true,
      `Tab after Choose quantities reaches the first quantity: ${JSON.stringify(await focusState(page))}`,
    );
    await page.keyboard.type('2');
    await frame
      .getByRole('region', { name: 'Customization controls' })
      .getByRole('button', { name: 'Review', exact: true })
      .focus();
    await page.keyboard.press('Enter');
    await frame.getByRole('heading', { name: 'Review', exact: true }).waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLIFrameElement>('dialog > iframe')?.contentDocument?.activeElement?.id ===
        'design-controls',
    );
    await page.keyboard.press('Tab');
    const next = await focusState(page);
    assert.equal(next.inApp, true);
    assert.notEqual(next.name, 'Add to cart', 'review content comes before the footer action');
  });

  test(`${engine.name()}: a fresh design starts with the product page's variant and quantity (#499)`, async (t) => {
    const page = await openProductPage(t, engine, { productVariant: '102' });
    await openWithKeyboard(page);
    const frame = page.frameLocator('dialog > iframe');
    await frame.getByRole('button', { name: 'Choose Navy', exact: true }).waitFor();
    await page.waitForFunction(() =>
      document
        .querySelector<HTMLIFrameElement>('dialog > iframe')
        ?.contentDocument?.querySelector('[aria-label="Choose Navy"][aria-pressed="true"]'),
    );
    // A colour chosen in the Designer survives closing and reopening while the product page is unchanged. The quantity
    // moves to that colour: the shopper replaced the first one, and none of it is unsaved work to ask about.
    await frame.getByRole('button', { name: 'Choose White', exact: true }).click();
    await frame.getByRole('button', { name: 'Close customizer', exact: true }).click();
    await waitForClosed(page, 1);
    await openWithKeyboard(page);
    await page.waitForFunction(() =>
      document
        .querySelector<HTMLIFrameElement>('dialog > iframe')
        ?.contentDocument?.querySelector('[aria-label="Choose White"][aria-pressed="true"]'),
    );
    // A new product-page choice applies to the still untouched design.
    for (const [variant, quantity, closed] of [
      ['101', 1, 2],
      ['102', 3, 3],
    ] as const) {
      await frame.getByRole('button', { name: 'Close customizer', exact: true }).click();
      await waitForClosed(page, closed);
      await page.evaluate(
        ([value, count]) => {
          Reflect.set(window, 'productVariant', value);
          Reflect.set(window, 'productQuantity', count);
        },
        [variant, quantity] as const,
      );
      await openWithKeyboard(page);
    }
    await page.waitForFunction(() =>
      document
        .querySelector<HTMLIFrameElement>('dialog > iframe')
        ?.contentDocument?.querySelector('[aria-label="Choose Navy"][aria-pressed="true"]'),
    );
  });

  test(`${engine.name()}: the product page's colour never replaces a design that has artwork (#499)`, async (t) => {
    const page = await openProductPage(t, engine, { artwork: true, productVariant: '102' });
    await openWithKeyboard(page);
    await page.waitForFunction(() =>
      document
        .querySelector<HTMLIFrameElement>('dialog > iframe')
        ?.contentDocument?.querySelector('[aria-label="Choose White"][aria-pressed="true"]'),
    );
  });

  test(`${engine.name()}: the close button still closes the opened Designer and returns focus to the trigger`, async (t) => {
    const page = await openProductPage(t, engine, {});
    await openWithKeyboard(page);
    await page.frameLocator('dialog > iframe').getByRole('button', { name: 'Close customizer', exact: true }).click();
    await waitForClosed(page, 1);
    assert.equal((await focusState(page)).hostId, 'trigger');
  });
}
