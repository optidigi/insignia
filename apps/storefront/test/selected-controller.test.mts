import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import type { DesiredGroup } from '../src/buyer.ts';
import { shirtConfig } from './buyer-configs.mts';
import { bundleDesignerModule, openShop } from './designer-support.mts';
import { v3Carrier } from './support.mts';

/**
 * Opens the design of the cart's one customized line. `answer` replies to the config and cart-state reads. The opening
 * fails: its error goes to the page, which shows it (element.tsx), and nothing of a Designer is left.
 */
async function failedOpening(
  t: Parameters<typeof openShop>[0],
  answer: (path: string, url: URL) => { status?: number; json: unknown } | undefined,
) {
  const source = { ...shirtConfig, title: 'Private product X' };
  const controller = await bundleDesignerModule('controller.ts');
  const html = `<!doctype html><script type="module">import{mountLiveDesigner}from'/controller.js';window.opening=mountLiveDesigner({source:${JSON.stringify(source)},proxyBase:'/apps/insignia',cartRoot:'/',country:'US',marketId:'42',locale:'en',storeName:'Store',repair:true,storage:sessionStorage,onClose(){},onError(){},isCurrent:()=>true}).then(()=>'opened',({status,code})=>({...(status?{status}:{}),...(code?{code}:{})}));</script>`;
  const { browser, origin } = await openShop(t, chromium, html, { '/controller.js': controller });
  const page = await browser.newPage();
  let mutations = 0;
  await page.route('**/cart.js', (route) =>
    route.fulfill({
      json: {
        currency: 'USD',
        attributes: {},
        items: [
          {
            key: 'custom',
            product_id: 222,
            variant_id: 202,
            quantity: 1,
            properties: { _insignia_line_v3: v3Carrier('202', 1) },
          },
        ],
      },
    }),
  );
  await page.route(/\/cart\/(?:add|update|change)\.js/, (route) => {
    mutations++;
    return route.fulfill({ status: 500, json: {} });
  });
  await page.route('**/apps/insignia/v1/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/sessions'))
      return route.fulfill({
        json: {
          capability: 'abc.def',
          sessionId: '11111111-1111-4111-8111-111111111111',
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        },
      });
    const reply = answer(url.pathname, url);
    if (reply) return route.fulfill(reply);
    mutations++;
    return route.fulfill({ status: 500, json: { error: 'unexpected' } });
  });
  await page.goto(origin);
  await page.waitForFunction(() => Reflect.has(window, 'opening'));
  const outcome = await page.evaluate(() => Reflect.get(window, 'opening') as Promise<unknown>);
  assert.equal(await page.locator('iframe').count(), 0, 'no Designer, and no other product in its place');
  assert.doesNotMatch(await page.locator('body').innerText(), /Private product X/);
  assert.equal(mutations, 0, 'nothing left the cart');
  return outcome;
}
const design: DesiredGroup['design'] = {
  placements: [
    { placementId: 'back', methodId: 'print', stepId: 'large', artwork: { kind: 'deferred', intentId: 'original' } },
  ],
  options: [],
};

test('a failed read of the cart item’s product never shows another product’s configuration', async (t) => {
  let configReads = 0;
  const outcome = await failedOpening(t, (path, url) => {
    if (path.endsWith('/cart-state'))
      return {
        json: {
          groups: [
            {
              productId: '222',
              configRevisionId: 'y-revision',
              revisionContentHash: 'b'.repeat(64),
              design,
              variants: [{ variantId: '202', quantity: 1 }],
            },
          ],
          repairRequired: false,
        },
      };
    if (!path.endsWith('/config')) return;
    configReads++;
    assert.equal(url.searchParams.get('productId'), '222');
    return { status: 503, json: { error: 'unavailable' } };
  });
  assert.deepEqual(outcome, { status: 503 });
  assert.equal(configReads, 1);
});

test('a cart that a server from before the answer per item refuses says nothing about an item (#1301)', async (t) => {
  const outcome = await failedOpening(t, (path) => {
    if (path.endsWith('/cart-state'))
      return { status: 409, json: { code: 'REVIEW_REQUIRED', details: { reason: 'CART_STATE' } } };
    if (path.endsWith('/config')) return { json: shirtConfig };
  });
  assert.deepEqual(outcome, {}, 'no reason, so the page offers another try');
});
