import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { BuyerConfig, DesiredGroup } from '../src/buyer.ts';
import { type AjaxItem, ajaxBody, lineCarriers, serverPort } from './support.mts';

/** One-line v3 carrier for a variant; the storefront decodes but never verifies it. */
const v3Carrier = (variantId: string, set = 1) =>
  lineCarriers([{ variantId, unitMinor: '1000' }], { set }).carriers[0] ?? '';

declare global {
  interface Window {
    reopenAcceptanceRecovery(): void;
  }
}
for (const mode of [
  'declined',
  'ordinary409',
  'network',
  'unavailable-observation',
  'delayed-decline',
  'delayed-observation',
  'declined-with-sibling',
  'declined-sold-out',
  'declined-one-size-sold-out',
  'declined-sold-out-republished',
] as const)
  test(`acceptance recovery through controller/live ports/frame: ${mode}`, async (t) => {
    const source: BuyerConfig = {
      version: 'm7-config-v1',
      productId: '111',
      revisionId: 'x-revision',
      contentHash: 'a'.repeat(64),
      title: 'Private product X',
      shopCurrency: 'USD',
      methods: [{ id: 'print', label: 'Print' }],
      placements: [
        { id: 'front', label: 'Front', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: true },
      ],
      steps: [{ id: 'small', label: 'Small' }],
      options: [],
      variants: [
        {
          id: '101',
          label: 'X',
          available: true,
          selectedOptions: [{ name: 'Title', value: 'Default Title' }],
          baseUnitMinor: '1000',
        },
        ...(mode === 'declined-one-size-sold-out'
          ? [
              {
                id: '102',
                label: 'Y',
                available: true,
                selectedOptions: [{ name: 'Title', value: 'Y' }],
                baseUnitMinor: '1000',
              },
            ]
          : []),
      ],
      geometry: {
        version: 'm5-geometry-v1',
        views: [
          {
            id: 'front',
            image: { revisionId: 'x-photo', width: 1000, height: 1000 },
            variantImages: [],
            placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 } }],
          },
        ],
        steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 100, height: 100 } }],
      },
      imageUrls: { 'x-photo': 'https://example.test/x.png' },
      decorationPrices: [{ placementId: 'front', methodId: 'print', stepId: 'small', minor: '500' }],
      ready: true,
    };
    const compiled = await build({
        entryPoints: [new URL('../src/designer/controller.ts', import.meta.url).pathname],
        bundle: true,
        write: false,
        loader: { '.css': 'text' },
        platform: 'browser',
        format: 'esm',
      }),
      script = compiled.outputFiles[0];
    assert(script);
    const html = `<!doctype html><script type="module">import{mountLiveDesigner}from'/controller.js';window.controller=await mountLiveDesigner({source:${JSON.stringify(source)},proxyBase:'/apps/insignia',cartRoot:'/',country:'US',marketId:'42',locale:'en',storeName:'Store',repair:false,storage:sessionStorage,onClose(){},onError(){},isCurrent:()=>true});window.reopenAcceptanceRecovery=()=>window.controller.open();</script>`;
    const server = createServer((request, response) => {
      void (async () => {
        const path = new URL(request.url ?? '/', 'http://fixture').pathname;
        if (path === '/') {
          response.setHeader('Content-Type', 'text/html');
          response.end(html);
          return;
        }
        if (path === '/controller.js') {
          response.setHeader('Content-Type', 'text/javascript');
          response.end(script.text);
          return;
        }
        if (!/^\/insignia-[A-Za-z0-9_.-]+\.(?:js|css)$/.test(path)) {
          response.statusCode = 404;
          response.end();
          return;
        }
        response.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/javascript');
        response.end(await readFile(new URL(`../dist${path}`, import.meta.url)));
      })().catch(() => {
        response.statusCode = 500;
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const browser = await chromium.launch({ headless: true });
    t.after(async () => {
      await browser.close();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    });

    const page = await browser.newPage();
    const proposals: string[] = [];
    let desired: DesiredGroup[] = [];
    const attempts: { id: string; key: string }[] = [];
    let writes = 0;
    let enterDelay: () => void = () => {},
      releaseDelay: () => void = () => {};
    const delayed = new Promise<void>((resolve) => {
      enterDelay = resolve;
    });
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    let delayUsed = false;
    const sibling: DesiredGroup = {
      productId: '333',
      configRevisionId: 'sibling-revision',
      revisionContentHash: 'c'.repeat(64),
      design: {
        placements: [
          {
            placementId: 'front',
            methodId: 'print',
            stepId: 'small',
            artwork: { kind: 'deferred', intentId: 'sibling-intent' },
          },
        ],
        options: [],
      },
      variants: [{ variantId: '303', quantity: 2 }],
    };
    const items: AjaxItem[] =
      mode === 'declined-with-sibling'
        ? [
            {
              key: 'sibling-line',
              variant_id: 303,
              product_id: 333,
              quantity: 2,
              properties: { _insignia_line_v3: v3Carrier('303', 1) },
            },
            { key: 'gift', variant_id: 999, quantity: 1, properties: { note: 'Keep ordinary gift' } },
          ]
        : [];
    await page.route('**/cart.js', (route) => route.fulfill({ json: { currency: 'USD', attributes: {}, items } }));
    await page.route('**/cart/*.js', (route) => {
      writes++;
      const added = ajaxBody(route.request().postDataJSON()).items;
      if (mode === 'declined-one-size-sold-out' && added) {
        items.push(...added.map((item, index) => ({ ...item, key: `added-${index}`, variant_id: item.id })));
        return route.fulfill({ json: { items } });
      }
      return route.fulfill({ status: 500, json: {} });
    });
    await page.route('**/apps/insignia/v1/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      const body = route.request().method() === 'GET' ? null : route.request().postDataJSON();
      if (path.endsWith('/sessions'))
        return route.fulfill({
          json: {
            capability: 'abc.def',
            sessionId: '11111111-1111-4111-8111-111111111111',
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          },
        });
      if (path.endsWith('/config') && mode === 'delayed-observation' && attempts.length > 0 && !delayUsed) {
        delayUsed = true;
        enterDelay();
        await delayGate;
      }
      if (path.endsWith('/cart-state'))
        return route.fulfill({
          json: {
            groups: [sibling],
            labels: { '333': 'Retained sibling' },
            quoteId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            repairRequired: false,
          },
        });
      if (path.endsWith('/config'))
        return mode === 'unavailable-observation' && attempts.length > 0
          ? route.fulfill({ status: 503, json: {} })
          : route.fulfill({
              json:
                new URL(route.request().url()).searchParams.get('productId') === '333'
                  ? {
                      ...source,
                      productId: '333',
                      revisionId: sibling.configRevisionId,
                      contentHash: sibling.revisionContentHash,
                      variants: source.variants.map((v) => ({ ...v, id: '303' })),
                    }
                  : mode.includes('sold-out') && attempts.length > 0
                    ? {
                        ...source,
                        ...(mode === 'declined-sold-out-republished' ? { revisionId: 'x-republished' } : {}),
                        variants: source.variants.map((v) => ({ ...v, available: v.id !== '101' })),
                      }
                    : source,
            });
      if (/\/designs\/[^/]+$/.test(path))
        return route.fulfill({ json: { id: path.split('/').at(-1), version: 1, value: body.group } });
      if (path.endsWith('/quote-proposals')) {
        const id = `11111111-1111-4111-8111-${String(proposals.length + 1).padStart(12, '0')}`;
        proposals.push(id);
        desired = body.groups;
        if (mode === 'declined-with-sibling')
          assert.deepEqual(
            body.groups.find((group: DesiredGroup) => group.productId === '333'),
            sibling,
          );
        return route.fulfill({
          json: {
            proposalId: id,
            hash: 'b'.repeat(64),
            expiresAt: new Date(Date.now() + 60000).toISOString(),
            currency: 'USD',
            exponent: 2,
            customizedQuantity: 1,
            totalMinor: proposals.length === 1 ? '1500' : '1700',
            groups: [
              {
                productId: '111',
                quantity: 1,
                setupMinor: '0',
                customizationUnitMinor: '500',
                baseTotalMinor: proposals.length === 1 ? '1000' : '1200',
                totalMinor: proposals.length === 1 ? '1500' : '1700',
              },
            ],
            changedGroups: [],
          },
        });
      }
      if (path.endsWith('/accept')) {
        attempts.push({ id: path.split('/').at(-2)!, key: body.idempotencyKey });
        if (mode === 'delayed-decline' && !delayUsed) {
          delayUsed = true;
          enterDelay();
          await delayGate;
        }
        if (mode === 'declined-one-size-sold-out' && attempts.length > 1)
          return route.fulfill({
            json: {
              quoteId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              setId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              validThroughDay: 22000,
              applicationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
              buckets: desired.flatMap((group) =>
                group.variants.map((v) => ({ ...v, properties: { _insignia_line_v3: v3Carrier(v.variantId) } })),
              ),
              desired,
            },
          });
        return mode === 'network'
          ? route.abort()
          : route.fulfill({
              status: 409,
              json: { code: 'REVIEW_REQUIRED', ...(mode !== 'ordinary409' ? { acceptanceOutcome: 'declined' } : {}) },
            });
      }
      return route.fulfill({ status: 500, json: {} });
    });
    await page.goto(`http://127.0.0.1:${serverPort(server)}/`);
    const frame = page.frameLocator('iframe');
    await frame.locator('.app').waitFor();
    await frame.getByRole('button', { name: 'Add artwork', exact: true }).click();
    await frame.locator('.artwork-choice').click();
    await frame.locator('.later-button').click();
    await frame.getByRole('button', { name: 'Choose quantities', exact: true }).click();
    await frame.locator('input[inputmode=numeric]:enabled').first().fill('1');
    if (mode === 'declined-one-size-sold-out') await frame.locator('input[inputmode=numeric]:enabled').nth(1).fill('2');
    await frame.getByRole('button', { name: 'Review', exact: true }).last().click();
    await frame.getByRole('button', { name: 'Add to cart', exact: true }).click();

    if (mode === 'delayed-decline' || mode === 'delayed-observation') {
      await delayed;
      await frame.getByRole('button', { name: 'Close customizer', exact: true }).click();
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      releaseDelay();
      await page.evaluate(() => window.reopenAcceptanceRecovery());
      await frame.locator('.app').waitFor();
      assert.equal(
        await frame.getByRole('region', { name: 'Your customization needs review', exact: true }).count(),
        0,
      );
      await frame.getByRole('button', { name: 'Add to cart', exact: true }).click();
      await frame.getByRole('region', { name: 'Your customization needs review', exact: true }).waitFor();
      assert.equal(proposals.length, 1, 'Aborted late outcomes cannot retire another current attempt');
      assert.deepEqual(attempts[0], attempts[1], 'Reopened unresolved attempt retains its original identity');
      assert.equal(writes, 0);
      assert.equal(new URL(page.url()).pathname, '/');
      return;
    }
    if (mode === 'ordinary409') {
      // A plain 409 REVIEW_REQUIRED at acceptance is a definite no-commit (#337): the Designer re-reviews the
      // current terms instead of resending the same acceptance, and the next Add accepts the fresh proposal.
      const until = async (condition: () => boolean) => {
        for (let wait = 0; !condition(); wait++) {
          if (wait > 400) throw new Error('Timed out waiting for the buyer API');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      };
      await until(() => proposals.length === 2);
      await frame.locator('.footer-price strong', { hasText: '$17.00' }).waitFor();
      assert.equal(await frame.locator('.cart-submit-error').count(), 0, 'the refreshed quote is shown, not a failure');
      await frame.getByRole('button', { name: 'Add to cart', exact: true }).click();
      await until(() => attempts.length === 2 && proposals.length === 3);
      assert.equal(attempts[0]?.id, proposals[0]);
      assert.equal(attempts[1]?.id, proposals[1], 'the second Add accepts the re-reviewed proposal');
      assert.notDeepEqual(attempts[0], attempts[1], 'the rejected acceptance is never resent');
      assert.equal(writes, 0);
      return;
    }
    if (mode === 'network') {
      await frame.locator('.cart-submit-error').waitFor();
      await frame.getByRole('button', { name: 'Previous step', exact: true }).click();
      await frame.getByRole('button', { name: 'Review', exact: true }).last().click();
      await frame.getByRole('button', { name: 'Add to cart', exact: true }).click();
      await frame.locator('.cart-submit-error').waitFor();
      assert.equal(proposals.length, 1);
      assert.equal(attempts.length, 2);
      assert.deepEqual(attempts[0], attempts[1]);
      assert.equal(writes, 0);
      return;
    }
    if (mode === 'declined-sold-out' || mode === 'declined-one-size-sold-out') {
      // The chosen size sold out while Review was open: the first refusal names it, without a Retry that cannot help.
      await frame
        .getByRole('alert')
        .getByText('Remove unavailable selections to continue.', { exact: true })
        .waitFor({ timeout: 5000 });
      assert.equal(
        await frame.getByRole('region', { name: 'Your customization needs review', exact: true }).count(),
        0,
      );
      for (const name of ['Retry', 'Add to cart', 'Start a new customization'])
        assert.equal(await frame.getByRole('button', { name, exact: true }).count(), 0, name);
      await frame.locator('.panel-footer .primary-button').getByText('Edit quantities', { exact: true }).click();
      await frame.locator('.quantity-recovery-row button').waitFor();
      assert.equal(proposals.length, 1, 'the sold-out selection is not proposed again');
      assert.equal(attempts.length, 1, 'the declined acceptance is not resent');
      assert.equal(writes, 0);
      if (mode === 'declined-sold-out') return;
      await frame.locator('.quantity-recovery-row button').click();
      await frame.getByRole('button', { name: 'Review', exact: true }).last().click();
      await frame.getByRole('button', { name: 'Add to cart', exact: true }).click();
      await page.waitForURL('**/cart');
      assert.equal(attempts.length, 2, 'the declined acceptance is never resent');
      assert.equal(attempts[1]?.id, proposals.at(-1));
      assert.notEqual(attempts[1]?.id, attempts[0]?.id);
      assert.notEqual(attempts[1]?.key, attempts[0]?.key);
      assert.equal(writes, 1);
      assert.deepEqual(
        items.map((item) => [String(item.variant_id), item.quantity]),
        [['102', 2]],
        'only the remaining size is added',
      );
      return;
    }
    await frame.getByRole('region', { name: 'Your customization needs review', exact: true }).waitFor();
    assert.equal(attempts.length, 1);
    assert.equal(writes, 0);
    if (mode === 'declined-sold-out-republished') {
      // A new publication still needs an explicit review, whatever sold out.
      await frame.getByRole('button', { name: 'Start a new customization', exact: true }).waitFor();
      assert.equal(proposals.length, 1);
      return;
    }
    if (mode === 'declined-with-sibling') {
      const observed = await page.evaluate(async () => (await fetch('/cart.js')).json());
      assert.deepEqual(observed.items, items, 'Terminal decline preserves sibling and ordinary cart lines exactly');
      assert.equal(proposals.length, 1);
      assert.equal(writes, 0);
      return;
    }
    if (mode === 'unavailable-observation') {
      assert.equal(await frame.getByRole('button', { name: 'Start a new customization', exact: true }).count(), 0);
      assert.equal(await frame.getByRole('button', { name: /Review removing/ }).count(), 0);
      assert.equal(proposals.length, 1);
      assert.equal(writes, 0);
      return;
    }
    await frame.getByRole('button', { name: 'Retry', exact: true }).click();

    await frame.getByRole('button', { name: 'Add to cart', exact: true }).waitFor();
    await frame.locator('.footer-price strong').filter({ hasText: '$17.00' }).waitFor();
    await frame.getByText('Artwork to follow', { exact: true }).waitFor();
    assert.equal(proposals.length, 2);
    assert.equal(attempts.length, 1);
    assert.equal(new URL(page.url()).pathname, '/');
    await frame.getByRole('button', { name: 'Add to cart', exact: true }).click();
    await frame.getByRole('region', { name: 'Your customization needs review', exact: true }).waitFor();
    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[0]?.key, attempts[1]?.key);
    assert.notEqual(attempts[0]?.id, attempts[1]?.id);
    assert.equal(writes, 0);
  });
