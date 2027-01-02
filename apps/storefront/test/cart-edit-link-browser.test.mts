import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { type TestContext, test } from 'node:test';
import { chromium, type Locator, type Page } from 'playwright';
import type { BuyerConfig } from '../src/buyer.ts';
import { blueShirtConfig } from './buyer-configs.mts';
import {
  createStorefrontTestServer,
  lineCarriers,
  previewPhoto,
  required,
  selectedFrameAssets,
  serverPort,
} from './support.mts';

/** A shirt in five sizes with a front and a back position. */
const [blueM] = blueShirtConfig.variants;
const [front] = blueShirtConfig.placements;
const [view] = blueShirtConfig.geometry.views;
assert.ok(blueM && front && view);
const sizes = ['XS', 'S', 'M', 'L', 'XL'];
const config: BuyerConfig = {
  ...blueShirtConfig,
  placements: [front, { ...front, id: 'back', label: 'Back' }],
  decorationPrices: ['front', 'back'].map((placementId) => ({
    placementId,
    methodId: 'print',
    stepId: 'small',
    minor: '1000',
  })),
  variants: sizes.map((size, index) => ({
    ...blueM,
    id: String(220 + index),
    label: `Blue / ${size}`,
    selectedOptions: [
      { name: 'Color', value: 'Blue' },
      { name: 'Size', value: size },
    ],
  })),
  geometry: {
    ...blueShirtConfig.geometry,
    views: [{ ...view, placements: [...view.placements, { ...required(view.placements[0]), id: 'back' }] }],
  },
};

type Item = {
  title: string;
  variant?: number;
  variantTitle?: string;
  quantity?: number;
  /** The design's position; without one the item is plain. */
  design?: 'front' | 'back';
  /** The number of the signed line, when it isn't the item's own: Shopify can split one line into two. */
  line?: number;
  lost?: boolean;
  /** Signed ten days ago: its price is over, and so is the session of that visit. */
  over?: boolean;
};
const [frontTee, backTee, mug]: [Item, Item, Item] = [
  { title: 'Blue tee', design: 'front' },
  { title: 'Blue tee', design: 'back', quantity: 2 },
  { title: 'Mug', variant: 900 },
];
const EDIT = 'insignia-cart-edit button';
const button = (page: Page) => page.getByRole('button', { name: /^(Edit|Review) customized items$/ });

/** Shopify's own key of a cart line: its variant and a checksum. */
const lineKey = ({ variant = 222, line }: Item, index: number) =>
  `${variant}:${String(line ?? index).padStart(32, 'a')}`;
/** A shop with a cart; the test draws the theme's rows (`draw`), and changes the cart (`change`). */
async function shop(t: TestContext, options: { items: Item[]; path?: string; phone?: boolean; session?: boolean }) {
  const server = await createStorefrontTestServer({
    plugins: [selectedFrameAssets()],
    server: { host: '127.0.0.1', port: 0, strictPort: true, watch: null },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  t.after(async () => {
    await browser?.close();
    await server.close();
  });
  await server.listen();
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    viewport: options.phone ? { width: 390, height: 844 } : { width: 1280, height: 900 },
  });
  page.setDefaultTimeout(15_000);
  let { items } = options;
  let held: Promise<void> | undefined;
  let failing = false;
  /** Items whose product's customization the merchant took off; the server answers per line then. */
  let off: Item[] | undefined;
  let silent: boolean | 'forever' = false;
  let asked = 0;
  const today = Math.floor(Date.now() / 86_400_000);
  const signed = (set: number, validThroughDay: number) =>
    lineCarriers(
      Array.from({ length: 8 }, (_, index) => ({ variantId: String(220 + index), unitMinor: '3000' })),
      { set, country: 'NL', marketId: '42', validThroughDay },
    ).carriers;
  const carriers = signed(1, today + 2);
  const old = signed(2, today - 8);
  const cartLines = () =>
    items.map((item, index) => ({
      key: lineKey(item, index),
      product_id: item.variant === 900 ? 9 : 111,
      variant_id: item.variant ?? 222,
      product_title: item.title,
      title: item.variantTitle ? `${item.title} - ${item.variantTitle}` : item.title,
      quantity: item.quantity ?? 1,
      original_price: item.lost ? 2000 : 3000,
      properties: item.design ? { _insignia_line_v3: (item.over ? old : carriers)[item.line ?? index] } : {},
    }));
  await page.route('**/cart.js', async (route) => {
    const json = { items: cartLines(), attributes: {}, currency: 'EUR' };
    await held;
    await (failing ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json })).catch(() => {});
  });
  let refusing = false;
  await page.route('**/cart/update.js', (route) => {
    if (refusing) return route.fulfill({ status: 503, json: {} });
    const { updates = {} } = route.request().postDataJSON() as { updates?: Record<string, number> };
    items = items.filter((item, index) => updates[lineKey(item, index)] !== 0);
    return route.fulfill({ json: { items: cartLines(), attributes: {}, currency: 'EUR' } });
  });
  await page.route('**/cart/change.js', (route) => route.fulfill({ json: {} }));
  await page.route('https://preview.example/**', (route) => route.fulfill(previewPhoto));
  await page.route('**/apps/insignia/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/config')) return route.fulfill({ json: config });
    if (path.endsWith('/sessions'))
      return route.fulfill({
        json: {
          capability: 'abc.def',
          sessionId: '11111111-1111-4111-8111-111111111111',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      });
    if (path.endsWith('/cart-state')) {
      asked++;
      if (silent === 'forever') return;
      if (silent) return route.fulfill({ status: 503, json: { code: 'BUSY', message: 'Later', requestId: 'r' } });
      if (off) {
        const { lines } = route.request().postDataJSON() as { lines: { key: string }[] };
        const gone = items.flatMap((item, at) => (off?.includes(item) ? [lineKey(item, at)] : []));
        const answers = lines.map(({ key }) => ({ key, state: gone.includes(key) ? 'gone' : 'keep' }));
        return route.fulfill({ json: { items: answers, groups: [], renewable: false } });
      }
      // As the server: each line by its signed property, the lines of one design together.
      const { lines } = route.request().postDataJSON() as {
        lines: { key: string; variantId: string; quantity: number; properties: Record<string, string> }[];
      };
      const groups = new Map<string, { variantId: string; quantity: number }[]>();
      const answers = [];
      for (const { key, variantId, quantity, properties } of lines) {
        const index = carriers.indexOf(properties._insignia_line_v3 ?? '');
        const design = items.find((item, at) => (item.line ?? at) === index)?.design ?? '';
        groups.set(design, [...(groups.get(design) ?? []), { variantId, quantity }]);
        answers.push({ key, state: 'keep', group: [...groups.keys()].indexOf(design) });
      }
      return route.fulfill({
        json: {
          groups: [...groups].map(([placementId, variants]) => ({
            productId: '111',
            configRevisionId: config.revisionId,
            revisionContentHash: config.contentHash,
            design: {
              placements: [
                {
                  placementId,
                  methodId: 'print',
                  stepId: 'small',
                  artwork: { kind: 'deferred', intentId: placementId },
                },
              ],
              options: [],
            },
            variants,
          })),
          items: answers,
          renewable: false,
        },
      });
    }
    return route.fulfill({ status: 404, json: { code: 'NOT_FOUND', message: 'Not found', requestId: 'r' } });
  });
  await page.goto(`http://127.0.0.1:${serverPort(server.httpServer)}`);
  await page.evaluate(
    ({ path, session }) => {
      history.replaceState(null, '', path);
      document.body.innerHTML = '';
      if (session) localStorage.setItem('insignia-buyer-session:/apps/insignia', session);
    },
    {
      path: options.path ?? '/cart',
      session: options.session
        ? JSON.stringify({
            capability: 'abc.def',
            sessionId: '11111111-1111-4111-8111-111111111111',
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          })
        : undefined,
    },
  );
  return {
    page,
    carriers,
    /** Adds the theme's markup, then the embed. */
    start: (markup: string, attributes = '') =>
      page.evaluate(
        (html) => document.body.insertAdjacentHTML('beforeend', html),
        `${markup}<insignia-cart-repair cart-root="/" country="NL" market-id="42" edit-label="Edit customized items" review-label="Review customized items"${attributes}></insignia-cart-repair>`,
      ),
    /** An Add on the page before took other items out of the cart. */
    tookOut: (count: number, name?: string) =>
      page.evaluate(
        (value) => sessionStorage.setItem('insignia-cart-removed-v1', value),
        JSON.stringify([count, name]),
      ),
    draw: (selector: string, shown: Item[], cell?: (link: string) => string) =>
      page.evaluate(
        ({ selector, html }) => {
          for (const list of document.querySelectorAll(selector)) list.innerHTML = html;
        },
        { selector, html: rows(shown, cell) },
      ),
    /** The cart changes in another tab: this page hears nothing. */
    elsewhere: (next: Item[]) => {
      items = next;
    },
    change: async (next: Item[]) => {
      items = next;
      await page.evaluate(() => fetch('/cart/change.js', { method: 'POST', body: '{}' }).then((r) => r.text()));
    },
    hold: () => {
      let release = () => {};
      held = new Promise((resolve) => {
        release = resolve;
      });
      return release;
    },
    fail: () => {
      failing = true;
    },
    /** Shopify answers no cart update. */
    refuse: (value: boolean) => {
      refusing = value;
    },
    titles: () => items.map(({ title }) => title),
    /** The merchant takes customization off these items' product, or publishes it again. */
    takeOff: (taken: Item[]) => {
      off = taken;
    },
    /** The server answers no question about the cart. */
    silence: (value: boolean | 'forever') => {
      silent = value;
    },
    /** How often the page asked the server about its cart. */
    asked: () => asked,
  };
}
/** Rows as Dawn and Horizon write them: an image link without text, and a title link. */
const rows = (items: Item[], cell = (link: string) => link) =>
  `<table>${items
    .map(
      ({ title, variant = 222 }) =>
        `<tr><td><a href="/products/x?variant=${variant}" aria-hidden="true" tabindex="-1"> </a></td>` +
        `<td>${cell(`<a href="/products/x?variant=${variant}">${title}</a>`)}<input aria-label="Quantity" value="1"></td></tr>`,
    )
    .join('')}</table>`;
