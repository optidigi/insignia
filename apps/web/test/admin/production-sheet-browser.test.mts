import type { PurchaseView } from '@insignia/contracts';
import { required } from './support/fixtures.mts';
import { readGeometry } from './support/merchant-draft.mts';
import './support/browser-state.mts';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { type Drawn, exportActions, fixture, sheetPages } from './support/purchase-page.mts';
import { purchaseId as id, purchaseView as view } from './support/purchase-route.mts';

/** The table and every box end here; what stands in them ends 12 pixels earlier. */
const RIGHT = 1176;
const ASSET = '0829a06c-e8c5-40aa-9167-4fb47e443231';
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4IycHAALyARlzRAvLAAAAAElFTkSuQmCC',
  'base64',
);
type Print = { name?: string; missing?: boolean; unmeasured?: boolean; y?: number; pixels?: number };
type Product = {
  title: string;
  /** A name and a quantity; without a name the product has no variants. */
  variants: [name: string | null, quantity: number][];
  sides: [name: string, prints: Print[]][];
};
function order(products: Product[], change: Partial<PurchaseView> = {}): PurchaseView {
  const base = view('READY');
  const [line, group] = [required(base.lines[0]), required(base.groups[0])];
  const placement = required(group.placements[0]);
  const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
  const areas = products.map(({ sides }, product) =>
    sides.map(([, prints], side) => prints.map((print, index) => ({ ...print, id: `${product}-${side}-${index}` }))),
  );
  return {
    ...base,
    orderName: '#1048',
    financialStatus: 'PAID',
    firstPaidAt: '2026-10-12T12:01:00.000Z',
    orderNote: '',
    lines: products.flatMap(({ title, variants }, product) =>
      variants.map(([variantTitle, quantity], index) => ({
        ...line,
        orderLineId: `line${product}-${index}`,
        productId: String(900 + product),
        variantId: String(index + 1),
        title,
        variantTitle,
        quantity,
      })),
    ),
    groups: products.map(({ variants, sides }, product) => ({
      ...group,
      index: product,
      productId: String(900 + product),
      variants: variants.map(([, quantity], index) => ({ variantId: String(index + 1), quantity })),
      placements: required(areas[product])
        .flat()
        .map(({ id: area, missing, unmeasured, pixels }) => ({
          ...placement,
          id: area,
          stepId: unmeasured ? 'unmeasured' : 'measured',
          currentAssetId: missing ? null : ASSET,
          currentExpiresAt: missing ? null : expiresAt,
          ...(pixels && { pixels: { width: pixels, height: pixels } }),
        })),
      geometry: readGeometry({
        version: 'm5-geometry-v1',
        views: sides.map((_, side) => ({
          id: `side${side}`,
          image: { revisionId: 'photo', width: 100, height: 100 },
          variantImages: [],
          placements: required(areas[product]?.[side]).map(({ id: area, y }, index) => ({
            id: area,
            rect: { centerX: 0.2 + (index % 4) / 5, centerY: y ?? 0.5, width: 0.15, height: 0.15 },
          })),
        })),
        steps: [
          { id: 'measured', widthFraction: 1, heightFraction: 1, physicalMm: { width: 85.5, height: 1200 } },
          { id: 'unmeasured', widthFraction: 1, heightFraction: 1 },
        ],
      }),
      presentation: {
        version: 'm5-presentation-v1' as const,
        labels: {
          placements: Object.fromEntries(
            required(areas[product])
              .flat()
              .map(({ id: area, name }) => [area, name ?? `Place ${area}`]),
          ),
          methods: { print: 'Embroidery' },
          steps: { measured: 'Large', unmeasured: 'Large' },
          views: Object.fromEntries(sides.map(([name], side) => [`side${side}`, name])),
        },
      },
      imageUrls: { photo: 'https://private.example/photo.png' },
    })),
    ...change,
  };
}
const mug: Product = { title: 'Mug', variants: [['White', 2]], sides: [['Front', [{}]]] };
/** Opens the order page once; `print` then gives the pages of the sheet of any order. */
async function printer(t: TestContext) {
  const { page, base } = await fixture(t);
  const asked: string[] = [];
  const shown = order([mug]);
  let current = shown;
  // As the server: the order note only for who asks for it. The order page itself doesn't, and keeps one order.
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (route) => {
    const { search } = new URL(route.request().url());
    asked.push(search);
    const { orderNote: _note, ...page } = shown;
    return route.fulfill({ json: search.includes('note=1') ? current : page });
  });
  await page.route(`**/api/purchases/v1/${id}/artwork/*/preview*`, (route) =>
    route.fulfill({
      json: {
        url: 'https://private.example/logo.png',
        expiresAt: new Date(Date.now() + 300000).toISOString(),
        aspectRatio: 1,
      },
    }),
  );
  await page.route('https://private.example/**', (route) =>
    route.fulfill({ contentType: 'image/png', body: PIXEL, headers: { 'Access-Control-Allow-Origin': '*' } }),
  );
  const pages = await sheetPages(page);
  const pdf = page.getByRole('button', { name: 'Download PDF', exact: true });
  await page.goto(`${base}/admin/orders/${id}`);
  const open = async (next: PurchaseView) => {
    current = next;
    await exportActions(page)
      .filter({ hasText: 'Production sheet' })
      .evaluate((button: HTMLElementTagNameMap['s-button']) =>
        (document.getElementById(button.commandFor) as HTMLElementTagNameMap['s-modal']).showOverlay(),
      );
    await pdf.waitFor({ timeout: 15000 });
    return pages();
  };
  const close = async () => {
    await page.keyboard.press('Escape');
    await pdf.waitFor({ state: 'hidden' });
  };
  return {
    page,
    asked,
    pdf,
    open,
    change: (next: PurchaseView) => (current = next),
    async print(next: PurchaseView) {
      const drawn = await open(next);
      await close();
      for (const [index, all] of drawn.entries()) inside(all, `page ${index + 1}`);
      return drawn;
    },
  };
}
const texts = (drawn: Drawn[]) => drawn.filter(({ kind }) => kind === 'text');
const words = (drawn: Drawn[]) => texts(drawn).map(({ text }) => text);
const find = (drawn: Drawn[], text: string) => required(texts(drawn).find((item) => item.text === text));
/** The number of a print beside its artwork, not the one on the photo. */
const listed = (drawn: Drawn[]) => words(texts(drawn).filter(({ text, x }) => /^P\d+$/.test(text) && x > 540));
/** The grey boxes that hold the artwork. */
const thumbs = (drawn: Drawn[]) =>
  drawn.filter(({ kind, width, height }) => kind === 'box' && width === 124 && height === 94);
