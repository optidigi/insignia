import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { designerProduct, designerScripts, openShop, placedLogo } from './designer-support.mts';

/** The raw English server message; the Designer must never show it (#337). */
const SERVER_MESSAGE = 'Raw server message that must stay hidden';

/**
 * #337: buyer-actionable server codes (spec §8.3) cross the real iframe bridge as one validated code and
 * get their own localized copy. Retry stays only where repeating can succeed; otherwise the primary action
 * is the one that helps (replace the artwork, edit the design, close), and it never re-sends the request.
 */
test('every buyer error code crosses the frame bridge with its own copy and only a helpful action', async (t) => {
  // `path=prepare`: the review (price) request fails. `path=commit`: the review succeeds and Add to cart fails.
  // `path=upload`: the artwork upload fails.
  const html = (query: URLSearchParams) => {
    const failure = JSON.stringify({
      status: Number(query.get('status') ?? 0) || undefined,
      code: query.get('code') ?? undefined,
      retryAfter: Number(query.get('retryAfter') ?? 0),
      reason: query.get('reason') ?? undefined,
    });
    const prepare = query.get('path') === 'prepare';
    return `<!doctype html><html><body><p>Shopify product page</p><script type="module">
 import {createDesignerFrame} from '/host.js';
 window.preparations=0;window.commits=0;window.closes=0;
 const fail=()=>Object.assign(new Error(${JSON.stringify(SERVER_MESSAGE)}),${failure});
 createDesignerFrame({config:${JSON.stringify(designerProduct)},locale:${JSON.stringify(query.get('locale') ?? 'en')},...${JSON.stringify(placedLogo)},ports:{artwork:{upload:${query.get('path') === 'upload' ? "async(file,request)=>{request.onProgress?.('uploading');throw fail()}" : '()=>new Promise(()=>{})'}},review:{prepare:async()=>{window.preparations++;${prepare ? 'throw fail()' : 'return {expiresAt:new Date(Date.now()+600000).toISOString()}'}}},cart:{commit:async()=>{window.commits++;throw fail()}}},onClose(){window.closes++}});
 </script></body></html>`;
  };
  const { browser, origin } = await openShop(t, chromium, (url) => html(url.searchParams), await designerScripts());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const frame = page.frameLocator('dialog > iframe');
  const primary = frame.locator('.panel-footer .primary-button');
  const counters = () =>
    page.evaluate(() => ({
      preparations: Reflect.get(window, 'preparations') as number,
      commits: Reflect.get(window, 'commits') as number,
    }));
  const fail = async (path: 'prepare' | 'commit', failure: Record<string, string | number>, locale = 'en') => {
    const query = new URLSearchParams({
      path,
      locale,
      ...Object.fromEntries(Object.entries(failure).map(([k, v]) => [k, String(v)])),
    });
    await page.goto(`${origin}/products/shirt?${query}`);
    await frame.locator('.app').waitFor({ timeout: 10000 });
    await frame.locator('.steps button').nth(1).click();
    await frame.locator('#quantity-white-small').fill('2');
    await frame.locator('.steps button').nth(2).click();
    if (path === 'commit') await primary.click();
    const alert = frame.locator('.cart-submit-error');
    await alert.waitFor();
    const message = await alert.innerText();
    assert.doesNotMatch(message, /Raw server message/, 'the English server message never reaches the buyer');
    return { message, action: await primary.innerText() };
  };
  /** The primary action repeats the request: exactly one more call reaches the port. */
  const assertRetries = async (path: 'prepare' | 'commit') => {
    const before = await counters();
    await primary.click();
    const key = path === 'prepare' ? 'preparations' : 'commits';
    await page.waitForFunction(([name, count]) => Reflect.get(window, name) === count, [key, before[key] + 1] as const);
  };
  /** The primary action helps instead of re-sending; nothing more reaches the port. */
  const assertNoResend = async (after: () => Promise<void>) => {
    const before = await counters();
    await primary.click();
    await after();
    assert.deepEqual(await counters(), before, 'a non-retryable failure is never re-sent');
  };
  const backToDesign = () => frame.locator('.app[data-step="0"]').waitFor();
  // The only uploaded artwork is the expired one: Replace artwork opens its placement's artwork dialog.
  const replaceChestArtwork = async () => {
    await frame.locator('.app[data-step="0"]').waitFor();
    await frame.getByText('Artwork for Chest', { exact: true }).waitFor();
  };
  const closeRequested = () =>
    frame.locator('.close-dialog-actions').getByRole('button', { name: 'Close', exact: true }).waitFor();

  // Transient: Retry (review) or Add to cart (commit) repeats the request.
  assert.deepEqual(await fail('prepare', { status: 409, code: 'BUSY', retryAfter: 2 }), {
    message: 'The store is busy right now. Your design is still here. Try again in a few seconds.',
    action: 'Retry',
  });
  // Retry waits for Retry-After before it can repeat the request.
  assert.equal(await primary.isDisabled(), true, 'Retry is held until the stated wait passes');
  await assertRetries('prepare');
  assert.deepEqual(await fail('prepare', { status: 503, code: 'UNAVAILABLE' }), {
    message: 'Customization is temporarily unavailable. Your design is still here. Try again later.',
    action: 'Retry',
  });
  await assertRetries('prepare');
  assert.deepEqual(await fail('prepare', { status: 429, code: 'RATE_LIMITED', retryAfter: 90 }), {
    message: 'Too many requests from your network. Try again in 2 minutes.',
    action: 'Retry',
  });
  assert.equal(await primary.isDisabled(), true, 'Retry is held for the 90-second wait');
  const held = await counters();
  await primary.click({ force: true });
  assert.deepEqual(await counters(), held, 'a held Retry sends nothing');
  // The buyer config throttle sends no Retry-After.
  assert.deepEqual(await fail('prepare', { status: 429, code: 'RATE_LIMITED' }), {
    message: 'Too many requests right now. Wait a moment, then try again.',
    action: 'Retry',
  });
  assert.deepEqual(await fail('prepare', { status: 409, code: 'REVIEW_REQUIRED' }), {
    message:
      'This product changed since you opened it, for example its price or stock. Check your choices and try again.',
    action: 'Retry',
  });
  await assertRetries('prepare');
  // At Add to cart a 409 REVIEW_REQUIRED is a definite no-commit: Retry reviews again, never resends the add.
  assert.deepEqual(await fail('commit', { status: 409, code: 'REVIEW_REQUIRED' }), {
    message:
      'This product changed since you opened it, for example its price or stock. Check your choices and try again.',
    action: 'Retry',
  });
  {
    const before = await counters();
    await primary.click();
    await page.waitForFunction((count) => Reflect.get(window, 'preparations') === count, before.preparations + 1);
    assert.equal((await counters()).commits, before.commits, 'the rejected Add to cart is not resent');
  }
  assert.deepEqual(await fail('commit', { status: 409, code: 'BUSY', retryAfter: 2 }), {
    message: 'The store is busy right now. Your design is still here. Try again in a few seconds.',
    action: 'Add to cart',
  });
  assert.equal(await primary.isDisabled(), true, 'Add to cart is held until the stated wait passes');
  await assertRetries('commit');
  // Another tab or the repair view holds this browser's cart lock.
  assert.deepEqual(await fail('commit', { code: 'CART_BUSY' }), {
    message: 'Your cart is being updated in another tab or window. Wait until it finishes, then try again.',
    action: 'Add to cart',
  });
  await assertRetries('commit');

  // Fixable in the design: the primary action goes back to the Design step.
  for (const path of ['prepare', 'commit'] as const) {
    assert.deepEqual(
      await fail(path, { status: 409, code: 'ARTWORK_EXPIRED' }),
      {
        message: 'Your artwork has expired. Replace it to continue.',
        action: 'Replace artwork',
      },
      path,
    );
    await assertNoResend(replaceChestArtwork);
  }
  assert.deepEqual(await fail('prepare', { status: 422, code: 'POSITION_INVALID' }), {
    message: 'Your artwork position is no longer allowed. Edit your design to continue.',
    action: 'Edit design',
  });
  await assertNoResend(backToDesign);

  // Nothing the buyer does here helps: Close (the usual close flow, which keeps the design).
  const closing: [Record<string, string | number>, string][] = [
    [
      { status: 410, code: 'PRODUCT_UNAVAILABLE' },
      "This product can no longer be customized. We didn't change your cart.",
    ],
    [
      { status: 422, code: 'UNSUPPORTED_MARKET' },
      "Customization isn't available for your country or currency. We didn't change your cart. Try another country or currency if this store offers one.",
    ],
    [
      { status: 400, code: 'COUNTRY_REQUIRED' },
      'Choose your country or region in the store, then open customization again.',
    ],
    [
      { status: 403, code: 'ENTITLEMENT_DENIED' },
      "This store can't accept customizations right now. We didn't change your cart.",
    ],
    // #362 follow-up: the session limit at review, before any upload ("Provide artwork later").
    [
      { status: 429, code: 'SESSION_RATE_LIMITED', retryAfter: 1500 },
      'Too many new customization sessions from your network. Try again in 25 minutes.',
    ],
  ];
  for (const [failure, message] of closing) {
    assert.deepEqual(await fail('prepare', failure), { message, action: 'Close' }, String(failure.code));
    await assertNoResend(closeRequested);
  }
  // #362 follow-up: the session limit at Add to cart names the limit and its wait, not the generic failure.
  assert.deepEqual(await fail('commit', { status: 429, code: 'SESSION_RATE_LIMITED', retryAfter: 30 }), {
    message: 'Too many new customization sessions from your network. Try again in 1 minute.',
    action: 'Close',
  });
  await assertNoResend(closeRequested);

  // #371: an exhausted lifetime quota of the buyer session. No retry helps until the session expires, so the
  // copy names the session limit and Close is the only action, at review and at Add to cart.
  for (const path of ['prepare', 'commit'] as const) {
    assert.deepEqual(
      await fail(path, { status: 429, code: 'RATE_LIMITED', reason: 'SESSION_QUOTA' }),
      {
        message: "You've reached the limit for this customization session. Come back later to continue.",
        action: 'Close',
      },
      path,
    );
    assert.deepEqual(
      await frame
        .locator('.panel-footer button')
        .allInnerTexts()
        .then((texts) => texts.filter((text) => /Retry/.test(text))),
      [],
      'no Retry is offered',
    );
    await assertNoResend(closeRequested);
  }
  assert.deepEqual(await fail('commit', { status: 429, code: 'RATE_LIMITED', reason: 'SESSION_QUOTA' }, 'de'), {
    message:
      'Sie haben das Limit für diese Personalisierungssitzung erreicht. Kommen Sie später wieder, um fortzufahren.',
    action: 'Schließen',
  });

  // Only whitelisted codes cross the frame, and a wait is bounded to the one-hour window.
  assert.deepEqual(await fail('commit', { status: 409, code: 'SOMETHING_ELSE' }), {
    message: 'Your cart could not be updated. Your design is still here. Try again.',
    action: 'Add to cart',
  });
  assert.deepEqual(await fail('prepare', { status: 429, code: 'SESSION_RATE_LIMITED', retryAfter: 1e9 }), {
    message: 'Too many new customization sessions from your network. Try again in 60 minutes.',
    action: 'Close',
  });

  // The owner's upload quota names its wait; neither a retry nor another file helps until then.
  const failUpload = async (failure: Record<string, string | number>) => {
    const query = new URLSearchParams({
      path: 'upload',
      locale: 'en',
      ...Object.fromEntries(Object.entries(failure).map(([k, v]) => [k, String(v)])),
    });
    await page.goto(`${origin}/products/shirt?${query}`);
    await frame.locator('.app').waitFor({ timeout: 10000 });
    await frame.locator('#artwork-chest').click();
    await frame
      .locator('input[type=file]')
      .setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: Buffer.from('fixture') });
    const alert = frame.locator('#artwork-upload-error');
    await alert.waitFor();
    return {
      message: await alert.innerText(),
      actions: await frame.locator('.upload-failure-actions button').allInnerTexts(),
    };
  };
  assert.deepEqual(await failUpload({ status: 429, code: 'RATE_LIMITED', retryAfter: 150 }), {
    message: "You've reached the upload limit. Try again in 3 minutes.",
    actions: ['Close'],
  });
  // The quota counts a day: a wait of hours isn't an hour.
  assert.deepEqual(await failUpload({ status: 429, code: 'RATE_LIMITED', retryAfter: 80000 }), {
    message: "You've reached the upload limit. Try again later.",
    actions: ['Close'],
  });
  assert.deepEqual(await failUpload({ status: 429, code: 'RATE_LIMITED' }), {
    message: "You've reached the upload limit. Try again later.",
    actions: ['Close'],
  });

  // German uses the formal "Sie".
  assert.deepEqual(await fail('prepare', { status: 410, code: 'PRODUCT_UNAVAILABLE' }, 'de'), {
    message: 'Dieses Produkt kann nicht mehr personalisiert werden. Wir haben Ihren Warenkorb nicht geändert.',
    action: 'Schließen',
  });
  assert.deepEqual(await fail('commit', { code: 'CART_BUSY' }, 'de'), {
    message:
      'Ihr Warenkorb wird gerade in einem anderen Tab oder Fenster aktualisiert. Warten Sie, bis der Vorgang abgeschlossen ist, und versuchen Sie es dann erneut.',
    action: 'In den Warenkorb legen',
  });
});