const cartPage = (items: Item[], tag = 'cart-items', cell?: (link: string) => string) =>
  `<${tag}><form action="/cart-lines" id="lines">${rows(items, cell)}</form></${tag}>` +
  '<div class="cart__ctas"><button name="checkout">Check out</button></div><footer>Footer</footer>';

const linkedRows = (page: Page, scope = '') =>
  page.locator(`${scope} tr`).evaluateAll((found) =>
    found.map((row) => {
      const link = row.querySelector<HTMLElement>('insignia-cart-edit button');
      return link?.checkVisibility({ visibilityProperty: true }) ? (link.getAttribute('aria-label') ?? '') : '';
    }),
  );
async function eventually<T>(read: () => Promise<T>, expected: T, message = 'It never became so') {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (JSON.stringify(await read().catch(() => undefined)) === JSON.stringify(expected)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.deepEqual(await read(), expected, message);
}
const designer = (page: Page) => page.frameLocator('dialog[open] iframe:not([hidden])');
/** Which position the open Designer shows artwork for. */
async function openDesign(page: Page) {
  const ui = designer(page);
  await ui.locator('.app').waitFor({ timeout: 30_000 });
  return (await ui.locator('article.print-card').first().innerText()).includes('Back') ? 'back' : 'front';
}
async function closeDesigner(page: Page) {
  await designer(page).locator('.app:focus, .app :focus').first().waitFor();
  await page.keyboard.press('Escape');
  await page.locator('iframe:not([hidden])').waitFor({ state: 'detached' });
}
const focused = (link: Locator) => link.evaluate((element) => element === document.activeElement);

test('each customized item has its own link, a plain one has none, and a changed cart keeps them', async (t) => {
  const cart = await shop(t, { items: [frontTee, backTee, mug] });
  const { page } = cart;
  await cart.start(cartPage([frontTee, backTee, mug]));
  const named = 'Edit customization: Blue tee';
  await eventually(() => linkedRows(page), [named, named, '']);
  assert.equal(await page.locator(EDIT).first().textContent(), 'Edit customization');
  assert.equal(await button(page).count(), 0);
  assert.equal(
    await page
      .locator('body')
      .evaluate((body, all) => all.some((carrier) => body.outerHTML.includes(carrier)), cart.carriers),
    false,
    'nothing signed is written in the theme',
  );

  // A changed quantity leaves the link, and the focus on it, alone.
  const second = page.locator(EDIT).nth(1);
  await second.focus();
  await cart.change([frontTee, { ...backTee, quantity: 5 }, mug]);
  await page.waitForTimeout(300);
  assert.equal(await focused(second), true);
  // The theme draws its rows again while the cart is still being read: no link then, and no other button either.
  const release = cart.hold();
  await cart.change([backTee, frontTee, mug]);
  await cart.draw('#lines', [backTee, frontTee, mug]);
  await page.waitForTimeout(200);
  assert.deepEqual(await linkedRows(page), ['', '', '']);
  assert.equal(await button(page).count(), 0);
  release();
  await eventually(() => linkedRows(page), [named, named, '']);
  // The last customized item goes.
  await cart.change([mug]);
  await cart.draw('#lines', [mug]);
  await eventually(() => page.locator('insignia-cart-edit, .insignia-cart-line-marker').count(), 0);
  assert.equal(await button(page).count(), 0);
});

/** Horizon 4.1 to 4.2: the title shares a flex row with the button for the product's warnings. */
const horizonTitle = (link: string) =>
  `<div class="cart-items__product-info"><div class="cart-items__title-row">${link}
    <anchored-popover-component><button type="button" aria-label="Warnings"><svg></svg></button>
    <div popover="auto"><ul><li><img alt=""><p>Choking hazard</p></li></ul></div></anchored-popover-component></div></div>`;
const horizonStyle = `<style>
  body { margin: 0; font: 14px/1.6 sans-serif; }
  cart-drawer { display: block; width: 320px; }
  table { width: 100%; border-spacing: 0; }
  tr { display: grid; grid-template-columns: clamp(2.5rem, 15%, 7.5rem) minmax(0, 1fr) 6rem; column-gap: 16px; align-items: start; }
  td, .cart-items__product-info { min-width: 0; }
  .cart-items__title-row { display: inline-flex; align-items: center; gap: 8px; max-width: 100%; min-width: 0; }
  .cart-items__title-row a { display: block; min-width: 0; overflow-wrap: break-word; }
  anchored-popover-component { display: inline-flex; flex-shrink: 0; width: 1em; height: 1em; }
</style>`;

test('both lines stand whole below a title that shares a flex row with a button', async (t) => {
  const long = { ...frontTee, title: 'Insignia heavyweight tee with embroidered chest logo' };
  const items = [long, backTee, mug];
  const cart = await shop(t, { items });
  const { page } = cart;
  await cart.start(
    `${horizonStyle}${cartPage(items, 'cart-items', horizonTitle)}
    <cart-drawer><cart-drawer-items>${rows(items, horizonTitle)}</cart-drawer-items></cart-drawer>`,
  );
  /** Per row: whether each of our lines is under the one before it, in the title's column, with no word broken. */
  const placed = () =>
    page.locator('tr').evaluateAll((found) =>
      found.map((row) => {
        const lines = [...row.querySelectorAll('.insignia-cart-line-marker, insignia-cart-edit button')];
        let above = row.querySelector('td:nth-child(2) a')?.getBoundingClientRect();
        return lines.map((line) => {
          const box = line.getBoundingClientRect();
          const text = line.firstChild as Text;
          const whole = [...text.data.matchAll(/\S+/g)].every(({ index, 0: word }) => {
            const range = document.createRange();
            range.setStart(text, index);
            range.setEnd(text, index + word.length);
            return range.getClientRects().length === 1;
          });
          const below = !!above && box.top >= above.bottom && Math.abs(box.left - above.left) < 1;
          above = box;
          return below && whole;
        });
      }),
    );
  const right = [[true, true], [true, true], []];
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await eventually(placed, [...right, ...right], `${width} wide`);
  }
  const link = page.locator(EDIT).nth(1);
  await link.focus();
  await cart.change([long, { ...backTee, quantity: 5 }, mug]);
  await page.waitForTimeout(300);
  assert.deepEqual(await placed(), [...right, ...right], 'after a cart change');
  assert.equal(await focused(link), true);
  // The theme morphs its rows, which can take one of our lines and leave the other.
  await page
    .locator('.insignia-cart-line-marker')
    .first()
    .evaluate((marker) => marker.remove());
  await eventually(placed, [...right, ...right], 'after a morph');
  await cart.change([backTee, mug]);
  await cart.draw('#lines, cart-drawer-items', [backTee, mug], horizonTitle);
  await eventually(placed, [...right.slice(1), ...right.slice(1)], 'after a re-render');

  // Any other row keeps our lines directly after the title: one that holds the image too, and a plain flex row.
  for (const cell of [
    (link: string) => `<div style="display:inline-flex"><img alt="">${link}</div>`,
    (link: string) => `<div style="display:flex">${link}<button type="button" aria-label="Remove"></button></div>`,
  ]) {
    await cart.draw('#lines', [backTee, mug], cell);
    await eventually(
      () =>
        page
          .locator('#lines td:nth-child(2) a')
          .evaluateAll((titles) => titles.map((title) => title.nextElementSibling?.className ?? '')),
      ['insignia-cart-line-marker', ''],
    );
  }
});