const photos = (drawn: Drawn[]) => drawn.filter(({ kind, width, x }) => kind === 'picture' && width === 340 && x < 300);
/** Nothing off the page, and no text over another text. */
function inside(drawn: Drawn[], name: string) {
  const shown = texts(drawn).filter(({ text }) => !/^P\d+$/.test(text));
  for (const { text, x, y, width } of shown)
    assert.ok(x >= 64 && x + width <= RIGHT + 1 && y < 1700, `${name}: "${text}" is off the page`);
  for (const [index, a] of shown.entries())
    for (const b of shown.slice(index + 1))
      assert.ok(
        a.x + a.width - 1 <= b.x ||
          b.x + b.width - 1 <= a.x ||
          a.y - 1 <= b.y - b.size * 0.72 ||
          b.y - 1 <= a.y - a.size * 0.72,
        `${name}: "${a.text}" lies over "${b.text}"`,
      );
}
/** The box with the order note: its title, its lines and its edges. */
function note(drawn: Drawn[], title = 'Order note') {
  const head = find(drawn, title);
  const box = required(
    drawn.findLast(
      ({ kind, y, height, width }) =>
        kind === 'box' && width === 1112 && y < head.y && y + height > head.y && height > 40,
    ),
  );
  const lines = texts(drawn).filter(({ y }) => y > head.y && y < box.y + box.height);
  for (const { text, x, y, width } of lines)
    assert.ok(x >= box.x + 12 && x + width <= box.x + box.width - 11 && y < box.y + box.height, `"${text}" in the box`);
  return { lines, box };
}

