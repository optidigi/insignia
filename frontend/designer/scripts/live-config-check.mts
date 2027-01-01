import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const temporary = await mkdtemp(join(tmpdir(), 'insignia-live-config-'));
after(() => rm(temporary, { recursive: true, force: true }));

import { build } from 'esbuild';

async function moduleFor(file: string) {
  const result = await build({
    entryPoints: [new URL(`../src/${file}`, import.meta.url).pathname],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const first = result.outputFiles[0];
  if (!first) throw new Error('Missing module');
  const output = join(temporary, file.replace(/[^a-zA-Z0-9_-]/g, '_') + '.mjs');
  await writeFile(output, first.text);
  return import(pathToFileURL(output).href);
}
const live = (await moduleFor('live-config.ts')) as typeof import('../src/live-config');
const models = (await moduleFor('model.ts')) as typeof import('../src/model');
const quote = (await moduleFor('quote-review.ts')) as typeof import('../src/quote-review');
function fixture(): import('../src/live-config').PublishedDesignerSource {
  return {
    productId: '11',
    options: [],
    revisionId: 'rev-one',
    contentHash: 'a'.repeat(64),
    shopCurrency: 'EUR',
    title: 'Shirt',
    selectedSetup: {
      version: 'selected-product-setup-v1',
      methodBindings: {},
      product: {
        id: '11',
        title: 'Shirt',
        images: [
          { id: 'photo', url: 'https://assets.example.test/frozen.png', width: 1000, height: 1000, alt: 'Shirt' },
        ],
        methods: [{ id: 'print:one', name: 'Print', pricing: 'fixed', amount: '3.50' }],
        views: [
          {
            id: 'view:front',
            name: 'Front',
            imageUrl: 'https://assets.example.test/frozen.png',
            imageWidth: 1000,
            imageHeight: 1000,
            placements: [
              {
                id: 'front:chest',
                name: 'Chest',
                rect: { centerX: 0.5, centerY: 0.5, width: 0.4, height: 0.4 },
                widthCm: '20',
                heightCm: '20',
                methodIds: ['print:one'],
                sizes: [{ id: 'size:small', name: 'Small', widthPercent: '50', prices: {} }],
                logoLaterAllowed: true,
                customPlacementAllowed: true,
                movementRect: { centerX: 0.5, centerY: 0.5, width: 0.6, height: 0.6 },
              },
            ],
          },
        ],
      },
    },
    geometry: {
      version: 'm5-geometry-v1',
      views: [
        {
          id: 'view:front',
          image: { revisionId: 'photo', width: 1000, height: 1000 },
          variantImages: [],
          placements: [{ id: 'front:chest', rect: { centerX: 0.5, centerY: 0.5, width: 0.4, height: 0.4 } }],
        },
      ],
      steps: [
        {
          id: 'front:chest:size:small',
          widthFraction: 0.5,
          heightFraction: 0.5,
          physicalMm: { width: 100, height: 100 },
        },
      ],
    },
    imageUrls: { photo: 'https://assets.example.test/frozen.png' },
    placements: [{ id: 'front:chest', allowedStepIds: ['front:chest:size:small'] }],
    variants: [
      {
        id: '101',
        label: 'Blue / S',
        available: true,
        selectedOptions: [
          { name: 'Color', value: 'Blue' },
          { name: 'Size', value: 'S' },
        ],
        baseUnitMinor: '2000',
      },
      {
        id: '102',
        label: 'Blue / L',
        available: true,
        selectedOptions: [
          { name: 'Color', value: 'Blue' },
          { name: 'Size', value: 'L' },
        ],
        baseUnitMinor: '2500',
      },
    ],
    decorationPrices: [
      { placementId: 'front:chest', methodId: 'print:one', stepId: 'front:chest:size:small', minor: '350' },
    ],
  };
}
test('real Designer mapping uses stable reversible identities, real sparse Shopify tuples and exact publication prices', () => {
  const mapped = live.buildPublishedDesigner(fixture(), { locale: 'nl-NL', storeName: 'Store' });
  const position = mapped.config.positions[0];
  assert(position);
  assert.match(position.id, /^[a-zA-Z0-9_-]+$/);
  assert.equal(position.id, live.designerAlias('front:chest'));
  assert.equal(position.methodSizePrices?.[live.designerAlias('print:one')]?.[0], 350);
  assert.deepEqual(position.dimensions, [10], 'calibrated100mm is displayed as10cm, never50percent as50cm');
  assert.deepEqual(
    mapped.config.variantMatrix?.map((cell) => cell.variantId),
    ['101', '102'],
  );
  const desired = mapped.desired({
    id: 'design-one',
    prints: [
      {
        id: position.id,
        method: live.designerAlias('print:one'),
        size: 0,
        artworkId: 'later',
        position: { x: 52, y: 48 },
      },
    ],
    quantities: {},
    variants: [{ variantId: '101', quantity: 2 }],
  });
  assert.equal(desired.design.placements[0]?.placementId, 'front:chest');
  assert.equal(desired.design.placements[0]?.stepId, 'front:chest:size:small');
  assert.deepEqual(desired.design.placements[0]?.position, { xMicros: 520000, yMicros: 480000 });
});
test('differing variant base prices produce the actual total while old demo configs retain their price model', () => {
  const mapped = live.buildPublishedDesigner(fixture(), { locale: 'en', storeName: 'Store' });
  const model = models.createProductModel(mapped.config);
  const position = mapped.config.positions[0];
  assert(position);
  const prints = [{ id: position.id, method: position.methodIds[0]!, size: 0, artworkId: 'later' }];
  const quantities = Object.fromEntries(
    mapped.config.variantMatrix!.map((cell, index) => [`${cell.rowId}:${cell.columnId}`, index + 1]),
  );
  assert.equal(model.totalPrice(prints, quantities), 2350n + 2850n * 2n);
  // The largest cart of the dearest item is far above the safe integers.
  const largest = structuredClone(mapped.config);
  largest.maxQuantity = 500_000;
  const [first] = largest.variantMatrix!;
  assert(first);
  largest.variantBasePrices![first.variantId] = 99_999_999_999;
  assert.equal(
    models.createProductModel(largest).totalPrice([], { [`${first.rowId}:${first.columnId}`]: 500_000 }),
    49_999_999_999_500_000n,
  );
  assert.deepEqual(model.basePriceRange(quantities), [2000, 2500]);
  const malformed = fixture();
  malformed.variants[0]!.baseUnitMinor = '9007199254740992';
  assert.throws(() => live.buildPublishedDesigner(malformed, { locale: 'en', storeName: 'Store' }), /display amount/);
});
test('quote review formatting keeps exact cents beyond numeric precision', () => {
  const euros = { currency: 'EUR', exponent: 2 };
  assert.equal(quote.reviewMoney(euros, '900719925474099199', 'en-US'), '€9,007,199,254,740,991.99');
  assert.equal(quote.reviewMoney(euros, '-25', 'en-US'), '-€0.25');
  assert.equal(quote.reviewMoney({ currency: 'JPY', exponent: 0 }, '1500', 'en-US'), '¥1,500');
});

test('a published product in any currency shows its configured prices with that currency’s decimals', () => {
  const shown = (shopCurrency: string) => {
    const mapped = live.buildPublishedDesigner({ ...fixture(), shopCurrency }, { locale: 'en', storeName: 'Store' });
    return models.createProductModel(mapped.config).money(2500).replace(/\s/g, ' ');
  };
  assert.equal(shown('GBP'), '£25.00');
  assert.equal(shown('JPY'), '¥2,500');
  assert.equal(shown('KWD'), 'KWD 2.500');
  assert.equal(shown('HUF'), 'HUF 25.00');
  assert.throws(() => shown('XXX'));
});

test('quote review adds base subtotals and shows the signed difference including setup and credits', () => {
  assert.deepEqual(
    quote.quoteReviewBreakdown({
      currency: 'EUR',
      exponent: 2,
      customizedQuantity: 3,
      totalMinor: '975',
      groups: [
        { id: 'one', quantity: 1, baseTotalMinor: '400', totalMinor: '475' },
        { id: 'two', quantity: 2, baseTotalMinor: '600', totalMinor: '500' },
      ],
    }),
    { base: '1000', customization: '-25' },
  );
});

test('the open design keeps the quote’s own amounts beside the whole cart, unless it shares a group', () => {
  const review = {
    currency: 'EUR',
    exponent: 2,
    customizedQuantity: 4,
    totalMinor: '3334',
    currentGroupId: 'open',
    groups: [
      { id: 'open', quantity: 3, baseTotalMinor: '2000', totalMinor: '2334' },
      { id: 'free', quantity: 1, baseTotalMinor: '1000', totalMinor: '1000' },
    ],
  };
  const open = quote.openDesignReview(review, 3);
  assert.deepEqual([open.totalMinor, open.customizedQuantity], ['2334', 3]);
  assert.deepEqual(quote.quoteReviewBreakdown(open), { base: '2000', customization: '334' });
  const free = quote.openDesignReview({ ...review, currentGroupId: 'free' }, 1);
  assert.deepEqual(quote.quoteReviewBreakdown(free), { base: '1000', customization: '0' });
  assert.equal(BigInt(open.totalMinor ?? 0) + BigInt(free.totalMinor ?? 0), BigInt(review.totalMinor));
  assert.equal(quote.openDesignReview(review, 1), review);
});

test('each print shows its price only when the prices make up exactly the amount of the quote', () => {
  const priced = (quantity: number, prints: number[], charged: number, quoted = quantity) =>
    quote.pricedQuantity(
      {
        currency: 'EUR',
        exponent: 2,
        totalMinor: String(1000 * quoted + charged),
        customizedQuantity: quoted,
        groups: [{ id: 'open', quantity: quoted, baseTotalMinor: String(1000 * quoted) }],
      },
      quantity,
      prints,
    );
  assert.equal(priced(1, [500], 500), 1);
  assert.equal(priced(25, [500, 0, 1250, 99, 700, 1], 25 * 2550), 25);
  assert.equal(priced(2, [0], 0), 2);
  assert.equal(priced(25, [500, 700], 25 * 1200 + 1), undefined);
  assert.equal(priced(25, [500, 700], 25 * 1200 - 1), undefined);
  assert.equal(priced(2, [500], 5 * 500, 5), undefined);
  assert.equal(priced(2, [0], 0, 5), undefined);
  assert.equal(quote.pricedQuantity(undefined, 1, [0]), undefined);
});

test('merchant variant photo groups choose real row axes, captured photos and aligned placement geometry', () => {
  const source = fixture();
  assert(source.selectedSetup);
  const product = source.selectedSetup.product;
  product.images.push(
    { id: 'small-photo', url: 'https://assets.example.test/small.png', width: 1000, height: 1000, alt: 'Small' },
    { id: 'large-photo', url: 'https://assets.example.test/large.png', width: 1000, height: 1000, alt: 'Large' },
  );
  product.variantPhotos = {
    options: [
      {
        id: 'size-option',
        name: 'Size',
        values: [
          { id: 'small', label: 'S' },
          { id: 'large', label: 'L' },
        ],
      },
    ],
    variants: [
      { id: '101', optionValues: { 'size-option': 'small' } },
      { id: '102', optionValues: { 'size-option': 'large' } },
    ],
    groupingOptionIds: ['size-option'],
    assignments: [],
  };
  source.geometry = {
    version: 'm5-geometry-v1',
    views: [
      {
        id: 'view:front',
        image: { revisionId: 'photo', width: 1000, height: 1000 },
        variantImages: [
          { variantId: '101', image: { revisionId: 'small-photo', width: 1000, height: 1000 } },
          { variantId: '102', image: { revisionId: 'large-photo', width: 1000, height: 1000 } },
        ],
        placements: [
          {
            id: 'front:chest',
            rect: { centerX: 0.5, centerY: 0.5, width: 0.4, height: 0.4 },
            variantOverrides: [{ variantId: '102', rect: { centerX: 0.6, centerY: 0.5, width: 0.2, height: 0.2 } }],
          },
        ],
      },
    ],
    steps: [
      {
        id: 'front:chest:size:small',
        widthFraction: 0.5,
        heightFraction: 0.5,
        physicalMm: { width: 100, height: 100 },
      },
    ],
  };
  source.imageUrls = {
    photo: 'https://captured.example.test/shared.png',
    'small-photo': 'https://captured.example.test/small.png',
    'large-photo': 'https://captured.example.test/large.png',
  };
  const mapped = live.buildPublishedDesigner(source, { locale: 'en', storeName: 'Store' });
  assert.equal(mapped.config.optionPresentation?.rowOption.label, 'Size');
  const large = mapped.config.colors.find((row) => row.name === 'L');
  assert(large);
  // The next step doesn't wait for a photo whose shape is known.
  assert.deepEqual(large.imageAspects, { [live.designerAlias('view:front')]: 1 });
  const model = models.createProductModel(mapped.config, 'en', large.id);
  assert.equal(model.imageFor(large.id, live.designerAlias('view:front')), 'https://captured.example.test/large.png');
  assert.equal(model.positionFor(live.designerAlias('front:chest')).x, 60);
  assert.equal(model.positionFor(live.designerAlias('front:chest')).width, 10);
});

test('deferred placement identity is stable and independent, and original identities survive new editing sessions', () => {
  const source = fixture();
  const placement = source.selectedSetup!.product.views[0]!.placements[0]!;
  source.selectedSetup!.product.views[0]!.placements.push({ ...placement, id: 'back', name: 'Back' });
  source.placements.push({ id: 'back', allowedStepIds: ['back:small'] });
  source.geometry!.views[0]!.placements.push({ ...source.geometry!.views[0]!.placements[0]!, id: 'back' });
  source.geometry!.steps.push({
    id: 'back:small',
    widthFraction: 0.5,
    heightFraction: 0.25,
    physicalMm: { width: 50, height: 25 },
  });
  source.selectedSetup!.product.views[0]!.placements[1]!.sizes = [
    { id: 'small', name: 'Small', widthPercent: '50', heightPercent: '25', prices: {} },
  ];
  source.decorationPrices!.push({ placementId: 'back', methodId: 'print:one', stepId: 'back:small', minor: '350' });
  const mapped = live.buildPublishedDesigner(source, { locale: 'en', storeName: 'Store' });
  const design = {
    id: 'new-design',
    prints: mapped.config.positions.map((position) => ({
      id: position.id,
      method: position.methodIds[0]!,
      size: 0,
      artworkId: 'later',
    })),
    quantities: {},
    variants: [{ variantId: '101', quantity: 1 }],
  };
  const first = mapped.desired(design),
    retry = mapped.desired(design);
  assert.deepEqual(first, retry);
  const intents = first.design.placements.map((placement) =>
    placement.artwork.kind === 'deferred' ? placement.artwork.intentId : '',
  );
  assert.equal(new Set(intents).size, 2);
  assert(intents.every((id) => id.length <= 128));
  const original = structuredClone(first);
  original.design.placements[0]!.artwork = { kind: 'deferred', intentId: 'original-intent' };
  const restored = mapped.restore(original, 'different-editor-session');
  assert.deepEqual(mapped.desired(restored).design, original.design);
});

test('published Designer preserves validated Shopify swatches through its public configuration boundary', async () => {
  const { BuyerConfigSchema } = await import('@insignia/contracts');
  const source = fixture();
  source.variants = BuyerConfigSchema.shape.variants.parse(
    source.variants.map((variant) => ({
      ...variant,
      selectedOptions: variant.selectedOptions?.map((option) =>
        option.name === 'Color' ? { ...option, swatch: { color: '#123456' } } : option,
      ),
    })),
  );
  const config = live.buildPublishedDesigner(source, { locale: 'en-GB', storeName: 'Store' }).config;
  assert.equal(config.optionPresentation?.rowOption.display, 'swatch');
  assert.equal(config.colors[0]?.hex, '#123456');
  assert.deepEqual(
    config.variantMatrix?.map((cell) => cell.variantId),
    ['101', '102'],
  );
  assert.throws(() =>
    BuyerConfigSchema.shape.variants.parse([
      {
        ...source.variants[0],
        selectedOptions: [{ name: 'Color', value: 'Blue', swatch: { color: 'url(https://example.test)' } }],
      },
    ]),
  );
});