test('a customized item without a certain row leaves one button above Checkout, only on the cart page', async (t) => {
  const items = [frontTee, backTee, mug];
  const cart = await shop(t, { items });
  const { page } = cart;
  const above = () =>
    page.evaluate(() => {
      const entry = document.querySelector('.cart__ctas')?.previousElementSibling;
      return entry?.className === 'insignia-cart-review' ? entry.querySelector('button')?.textContent : undefined;
    });
  // A theme whose rows aren't known.
  await cart.start(cartPage(items, 'my-cart'));
  await button(page).waitFor();
  assert.equal(await above(), 'Edit customized items');
  assert.equal(await page.locator(EDIT).count(), 0);
  // The same theme with rows that are: the button goes, and comes back when one row can't be matched.
  const redraw = (shown: Item[], tag: string) =>
    page.evaluate(
      ({ html, tag }) => {
        const list = document.querySelector('my-cart, cart-items');
        const next = document.createElement(tag);
        next.innerHTML = html;
        list?.replaceWith(next);
      },
      { html: rows(shown), tag },
    );
  await redraw(items, 'cart-items');
  await button(page).waitFor({ state: 'detached' });
  assert.equal(await page.locator(EDIT).count(), 2);
  await redraw([frontTee, mug], 'cart-items');
  await button(page).waitFor();
  assert.equal(await page.locator(EDIT).count(), 0, 'one row for two designs: neither is certain');
  // One line that Shopify split in two is one design, however many rows the theme draws.
  await cart.change([frontTee, { ...frontTee, line: 0 }, mug]);
  await button(page).waitFor({ state: 'detached' });
  assert.equal(await page.locator(EDIT).count(), 1);
  // Links in a slide-out cart can be out of sight, so they don't replace the button.
  await page.evaluate(() => {
    const drawer = document.createElement('cart-drawer');
    const list = document.querySelector('cart-items');
    list?.before(drawer);
    if (list) drawer.append(list);
  });
  await button(page).waitFor();
  assert.equal(await page.locator(EDIT).count(), 1);
});

