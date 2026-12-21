import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { shirtConfig } from './buyer-configs.mts';
import { bundleDesignerModule, openShop } from './designer-support.mts';
import { v3Carrier } from './support.mts';

test('failed target-product lookup never displays another product frozen config in selected repair', async (t) => {
  const source = { ...shirtConfig, title: 'Private product X' };
  const group = {
    productId: '222',
    configRevisionId: 'y-revision',
    revisionContentHash: 'b'.repeat(64),
    design: {
      placements: [
        {
          placementId: 'back',
          methodId: 'print',
          stepId: 'large',
          artwork: { kind: 'deferred', intentId: 'original-y' },
        },
      ],
      options: [],
    },
    variants: [{ variantId: '202', quantity: 1 }],
  };
  const controller = await bundleDesignerModule('controller.ts');
  const html = `<!doctype html><script type="module">import{mountLiveDesigner}from'/controller.js';window.controller=await mountLiveDesigner({source:${JSON.stringify(source)},proxyBase:'/apps/insignia',cartRoot:'/',country:'US',marketId:'42',locale:'en',storeName:'Store',repair:true,storage:sessionStorage,onClose(){},onError(){},isCurrent:()=>true});</script>`;
  const { browser, origin } = await openShop(t, chromium, html, { '/controller.js': controller });
  const page = await browser.newPage();
  let configReads = 0,
    mutations = 0;
  await page.route('**/cart.js', (route) =>
    route.fulfill({
      json: {
        currency: 'USD',
        attributes: {},
        items: [
          {
            key: 'custom-y',
            product_id: 222,
            variant_id: 202,
            quantity: 1,
            properties: { _insignia_line_v3: v3Carrier('202', 1) },
          },
        ],
      },
    }),
  );
  await page.route('**/apps/insignia/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/sessions'))
      return route.fulfill({
        json: {
          capability: 'abc.def',
          sessionId: '11111111-1111-4111-8111-111111111111',
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        },
      });
    if (path.endsWith('/cart-state')) return route.fulfill({ json: { groups: [group], repairRequired: false } });
    if (path.endsWith('/config')) {
      configReads++;
      assert.equal(new URL(route.request().url()).searchParams.get('productId'), '222');
      return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    }
    mutations++;
    return route.fulfill({ status: 500, json: { error: 'unexpected' } });
  });
  await page.goto(origin);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('heading', { name: 'Your customization needs review' }).waitFor();
  assert.equal(configReads, 1);
  assert.equal(await frame.locator('.preview-panel').count(), 0);
  assert.doesNotMatch(await frame.locator('body').innerText(), /Private product X/);
  assert.equal(await page.locator('iframe').getAttribute('title'), 'Customization');
  assert.equal(await frame.getByRole('button', { name: 'Start a new customization', exact: true }).count(), 0);
  assert.equal(await frame.getByRole('button', { name: 'Review removing this customization', exact: true }).count(), 1);
  assert.equal(mutations, 0);

  await page.route('**/cart.js', (route) => route.fulfill({ json: { currency: 'USD', attributes: {}, items: [] } }));
  await page.route('**/apps/insignia/v1/cart-state', (route) =>
    route.fulfill({ json: { groups: [], repairRequired: false } }),
  );
  await page.evaluate(async (source) => {
    Reflect.get(window, 'controller').destroy();
    const missing = structuredClone(source);
    for (const step of missing.geometry.steps) Reflect.deleteProperty(step, 'physicalMm');
    const { mountLiveDesigner } = await import(/* @vite-ignore */ new URL('/controller.js', location.href).href);
    Reflect.set(
      window,
      'controller',
      await mountLiveDesigner({
        source: missing,
        proxyBase: '/apps/insignia',
        cartRoot: '/',
        country: 'US',
        marketId: '42',
        locale: 'en',
        storeName: 'Store',
        repair: false,
        storage: sessionStorage,
        onClose() {},
        onError() {},
        isCurrent: () => true,
      }),
    );
  }, source);
  await frame.getByRole('button', { name: 'Retry', exact: true }).waitFor();
  assert.equal(
    await frame.getByRole('button', { name: 'Review removing all customized items', exact: true }).count(),
    0,
    'empty carts must not offer removal',
  );
  assert.equal(await frame.getByRole('heading', { name: 'Unavailable', exact: true }).count(), 1);
  assert.doesNotMatch(await frame.locator('body').innerText(), /existing customized items stay in the cart/i);
  assert.equal(mutations, 0);
  await page.route('**/cart.js', (route) =>
    route.fulfill({
      json: {
        currency: 'USD',
        attributes: {},
        items: [
          {
            key: 'unrestorable',
            product_id: 222,
            variant_id: 202,
            quantity: 1,
            properties: { _insignia_line_v3: v3Carrier('202', 1) },
          },
        ],
      },
    }),
  );
  await page.evaluate(async (source) => {
    Reflect.get(window, 'controller').destroy();
    const { mountLiveDesigner } = await import(/* @vite-ignore */ new URL('/controller.js', location.href).href);
    Reflect.set(
      window,
      'controller',
      await mountLiveDesigner({
        source,
        proxyBase: '/apps/insignia',
        cartRoot: '/',
        country: 'US',
        marketId: '42',
        locale: 'en',
        storeName: 'Store',
        repair: true,
        storage: sessionStorage,
        onClose() {},
        onError() {},
        isCurrent: () => true,
      }),
    );
  }, source);
  await frame.getByRole('button', { name: 'Review removing all customized items', exact: true }).click();
  await frame.getByRole('button', { name: 'Confirm cart update', exact: true }).waitFor();
  assert.equal(
    mutations,
    0,
    'unrestorable customized lines remain removable only through explicit review/confirmation',
  );
});