test('a sheet gives every product its own page: variants, quantities, total, then each side', {
  timeout: 60000,
}, async (t) => {
  const { print } = await printer(t);
  const sizes = Array.from({ length: 21 }, (_, index): [string, number] => [
    `Navy / ${index + 1}`,
    [1, 11, 7, 1250, 48][index % 5] ?? 1,
  ]);
  const pages = await print(
    order([
      {
        title: 'Shirt',
        variants: sizes,
        sides: [
          ['Front', [{ name: 'Chest', y: 0.08 }]],
          ['Back', [{}]],
        ],
      },
      { title: 'Bag', variants: [[null, 25]], sides: [['Front', [{ unmeasured: true }, { missing: true }]]] },
    ]),
  );
  assert.equal(pages.length, 3, 'the list of 21 variants, the two sides of the shirt, the bag');
  const [list, sides, bag] = pages as [Drawn[], Drawn[], Drawn[]];

  // The list: a row per variant, and every quantity and the total end on the edge under "Quantity".
  const hold = 'Hold: artwork needed';
  assert.deepEqual(words(list).slice(0, 6), ['#1048', 'Oct 12, 2026', hold, '1. Shirt', 'Variant', 'Quantity']);
  const quantities = [...sizes.map(([name]) => name), 'Total'].map((name) => {
    const row = find(list, name);
    return required(texts(list).find(({ x, y }) => x > 700 && Math.abs(y - row.y) < 2));
  });
  assert.deepEqual(
    quantities.map(({ text }) => text),
    [...sizes.map(([, quantity]) => quantity.toLocaleString('en')), '5,269'],
  );
  const edge = (drawn: Drawn) => Math.round(drawn.x + drawn.width);
  assert.equal(edge(find(list, 'Quantity')), RIGHT - 12);
  for (const quantity of quantities)
    assert.ok(Math.abs(edge(quantity) - (RIGHT - 12)) <= 3, `${quantity.text} ends at ${edge(quantity)}`);
  assert.equal(thumbs(list).length, 0, 'a side that doesn’t fit starts on the next page');

  // Its sides: the total again, and nothing of a side stands above its title, also not a number at the photo's top.
  assert.deepEqual(words(sides).slice(3, 6), ['1. Shirt (continued)', 'Total', '5,269']);
  for (const [title, next] of [
    ['Front', 'Back'],
    ['Back', undefined],
  ] as const) {
    const from = sides.indexOf(find(sides, title));
    const own = sides.slice(from + 1, next && sides.indexOf(find(sides, next)));
    assert.ok(own.length > 8, `${title} has a photo and a print`);
    for (const { kind, text, y, size } of own) {
      const top = kind === 'text' ? y - size * 0.72 : y;
      assert.ok(top > required(sides[from]).y, `${kind} ${text} at ${top} is above ${title}`);
    }
  }
  assert.deepEqual(listed(sides), ['P1', 'P2']);
  const chest = words(sides).slice(words(sides).indexOf('Chest'));
  assert.deepEqual(chest.slice(0, 7), [
    'Chest',
    'Method: ',
    'Embroidery',
    'Decoration size: ',
    'Large',
    'Artwork size: ',
    '8.6 × 8.6 cm',
  ]);

  // A product without variants has no list, only its total.
  assert.deepEqual(words(bag).slice(3, 7), ['2. Bag', 'Total', '25', 'Front']);
  assert.equal(words(bag).includes('Variant'), false);
  assert.match(words(bag).join(' '), /Artwork size: {2}Not measured\. Check the size\./);
  // The hold of the missing artwork is on top of every page, and beside the print itself.
  for (const drawn of pages) assert.ok(words(drawn).includes(hold));
  assert.equal(words(bag).filter((text) => text === hold).length, 2);
  assert.ok(words(bag).includes('Missing'));
});

