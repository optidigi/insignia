import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { chromium, firefox, type Page } from 'playwright';
import type { Plugin } from 'vite';
import type { BuyerConfig } from '../src/buyer.ts';
import { createStorefrontTestServer, eligibilityAnswer, eligibilityIds, serverPort } from './support.mts';

async function fixture(t: TestContext, engine: typeof chromium = chromium, plugins: Plugin[] = []) {
  const server = await createStorefrontTestServer({
    plugins,
    server: { host: '127.0.0.1', port: 0, strictPort: true },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  t.after(async () => {
    await browser?.close();
    await server.close();
  });
  await server.listen();
  browser = await engine.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${serverPort(server.httpServer)}`);
  return page;
}

test('automatic Customise replaces only the published product purchase controls and inherits the native button style', async (t) => {
  const page = await fixture(t);
  const reads: string[] = [];
  await page.route('**/apps/insignia/v1/eligibility?*', (route) => {
    reads.push(...eligibilityIds(route.request().url()));
    return route.fulfill(eligibilityAnswer(route.request().url(), (id) => id === '111'));
  });
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      `
      <style>.native-purchase { background: rgb(11, 22, 33); color: white; border-radius: 7px; font-family: monospace; }</style>
      <product-form-component data-product-id="111"><form id="configured" action="/cart/add">
        <input name="id" value="101"><div class="product-form-buttons">
        <button type="submit" name="add" class="button native-purchase" ref="addToCartButton" on:click="/handleClick">Add to cart</button>
        <div class="shopify-payment-button"><button>Buy now</button></div></div>
      </form></product-form-component>
      <form id="ordinary" action="/cart/add"><input name="product-id" value="222"><input name="id" value="202">
        <button type="submit" name="add">Add ordinary product</button></form>
      <form action="/cart"><button name="checkout">Checkout cart</button></form>
      <insignia-theme-integration product-id="111" variant-ids="101,102" known-required proxy-base="/apps/insignia" country="US" market-id="42" trigger-label="Customise"></insignia-theme-integration>
    `,
    );
  });
  const trigger = page.locator('#configured insignia-buyer').getByRole('button', { name: 'Customise', exact: true });
  await trigger.waitFor();
  assert.equal(await page.locator('#configured button[name=add]').isVisible(), false);
  assert.equal(await page.locator('#configured .shopify-payment-button').isVisible(), false);
  assert.equal(await page.getByRole('button', { name: 'Add ordinary product', exact: true }).isVisible(), true);
  assert.equal(await page.getByRole('button', { name: 'Checkout cart', exact: true }).isVisible(), true);
  assert.deepEqual(
    await trigger.evaluate((button) => {
      const style = getComputedStyle(button);
      return {
        background: style.backgroundColor,
        radius: style.borderRadius,
        ref: button.getAttribute('ref'),
        type: button.getAttribute('type'),
      };
    }),
    { background: 'rgb(11, 22, 33)', radius: '7px', ref: null, type: 'button' },
  );
  assert.equal(await page.locator('iframe').count(), 0, 'Designer stays lazy until the customer chooses Customise');
  await page.evaluate(() => document.querySelector('insignia-theme-integration')?.remove());
  assert.equal(await page.locator('#configured button[name=add]').isVisible(), true);
  assert.equal(await page.locator('#configured .shopify-payment-button').isVisible(), true);
  assert.equal(await page.locator('#configured insignia-buyer').count(), 0);
  assert.equal(reads.filter((id) => id === '111').length <= 1, true);
});

test('a collection page asks about all its products in one eligibility request, bounded at 50 products', async (t) => {
  const page = await fixture(t);
  const requests: string[][] = [];
  await page.route('**/apps/insignia/v1/eligibility?*', (route) => {
    const url = route.request().url();
    const single = new URL(url).searchParams.get('productId');
    // The scan's order (forms, then quick-add surfaces) is not part of the contract.
    requests.push(single ? [single] : eligibilityIds(url).sort());
    return single
      ? route.fulfill({ json: { productId: single, configured: single === '1003' } })
      : route.fulfill(eligibilityAnswer(url, (id) => id === '1003'));
  });
  // A 12-card collection grid (Horizon quick-add cards and Dawn card forms), as the theme renders it.
  const card = (id: number) =>
    id % 2
      ? `<quick-add-component data-product-id="${id}"><button name="add">Add ${id}</button></quick-add-component>`
      : `<form action="/cart/add"><input name="product-id" value="${id}"><input name="id" value="${id}0"><button type="submit" name="add">Add ${id}</button></form>`;
  const cards = (from: number, count: number) => Array.from({ length: count }, (_, i) => card(from + i)).join('');
  const settled = async (count: number) => {
    await page.waitForFunction((count) => document.querySelectorAll('insignia-buyer').length >= count, count);
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  };
  await page.evaluate(
    (html) => document.body.insertAdjacentHTML('beforeend', html),
    `<div id="grid">${cards(1001, 12)}</div><insignia-theme-integration proxy-base="/apps/insignia" trigger-label="Customise"></insignia-theme-integration>`,
  );
  await page
    .locator('quick-add-component[data-product-id="1003"]')
    .getByRole('button', { name: 'Customise' })
    .waitFor();
  await settled(1);
  console.log(`eligibility requests for a 12-card collection page: ${requests.length}`);
  assert.deepEqual(requests, [Array.from({ length: 12 }, (_, i) => String(1001 + i))], 'one request for the page');
  assert.equal(await page.getByRole('button', { name: 'Add 1004', exact: true }).isVisible(), true);

  // Infinite scroll adds 48 cards: only the new products are asked about, at most 50 in a request.
  requests.length = 0;
  await page.evaluate(
    (html) => document.querySelector('#grid')?.insertAdjacentHTML('beforeend', html),
    cards(1013, 48),
  );
  await page.waitForFunction(() => document.querySelectorAll('quick-add-component').length === 30);
  await settled(1);
  assert.deepEqual(requests, [Array.from({ length: 48 }, (_, i) => String(1013 + i))]);
  requests.length = 0;
  await page.evaluate(
    (html) => document.querySelector('#grid')?.insertAdjacentHTML('beforeend', html),
    cards(1061, 60),
  );
  await page.waitForFunction(() => document.querySelectorAll('quick-add-component').length === 60);
  await settled(1);
  assert.deepEqual(
    requests.map((ids) => ids.length),
    [50, 10],
  );
  assert.deepEqual(
    requests.flat().sort(),
    Array.from({ length: 60 }, (_, i) => String(1061 + i)),
  );
});

test('an app server before version 10 (productIds is 404) is asked one product at a time, as version 9 did', async (t) => {
  const page = await fixture(t);
  const requests: string[] = [];
  // The version 9 server: `productIds` is an unknown request (no productId), so 404; `productId` is answered.
  await page.route('**/apps/insignia/v1/eligibility?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const single = params.get('productId');
    requests.push(single ? single : `batch:${params.get('productIds')?.split(',').length}`);
    return single
      ? route.fulfill({ json: { productId: single, configured: single === '1003' || single === '1013' } })
      : route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } });
  });
  const card = (id: number) =>
    `<quick-add-component data-product-id="${id}"><button name="add">Add ${id}</button></quick-add-component>`;
  const cards = (from: number, count: number) => Array.from({ length: count }, (_, i) => card(from + i)).join('');
  await page.evaluate(
    (html) => document.body.insertAdjacentHTML('beforeend', html),
    `<div id="grid">${cards(1001, 12)}</div><insignia-theme-integration proxy-base="/apps/insignia" trigger-label="Customize"></insignia-theme-integration>`,
  );
  await page
    .locator('quick-add-component[data-product-id="1003"]')
    .getByRole('button', { name: 'Customize' })
    .waitFor();
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  assert.deepEqual(requests[0], 'batch:12');
  assert.deepEqual(
    requests.slice(1).sort(),
    Array.from({ length: 12 }, (_, i) => String(1001 + i)),
    'each product re-asked once on its own',
  );
  assert.equal(await page.getByRole('button', { name: 'Add 1004', exact: true }).isVisible(), true);
  // The rest of the page asks one product at a time: no further batch request.
  requests.length = 0;
  await page.evaluate((html) => document.querySelector('#grid')?.insertAdjacentHTML('beforeend', html), cards(1013, 3));
  await page
    .locator('quick-add-component[data-product-id="1013"]')
    .getByRole('button', { name: 'Customize' })
    .waitFor();
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  assert.deepEqual(requests.sort(), ['1013', '1014', '1015']);
});

test('a scan that throws on a theme quirk keeps watching the page: a later card is still asked about', async (t) => {
  const page = await fixture(t);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const asked: string[] = [];
  await page.route('**/apps/insignia/v1/eligibility?*', (route) => {
    asked.push(...eligibilityIds(route.request().url()));
    return route.fulfill(eligibilityAnswer(route.request().url(), (id) => id === '701'));
  });
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div id="grid"><quick-add-component data-product-id="701"><button name="add">Add 701</button></quick-add-component></div>',
    );
    // The first time the eligible card is placed, the theme's element throws.
    const card = document.querySelector<HTMLElement>('quick-add-component');
    if (card)
      Object.defineProperty(card, 'querySelectorAll', {
        configurable: true,
        value() {
          Reflect.deleteProperty(card, 'querySelectorAll');
          throw new Error('theme quirk');
        },
      });
    document.body.insertAdjacentHTML(
      'beforeend',
      '<insignia-theme-integration proxy-base="/apps/insignia" trigger-label="Customize"></insignia-theme-integration>',
    );
  });
  await page.waitForFunction(() => {
    const card = document.querySelector('quick-add-component');
    return !!card && !Object.hasOwn(card, 'querySelectorAll');
  });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(errors, ['theme quirk']);
  await page.evaluate(() =>
    document
      .querySelector('#grid')
      ?.insertAdjacentHTML(
        'beforeend',
        '<quick-add-component data-product-id="702"><button name="add">Add 702</button></quick-add-component>',
      ),
  );
  await page.waitForFunction(() => document.querySelectorAll('insignia-buyer').length === 1);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  assert.deepEqual(asked.sort(), ['701', '702']);
});

test('the sticky Customise trigger joins the tab order only when the sticky bar is on screen', async (t) => {
  const page = await fixture(t);
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      `
      <style>
        sticky-add-to-cart { position: fixed; top: calc(100vh + 30px); }
        sticky-add-to-cart.shown { top: 40px; }
      </style>
      <button id="before-sticky">Before sticky</button>
      <sticky-add-to-cart data-product-id="111">
        <button class="sticky-add-to-cart__button">Sticky Buy</button>
      </sticky-add-to-cart>
      <button id="after-sticky">After sticky</button>
      <insignia-theme-integration product-id="111" known-required trigger-label="Customise"></insignia-theme-integration>
      `,
    );
  });
  const trigger = page.locator('sticky-add-to-cart').getByRole('button', { name: 'Customise', exact: true });
  await trigger.waitFor();
  await page.locator('#before-sticky').focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'after-sticky');
  await page.evaluate(() => document.querySelector('sticky-add-to-cart')?.classList.add('shown'));
  await page.waitForFunction(
    () => document.querySelector<HTMLButtonElement>('sticky-add-to-cart [slot="trigger"]')?.tabIndex === 0,
  );
  await page.locator('#before-sticky').focus();
  await page.keyboard.press('Tab');
  assert.equal(await trigger.evaluate((button) => button === document.activeElement), true);
  await page.evaluate(() => document.querySelector('sticky-add-to-cart')?.classList.remove('shown'));
  await page.waitForFunction(
    () => document.querySelector<HTMLButtonElement>('sticky-add-to-cart [slot="trigger"]')?.tabIndex === -1,
  );
  await page.locator('#before-sticky').focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'after-sticky');
});

test('manual placement wins without duplication and section, variant, quick-add and theme-editor lifecycles preserve product isolation', async (t) => {
  const page = await fixture(t);
  await page.route('**/apps/insignia/v1/eligibility?*', (route) =>
    eligibilityIds(route.request().url()).every((id) => id === '111')
      ? route.fulfill(eligibilityAnswer(route.request().url(), () => true))
      : route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } }),
  );
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      `
      <section id="product-section"><product-info data-product-id="111">
        <form id="dawn" action="/nl/cart/add"><input name="id" value="101">
          <div class="product-form__buttons"><button type="submit" name="add" class="button button--secondary" style="display:inline-flex">Buy</button>
          <div class="shopify-payment-button">Express</div></div></form>
      </product-info></section>
      <quick-add-component data-product-id="111"><button name="add" class="button quick-add__button--choose">Choose</button></quick-add-component>
      <sticky-add-to-cart data-product-id="111"><button type="button" class="sticky-add-to-cart__button button" ref="addToCartButton" on:click="/handleAddToCartClick">Sticky Buy</button></sticky-add-to-cart>
      <dialog id="dialog-manual"><form action="/cart/add"><input name="product-id" value="111"><button type="submit" name="add">Modal Buy</button></form><insignia-buyer product-id="111" trigger-label="Hidden manual placement"></insignia-buyer></dialog>
      <insignia-theme-integration product-id="111" known-required variant-ids="101,102" proxy-base="/apps/insignia" trigger-label="Customise"
        button-background="#123456" button-radius="12px" button-border-width="2px" button-border-color="#abcdef" button-width="full" button-style="primary"></insignia-theme-integration>
    `,
    );
  });
  const dawn = page.locator('#dawn');
  const trigger = dawn.getByRole('button', { name: 'Customise', exact: true });
  assert.equal(
    await dawn.locator('insignia-buyer').count(),
    1,
    'Hidden manual placements cannot suppress the product trigger',
  );
  await trigger.waitFor();
  assert.deepEqual(
    await trigger.evaluate((e) => ({
      color: getComputedStyle(e).backgroundColor,
      radius: getComputedStyle(e).borderRadius,
      borderWidth: getComputedStyle(e).borderWidth,
      borderColor: getComputedStyle(e).borderColor,
      type: e.getAttribute('type'),
    })),
    { color: 'rgb(18, 52, 86)', radius: '12px', borderWidth: '2px', borderColor: 'rgb(171, 205, 239)', type: 'button' },
  );
  assert.equal(await page.locator('quick-add-component button[name=add]').isVisible(), false);
  await page.locator('quick-add-component').getByRole('button', { name: 'Customise', exact: true }).waitFor();
  await page.locator('sticky-add-to-cart').getByRole('button', { name: 'Customise', exact: true }).waitFor();
  assert.equal(await page.locator('sticky-add-to-cart button[ref=addToCartButton]').isVisible(), false);
  await page.evaluate(() => document.querySelector<HTMLDialogElement>('#dialog-manual')?.show());
  await page.locator('#dialog-manual insignia-buyer[data-insignia-auto]').waitFor({ state: 'detached' });
  assert.equal(await trigger.isVisible(), true, 'Opening a different surface cannot suppress the product trigger');
  await page.evaluate(() => document.querySelector<HTMLDialogElement>('#dialog-manual')?.close());
  await page.waitForFunction(() => !!document.querySelector('#dialog-manual insignia-buyer[data-insignia-auto]'));
  await page.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>('#dawn [name=id]');
    if (!input) throw new Error('Missing variant fixture');
    input.value = '102';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  assert.equal(await dawn.locator('insignia-buyer').count(), 1);
  await page.evaluate(() => {
    const manual = document.createElement('insignia-buyer');
    manual.id = 'manual';
    manual.setAttribute('product-id', '111');
    manual.setAttribute('trigger-label', 'Manual Customise');
    document.querySelector('#product-section')?.append(manual);
  });
  await page.getByRole('button', { name: 'Manual Customise', exact: true }).waitFor();
  await dawn.locator('insignia-buyer[data-insignia-auto]').waitFor({ state: 'detached' });
  assert.equal(
    await page.locator('quick-add-component').getByRole('button', { name: 'Customise', exact: true }).isVisible(),
    true,
  );
  assert.equal(
    await page.locator('sticky-add-to-cart').getByRole('button', { name: 'Customise', exact: true }).isVisible(),
    true,
  );
  assert.equal(await dawn.locator('button[name=add]').isVisible(), false);
  assert.deepEqual(
    await page.evaluate(() => {
      const manual = document.querySelector('#manual button[slot=trigger]');
      const form = document.querySelector('#dawn');
      if (!manual || !form) throw new Error('Missing manual fixture');
      let clicks = 0;
      manual.addEventListener(
        'click',
        (event) => {
          clicks++;
          event.stopImmediatePropagation();
        },
        { capture: true, once: true },
      );
      const allowed = form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      return { clicks, allowed };
    }),
    { clicks: 1, allowed: false },
  );
  await page.evaluate(() => {
    const manual = document.querySelector<HTMLElement>('#manual');
    if (manual) manual.hidden = true;
  });
  await trigger.waitFor();
  await page.evaluate(() => {
    const manual = document.querySelector<HTMLElement>('#manual');
    if (manual) manual.hidden = false;
  });
  await dawn.locator('insignia-buyer[data-insignia-auto]').waitFor({ state: 'detached' });
  await page.evaluate(() => document.querySelector('#manual')?.remove());
  await trigger.waitFor();
  await page.evaluate(() => {
    const section = document.querySelector('#product-section');
    if (!section) throw new Error('Missing section fixture');
    section.innerHTML =
      '<product-form-component data-product-id="111"><form id="replacement" action="/cart/add"><input name="id" value="102"><button type="submit" name="add" style="display:inline-flex">Replacement Buy</button></form></product-form-component>';
    document.dispatchEvent(new CustomEvent('shopify:section:load'));
  });
  await page.locator('#replacement').getByRole('button', { name: 'Customise', exact: true }).waitFor();
  assert.equal(await page.locator('#replacement button[name=add]').isVisible(), false);
  await page.evaluate(() => document.querySelector('insignia-theme-integration')?.remove());
  assert.equal(await page.locator('#replacement button[name=add]').evaluate((e) => e.style.display), 'inline-flex');
  assert.equal(await page.locator('quick-add-component button[name=add]').isVisible(), true);
  assert.equal(await page.getByRole('button', { name: 'Sticky Buy', exact: true }).isVisible(), true);
  assert.equal(await page.locator('insignia-buyer[data-insignia-auto]').count(), 0);
});

test('ordinary recommended products are a quiet not-eligible answer (a 404 too): no console output, no re-read, native controls kept', async (t) => {
  const page = await fixture(t);
  const consoleMessages: string[] = [];
  // The local dev server's own `[vite] connected.` debug line is not storefront output.
  // A 404 (an unknown shop or proxy route) is also not eligible: the browser's own resource error for that
  // request is expected and excluded; nothing else may log.
  page.on('console', (message) => {
    if (
      (message.type() === 'error' || message.type() === 'warning') &&
      !message.location().url.includes('/eligibility?')
    )
      consoleMessages.push(`${message.type()}: ${message.text()}`);
  });
  page.on('pageerror', (error) => consoleMessages.push(`pageerror: ${error.message}`));
  const reads: string[][] = [];
  await page.route('**/apps/insignia/v1/eligibility?*', (route) => {
    const single = new URL(route.request().url()).searchParams.get('productId');
    const ids = single ? [single] : eligibilityIds(route.request().url()).sort();
    reads.push(ids);
    return ids.includes('555')
      ? route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } })
      : route.fulfill(eligibilityAnswer(route.request().url(), () => false));
  });
  const answered = () => page.waitForResponse((response) => response.url().includes('/eligibility?'));
  const ordinary = answered();
  await page.evaluate(() =>
    document.body.insertAdjacentHTML(
      'beforeend',
      `
    <quick-add-component data-product-id="333"><button name="add">Choose options</button></quick-add-component>
    <quick-add-component data-product-id="444"><button name="add">Add recommended</button></quick-add-component>
    <insignia-theme-integration proxy-base="/apps/insignia" trigger-label="Customise"></insignia-theme-integration>
  `,
    ),
  );
  await ordinary;
  const unknown = answered();
  await page.evaluate(() =>
    document.body.insertAdjacentHTML(
      'beforeend',
      '<quick-add-component data-product-id="555"><button name="add">Add more</button></quick-add-component>',
    ),
  );
  await unknown;
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  for (const name of ['Choose options', 'Add recommended', 'Add more'])
    assert.equal(await page.getByRole('button', { name, exact: true }).isVisible(), true, name);
  assert.equal(await page.locator('insignia-buyer').count(), 0);
  // Not a failure: a section reload or reconnect does not ask again.
  await page.evaluate(() => {
    document.dispatchEvent(new CustomEvent('shopify:section:load'));
    window.dispatchEvent(new Event('online'));
  });
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  // A batch 404 may come from an app server before version 10, so 555 is asked once more on its own.
  assert.deepEqual(reads, [['333', '444'], ['555'], ['555']]);
  assert.deepEqual(consoleMessages, []);
});

test('a transient eligibility failure is retried on section reload without polling or downgrading a known required product', async (t) => {
  const page = await fixture(t);
  let reads = 0;
  await page.route('**/apps/insignia/v1/eligibility?*', (route) => {
    reads++;
    return reads === 1
      ? route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } })
      : route.fulfill(eligibilityAnswer(route.request().url(), (id) => id === '111'));
  });
  const failed = page.waitForResponse(
    (response) => response.url().includes('/eligibility?') && response.status() === 503,
  );
  await page.evaluate(() =>
    document.body.insertAdjacentHTML(
      'beforeend',
      `
    <quick-add-component data-product-id="111"><button name="add">Choose options</button></quick-add-component>
    <insignia-theme-integration proxy-base="/apps/insignia" trigger-label="Customise"></insignia-theme-integration>
  `,
    ),
  );
  await failed;
  assert.equal(reads, 1);
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('shopify:section:load')));
  await page.locator('quick-add-component').getByRole('button', { name: 'Customise', exact: true }).waitFor();
  assert.equal(reads, 2);
  assert.equal(await page.locator('button[name=add]').isVisible(), false);
  await page.route('**/apps/insignia/v1/eligibility?*', (route) => route.fulfill({ status: 503 }));
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('shopify:section:load')));
  assert.equal(await page.locator('button[name=add]').isVisible(), false);
});

test('card Customise retains native modifier, local variables and scoped presentation across resize without copying purchase behavior', async (t) => {
  const page = await fixture(t);
  await page.route('**/apps/insignia/v1/eligibility?*', (route) =>
    route.fulfill(eligibilityAnswer(route.request().url(), (id) => id === '111')),
  );
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      `<style>
      .button { background: white; color: black; border-radius: 2px; }
      quick-add-component > button.quick-add__button--choose { background:var(--native-card-color);color:rgb(240,241,242);border:2px solid rgb(31,32,33);border-radius:13px;padding:11px 19px;font:600 15px/20px monospace; }
      @media(max-width:600px){quick-add-component > button.quick-add__button--choose{padding:7px 12px;border-radius:9px}}
      .button:focus-visible { outline:3px solid rgb(60,70,80); }
    </style><quick-add-component data-product-id="111"><button name="add" type="submit" id="native-card" ref="addToCartButton" on:click="/handleClick" class="button quick-add__button--choose" style="--native-card-color:rgb(21,22,23)">Choose</button></quick-add-component>
    <insignia-theme-integration proxy-base="/apps/insignia"></insignia-theme-integration>`,
    );
  });
  const trigger = page.locator('quick-add-component insignia-buyer button');
  await trigger.waitFor();
  const appearance = () =>
    trigger.evaluate((button) => {
      const s = getComputedStyle(button);
      return {
        background: s.backgroundColor,
        color: s.color,
        radius: s.borderRadius,
        padding: s.padding,
        font: s.fontFamily,
        modifier: button.classList.contains('quick-add__button--choose'),
        id: button.id,
        ref: button.getAttribute('ref'),
        name: button.getAttribute('name'),
        handler: button.getAttribute('on:click'),
        type: button.getAttribute('type'),
      };
    });
  assert.deepEqual(await appearance(), {
    background: 'rgb(21, 22, 23)',
    color: 'rgb(240, 241, 242)',
    radius: '13px',
    padding: '11px 19px',
    font: 'monospace',
    modifier: true,
    id: '',
    ref: null,
    name: null,
    handler: null,
    type: 'button',
  });
  await page.setViewportSize({ width: 500, height: 700 });
  await page.waitForFunction(() => {
    const button = document.querySelector('quick-add-component insignia-buyer button');
    return !!button && getComputedStyle(button).borderRadius === '9px';
  });
  assert.equal((await appearance()).padding, '7px 12px');
});

test('icon card keeps the native collapsed and hover presentation with a safe decorative icon', async (t) => {
  const page = await fixture(t);
  await page.route('**/apps/insignia/v1/eligibility?*', (route) =>
    route.fulfill(eligibilityAnswer(route.request().url(), (id) => id === '111')),
  );
  await page.evaluate(() =>
    document.body.insertAdjacentHTML(
      'beforeend',
      `<style>
    button.quick-add__button{display:flex;align-items:center;width:36px;height:36px;border:2px solid rgb(20,30,40);border-radius:50px;padding:0;background:rgb(240,241,242);overflow:hidden;white-space:nowrap;gap:0}
    .quick-add__button .svg-wrapper{width:32px;min-width:32px;display:flex;align-items:center;justify-content:center}
    .quick-add__button svg{width:20px;height:20px}
    button.quick-add__button:hover{width:max-content;padding-right:12px;background:rgb(210,211,212)}
  </style><quick-add-component data-product-id="111"><button name="add" class="button quick-add__button quick-add__button--choose"><span class="svg-wrapper add-to-cart-icon" aria-hidden="true"><svg viewBox="0 0 20 20" id="native-svg" onload="window.shouldNeverCopy=true"><path d="M2 2L18 18" stroke="currentColor" ref="nativeRef"></path></svg></span>Choose</button></quick-add-component><insignia-theme-integration proxy-base="/apps/insignia"></insignia-theme-integration>`,
    ),
  );
  const trigger = page.locator('quick-add-component insignia-buyer button');
  await trigger.waitFor();
  assert.equal(await trigger.evaluate((b) => getComputedStyle(b).width), '36px');
  assert.equal(await trigger.locator('span.svg-wrapper svg').count(), 1);
  assert.equal(await trigger.locator('[id],[ref],[onload]').count(), 0);
  assert.equal(await trigger.getAttribute('name'), null);
  assert.equal(await trigger.getAttribute('type'), 'button');
  assert.equal(await trigger.getAttribute('aria-label'), null);
  assert.equal(await trigger.innerText(), 'Customize');
  await trigger.hover();
  await page.evaluate(() => document.body.append(document.createElement('div')));
  assert.equal(await trigger.evaluate((b) => getComputedStyle(b).backgroundColor), 'rgb(210, 211, 212)');
  assert.ok(await trigger.evaluate((b) => b.getBoundingClientRect().width > 36));
});

test('explicit Theme Editor controls override inherited native presentation', async (t) => {
  const page = await fixture(t);
  await page.route('**/apps/insignia/v1/eligibility?*', (route) =>
    route.fulfill(eligibilityAnswer(route.request().url(), (id) => id === '111')),
  );
  await page.evaluate(() =>
    document.body.insertAdjacentHTML(
      'beforeend',
      `<style>.native{background:linear-gradient(rgb(20,30,40),rgb(20,30,40));color:white;border-radius:20px}</style><form data-product-id="111" action="/cart/add"><button name="add" class="button native">Buy</button></form><insignia-theme-integration proxy-base="/apps/insignia" button-background="rgb(90,80,70)" button-color="rgb(60,50,40)" button-radius="3px" button-width="full"></insignia-theme-integration>`,
    ),
  );
  const button = page.locator('form insignia-buyer button');
  await button.waitFor();
  assert.equal(await button.evaluate((b) => getComputedStyle(b).backgroundImage), 'none');
  assert.deepEqual(
    await button.evaluate((b) => {
      const s = getComputedStyle(b);
      return { bg: s.backgroundColor, color: s.color, radius: s.borderRadius, width: b.style.width };
    }),
    { bg: 'rgb(90, 80, 70)', color: 'rgb(60, 50, 40)', radius: '3px', width: '100%' },
  );
});

test('explicit secondary preset retains its theme variant instead of inheriting the replaced primary colours', async (t) => {
  const page = await fixture(t);
  await page.route('**/apps/insignia/v1/eligibility?*', (route) =>
    route.fulfill(eligibilityAnswer(route.request().url(), (id) => id === '111')),
  );
  await page.evaluate(() =>
    document.body.insertAdjacentHTML(
      'beforeend',
      `<style>.button--primary{background:rgb(20,30,40);color:white}.button--secondary{background:rgb(230,231,232);color:rgb(10,11,12)}</style><form data-product-id="111" action="/cart/add"><button name="add" class="button button--primary">Buy</button></form><insignia-theme-integration proxy-base="/apps/insignia" button-style="secondary"></insignia-theme-integration>`,
    ),
  );
  const button = page.locator('form insignia-buyer button');
  await button.waitFor();
  assert.deepEqual(
    await button.evaluate((b) => {
      const s = getComputedStyle(b);
      return { bg: s.backgroundColor, color: s.color };
    }),
    { bg: 'rgb(230, 231, 232)', color: 'rgb(10, 11, 12)' },
  );
});

test('ancestor-scoped idle fallback preserves generic hover background and keyboard focus shadow', async (t) => {
  const page = await fixture(t);
  await page.route('**/apps/insignia/v1/eligibility?*', (route) =>
    route.fulfill(eligibilityAnswer(route.request().url(), (id) => id === '111')),
  );
  await page.evaluate(() =>
    document.body.insertAdjacentHTML(
      'beforeend',
      `<style>
    quick-add-component > button.button {background:rgb(21,22,23);box-shadow:rgb(0,0,0) 0 0 0 0;padding:12px}
    .button:hover {background:rgb(210,211,212)}
    .button:focus-visible {box-shadow:rgb(60,70,80) 0 0 0 3px}
    </style><quick-add-component data-product-id="111"><button name="add" class="button">Choose</button></quick-add-component>
    <insignia-theme-integration proxy-base="/apps/insignia"></insignia-theme-integration>`,
    ),
  );
  const trigger = page.locator('quick-add-component insignia-buyer button');
  await trigger.waitFor();
  const appearance = () =>
    trigger.evaluate((b) => {
      const s = getComputedStyle(b);
      return { background: s.backgroundColor, shadow: s.boxShadow, padding: s.padding };
    });
  const idle = { background: 'rgb(21, 22, 23)', shadow: 'rgb(0, 0, 0) 0px 0px 0px 0px', padding: '12px' };
  assert.deepEqual(await appearance(), idle);
  await trigger.hover();
  await page.waitForFunction(() => {
    const button = document.querySelector('quick-add-component insignia-buyer button');
    return button && getComputedStyle(button).backgroundColor === 'rgb(210, 211, 212)';
  });
  assert.deepEqual(await appearance(), { ...idle, background: 'rgb(210, 211, 212)' });
  await page.mouse.move(800, 600);
  await page.keyboard.press('Tab');
  assert.equal(await trigger.evaluate((b) => b.matches(':focus-visible')), true);
  await page.waitForFunction(() => {
    const button = document.querySelector('quick-add-component insignia-buyer button');
    return button && getComputedStyle(button).boxShadow === 'rgb(60, 70, 80) 0px 0px 0px 3px';
  });
  assert.deepEqual(await appearance(), { ...idle, shadow: 'rgb(60, 70, 80) 0px 0px 0px 3px' });
  await page.keyboard.press('Tab');
  await page.waitForFunction(() => {
    const button = document.querySelector('quick-add-component insignia-buyer button');
    return button && getComputedStyle(button).boxShadow === 'rgb(0, 0, 0) 0px 0px 0px 0px';
  });
  assert.deepEqual(await appearance(), idle);
});

for (const engine of [chromium, firefox]) {
  for (const manual of [false, true]) {
    test(`${engine.name()}: transitioning fallback preserves hover and padding on ${manual ? 'manual' : 'automatic'} triggers`, async (t) => {
      const page = await fixture(t, engine);
      await page.route('**/apps/insignia/v1/eligibility?*', (route) =>
        route.fulfill(eligibilityAnswer(route.request().url(), (id) => id === '111')),
      );
      await page.route('**/apps/insignia/v1/config?*', (route) =>
        route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } }),
      );
      await page.evaluate(
        (manual) =>
          document.body.insertAdjacentHTML(
            'beforeend',
            `<style>
      form > button.button {background:rgb(21,22,23);padding:12px}
      .button {transition:background-color .2s,padding .2s}
      .button:hover {background:rgb(210,211,212)}
      </style><section><form action="/cart/add" data-product-id="111"><button name="add" class="button">Buy</button></form>
      ${manual ? '<insignia-buyer product-id="111"><button slot="trigger" class="button">Customise</button></insignia-buyer>' : ''}
      <insignia-theme-integration proxy-base="/apps/insignia"></insignia-theme-integration></section>`,
          ),
        manual,
      );
      const trigger = page.locator('insignia-buyer button[slot="trigger"]');
      await trigger.waitFor();
      await page.waitForFunction(() =>
        (() => {
          const button = document.querySelector('insignia-buyer button');
          return button && getComputedStyle(button).padding === '12px';
        })(),
      );
      // The browser reports each transition it starts. Sampling for an in-between colour instead
      // misses a 0.2 s transition that finishes before the first sample on a loaded runner.
      await trigger.evaluate((button: HTMLElement) => {
        const started: string[] = [];
        Object.assign(window, { transitionsStarted: started });
        button.addEventListener('transitionrun', (event) => started.push(event.propertyName));
      });
      await trigger.hover();
      await page.waitForFunction(() =>
        (window as unknown as { transitionsStarted: string[] }).transitionsStarted.includes('background-color'),
      );
      await page.waitForFunction(() => {
        const button = document.querySelector('insignia-buyer button');
        if (!button) return false;
        const s = getComputedStyle(button);
        return s.backgroundColor === 'rgb(210, 211, 212)' && s.padding === '12px';
      });
      await page.mouse.move(800, 600);
      await page.waitForFunction(() => {
        const button = document.querySelector('insignia-buyer button');
        if (!button) return false;
        const s = getComputedStyle(button);
        return s.backgroundColor === 'rgb(21, 22, 23)' && s.padding === '12px';
      });
    });
  }
}

test('the sticky copy of a sold-out Customise is disabled without a visible reason block', async (t) => {
  const page = await fixture(t);
  const configReads: string[] = [];
  await page.route('**/apps/insignia/v1/config?*', (route) => {
    configReads.push(route.request().url());
    return route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } });
  });
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      `
      <sticky-add-to-cart data-product-id="111">
        <button class="sticky-add-to-cart__button" disabled>Sold out</button>
      </sticky-add-to-cart>
      <insignia-theme-integration product-id="111" known-required sold-out="Sold out" trigger-label="Customise"></insignia-theme-integration>
      `,
    );
  });
  const buyer = page.locator('sticky-add-to-cart insignia-buyer');
  await buyer.waitFor({ state: 'attached' });
  const trigger = buyer.locator('button[slot="trigger"]');
  assert.equal(await trigger.getAttribute('aria-disabled'), 'true');
  assert.equal(await trigger.getAttribute('aria-label'), 'Customise, Sold out');
  assert.equal(await buyer.locator('[slot="availability"]').count(), 0, 'No reason block in the one-row bar');
  await trigger.click({ force: true });
  await page.waitForTimeout(300);
  assert.equal(await page.locator('dialog[open], iframe').count(), 0);
  // Only the context check: a failed read is no refusal, so Sold out stays.
  assert.equal(configReads.length, 1);
  await buyer.evaluate((element) => element.removeAttribute('sold-out'));
  assert.equal(await trigger.getAttribute('aria-disabled'), null);
  assert.equal(await trigger.getAttribute('aria-label'), null);
});

test('a sold-out product keeps a disabled Customise across variant changes and enables it when Shopify reports stock again', async (t) => {
  const page = await fixture(t);
  const configReads: string[] = [];
  await page.route('**/apps/insignia/v1/config?*', (route) => {
    configReads.push(route.request().url());
    return route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } });
  });
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      `
      <product-form-component data-product-id="111"><form id="configured" action="/cart/add">
        <input name="id" value="101"><button type="submit" name="add" class="button" disabled>Sold out</button>
      </form></product-form-component>
      <insignia-theme-integration product-id="111" variant-ids="101,102" unavailable-variant-ids="101,102" sold-out="Sold out"
        known-required proxy-base="/apps/insignia" country="US" market-id="42" trigger-label="Customise"></insignia-theme-integration>
    `,
    );
  });
  const trigger = page.locator('#configured insignia-buyer').getByRole('button', { name: 'Customise', exact: true });
  await trigger.waitFor();
  const reason = () =>
    trigger.evaluate((button) =>
      (button.getAttribute('aria-describedby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' '),
    );
  assert.equal(await trigger.getAttribute('aria-disabled'), 'true');
  assert.equal(await reason(), 'Sold out');
  // Playwright refuses to click an aria-disabled control; force the pointer activation a buyer can still make.
  await trigger.click({ force: true });
  // A plain form submission (Enter in a theme field) is routed to Customise, which still opens nothing.
  await page.evaluate(() => document.querySelector<HTMLFormElement>('#configured')?.requestSubmit());
  await page.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>('#configured [name=id]');
    if (!input) throw new Error('Missing variant fixture');
    input.value = '102';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#configured insignia-buyer').count(), 1);
  assert.equal(await trigger.getAttribute('aria-disabled'), 'true', 'Every variant is still sold out');
  assert.equal(await page.locator('dialog[open], iframe').count(), 0);
  // Only the one context check (#793 vs 5.1.2): a failed read is no refusal, and no click or variant change opens
  // or prepares the Designer.
  assert.deepEqual(
    configReads.map((url) => new URL(url).search),
    ['?productId=111&country=US&marketId=42'],
  );
  // A theme re-render that no longer reports the product sold out enables Customise in place.
  await page.evaluate(() => document.querySelector('#configured insignia-buyer')?.removeAttribute('sold-out'));
  assert.equal(await trigger.getAttribute('aria-disabled'), null);
  assert.equal(await trigger.getAttribute('aria-describedby'), null);
  assert.equal(await page.getByText('Sold out', { exact: true }).count(), 1, 'Only the hidden native button remains');
  const configRead = page.waitForRequest('**/apps/insignia/v1/config?*');
  await trigger.click();
  await configRead;
  await page.waitForFunction(() => document.querySelector('dialog[open]') !== null);
});

test('a sold-out Customise in a Market the shop refuses shows the refusal instead of Sold out (5.1.2)', async (t) => {
  const page = await fixture(t);
  // Shopify reports every variant unavailable in a Market with no fulfilment for the product, untracked stock
  // included, so `product.available` alone cannot tell that Market apart from a real sell-out.
  const configReads: URLSearchParams[] = [];
  await page.route('**/apps/insignia/v1/config?*', (route) => {
    configReads.push(new URL(route.request().url()).searchParams);
    return route.fulfill({ status: 422, json: { code: 'UNSUPPORTED_MARKET', message: 'Unsupported', requestId: 'r' } });
  });
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      `
      <product-form-component data-product-id="111"><form id="configured" action="/cart/add">
        <input name="id" value="101"><button type="submit" name="add" class="button" disabled>Sold out</button>
      </form></product-form-component>
      <sticky-add-to-cart data-product-id="111">
        <button class="sticky-add-to-cart__button" disabled>Sold out</button>
      </sticky-add-to-cart>
      <insignia-theme-integration product-id="111" variant-ids="101,102" unavailable-variant-ids="101,102" sold-out="Sold out"
        known-required proxy-base="/apps/insignia" country="BE" market-id="43" trigger-label="Customise"></insignia-theme-integration>
    `,
    );
  });
  const trigger = page.locator('#configured insignia-buyer').getByRole('button', { name: 'Customise', exact: true });
  await trigger.waitFor();
  await page.waitForFunction(
    () => !document.querySelector('insignia-buyer button[slot="trigger"][aria-disabled], [slot="availability"]'),
  );
  const sticky = page.locator('sticky-add-to-cart insignia-buyer button[slot="trigger"]');
  assert.equal(await sticky.getAttribute('aria-label'), null, 'The sticky copy drops its Sold out suffix too');
  assert.equal(await trigger.getAttribute('aria-describedby'), null);
  // One public config read per context answers for every copy: no session, nothing private.
  assert.equal(configReads.length, 1);
  assert.equal(configReads[0]?.get('country'), 'BE');
  assert.equal(configReads[0]?.get('marketId'), '43');
  // The check is a plain fetch: the buyer API and its schema chunk load only on buyer intent (#653 budget).
  assert.deepEqual(await scriptsLoaded(page, /\/src\/buyer\.ts|\/zod\/|\/packages\/contracts\//), []);
  await trigger.click();
  await page
    .getByText(
      "Customization isn't available for your country or currency. We didn't change your cart. Try another country or currency if this store offers one.",
    )
    .filter({ visible: true })
    .first()
    .waitFor();
});

const supportedConfig: BuyerConfig = {
  version: 'm7-config-v1',
  productId: '111',
  title: 'Sold-out shirt',
  shopCurrency: 'USD',
  revisionId: 'r1',
  contentHash: 'a'.repeat(64),
  ready: true,
  methods: [{ id: 'print', label: 'Print' }],
  placements: [
    { id: 'front', label: 'Front', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: true },
  ],
  steps: [{ id: 'small', label: 'Small' }],
  options: [],
  decorationPrices: [{ placementId: 'front', methodId: 'print', stepId: 'small', minor: '250' }],
  variants: [{ id: '101', label: 'Blue / M', available: false, selectedOptions: [], baseUnitMinor: '1000' }],
  geometry: {
    version: 'm5-geometry-v1',
    views: [
      {
        id: 'front',
        image: { revisionId: 'photo', width: 1000, height: 1000 },
        variantImages: [],
        placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.3 } }],
      },
    ],
    steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 50, height: 50 } }],
  },
  imageUrls: { photo: 'https://preview.example/photo.png' },
};

/** Script URLs the page has requested that match `pattern`. */
const scriptsLoaded = (page: Page, pattern: RegExp) =>
  page.evaluate(
    (source) =>
      performance
        .getEntriesByType('resource')
        .map((entry) => entry.name)
        .filter((name) => new RegExp(source).test(name)),
    pattern.source,
  );

/** A manual sold-out Customise for one storefront context. */
const soldOutBuyer = (productId: string, country: string, marketId: string) =>
  `<insignia-buyer id="p${productId}" product-id="${productId}" sold-out="Sold out" proxy-base="/apps/insignia" country="${country}" market-id="${marketId}"><button slot="trigger">Customise</button></insignia-buyer>`;

const disabled = (page: Page, productId: string) =>
  page.evaluate((id) => {
    const buyer = document.getElementById(`p${id}`);
    return {
      disabled: buyer?.querySelector('button[slot="trigger"]')?.getAttribute('aria-disabled') ?? null,
      reason: buyer?.querySelector(':scope > [slot="availability"]')?.textContent ?? null,
    };
  }, productId);

test('a sold-out Customise keeps Sold out unless the shop answers UNSUPPORTED_MARKET', async (t) => {
  const page = await fixture(t);
  const answers: Record<string, { status: number; json: unknown }> = {
    '111': { status: 200, json: supportedConfig },
    '112': { status: 422, json: { code: 'PRODUCT_UNAVAILABLE', message: 'Unavailable', requestId: 'r' } },
    '113': { status: 422, json: { code: 'ENTITLEMENT_DENIED', message: 'Denied', requestId: 'r' } },
    '114': { status: 422, json: { message: 'No code', requestId: 'r' } },
    '115': { status: 503, json: { code: 'UNSUPPORTED_MARKET' } },
  };
  let answered = 0;
  await page.route('**/apps/insignia/v1/config?*', async (route) => {
    const answer = answers[new URL(route.request().url()).searchParams.get('productId') ?? ''];
    await route.fulfill(answer ?? { status: 500, json: {} });
    answered++;
  });
  await page.evaluate(
    (markup) => document.body.insertAdjacentHTML('beforeend', markup),
    Object.keys(answers)
      .map((id) => soldOutBuyer(id, 'US', '42'))
      .join(''),
  );
  while (answered < Object.keys(answers).length) await page.waitForTimeout(10);
  await page.waitForTimeout(200);
  for (const id of Object.keys(answers))
    assert.deepEqual(await disabled(page, id), { disabled: 'true', reason: 'Sold out' }, `product ${id}`);
});

test('a sold-out Customise follows its current context: a stale refusal never enables it', async (t) => {
  const page = await fixture(t);
  let releaseBelgium: (() => void) | undefined;
  const reads: string[] = [];
  await page.route('**/apps/insignia/v1/config?*', async (route) => {
    const country = new URL(route.request().url()).searchParams.get('country') ?? '';
    reads.push(country);
    if (country === 'BE') await new Promise<void>((resolve) => (releaseBelgium = resolve));
    if (country === 'US') return route.fulfill({ json: supportedConfig });
    return route.fulfill({ status: 422, json: { code: 'UNSUPPORTED_MARKET', message: 'Unsupported', requestId: 'r' } });
  });
  await page.evaluate(
    (markup) => document.body.insertAdjacentHTML('beforeend', markup),
    soldOutBuyer('111', 'ES', '8'),
  );
  await page.waitForFunction(() => !document.querySelector('#p111 button[aria-disabled]'));
  // A new context is Sold out again until its own answer arrives.
  await page.evaluate(() => {
    const buyer = document.getElementById('p111');
    buyer?.setAttribute('country', 'BE');
    buyer?.setAttribute('market-id', '9');
  });
  assert.deepEqual(await disabled(page, '111'), { disabled: 'true', reason: 'Sold out' });
  while (!releaseBelgium) await page.waitForTimeout(10);
  // The buyer switches to a supported Market while Belgium's refusal is still pending.
  await page.evaluate(() => {
    const buyer = document.getElementById('p111');
    buyer?.setAttribute('country', 'US');
    buyer?.setAttribute('market-id', '42');
  });
  while (reads.length < 3) await page.waitForTimeout(10);
  releaseBelgium();
  await page.waitForTimeout(300);
  assert.deepEqual(reads, ['ES', 'BE', 'US']);
  assert.deepEqual(await disabled(page, '111'), { disabled: 'true', reason: 'Sold out' });
});

test('a failed sold-out check is not repeated when the theme re-renders Customise', async (t) => {
  const page = await fixture(t);
  let reads = 0;
  await page.route('**/apps/insignia/v1/config?*', (route) => {
    reads++;
    return route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } });
  });
  await page.evaluate(
    (markup) => document.body.insertAdjacentHTML('beforeend', markup),
    soldOutBuyer('111', 'US', '42'),
  );
  while (reads < 1) await page.waitForTimeout(10);
  await page.waitForTimeout(100);
  for (let index = 0; index < 3; index++) {
    await page.evaluate(() => {
      const buyer = document.getElementById('p111');
      if (buyer) document.body.append(buyer);
    });
    await page.waitForTimeout(100);
  }
  assert.equal(reads, 1, 'the failure holds for the page lifetime');
  assert.deepEqual(await disabled(page, '111'), { disabled: 'true', reason: 'Sold out' });
});

for (const changed of ['country', 'market-id'] as const)
  test(`a sold-out Customise re-checks when only its ${changed} changes`, async (t) => {
    const page = await fixture(t);
    await page.route('**/apps/insignia/v1/config?*', (route) => {
      const params = new URL(route.request().url()).searchParams;
      return params.get('country') === 'US' && params.get('marketId') === '42'
        ? route.fulfill({ json: supportedConfig })
        : route.fulfill({ status: 422, json: { code: 'UNSUPPORTED_MARKET', message: 'Unsupported', requestId: 'r' } });
    });
    const answered = page.waitForResponse('**/apps/insignia/v1/config?*');
    await page.evaluate(
      (markup) => document.body.insertAdjacentHTML('beforeend', markup),
      soldOutBuyer('111', 'US', '42'),
    );
    await answered;
    await page.waitForTimeout(100);
    assert.deepEqual(await disabled(page, '111'), { disabled: 'true', reason: 'Sold out' });
    // The other attribute keeps its supported value, so only this one can trigger the re-check.
    const value = changed === 'country' ? 'BE' : '9';
    await page.evaluate((attribute) => document.getElementById('p111')?.setAttribute(attribute.name, attribute.value), {
      name: changed,
      value,
    });
    await page.waitForFunction(() => !document.querySelector('#p111 button[aria-disabled]'));
    assert.deepEqual(await disabled(page, '111'), { disabled: null, reason: null });
  });

test('a sold-out check asks only a valid app proxy and never follows a redirect', async (t) => {
  // A real redirect from the server: Playwright cannot fulfill one that fetch follows.
  const refused = JSON.stringify({ code: 'UNSUPPORTED_MARKET', message: 'Unsupported', requestId: 'r' });
  const reads: string[] = [];
  const page = await fixture(t, chromium, [
    {
      name: 'redirecting-config',
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          const path = new URL(request.url ?? '/', 'http://localhost').pathname;
          if (path.endsWith('/v1/config')) reads.push(path);
          if (path === '/apps/insignia/v1/config') {
            response.writeHead(302, { Location: '/refused' }).end();
          } else if (path === '/refused' || path === '/APPS/insignia/v1/config') {
            response.writeHead(422, { 'Content-Type': 'application/json' }).end(refused);
          } else next();
        });
      },
    },
  ]);
  await page.evaluate(
    (markup) => document.body.insertAdjacentHTML('beforeend', markup),
    // The buyer API refuses this proxy base, so the click path could never show the explanation either.
    soldOutBuyer('111', 'US', '42').replace('/apps/insignia', '/APPS/insignia') + soldOutBuyer('112', 'US', '42'),
  );
  while (!reads.includes('/apps/insignia/v1/config')) await page.waitForTimeout(10);
  await page.waitForTimeout(300);
  assert.deepEqual(reads, ['/apps/insignia/v1/config'], 'the invalid proxy base is never asked');
  assert.deepEqual(await disabled(page, '111'), { disabled: 'true', reason: 'Sold out' });
  assert.deepEqual(await disabled(page, '112'), { disabled: 'true', reason: 'Sold out' }, 'a redirect is no answer');
});

/** Counts integration scans: each one starts by listing the page's forms, and nothing else asks the document that. */
async function countScans(page: Page) {
  await page.evaluate(() => {
    const counter = { scans: 0 };
    Reflect.set(window, 'insigniaScanCounter', counter);
    const query = Document.prototype.querySelectorAll;
    Document.prototype.querySelectorAll = function (this: Document, selector: string) {
      if (selector === 'form[action]') counter.scans++;
      return query.call(this, selector);
    } as typeof query;
  });
  return () => page.evaluate(() => (Reflect.get(window, 'insigniaScanCounter') as { scans: number }).scans);
}
const nextFrames = (page: Page) =>
  page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

test('an animated theme does not rescan the page, and a burst of relevant changes scans at most once per frame', async (t) => {
  const page = await fixture(t);
  await page.route('**/apps/insignia/v1/eligibility?*', (route) =>
    route.fulfill(eligibilityAnswer(route.request().url(), () => true)),
  );
  const scans = await countScans(page);
  await page.evaluate(() =>
    document.body.insertAdjacentHTML(
      'beforeend',
      `<div id="announcements">${'<p class="announcement">News</p>'.repeat(4)}</div><p id="ticker">0</p>
      <div id="carousel"><div id="track" style="display:flex">
        <div class="slide"><quick-add-component data-product-id="111"><button name="add" class="button" id="native">Choose</button></quick-add-component></div>
        ${'<div class="slide"><img alt=""></div>'.repeat(5)}
      </div></div>
      <insignia-theme-integration proxy-base="/apps/insignia" trigger-label="Customise"></insignia-theme-integration>`,
    ),
  );
  const trigger = page.locator('quick-add-component').getByRole('button', { name: 'Customise', exact: true });
  await trigger.waitFor();
  await nextFrames(page);

  // A carousel moving its track (around the card) every frame and from extra tasks, an announcement bar rotating
  // classes and a ticker rewriting text: none of it can change placement or the trigger's presentation.
  const settled = await scans();
  const animatedFrames = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const track = document.querySelector<HTMLElement>('#track');
        const ticker = document.querySelector('#ticker');
        const announcements = [...document.querySelectorAll('.announcement')];
        if (!track || !ticker) throw new Error('Missing animation fixture');
        let frame = 0;
        const tick = () => {
          frame++;
          track.style.transform = `translateX(-${frame}px)`;
          for (let task = 0; task < 3; task++)
            setTimeout(() => {
              track.style.opacity = String(0.9 + task / 100);
            }, 0);
          announcements.forEach((item, index) => {
            item.classList.toggle('is-active', index === frame % announcements.length);
          });
          ticker.textContent = String(frame);
          if (frame < 30) requestAnimationFrame(tick);
          else setTimeout(() => resolve(frame), 50);
        };
        requestAnimationFrame(tick);
      }),
  );
  assert.equal(animatedFrames, 30);
  assert.equal((await scans()) - settled, 0, 'churn away from product forms and Customise blocks causes no scan');

  // A theme re-showing the native control from 40 separate tasks: hidden again, with at most one scan per frame.
  const beforeBurst = await scans();
  const burstFrames = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const native = document.querySelector<HTMLElement>('#native');
        if (!native) throw new Error('Missing native control');
        let frames = 0;
        let counting = true;
        const count = () => {
          if (!counting) return;
          frames++;
          requestAnimationFrame(count);
        };
        requestAnimationFrame(count);
        let tasks = 0;
        const task = () => {
          native.style.setProperty('display', 'inline-block');
          if (++tasks < 40) setTimeout(task, 0);
          else
            requestAnimationFrame(() =>
              requestAnimationFrame(() => {
                counting = false;
                resolve(frames);
              }),
            );
        };
        setTimeout(task, 0);
      }),
  );
  const burst = (await scans()) - beforeBurst;
  assert.ok(burst >= 1 && burst <= burstFrames + 1, `${burst} scans for 40 changing tasks over ${burstFrames} frames`);
  assert.equal(burst < 40, true, 'separate tasks no longer cost a scan each');
  assert.equal(await page.locator('#native').isVisible(), false, 'the re-shown purchase control is hidden again');
  assert.equal(await trigger.isVisible(), true);

  // A theme re-rendering inside its own animation frame callback (after a quiet frame): the control is hidden again
  // before that callback's microtasks finish, so before the frame paints.
  await nextFrames(page);
  assert.equal(
    await page.evaluate(
      () =>
        new Promise<string>((resolve) =>
          requestAnimationFrame(() => {
            const native = document.querySelector<HTMLElement>('#native');
            native?.style.setProperty('display', 'inline-block');
            queueMicrotask(() => queueMicrotask(() => resolve(native ? getComputedStyle(native).display : 'missing')));
          }),
        ),
    ),
    'none',
  );

  // Pointer presses restyle only the trigger, once per frame: no page scan.
  const beforePresses = await scans();
  await page.evaluate(async () => {
    const button = document.querySelector('quick-add-component insignia-buyer button');
    if (!button) throw new Error('Missing trigger');
    for (let press = 0; press < 10; press++) {
      button.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  });
  await nextFrames(page);
  assert.equal((await scans()) - beforePresses, 0);

  // Resizing (here 30 resize events, 10 ms apart) re-scans at most every 100 ms and once after the last one.
  // The bound follows the measured time, so a busy machine that stretches the events stretches it too.
  const beforeResize = await scans();
  const resizing = await page.evaluate(async () => {
    const started = performance.now();
    for (let event = 0; event < 30; event++) {
      window.dispatchEvent(new Event('resize'));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return performance.now() - started;
  });
  await page.waitForTimeout(200);
  await nextFrames(page);
  const resized = (await scans()) - beforeResize;
  const bound = Math.ceil(resizing / 100) + 2;
  assert.ok(resized >= 1 && resized <= bound, `${resized} scans for 30 resize events over ${Math.round(resizing)} ms`);
});

test('a theme colour-scheme class around a form and an inline style hiding a manual block still update Customise', async (t) => {
  const page = await fixture(t);
  await page.route('**/apps/insignia/v1/eligibility?*', (route) =>
    route.fulfill(eligibilityAnswer(route.request().url(), () => true)),
  );
  await page.evaluate(() =>
    document.body.insertAdjacentHTML(
      'beforeend',
      `<style>
        .scheme-1 form > button.native{background:rgb(1,2,3)} .scheme-2 form > button.native{background:rgb(4,5,6)}
      </style>
      <section id="schemed" class="scheme-1"><form action="/cart/add" data-product-id="111"><button name="add" class="button native">Buy</button></form></section>
      <section id="manual-section"><div id="manual-wrapper"><insignia-buyer product-id="222"><button slot="trigger" class="button">Manual Customise</button></insignia-buyer></div>
        <form id="manual-form" action="/cart/add" data-product-id="222"><button name="add" class="button">Buy 222</button></form></section>
      <insignia-theme-integration proxy-base="/apps/insignia" trigger-label="Customise"></insignia-theme-integration>`,
    ),
  );
  const trigger = page.locator('#schemed insignia-buyer button');
  await trigger.waitFor();
  const background = () => trigger.evaluate((button) => getComputedStyle(button).backgroundColor);
  assert.equal(await background(), 'rgb(1, 2, 3)', 'the section-scoped theme colour is inherited');
  await page.evaluate(() => {
    const section = document.querySelector('#schemed');
    section?.classList.replace('scheme-1', 'scheme-2');
  });
  await page.waitForFunction(
    () =>
      getComputedStyle(document.querySelector('#schemed insignia-buyer button') as Element).backgroundColor ===
      'rgb(4, 5, 6)',
  );

  // The visible manual block wins; once the theme hides its wrapper with an inline style, automatic placement returns.
  await page.waitForFunction(() => !document.querySelector('#manual-form insignia-buyer'));
  assert.equal(await page.locator('#manual-form button[name=add]').isVisible(), false);
  await page.evaluate(() =>
    document.querySelector<HTMLElement>('#manual-wrapper')?.style.setProperty('display', 'none'),
  );
  await page.locator('#manual-form insignia-buyer[data-insignia-auto]').waitFor();
  await page.evaluate(() => document.querySelector<HTMLElement>('#manual-wrapper')?.style.removeProperty('display'));
  await page.locator('#manual-form insignia-buyer[data-insignia-auto]').waitFor({ state: 'detached' });
});