test('a cart that cannot be read leaves the button on the cart page', async (t) => {
  const cart = await shop(t, { items: [frontTee, mug] });
  await cart.start(cartPage([frontTee, mug]));
  await cart.page.locator(EDIT).waitFor();
  cart.fail();
  await cart.change([frontTee, mug]);
  await cart.draw('#lines', [frontTee, mug]);
  await button(cart.page).waitFor();
});

test('other pages show no button; items that need review still show their warning there', async (t) => {
  for (const path of ['/', '/blogs/news', '/products/x']) {
    const cart = await shop(t, { items: [frontTee, backTee, mug], path });
    const read = cart.page.waitForResponse('**/cart.js');
    await cart.start('<main><h1>Page</h1></main>');
    await read;
    await cart.page.waitForTimeout(300);
    assert.equal(await button(cart.page).count(), 0, path);
    assert.equal(await cart.page.locator('.insignia-cart-review').count(), 0, path);
  }
  const old = await shop(t, { items: [{ ...frontTee, lost: true }, mug], path: '/blogs/news' });
  await old.start('<main><h1>Page</h1></main>');
  await button(old.page).waitFor();
  assert.equal(await button(old.page).textContent(), 'Review customized items');
  assert.equal(await old.page.locator('.insignia-cart-review p').isVisible(), true);
});

for (const [name, over, text, label] of [
  ['one', [{ ...frontTee, title: 'Old tee', over: true }], 'Old tee can’t be ordered anymore.', 'Remove item'],
  [
    'several',
    [
      { ...frontTee, title: 'Old tee', over: true },
      { ...backTee, title: 'Old polo', over: true },
    ],
    '3 items can’t be ordered anymore.',
    'Remove 3 items',
  ],
] as [string, Item[], string, string][])
  test(`only the cart page says that ${name} can’t be ordered anymore, and removes only that (#1301)`, async (t) => {
    const items = [...over, { ...backTee, title: 'New tee' }, mug];
    const elsewhere = await shop(t, { items, path: '/blogs/news' });
    const read = elsewhere.page.waitForResponse('**/cart.js');
    await elsewhere.start('<main><h1>Page</h1></main>');
    await read;
    await elsewhere.page.waitForTimeout(500);
    assert.equal(await elsewhere.page.locator('.insignia-cart-review').count(), 0);

    const cart = await shop(t, { items, phone: true });
    const { page } = cart;
    await cart.start(cartPage(items));
    const notice = page.locator('.insignia-cart-review');
    await notice.getByText(text, { exact: true }).waitFor();
    assert.deepEqual(await notice.getByRole('button').allInnerTexts(), [label], 'one button');
    const GONE = 'Can’t be ordered anymore';
    const said = () => page.locator('.insignia-cart-line-marker').allTextContents();
    const shown = items.map((item, at) => ({ item, at }));
    const draw = (html: string) =>
      page.evaluate((html) => {
        const list = document.querySelector('table');
        if (list) list.outerHTML = html;
      }, html);
    // The cart's order alone doesn't say which rows it is.
    assert.equal((await said()).includes(GONE), false);
    // Shopify's key in a row does, in any order, and then there is nothing to edit.
    const marks = items.slice(0, -1).map(({ over }) => (over ? GONE : 'Customized'));
    const linkTexts = items.map(({ title }) => (title === 'New tee' ? 'Edit customization: New tee' : ''));
    await draw(namedRows(shown, 'key'));
    await eventually(said, marks);
    assert.deepEqual(await linkedRows(page), linkTexts);
    await draw(namedRows([...shown].reverse(), 'key'));
    await eventually(said, [...marks].reverse());
    assert.deepEqual(await linkedRows(page), [...linkTexts].reverse());
    for (const evidence of ['number', 'link', 'none'] as const) {
      await draw(namedRows(shown, evidence));
      await eventually(async () => {
        const texts = await said();
        return [texts.length, texts.includes(GONE)];
      }, [items.length - 1, false]);
    }
    // An update that Shopify doesn't answer removes nothing, and the same button tries again.
    cart.refuse(true);
    const remove = notice.getByRole('button', { name: label, exact: true });
    await remove.click();
    await notice.getByText('Your cart couldn’t be updated. Try again.', { exact: true }).waitFor();
    assert.equal(cart.titles().length, items.length);
    cart.refuse(false);
    await page.route('**/cart', (route) => route.fulfill({ contentType: 'text/html', body: '<h1>Native cart</h1>' }));
    const cartPageLoaded = page.waitForURL('**/cart', { waitUntil: 'load' });
    await remove.press('Enter');
    await page.getByRole('heading', { name: 'Native cart' }).waitFor();
    await cartPageLoaded;
    assert.deepEqual(cart.titles(), ['New tee', 'Mug']);
  });

test('blocked sizes are counted separately and removal keeps the other size and the plain item', async (t) => {
  const size = (variant: number, variantTitle: string, over: boolean): Item => ({
    ...frontTee,
    title: 'Apron',
    variant,
    variantTitle,
    over,
  });
  const items = [size(220, 'S', true), size(221, 'M', false), size(222, 'XL', true), mug];
  const cart = await shop(t, { items });
  const { page } = cart;
  await page.setViewportSize({ width: 320, height: 640 });
  const reordered = items.map((item, at) => ({ item, at })).reverse();
  await cart.start(cartPage(items).replace(rows(items), namedRows(reordered, 'key')));
  const notice = page.locator('.insignia-cart-review');
  const remove = notice.getByRole('button', { name: 'Remove 2 items' });
  await remove.waitFor();
  assert.equal(await notice.locator('p').innerText(), '2 items can’t be ordered anymore.');
  await eventually(
    () =>
      page
        .locator('tr')
        .evaluateAll((rows) => rows.map((row) => row.textContent?.includes('Can’t be ordered anymore'))),
    [false, true, false, true],
  );
  await page.route('**/cart', (route) => route.fulfill({ contentType: 'text/html', body: '<h1>Native cart</h1>' }));
  const update = page.waitForRequest('**/cart/update.js');
  await remove.click();
  await page.getByRole('heading', { name: 'Native cart' }).waitFor();
  assert.deepEqual((await update).postDataJSON().updates, {
    [lineKey(required(items[0]), 0)]: 0,
    [lineKey(required(items[2]), 2)]: 0,
  });
  assert.deepEqual(cart.titles(), ['Apron', 'Mug']);
});