test('what is refunded or removed gets no page and no photo, and no total counts it', { timeout: 60000 }, async (t) => {
  const { print } = await printer(t);
  const shirt: Product = {
    title: 'Shirt',
    variants: [
      ['White / S', 2],
      ['White / M', 1],
      ['Black / XL', 1],
    ],
    sides: [['Front', [{ name: 'Chest' }]]],
  };
  /** The black shirt has its own photo; `counts` are per product and variant. */
  const refunded = (counts: number[][], change: Partial<PurchaseView> = {}, edited = false) => {
    const purchase = order([shirt, mug], change);
    for (const [product, group] of purchase.groups.entries()) {
      const lines = purchase.lines.filter(({ productId }) => productId === group.productId);
      for (const [index, count] of required(counts[product]).entries())
        for (const entry of [required(group.variants[index]), required(lines[index])])
          if (edited) entry.quantity -= count;
          else if (count) entry.refundedQuantity = count;
    }
    const [group] = purchase.groups;
    const geometry = required(group).geometry as { views: { variantImages: unknown[] }[] };
    required(geometry.views[0]).variantImages = [
      { variantId: '3', image: { revisionId: 'black', width: 100, height: 100 } },
    ];
    required(group).imageUrls.black = 'https://private.example/black.png';
    return purchase;
  };
  const seen = (pages: Drawn[][]) =>
    pages.map((drawn) => {
      const all = words(drawn);
      const names = all.slice(all.indexOf('Front') + 1, all.indexOf('Front') + 2);
      return [all.find((text) => /^\d\. /.test(text)), all[all.indexOf('Total') + 1], names[0], photos(drawn).length];
    });
  const whole = await print(refunded([[0, 0, 0], [0]]));
  assert.deepEqual(seen(whole), [
    ['1. Shirt', '4', 'White', 2],
    ['2. Mug', '2', 'P1', 1],
  ]);

  // The black shirt went off: only the white one is shown, and the list still says what happened.
  const color = await print(refunded([[0, 0, 1], [0]]));
  assert.deepEqual(seen(color), [
    ['1. Shirt', '3', 'White', 1],
    ['2. Mug', '2', 'P1', 1],
  ]);
  const list = words(required(color[0]));
  assert.deepEqual(list.slice(list.indexOf('Black / XL')).slice(0, 3), ['Black / XL', '1 refunded or removed', '0']);

  const size = await print(refunded([[0, 1, 1], [0]]));
  assert.deepEqual(seen(size)[0], ['1. Shirt', '2', 'White / S', 1]);

  // A whole design: the other one keeps its number.
  assert.deepEqual(seen(await print(refunded([[2, 1, 1], [0]]))), [['2. Mug', '2', 'P1', 1]]);

  // Removed by an edit in Shopify, which leaves its own counts.
  const edited = await print(refunded([[0, 0, 1], [2]], { orderEditedAt: '2026-10-13T12:00:00.000Z' }, true));
  assert.deepEqual(seen(edited), [['1. Shirt', '3', 'White', 1]]);

  // Nothing left at all: every design stays, held and marked.
  const nothing = await print(refunded([[2, 1, 1], [2]], { financialStatus: 'REFUNDED' }));
  assert.deepEqual(
    seen(nothing).map(([title, total]) => [title, total]),
    [
      ['1. Shirt', '0'],
      ['2. Mug', '0'],
    ],
  );
  for (const drawn of nothing) {
    assert.ok(words(drawn).some((text) => text.startsWith('Hold: ')));
    assert.ok(words(drawn).includes('Refunded or removed: don’t make'));
  }
});

test('a side stays on one page; only more prints than a page holds show it again on the next', {
  timeout: 60000,
}, async (t) => {
  const { print } = await printer(t);
  const bag = (count: number): Product => ({
    ...mug,
    title: 'Bag',
    sides: [['Front', Array.from({ length: count }, () => ({}))]],
  });
  const four = await print(order([bag(4)]));
  assert.equal(four.length, 1);
  assert.deepEqual(listed(required(four[0])), ['P1', 'P2', 'P3', 'P4']);
  assert.equal(photos(required(four[0])).length, 1);

  const seven = await print(order([bag(7)]));
  assert.equal(seven.length, 2);
  assert.deepEqual(seven.map(listed), [['P1', 'P2', 'P3', 'P4', 'P5', 'P6'], ['P7']]);
  for (const [index, drawn] of seven.entries()) {
    assert.equal(photos(drawn).length, 1, 'the photo is beside its prints');
    assert.ok(words(drawn).includes(index ? 'Front (continued)' : 'Front'));
  }

  // Four prints fit on a page, but not under this list: the whole side moves.
  const long = {
    ...bag(4),
    variants: Array.from({ length: 16 }, (_, index): [string, number] => [`Size ${index}`, 1]),
  };
  const moved = await print(order([long]));
  assert.deepEqual(moved.map(listed), [[], ['P1', 'P2', 'P3', 'P4']]);
  assert.equal(words(required(moved[1])).includes('Front (continued)'), false);
});

