import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import type { BuyerConfig, DesiredGroup } from '../src/buyer.ts';
import { shirtConfig } from './buyer-configs.mts';
import { bundleDesignerModule, designerScripts, openShop } from './designer-support.mts';
import { type AjaxItem, ajaxBody, required, v3Carrier } from './support.mts';

declare global {
  interface Window {
    reopenAcceptanceRecovery(): void;
  }
}
const front = required(shirtConfig.placements[0]);
const [frontView] = shirtConfig.geometry.views;
/** What is left of the shirt when only its back can be printed. */
const onlyBack: Partial<BuyerConfig> = {
  placements: [{ ...front, id: 'back', label: 'Back' }],
  decorationPrices: [{ placementId: 'back', methodId: 'print', stepId: 'small', minor: '500' }],
  geometry: {
    ...shirtConfig.geometry,
    views: [
      {
        ...required(frontView),
        id: 'back',
        placements: [{ id: 'back', rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 } }],
      },
    ],
  },
};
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
  'declined-republished',
  'republished-before-review',
  'republished-choice-gone',
  'republished-side-gone',
  'republished-price-changed',
  'republished-connection-fails-once',
  'republished-taken-off',
  'republished-cart-line',
  'republished-cart-line-choice-gone',
] as const)
  test(`acceptance recovery through controller/live ports/frame: ${mode}`, async (t) => {
    const source: BuyerConfig = {
      ...shirtConfig,
      title: 'Private product X',
      variants: [
        ...shirtConfig.variants,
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
    };
    /** The same product, published again while its Designer is open. */
    const republishedSource: BuyerConfig = {
      ...source,
      revisionId: 'x-republished',
      ...(mode.endsWith('choice-gone')
        ? {
            methods: [{ id: 'embroidery', label: 'Embroidery' }],
            placements: [{ ...front, allowedMethodIds: ['embroidery'] }],
            decorationPrices: [{ placementId: 'front', methodId: 'embroidery', stepId: 'small', minor: '700' }],
          }
        : {}),
      ...(mode === 'republished-side-gone' ? onlyBack : {}),
      ...(mode === 'republished-price-changed'
        ? { decorationPrices: [{ placementId: 'front', methodId: 'print', stepId: 'small', minor: '700' }] }
        : {}),
    };
    const controller = await bundleDesignerModule('controller.ts');
    const html = `<!doctype html><script type="module">import{mountLiveDesigner}from'/controller.js';window.controller=await mountLiveDesigner({source:${JSON.stringify(source)},proxyBase:'/apps/insignia',cartRoot:'/',country:'US',marketId:'42',locale:'en',storeName:'Store',repair:${mode.startsWith('republished-cart-line')},storage:sessionStorage,onClose(){},onError(){},isCurrent:()=>true});window.reopenAcceptanceRecovery=()=>window.controller.open();</script>`;
    const { browser, origin } = await openShop(t, chromium, html, {
      ...(mode === 'republished-price-changed' ? await designerScripts() : {}),
      '/controller.js': controller,
    });
    const page = await browser.newPage({ viewport: { width: 390, height: 780 } });
    const proposals: string[] = [];
    let desired: DesiredGroup[] = [];
    const attempts: { id: string; key: string }[] = [];
    // Republished under the open Designer, before Review or while it was open.
    let republishedNow = false;
    const republished = () => republishedNow || (mode === 'declined-republished' && attempts.length > 0);
    let saved: { version: number; value: DesiredGroup } | undefined;
    let failConfig = mode === 'republished-connection-fails-once';
    const ownLine: DesiredGroup = {
      productId: '111',
      configRevisionId: source.revisionId ?? '',
      revisionContentHash: source.contentHash ?? '',
      design: {
        placements: [
          {
            placementId: 'front',
            methodId: 'print',
            stepId: 'small',
            artwork: { kind: 'deferred', intentId: 'own-intent' },
          },
        ],
        options: [],
      },
      variants: [{ variantId: '101', quantity: 1 }],
    };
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
        : mode.startsWith('republished-cart-line')
          ? [
              {
                key: 'own-line',
                variant_id: 101,
                product_id: 111,
                quantity: 1,
                properties: { _insignia_line_v3: v3Carrier('101', 1) },
              },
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
            groups: [mode.startsWith('republished-cart-line') ? ownLine : sibling],
            labels: { '333': 'Retained sibling' },
            quoteId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            repairRequired: false,
          },
        });
      if (path.endsWith('/config') && republishedNow && failConfig) {
        failConfig = false;
        return route.abort();
      }
      if (path.endsWith('/config') && republishedNow && mode === 'republished-taken-off')
        return route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } });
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
                    : republished()
                      ? republishedSource
                      : source,
            });
      if (path.endsWith('/restore') && !saved) return route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } });
      if (path.endsWith('/restore'))
        return route.fulfill({
          json: {
            id: path.split('/').at(-2),
            ...saved,
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
            compatibility: 'current',
            retained: null,
          },
        });
      // Like the server: a draft or quote of an older publication is refused.
      const refused = (group: DesiredGroup) => republished() && group.configRevisionId !== 'x-republished';
      if (/\/designs\/[^/]+$/.test(path)) {
        if (refused(body.group)) return route.fulfill({ status: 409, json: { code: 'REVIEW_REQUIRED' } });
        if (body.expectedVersion !== (saved?.version ?? 0))
          return route.fulfill({ status: 409, json: { code: 'CONFLICT' } });
        saved = { version: body.expectedVersion + 1, value: body.group };
        return route.fulfill({ json: { id: path.split('/').at(-1), ...saved } });
      }
      if (path.endsWith('/quote-proposals') && body.groups.some(refused))
        return route.fulfill({ status: 409, json: { code: 'REVIEW_REQUIRED' } });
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
    await page.goto(origin);
    const frame = page.frameLocator('iframe');
    await frame.locator('.app').waitFor();
    const oldScreen = frame.getByRole('region', { name: 'Your customization needs review', exact: true });
    const changed = frame.locator('.toast', {
      hasText: 'This product changed. Check your customization and the price.',
    });
    const quantity = frame.locator('input[inputmode=numeric]:enabled').first();
    const review = frame.getByRole('button', { name: 'Review', exact: true }).last();
    const price = frame.locator('.footer-price strong');
    const until = async (condition: () => boolean) => {
      for (let wait = 0; !condition(); wait++) {
        if (wait > 400) throw new Error('Timed out waiting for the buyer API');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    if (mode.startsWith('republished-cart-line')) {
      // The cart line's edits are kept too, and it still replaces its own line, on the current publication.
      await frame.getByRole('button', { name: 'Choose quantities', exact: true }).click();
      // Its quantity also changes in the theme's cart: the one typed here is the buyer's choice.
      ownLine.variants = [{ variantId: '101', quantity: 2 }];
      republishedNow = true;
      await quantity.fill('3');
      if (mode === 'republished-cart-line') await review.click();
      else {
        // The price is prepared while still on Quantities, so the Designer already follows the product there.
        await changed.waitFor();
        await frame.locator('.app[data-step="0"]').waitFor();
        assert.equal(await frame.locator('article.print-card').count(), 0, 'the place is empty');
        await frame.getByRole('button', { name: 'Add artwork', exact: true }).click();
        await frame.locator('.later-button').click();
        await frame.getByRole('button', { name: 'Choose quantities', exact: true }).click();
        assert.equal(await quantity.inputValue(), '3');
        await review.click();
      }
      await frame.getByRole('button', { name: 'Update cart', exact: true }).and(frame.locator(':enabled')).waitFor();
      await price.filter({ hasText: '$1' }).waitFor();
      if (mode === 'republished-cart-line') assert.equal(await changed.count(), 0, 'nothing the shopper sees changed');
      assert.equal(await oldScreen.count(), 0);
      assert.deepEqual(
        desired.map((group) => [
          group.configRevisionId,
          group.design.placements.map(({ methodId }) => methodId),
          group.variants,
        ]),
        [
          [
            'x-republished',
            [mode === 'republished-cart-line' ? 'print' : 'embroidery'],
            [{ variantId: '101', quantity: 3 }],
          ],
        ],
        'the edited line replaces its own line, on the current publication',
      );
      assert.equal(writes, 0);
      return;
    }
    await frame.getByRole('button', { name: 'Add artwork', exact: true }).click();
    await frame.locator('.later-button').click();
    if (mode.startsWith('republished-')) {
      // The artwork is autosaved, then the product is republished: the quantity is only in the open Designer.
      for (let wait = 0; !saved; wait++) {
        assert.ok(wait < 400, 'the artwork is autosaved');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      republishedNow = true;
    }
    await frame.getByRole('button', { name: 'Choose quantities', exact: true }).click();
    await frame.locator('input[inputmode=numeric]:enabled').first().fill('1');
    if (mode === 'declined-one-size-sold-out') await frame.locator('input[inputmode=numeric]:enabled').nth(1).fill('2');
    // With a choice gone, preparing the price on Quantities already opens the step with the empty place.
    if (!mode.endsWith('-gone')) await review.click();
    if (!mode.startsWith('republished-')) await frame.getByRole('button', { name: 'Add to cart', exact: true }).click();

    if (mode === 'declined-republished' || mode.startsWith('republished-')) {
      const add = frame.getByRole('button', { name: 'Add to cart', exact: true }).and(frame.locator(':enabled'));
      if (mode === 'republished-taken-off') {
        await page.getByText('You can’t customize this right now', { exact: true }).waitFor();
        assert.equal(await page.locator('iframe:not([hidden])').count(), 0);
        assert.equal(writes, 0);
        return;
      }
      if (mode === 'republished-choice-gone' || mode === 'republished-side-gone') {
        await changed.waitFor();
        await frame.locator('.app[data-step="0"]').waitFor();
        assert.equal(await frame.locator('article.print-card').count(), 0, 'the place is empty, never another choice');
        assert.equal(await frame.getByRole('button', { name: 'Add artwork', exact: true }).count(), 1);
        assert.equal(await add.count(), 0);
        await frame.getByRole('button', { name: 'Add artwork', exact: true }).click();
        await frame.locator('.later-button').click();
        await frame.getByRole('button', { name: 'Choose quantities', exact: true }).click();
        assert.equal(await quantity.inputValue(), '1', 'what still fits is kept');
        await review.click();
      }
      if (mode === 'republished-connection-fails-once') {
        // Nothing is changed or lost: an error in place, and another try.
        await frame.locator('.cart-submit-error').waitFor();
        await frame.getByText('Artwork to follow', { exact: true }).waitFor();
        assert.equal(await changed.count(), 0);
        await frame.getByRole('button', { name: 'Try again', exact: true }).click();
      }
      await add.waitFor();
      if (mode === 'declined-republished') await price.filter({ hasText: '$17.00' }).waitFor();
      else await price.filter({ hasText: '$1' }).waitFor();
      await frame.getByText('Artwork to follow', { exact: true }).waitFor();
      assert.equal(await oldScreen.count(), 0);
      assert.equal(
        await changed.count(),
        mode === 'republished-price-changed' ? 1 : 0,
        'the line shows for something the shopper can see, until they changed it themselves',
      );
      if (mode === 'republished-price-changed') {
        const line = required(await changed.boundingBox());
        const total = required(await frame.locator('.footer-price').boundingBox());
        assert.ok(line.y + line.height <= total.y, 'on a phone the line never covers the price it asks to check');
      }
      assert.deepEqual(
        desired.map((group) => [
          group.configRevisionId,
          group.design.placements.map(({ placementId, methodId }) => [placementId, methodId]),
          group.variants,
        ]),
        [
          [
            'x-republished',
            [
              [
                mode === 'republished-side-gone' ? 'back' : 'front',
                mode === 'republished-choice-gone' ? 'embroidery' : 'print',
              ],
            ],
            [{ variantId: '101', quantity: 1 }],
          ],
        ],
      );
      assert.equal(attempts.length, mode === 'declined-republished' ? 1 : 0, 'never added without another press');
      assert.equal(writes, 0);
      return;
    }
    if (mode === 'delayed-decline' || mode === 'delayed-observation') {
      await delayed;
      await frame.getByRole('button', { name: 'Close customizer', exact: true }).click();
      // The decline is known, so nothing is being added: closing asks, as for any unfinished design.
      if (mode === 'delayed-observation') await frame.getByRole('button', { name: 'Close', exact: true }).click();
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      releaseDelay();
      await page.evaluate(() => window.reopenAcceptanceRecovery());
      await frame.locator('.app').waitFor();
      const known = attempts.length;
      const add = frame.getByRole('button', { name: 'Add to cart', exact: true }).and(frame.locator(':enabled'));
      if (mode === 'delayed-observation') {
        // The decline was known, the current terms not yet: they are shown before anything is asked again.
        await add.click();
        await price.filter({ hasText: '$17.00' }).waitFor();
        assert.equal(attempts.length, known);
      }
      await add.click();
      await until(() => attempts.length === known + 1);
      if (mode === 'delayed-decline')
        assert.deepEqual(attempts[0], attempts[1], 'Reopened unresolved attempt retains its original identity');
      else assert.notDeepEqual(attempts[0], attempts[1], 'a known decline is never resent');
      await add.waitFor();
      assert.equal(await oldScreen.count(), 0);
      assert.equal(writes, 0);
      assert.equal(new URL(page.url()).pathname, '/');
      return;
    }
    if (mode === 'ordinary409') {
      // A plain 409 REVIEW_REQUIRED at acceptance is a definite no-commit (#337): the Designer re-reviews the
      // current terms instead of resending the same acceptance, and the next Add accepts the fresh proposal.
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
    if (mode.includes('sold-out')) {
      // The chosen size sold out while Review was open: the first refusal names it, without a Retry that cannot help.
      await frame
        .getByRole('alert')
        .getByText(
          'Something in your selection is sold out or no longer available. Change your selection to continue.',
          { exact: true },
        )
        .waitFor({ timeout: 5000 });
      assert.equal(await oldScreen.count(), 0);
      for (const name of ['Retry', 'Add to cart', 'Start a new customization'])
        assert.equal(await frame.getByRole('button', { name, exact: true }).count(), 0, name);
      await frame.locator('.panel-footer .primary-button').getByText('Edit quantities', { exact: true }).click();
      await frame.locator('.quantity-recovery-row button').waitFor();
      assert.equal(attempts.length, 1, 'the declined acceptance is not resent');
      assert.equal(writes, 0);
      if (mode !== 'declined-one-size-sold-out') return;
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
    if (mode === 'unavailable-observation') {
      // The current terms can't be read: nothing changes, and another try is offered.
      await frame.locator('.cart-submit-error').waitFor();
      await frame.getByText('Artwork to follow', { exact: true }).waitFor();
      assert.equal(await oldScreen.count(), 0);
      assert.equal(attempts.length, 1);
      assert.equal(writes, 0);
      return;
    }
    // Declined: the current terms are shown at once, and only another press asks for them.
    await price.filter({ hasText: '$17.00' }).waitFor();
    await frame.getByText('Artwork to follow', { exact: true }).waitFor();
    assert.equal(await oldScreen.count(), 0);
    assert.equal(proposals.length, 2);
    assert.equal(attempts.length, 1);
    assert.equal(writes, 0);
    assert.equal(new URL(page.url()).pathname, '/');
    if (mode === 'declined-with-sibling') {
      const observed = await page.evaluate(async () => (await fetch('/cart.js')).json());
      assert.deepEqual(observed.items, items, 'Terminal decline preserves sibling and ordinary cart lines exactly');
      return;
    }
    await frame.getByRole('button', { name: 'Add to cart', exact: true }).click();
    await until(() => attempts.length === 2);
    assert.notEqual(attempts[0]?.key, attempts[1]?.key);
    assert.notEqual(attempts[0]?.id, attempts[1]?.id);
    assert.equal(writes, 0);
  });