test('one blocked variant names its options in Shopify order and wraps above the action', async (t) => {
  const title = 'Notebook';
  const variantTitle = `A5 / ${'Recycled'.repeat(15)} / Dotted`;
  const items = [
    { ...frontTee, title, variantTitle, variant: 220, over: true },
    { ...frontTee, title, variantTitle: 'A4 / Linen / Plain', variant: 221 },
  ];
  const cart = await shop(t, { items });
  const { page } = cart;
  await cart.start(cartPage(items));
  const notice = page.locator('.insignia-cart-review');
  const remove = notice.getByRole('button', { name: 'Remove item' });
  await remove.waitFor();
  const message = notice.locator('p');
  assert.equal(await message.innerText(), `${title} - ${variantTitle} can’t be ordered anymore.`);
  for (const width of [320, 375, 1280]) {
    await page.setViewportSize({ width, height: 700 });
    const text = required(await message.boundingBox());
    const action = required(await remove.boundingBox());
    assert.ok(action.y >= text.y + text.height && action.x + action.width <= width);
    assert.ok(await notice.evaluate((node) => node.scrollWidth <= node.clientWidth));
  }
});

test('the cart page says that customization was taken off an item, asks once per cart, and removes only that (#1387)', async (t) => {
  const cap = { ...frontTee, title: 'Cap' };
  const items = [cap, { ...backTee, title: 'Tee' }, mug];
  const cart = await shop(t, { items, session: true });
  const { page } = cart;
  cart.takeOff([cap]);
  await cart.start(
    cartPage(items).replace(
      rows(items),
      namedRows(
        items.map((item, at) => ({ item, at })),
        'key',
      ),
    ),
  );
  const notice = page.locator('.insignia-cart-review');
  await notice.getByText('Cap can’t be ordered anymore.', { exact: true }).waitFor();
  assert.deepEqual(await notice.getByRole('button').allInnerTexts(), ['Remove item']);
  const said = () => page.locator('.insignia-cart-line-marker').allTextContents();
  await eventually(said, ['Can’t be ordered anymore', 'Customized']);
  assert.equal(cart.asked(), 1);
  // The theme reads and draws the same cart again: nothing new to ask.
  for (let time = 0; time < 3; time++) await cart.change(items);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('insignia-cart-updated')));
  await page.waitForTimeout(500);
  assert.equal(cart.asked(), 1, 'one question per cart');
  assert.equal(await notice.count(), 1);
  // Shopify doesn't answer the update: that is said, and the same button tries again.
  cart.refuse(true);
  const remove = notice.getByRole('button', { name: 'Remove item', exact: true });
  await remove.click();
  await notice.getByText('Your cart couldn’t be updated. Try again.', { exact: true }).waitFor();
  await page.waitForTimeout(300);
  assert.equal(await notice.locator('p').innerText(), 'Your cart couldn’t be updated. Try again.');
  cart.refuse(false);
  await page.route('**/cart', (route) => route.fulfill({ contentType: 'text/html', body: '<h1>Native cart</h1>' }));
  await remove.click();
  await page.getByRole('heading', { name: 'Native cart' }).waitFor();
  assert.deepEqual(cart.titles(), ['Tee', 'Mug']);
});

test('a page shown again after checkout asks anew, and a cart that is fine or gets no answer says nothing (#1387)', async (t) => {
  const items = [frontTee, mug];
  const cart = await shop(t, { items, session: true });
  const { page } = cart;
  cart.takeOff([]);
  await cart.start(cartPage(items));
  await eventually(async () => cart.asked(), 1);
  const notice = page.locator('.insignia-cart-review');
  await eventually(() => linkedRows(page), ['Edit customization: Blue tee', '']);
  assert.equal(await notice.count(), 0);
  const back = () =>
    page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  cart.takeOff([frontTee]);
  await back();
  await notice.getByText('Blue tee can’t be ordered anymore.', { exact: true }).waitFor();
  assert.equal(cart.asked(), 2);
  cart.silence(true);
  await back();
  await notice.waitFor({ state: 'detached' });
  await page.waitForTimeout(300);
  assert.equal(cart.asked(), 3, 'no answer is not asked for again');
  assert.equal(cart.titles().length, 2, 'and removes nothing');
});

test('the box behind Edit customization says that an item must leave the cart only when that is certain (#1387)', async (t) => {
  const items = [frontTee, backTee, mug];
  const closed = ['You can’t customize this right now', 'Customization is closed for this product.', 'Close'];
  const gone = ['You can’t edit this item', 'This item can’t be ordered anymore. Remove it from your cart.', 'Close'];
  for (const { session = true, off = items, silent = false, expected } of [
    { expected: gone },
    // Being published again: the item stays good.
    { off: [], expected: closed },
    { off: [backTee], expected: closed },
    { silent: true, expected: closed },
    { silent: 'forever' as const, expected: closed },
    { session: false, expected: closed },
  ]) {
    // A slide-out cart: only the cart page asks about its items beforehand.
    const cart = await shop(t, { items, session, path: '/blogs/news' });
    const { page } = cart;
    cart.takeOff(off);
    cart.silence(silent);
    await page.route('**/apps/insignia/v1/config?**', (route) =>
      route.fulfill({ status: 404, json: { code: 'NOT_FOUND', message: 'Not found', requestId: 'r' } }),
    );
    await cart.start(cartPage(items, 'cart-drawer-items'));
    await page.locator(EDIT).first().click();
    const box = page.locator('dialog[open]');
    await box.getByText(expected[1] ?? '', { exact: true }).waitFor();
    assert.equal(await box.getByRole('heading').innerText(), expected[0]);
    assert.deepEqual(await box.getByRole('button').allInnerTexts(), [expected[2]]);
    assert.equal(cart.asked(), session ? 1 : 0);
    assert.equal(cart.titles().length, 3, 'nothing leaves by itself');
    if (expected === gone && process.env.OUT) await page.screenshot({ path: `${process.env.OUT}/box.png` });
    await page.close();
  }
});

test('a cart is not asked about without a session, without a customized item or on another page (#1387)', async (t) => {
  for (const options of [
    { items: [frontTee, mug] },
    { items: [mug], session: true },
    { items: [frontTee, mug], session: true, path: '/blogs/news' },
  ]) {
    const cart = await shop(t, options);
    cart.takeOff([frontTee]);
    const read = cart.page.waitForResponse('**/cart.js');
    await cart.start(cartPage(options.items));
    await read;
    await cart.page.waitForTimeout(500);
    assert.equal(cart.asked(), 0);
    assert.equal(await cart.page.locator('.insignia-cart-review').count(), 0);
  }
});