test('names above a photo and a sheet without a photo go on over the next page', { timeout: 90000 }, async (t) => {
  const { print } = await printer(t);
  // The most variants of one design, each with a very long name.
  const variants = Array.from({ length: 32 }, (_, index): [string, number] => [
    `${'Organic cotton with a brushed inside '.repeat(5)}/ ${index < 28 ? 'Navy' : 'White'} ${index + 1}`,
    1,
  ]);
  const long = order([{ title: 'Shirt', variants, sides: [['Front', [{}]]] }]);
  const group = required(long.groups[0]);
  const geometry = readGeometry(group.geometry);
  const front = required(geometry.views[0]);
  const image = { revisionId: 'white', width: 100, height: 100 };
  const white = variants.slice(28).map((_, index) => ({ variantId: String(29 + index), image }));
  const sheet = await print({
    ...long,
    groups: [
      {
        ...group,
        geometry: { ...geometry, views: [{ ...front, variantImages: white }] },
        imageUrls: { ...group.imageUrls, white: 'https://private.example/white.png' },
      },
    ],
  });
  const names = sheet.flatMap((drawn) => {
    // Without the page number.
    const own = texts(drawn).filter(({ y }) => y < 1650);
    const start = own.findIndex(({ text }) => text.startsWith('Front'));
    return start < 0 ? [] : words(own.slice(start)).filter((text) => !text.startsWith('Front'));
  });
  for (const [name] of variants) assert.ok(names.join(' ').includes(name), `${name} stands above its photo`);
  assert.equal(sheet.flatMap(photos).length, 2, 'each photo is there');
  assert.deepEqual(sheet.flatMap(listed), ['P1', 'P1']);
  assert.ok(sheet.every((drawn) => words(drawn).includes('Total') || words(drawn).includes('Variant')));

  // Without a photo, the heading, the reason and the first print stay together above the bottom margin.
  const sizes = (count: number) => Array.from({ length: count }, (_, index): [string, number] => [`Size ${index}`, 1]);
  for (const count of [25, 26, 27, 28]) {
    const plain = order([{ title: 'Shirt', variants: sizes(count), sides: [['Front', [{}]]] }]);
    const drawn = await print({ ...plain, groups: plain.groups.map((group) => ({ ...group, geometry: null })) });
    const last = required(drawn.at(-1));
    assert.equal(drawn.length, 2, `${count} variants`);
    assert.ok(words(last).includes('Decoration instructions') && words(last).includes('Total'));
    assert.equal(thumbs(last).length, 1);
  }
});

test('long names stay on the page and apart', { timeout: 60000 }, async (t) => {
  const { print } = await printer(t);
  const word = 'Lebensmittelgeeignetespezialbeschichtungen';
  const pages = await print(
    order(
      [
        {
          title: `Emaillierte Campingtasse mit Edelstahlrand, Deckel und Geschenkverpackung ${word} ${word}`,
          variants: [
            [`${word}${word}${word} / ${'W'.repeat(70)}`, 1_000_000],
            [word, 1],
          ],
          sides: [[`Seitenansicht ${word}`, [{ name: `${word} innen links`, unmeasured: true }, {}]]],
        },
      ],
      { orderName: `#${'W'.repeat(60)}` },
    ),
  );
  // `print` checked that nothing is off the page or over other text; all of it must be there too.
  const all = pages.flatMap(words).join('').replace(/\s/g, '');
  for (const text of [
    `${word}${word}${word}/${'W'.repeat(70)}`,
    '1,000,000',
    '1,000,001',
    `Seitenansicht${word}`,
    `${word}innenlinks`,
  ])
    assert.ok(all.includes(text), text);
  assert.ok(all.includes(`#${'W'.repeat(60)}`), 'an order name that is cut at the top stands in full below');
});

test('a too small image is named under its size, without a hold', { timeout: 60000 }, async (t) => {
  const { print } = await printer(t);
  const note = 'Low resolution';
  // The image prints 8.55 cm wide: 243 pixels are 72 per inch, 337 are 100.
  const prints = [{ pixels: 242 }, { pixels: 243 }, { pixels: 40, unmeasured: true }, {}];
  const [drawn] = await print(order([{ ...mug, sides: [['Front', prints]] }]));
  const all = words(required(drawn));
  assert.equal(all.filter((text) => text === note).length, 1);
  const from = all.indexOf(note);
  assert.equal(all[from - 1], '8.6 × 8.6 cm');
  assert.match(all.slice(from + 1, from + 4).join(' '), /^242 × 242 px\. For a sharp print: at least 337 × 337 px\./);
  assert.equal(
    all.some((text) => text.startsWith('Hold')),
    false,
  );
  const missing = await print(order([{ ...mug, sides: [['Front', [{ pixels: 40, missing: true }]]] }]));
  assert.equal(words(required(missing[0])).includes(note), false, 'no file, no label');
});