test('reopening a cart line whose cart read is refused explains that the customized items must be removed', async (t) => {
  const group = {
    productId: '111',
    configRevisionId: 'x-revision',
    revisionContentHash: 'a'.repeat(64),
    design: {
      placements: [
        {
          placementId: 'back',
          methodId: 'print',
          stepId: 'large',
          artwork: { kind: 'deferred', intentId: 'original-x' },
        },
      ],
      options: [],
    },
    variants: [{ variantId: '101', quantity: 1 }],
  };
  const controller = await bundleDesignerModule('controller.ts');
  const html = `<!doctype html><script type="module">import{mountLiveDesigner}from'/controller.js';window.controller=await mountLiveDesigner({source:${JSON.stringify(shirtConfig)},proxyBase:'/apps/insignia',cartRoot:'/',country:'US',marketId:'42',locale:'en',storeName:'Store',repair:true,storage:sessionStorage,onClose(){},onError(){},isCurrent:()=>true});</script>`;
  const { browser, origin } = await openShop(t, chromium, html, { '/controller.js': controller });
  const page = await browser.newPage();
  let cartStateReads = 0,
    mutations = 0;
  await page.route('**/cart.js', (route) =>
    route.fulfill({
      json: {
        currency: 'USD',
        attributes: {},
        items: [
          {
            key: 'custom-x',
            product_id: 111,
            variant_id: 101,
            quantity: 1,
            properties: { _insignia_line_v3: v3Carrier('101', 1) },
          },
        ],
      },
    }),
  );
  await page.route('**/apps/insignia/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/sessions'))
      return route.fulfill({
        json: {
          capability: 'abc.def',
          sessionId: '11111111-1111-4111-8111-111111111111',
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        },
      });
    // The owned group is found, then the line is refused when the Designer reads the cart again to reopen it.
    if (path.endsWith('/cart-state'))
      return ++cartStateReads === 1
        ? route.fulfill({ json: { groups: [group], repairRequired: false } })
        : route.fulfill({ status: 409, json: { code: 'REVIEW_REQUIRED', details: { reason: 'CART_STATE' } } });
    if (path.endsWith('/config')) return route.fulfill({ json: shirtConfig });
    mutations++;
    return route.fulfill({ status: 500, json: { error: 'unexpected' } });
  });
  await page.goto(origin);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Review removing all customized items', exact: true }).waitFor();
  assert.equal(cartStateReads, 2);
  assert.match(await frame.locator('body').innerText(), /customized items in your cart can't be checked/);
  assert.doesNotMatch(await frame.locator('body').innerText(), /existing customized items stay in the cart/i);
  assert.equal(mutations, 0);
});