test('while the cart is read again, a row the theme uses for another item says nothing of the old one (#1301)', async (t) => {
  const old: Item = { ...frontTee, title: 'Old tee', over: true };
  const items = [old, backTee, mug];
  const cart = await shop(t, { items, phone: true });
  const { page } = cart;
  const GONE = 'Can’t be ordered anymore';
  const said = () => page.locator('.insignia-cart-line-marker').allTextContents();
  await cart.start(cartPage(items));
  const draw = (html: string) =>
    page.evaluate((html) => {
      const list = document.querySelector('table');
      if (list) list.outerHTML = html;
    }, html);
  await draw(
    namedRows(
      items.map((item, at) => ({ item, at })),
      'key',
    ),
  );
  await eventually(said, [GONE, 'Customized']);
  const release = cart.hold();
  await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
  await page.evaluate(() => document.body.append(document.createElement('i')));
  await page.waitForTimeout(200);
  assert.deepEqual(await said(), [GONE, 'Customized'], 'the same row keeps it');
  // The same elements now show the other item, with our text still beside the title.
  await page.evaluate(
    (key) => {
      const [row, next] = document.querySelectorAll('tr');
      row?.querySelector('input')?.setAttribute('data-quantity-line-key', key);
      const title = row?.querySelector('a');
      if (title) title.textContent = 'Blue tee';
      next?.remove();
    },
    lineKey(backTee, 1),
  );
  await page.waitForTimeout(200);
  assert.equal((await said()).includes(GONE), false);
  release();
});

test('two customizations of one product each open their own, also after the other one was chosen in the Designer', async (t) => {
  const items = [frontTee, backTee, mug];
  const cart = await shop(t, { items });
  const { page } = cart;
  await cart.start(cartPage(items));
  const links = page.locator(EDIT);
  await links.nth(1).click();
  assert.equal(await openDesign(page), 'back');
  await closeDesigner(page);
  assert.equal(await focused(links.nth(1)), true);
  await links.nth(0).press('Enter');
  assert.equal(await openDesign(page), 'front');
  // The Designer can switch to the other design; the link still stands for its own item.
  await designer(page)
    .getByRole('region', { name: 'Customized items in your cart', exact: true })
    .getByRole('button')
    .click();
  await designer(page).locator('article.print-card', { hasText: 'Back' }).waitFor();
  await closeDesigner(page);
  assert.equal(await focused(links.nth(0)), true);
  await links.nth(0).press('Enter');
  assert.equal(await openDesign(page), 'front');
});

test('one customization in five sizes has five links that open the same one', async (t) => {
  const items = sizes.map((size, index): Item => ({ title: `Tee ${size}`, variant: 220 + index, design: 'back' }));
  const cart = await shop(t, { items });
  const { page } = cart;
  await cart.start(cartPage(items));
  await eventually(
    () => linkedRows(page),
    sizes.map((size) => `Edit customization: Tee ${size}`),
  );
  for (const row of [0, 4]) {
    await page.locator(EDIT).nth(row).click();
    assert.equal(await openDesign(page), 'back');
    assert.equal(await designer(page).getByText('Customized items in your cart').count(), 0, 'there is one design');
    await closeDesigner(page);
  }
});

for (const [change, next] of [
  ['priced again', [{ ...frontTee, line: 4 }, { ...backTee, line: 5 }, mug]],
  ['without that item', [frontTee, mug]],
  ['emptied', []],
] as [string, Item[]][])
  test(`a link never opens another design: a cart ${change} in another tab loads the page again`, async (t) => {
    for (const openedBefore of [false, true]) {
      const items = [frontTee, backTee, mug];
      const cart = await shop(t, { items });
      const { page } = cart;
      await cart.start(cartPage(items));
      const link = page.locator(EDIT).nth(1);
      if (openedBefore) {
        await link.click();
        assert.equal(await openDesign(page), 'back');
        await closeDesigner(page);
      }
      await link.waitFor();
      cart.elsewhere(next);
      const outcome = Promise.race([
        page.waitForEvent('load', { timeout: 20_000 }).then(() => 'loaded again'),
        designer(page)
          .locator('.app')
          .waitFor({ timeout: 20_000 })
          .then(() => 'a Designer'),
      ]);
      await link.click();
      assert.equal(await outcome, 'loaded again', openedBefore ? 'opened before' : 'first opening');
      assert.equal(new URL(page.url()).pathname, '/cart');
    }
  });

/** Rows that name their cart line, as Dawn (`key`), Horizon (`number`) and themes with a plain remove link do. */
const namedRows = (shown: { item: Item; at: number; says?: number }[], evidence: 'key' | 'number' | 'link' | 'none') =>
  `<table>${shown
    .map(({ item, at, says = at }) => {
      const { title, variant = 222 } = item;
      const proof = {
        key: `<input name="updates[]" data-quantity-line-key="${lineKey(item, says)}" data-index="${says + 1}">`,
        number: `<input name="updates[]" data-cart-line="${says + 1}">`,
        link: `<a href="/cart/change?line=${says + 1}&amp;quantity=0">Remove</a>`,
        none: '',
      }[evidence];
      return `<tr><td><a href="/products/x?variant=${variant}">${title}</a></td><td>${proof}</td></tr>`;
    })
    .join('')}</table>`;

test("a row's own line decides its link, and a row that contradicts the cart leaves the one button", async (t) => {
  const items = [frontTee, backTee, mug];
  const all = items.map((item, at) => ({ item, at }));
  const cart = await shop(t, { items });
  const { page } = cart;
  await cart.start(
    '<cart-items id="lines"></cart-items><div class="cart__ctas"><button name="checkout">Check out</button></div>',
  );
  const draw = (html: string) =>
    page.evaluate((html) => {
      const list = document.querySelector('#lines');
      if (list) list.innerHTML = html;
    }, html);
  const shown = async () => ({ links: await page.locator(EDIT).count(), buttons: await button(page).count() });
  for (const evidence of ['key', 'number', 'link'] as const) {
    await draw(namedRows([...all].reverse(), evidence));
    await eventually(shown, { links: 2, buttons: 0 }, `${evidence}: listed in reverse`);
    await page.locator(EDIT).nth(0).click();
    assert.equal(await openDesign(page), 'back', `${evidence}: listed in reverse`);
    await closeDesigner(page);
    // The row for the front design is left out: the back one has its link, the other the button.
    await draw(namedRows(all.slice(1), evidence));
    await eventually(shown, { links: 1, buttons: 1 }, `${evidence}: a row left out`);
    await page.locator(EDIT).click();
    assert.equal(await openDesign(page), 'back', `${evidence}: a row left out`);
    await closeDesigner(page);
    // One row names a line that isn't in the cart, or is another variant's.
    for (const says of [7, 2]) {
      await draw(
        namedRows(
          [
            { item: frontTee, at: 0 },
            { item: backTee, at: 1, says },
            { item: mug, at: 2 },
          ],
          evidence,
        ),
      );
      await eventually(shown, { links: 0, buttons: 1 }, `${evidence}: contradicts the cart`);
    }
  }
  // Without a line of their own, rows in another order than the cart are not certain.
  await draw(namedRows([...all].reverse(), 'none'));
  await eventually(shown, { links: 0, buttons: 1 }, 'reverse without evidence');
  await draw(namedRows(all, 'none'));
  await eventually(shown, { links: 2, buttons: 0 });
});