test('the order note stands once, in its box, as the customer typed it', { timeout: 90000 }, async (t) => {
  const { print, asked } = await printer(t);
  const noted = async (orderNote: string) => note(required((await print(order([mug], { orderNote })))[0]));

  const held = await print(
    order([mug, mug], {
      orderNote: 'Needed for Friday.\n\nCall us first.',
      financialStatus: 'PENDING',
      firstPaidAt: null,
    }),
  );
  const [first, second] = held as [Drawn[], Drawn[]];
  const hold = 'Hold: check payment and refund records in Shopify';
  assert.deepEqual(words(first).slice(2, 7), [hold, 'Order note', 'Needed for Friday.', 'Call us first.', '1. Mug']);
  assert.equal(find(first, hold).color, '#ffffff');
  assert.deepEqual(words(second).slice(2, 4), [hold, '2. Mug'], 'the note is on the first page only');
  assert.deepEqual([...new Set(asked)].sort(), ['?note=1&pixels=1', '?pixels=1']);

  assert.equal((await print(order([mug], { orderNote: ' \n ' }))).flatMap(words).includes('Order note'), false);
  const unread = 'Order note not loaded. Check Shopify.';
  for (const orderNote of [null, undefined]) {
    const [drawn] = await print({ ...order([mug]), orderNote });
    assert.deepEqual(words(note(required(drawn)).lines), [unread], 'not read, or a server from before the note');
  }

  const html = '<b>Bold</b> <img src=x onerror=alert(1)> &amp;';
  assert.deepEqual(words((await noted(html)).lines), [html]);

  // 300 characters, an emoji of several code points counts as one and is never halved.
  const family = '👨‍👩‍👧‍👦';
  const typical = `${'word '.repeat(59)}${family.repeat(5)}`;
  const exact = await noted(typical);
  assert.equal(words(exact.lines).join(' '), typical);
  const longer = words((await noted(`${typical}${family}`)).lines);
  assert.equal(longer.pop(), 'Read the full note in Shopify.');
  assert.equal(longer.join(' '), `${typical}…`);

  const full = words((await noted(`${'a\n'.repeat(11)}aa${family.repeat(250)}`)).lines).at(-2);
  assert.equal(full?.replaceAll(family, ''), 'aa…', 'also where the last line is full');

  assert.ok((await noted('W'.repeat(299))).lines.length > 1, 'a word as long as the note');
  const lines = await noted(Array.from({ length: 100 }, (_, index) => index % 10).join('\n'));
  assert.equal(lines.lines.length, 13, 'many short lines leave room for the order');
  assert.equal(lines.lines.at(-1)?.text, 'Read the full note in Shopify.');

  const chinese = '请在星期五之前送达，每件衬衫单独包装，并在袋子上注明尺码。';
  assert.equal(words((await noted(chinese.repeat(5))).lines).join(''), chinese.repeat(5));
  const arabic = 'يرجى التسليم قبل يوم الجمعة وتغليف كل قميص على حدة.';
  const typed = await noted(`${Array(4).fill(arabic).join(' ')}\r\nThanks!`);
  assert.deepEqual(
    [...new Set(typed.lines.map(({ rtl }) => rtl))],
    [true, false],
    'each paragraph in its own direction',
  );
  assert.equal(words(typed.lines).join(' '), `${Array(4).fill(arabic).join(' ')} Thanks!`);
});

test('a changed order note refuses the download; a note that can’t be read does not', { timeout: 60000 }, async (t) => {
  const { page, pdf, open, change } = await printer(t);
  const printed = order([mug], { orderNote: 'Blue ribbon' });
  await open(printed);
  change({ ...printed, orderNote: null });
  const downloaded = page.waitForEvent('download', { timeout: 15000 });
  await pdf.click();
  assert.match((await downloaded).suggestedFilename(), /1048\.pdf$/);
  change({ ...printed, orderNote: 'Red ribbon' });
  await pdf.click();
  await page.getByText('The order changed. Try again to prepare the latest sheet.', { exact: true }).waitFor();
});