/** How the themes hold the keyboard focus in their slide-out cart, after their own code (Dawn 15, Horizon). */
const dawnDrawer = `
  const drawer = document.querySelector('cart-drawer');
  const inner = drawer.querySelector('.drawer__inner');
  const icon = document.querySelector('#cart-icon');
  const focusable = () => [...drawer.querySelectorAll('a[href], button, input, [tabindex="0"]')];
  let trap;
  drawer.addEventListener('keyup', (event) => event.code === 'Escape' && close());
  function close() { drawer.classList.remove('active'); document.removeEventListener('keydown', trap); icon.focus(); }
  icon.onclick = () => {
    drawer.classList.add('active');
    trap = (event) => {
      if (event.code !== 'Tab') return;
      const all = focusable();
      if (event.target === all.at(-1) && !event.shiftKey) { event.preventDefault(); all[0].focus(); }
      if ((event.target === inner || event.target === all[0]) && event.shiftKey) { event.preventDefault(); all.at(-1).focus(); }
    };
    document.addEventListener('keydown', trap);
    inner.focus();
  };`;
const horizonDrawer = `
  const drawer = document.querySelector('cart-drawer');
  const panel = drawer.querySelector('dialog');
  const icon = document.querySelector('#cart-icon');
  const phone = matchMedia('(max-width: 989px)').matches;
  let outside = false;
  const beside = (event) => !event.composedPath().some((node) => node === panel || (node instanceof Element && (node === icon || node.matches('dialog:modal'))));
  function close() {
    drawer.classList.remove('active');
    document.removeEventListener('focusin', hold, true);
    panel.close();
    icon.focus();
  }
  function hold(event) {
    if (panel.contains(event.target)) return;
    event.stopPropagation();
    panel.querySelector('button').focus();
  }
  document.addEventListener('pointerdown', (event) => { outside = beside(event); }, true);
  document.addEventListener('click', (event) => { if (outside && beside(event) && panel.open) close(); }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !panel.open) return;
    event.preventDefault();
    close();
  });
  icon.onclick = () => {
    drawer.classList.add('active');
    if (phone) panel.showModal();
    else { panel.show(); document.addEventListener('focusin', hold, true); }
    panel.querySelector('button').focus();
  };`;
const drawerMarkup = (theme: 'Dawn' | 'Horizon', items: Item[]) => {
  const content =
    '<button type="button">Close</button><cart-drawer-items><form action="/cart" id="drawer-lines">' +
    `${rows(items)}</form></cart-drawer-items><button type="button">Check out</button>`;
  return `<style>cart-drawer:not(.active){visibility:hidden}
    .drawer__inner,cart-drawer dialog{position:fixed;inset:0 0 0 auto;width:320px;height:100%;margin:0;box-sizing:border-box;z-index:1000;background:white}</style>
    <button type="button" id="cart-icon">Cart</button><main><h1>Page</h1></main>
    <cart-drawer class="drawer">${
      theme === 'Dawn'
        ? `<div class="drawer__inner" role="dialog" aria-modal="true" tabindex="-1">${content}</div>`
        : `<dialog>${content}</dialog>`
    }</cart-drawer>`;
};

for (const [theme, phone] of [
  ['Dawn', false],
  ['Horizon', false],
  ['Horizon', true],
] as const)
  test(`${theme}'s slide-out cart${phone ? ' on a phone' : ''} stays open behind the Designer and gets the focus back`, async (t) => {
    const items = [frontTee, backTee, mug];
    const cart = await shop(t, { items, path: '/products/x', phone });
    const { page } = cart;
    await cart.start(drawerMarkup(theme, items));
    await page.addScriptTag({ content: `{${theme === 'Dawn' ? dawnDrawer : horizonDrawer}}` });
    await page.locator('#cart-icon').click();
    const links = page.locator(EDIT);
    await eventually(() => links.count(), 2);
    const drawerOpen = () => page.locator('cart-drawer.active').count();
    // By keyboard. The key that closes the Designer is let go when the focus is back in the drawer.
    await links.nth(1).focus();
    await page.keyboard.press('Enter');
    assert.equal(await openDesign(page), 'back');
    const inside = designer(page).locator('.app:focus, .app :focus').first();
    await inside.waitFor();
    await page.keyboard.down('Escape');
    await page.locator('iframe:not([hidden])').waitFor({ state: 'detached' });
    await eventually(() => focused(links.nth(1)), true);
    await page.keyboard.down('Escape');
    await page.keyboard.up('Escape');
    assert.equal(await drawerOpen(), 1, 'the same key press does not close the drawer too');
    assert.equal(await focused(links.nth(1)), true);

    // The theme draws the cart again behind the open Designer: it stays, and the item's new link gets the focus.
    await page.keyboard.press('Enter');
    assert.equal(await openDesign(page), 'back');
    await cart.draw('#drawer-lines', [mug, frontTee, backTee]);
    await cart.change([mug, { ...frontTee, line: 0 }, { ...backTee, line: 1 }]);
    await page.waitForTimeout(300);
    assert.equal(await openDesign(page), 'back');
    await closeDesigner(page);
    await eventually(() => focused(links.nth(1)), true);
    assert.equal(await links.count(), 2);

    // The same when the theme's new rows only come after the Designer has closed.
    await page.keyboard.press('Enter');
    assert.equal(await openDesign(page), 'back');
    await cart.draw('#drawer-lines', []);
    await closeDesigner(page);
    await cart.draw('#drawer-lines', [mug, frontTee, backTee]);
    await eventually(() => focused(links.nth(1)), true);
    assert.equal(await drawerOpen(), 1);

    // The next Escape is the drawer's own.
    await page.keyboard.press('Escape');
    assert.equal(await drawerOpen(), 0);
    assert.equal(await focused(page.locator('#cart-icon')), true);
  });

/** The theme file's texts, as cart-repair.liquid writes them on the embed. */
async function removedTexts(locale: string) {
  const file = await readFile(
    new URL(`../../../extensions/insignia-theme/locales/${locale}.json`, import.meta.url),
    'utf8',
  );
  const texts = JSON.parse(file.replace(/^\/\*[\s\S]*?\*\//, '')).insignia.cart_review as Record<string, string>;
  return ['removed_message', 'removed_message_many', 'removed_message_named']
    .map((key) => ` ${key.replaceAll('_', '-')}="${required(texts[key])}"`)
    .join('');
}

test('after an Add the cart page says once what left the cart, without a button (#1301)', async (t) => {
  const items = [{ ...frontTee, title: 'New tee' }, mug];
  const cart = await shop(t, { items, phone: true });
  const { page } = cart;
  const notice = page.locator('.insignia-cart-review');
  /** Another view of the cart page: the theme's rows and a new embed. */
  const view = async (locale = 'en.default') => {
    const attributes = await removedTexts(locale);
    await page.evaluate(
      (lang) => {
        document.body.innerHTML = '<button id="focused">Menu</button>';
        document.documentElement.lang = lang;
        document.querySelector<HTMLElement>('#focused')?.focus();
      },
      locale.slice(0, 2),
    );
    await cart.start(cartPage(items), attributes);
    await page.locator(EDIT).waitFor();
  };
  const name = 'Blue shirt <b>&amp;</b> $&';
  await cart.tookOut(1, name);
  await view();
  const text = `${name} was removed from your cart. It can’t be ordered anymore.`;
  await notice.getByText(text, { exact: true }).waitFor();
  assert.equal(await notice.getAttribute('role'), 'status');
  assert.equal(await notice.getByRole('button').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'focused', 'the focus stays where it was');
  // It stands above checkout, and stays when the theme draws the cart again.
  assert.equal(
    await notice.evaluate((element) => !!element.nextElementSibling?.matches('[name=checkout], :has([name=checkout])')),
    true,
  );
  await notice.evaluate((element) => element.remove());
  await notice.getByText(text, { exact: true }).waitFor();
  await cart.change(items);
  await page.waitForTimeout(300);
  assert.equal(await notice.innerText(), text);
  // The next view, as after a reload, says nothing.
  await view();
  await page.waitForTimeout(300);
  assert.equal(await notice.count(), 0);

  for (const [locale, one, several, named] of [
    [
      'en.default',
      '1 item was removed from your cart. It can’t be ordered anymore.',
      '1,234 items were removed from your cart. They can’t be ordered anymore.',
      'Mug was removed from your cart. It can’t be ordered anymore.',
    ],
    [
      'nl',
      '1 artikel is uit je winkelwagen verwijderd. Het kan niet meer worden besteld.',
      '1.234 artikelen zijn uit je winkelwagen verwijderd. Ze kunnen niet meer worden besteld.',
      'Mug is uit je winkelwagen verwijderd. Het kan niet meer worden besteld.',
    ],
    [
      'de',
      '1 Artikel wurde aus Ihrem Warenkorb entfernt. Er kann nicht mehr bestellt werden.',
      '1.234 Artikel wurden aus Ihrem Warenkorb entfernt. Sie können nicht mehr bestellt werden.',
      'Mug wurde aus Ihrem Warenkorb entfernt. Das Produkt kann nicht mehr bestellt werden.',
    ],
    [
      'fr',
      '1 article a été retiré de votre panier. Il ne peut plus être commandé.',
      '1 234 articles ont été retirés de votre panier. Ils ne peuvent plus être commandés.',
      'Ce produit a été retiré de votre panier : Mug. Il ne peut plus être commandé.',
    ],
    [
      'es',
      'Se ha eliminado 1 artículo de tu carrito. Ya no se puede pedir.',
      'Se han eliminado 1234 artículos de tu carrito. Ya no se pueden pedir.',
      'Se ha eliminado Mug de tu carrito. Ya no se puede pedir.',
    ],
    [
      'it',
      '1 articolo è stato rimosso dal carrello. Non può più essere ordinato.',
      '1234 articoli sono stati rimossi dal carrello. Non possono più essere ordinati.',
      'Questo prodotto è stato rimosso dal carrello: Mug. Non può più essere ordinato.',
    ],
  ] as const)
    for (const [text, ...left] of [
      [one, 1],
      [several, 1234],
      [named, 1, 'Mug'],
    ] as [string, number, string?][]) {
      await cart.tookOut(...left);
      await view(locale);
      await eventually(
        async () => (await notice.textContent())?.replace(/[\u202f\u00a0]/g, ' '),
        text.replace(/[\u202f\u00a0]/g, ' '),
      );
    }
});

test('what left the cart is not said beside an item that can’t be ordered anymore, nor on other pages (#1301)', async (t) => {
  const texts = await removedTexts('en.default');
  const kept = (page: Page) => page.evaluate(() => sessionStorage.getItem('insignia-cart-removed-v1'));
  const items = [{ ...frontTee, title: 'Old tee', over: true }, { ...backTee, title: 'New tee' }, mug];
  const cart = await shop(t, { items, phone: true });
  await cart.tookOut(2);
  await cart.start(cartPage(items), texts);
  const notice = cart.page.locator('.insignia-cart-review');
  await notice.getByText('Old tee can’t be ordered anymore.', { exact: true }).waitFor();
  assert.equal(await cart.page.getByText('were removed').count(), 0);
  // Once that item is out, the older news doesn't come up after all.
  await cart.change(items.slice(1));
  await cart.draw('#lines', items.slice(1));
  await notice.waitFor({ state: 'detached' });
  assert.equal(await kept(cart.page), null);

  const elsewhere = await shop(t, { items: [frontTee, mug], path: '/blogs/news' });
  await elsewhere.tookOut(2);
  const read = elsewhere.page.waitForResponse('**/cart.js');
  await elsewhere.start('<main><h1>Page</h1></main>', texts);
  await read;
  await elsewhere.page.waitForTimeout(300);
  assert.equal(await elsewhere.page.locator('.insignia-cart-review').count(), 0);
  assert.equal(await kept(elsewhere.page), '[2,null]', 'the cart page still has to say it');
});

test('a cart page without links keeps its button under what left the cart (#1301)', async (t) => {
  const cart = await shop(t, { items: [frontTee, mug] });
  await cart.tookOut(2);
  await cart.start('<main><button name="checkout">Check out</button></main>', await removedTexts('en.default'));
  await button(cart.page).waitFor();
  assert.equal(
    await cart.page.locator('.insignia-cart-review p').innerText(),
    '2 items were removed from your cart. They can’t be ordered anymore.',
  );
});
