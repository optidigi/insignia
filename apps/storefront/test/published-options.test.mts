import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createAdminTranslator } from '@insignia/ui-localization/admin';
import { createCustomerTranslator } from '@insignia/ui-localization/customer';
import { build } from 'esbuild';
import { productionArtworkSize } from '../../../frontend/admin/src/shared/production-sheet.ts';
import { printedSizeText } from '../../../frontend/designer/src/printed-size.ts';
import type { BuyerConfig } from '../src/buyer.ts';

const compiled = await build({
    entryPoints: [new URL('../src/designer/published.ts', import.meta.url).pathname],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  }),
  output = compiled.outputFiles[0];
assert(output);
const directory = await mkdtemp(join(tmpdir(), 'insignia-canonical-'));
await writeFile(join(directory, 'published.mjs'), output.text);
const { buildBuyerDesigner } = (await import(
  pathToFileURL(join(directory, 'published.mjs')).href
)) as typeof import('../src/designer/published.ts');
await rm(directory, { recursive: true, force: true });
function fixture(): BuyerConfig {
  return {
    version: 'm7-config-v1',
    productId: '111',
    revisionId: 'revision',
    contentHash: 'a'.repeat(64),
    methods: [{ id: 'print', label: 'Print' }],
    placements: [
      { id: 'front', label: 'Front', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: true },
    ],
    steps: [{ id: 'small', label: 'Small' }],
    options: [
      {
        id: 'packing',
        label: 'Packaging',
        values: [
          { id: 'plain', label: 'Plain' },
          { id: 'gift', label: 'Gift wrap' },
        ],
      },
    ],
    variants: [
      {
        id: '222',
        label: 'Blue / M',
        available: true,
        selectedOptions: [
          { name: 'Color', value: 'Blue' },
          { name: 'Size', value: 'M' },
        ],
        baseUnitMinor: '2000',
      },
    ],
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
    imageUrls: { photo: 'https://example.test/photo.png' },
    ready: true,
    title: 'Shirt',
    shopCurrency: 'USD',
    decorationPrices: [{ placementId: 'front', methodId: 'print', stepId: 'small', minor: '350' }],
  };
}
test('older Lean publication uses actual retained facts in new Designer and preserves production choices exactly', () => {
  const source = fixture(),
    mapped = buildBuyerDesigner(source, { locale: 'en', storeName: 'Store' });
  assert.equal(mapped.config.positions[0]?.dimensions[0], 5);
  assert.equal(mapped.config.productionOptions?.[0]?.label, 'Packaging');
  const saved = {
    productId: '111',
    configRevisionId: 'old',
    revisionContentHash: 'b'.repeat(64),
    design: {
      placements: [
        {
          placementId: 'front',
          methodId: 'print',
          stepId: 'small',
          artwork: { kind: 'deferred' as const, intentId: 'old-intent' },
        },
      ],
      options: [{ optionId: 'packing', valueId: 'gift' }],
    },
    variants: [{ variantId: '222', quantity: 2 }],
  };
  const restored = mapped.restore(saved, 'owned-design');
  const desired = mapped.desired(restored);
  assert.deepEqual(desired.design.options, saved.design.options);
  assert.deepEqual(desired.variants, saved.variants);
  assert.equal(desired.design.placements[0]?.stepId, 'small');
  assert.equal(desired.configRevisionId, 'revision');
  const renamed = fixture();
  renamed.variants[0]!.label = 'New label';
  assert.equal(
    buildBuyerDesigner(renamed, { locale: 'en', storeName: 'Store' }).config.colors[0]?.id,
    mapped.config.colors[0]?.id,
    'variant identity survives label edits',
  );
  assert.throws(
    () =>
      mapped.restore(
        { ...saved, design: { ...saved.design, options: [{ optionId: 'packing', valueId: 'removed' }] } },
        'owned-design',
      ),
    /no longer available/,
  );
});
test('missing or ambiguous critical canonical financial facts cannot create editable defaults', () => {
  for (const change of [
    (value: BuyerConfig) => {
      value.ready = false;
    },
    (value: BuyerConfig) => delete value.shopCurrency,
    (value: BuyerConfig) => delete value.decorationPrices,
    (value: BuyerConfig) => {
      value.decorationPrices!.push({ ...value.decorationPrices![0]! });
    },
  ]) {
    const value = fixture();
    change(value);
    assert.throws(() => buildBuyerDesigner(value, { locale: 'en', storeName: 'Store' }));
  }
});

test('a product without measured sizes is offered with its relative sizes and no real ones', () => {
  const source = fixture();
  const [step] = source.geometry.steps;
  assert(step);
  const measured = buildBuyerDesigner(source, { locale: 'en', storeName: 'Store' }).config.positions[0];
  delete step.physicalMm;
  const position = buildBuyerDesigner(source, { locale: 'en', storeName: 'Store' }).config.positions[0];
  assert.deepEqual(measured?.printAreasMm, [{ width: 50, height: 50 }]);
  assert.equal(position?.printAreasMm, undefined);
  assert.deepEqual(position?.sizeLabels, ['Small']);
  assert.deepEqual(position?.sizeBounds, measured?.sizeBounds);
});

test('with photos and areas per colour the Designer shows the size on the production sheet, or none like the sheet', () => {
  const admin = createAdminTranslator('en');
  const customer = createCustomerTranslator('en');
  const locale = { t: customer.t, formatLocale: 'en' } as Parameters<typeof printedSizeText>[3];
  const sizes = (measured: boolean, artwork: { width: number; height: number }) => {
    const source = fixture();
    const [view] = source.geometry.views;
    const [step] = source.geometry.steps;
    assert(view && step);
    const variantId = source.variants[0]!.id;
    view.variantImages = [{ variantId, image: { revisionId: 'closer', width: 800, height: 1000 } }];
    view.placements[0]!.variantOverrides = [
      { variantId, rect: { centerX: 0.5, centerY: 0.5, width: 0.6, height: 0.6 } },
    ];
    source.imageUrls = { ...source.imageUrls, closer: 'https://example.test/closer.png' };
    if (measured) step.physicalMm = { width: 300, height: 240 };
    else delete step.physicalMm;
    const [position] = buildBuyerDesigner(source, { locale: 'en', storeName: 'Store' }).config.positions;
    assert(position);
    return {
      designer: printedSizeText(position, 0, artwork, locale),
      sheet: productionArtworkSize(step, artwork.width / artwork.height, admin),
    };
  };
  for (const [width, height] of [
    [300, 180],
    [500, 1000],
    [1000, 1000],
    [1777, 1000],
  ] as const) {
    const { designer, sheet } = sizes(true, { width, height });
    const numbers = (text: string | null) => (text?.match(/[\d.]+/g) ?? []).map(Number);
    const shown = numbers(designer);
    const printed = numbers(sheet);
    assert.equal(shown.length, 2, designer);
    assert.equal(printed.length, 2, `${sheet}`);
    // Half centimetres in the Designer, whole millimetres on the sheet.
    for (const side of [0, 1]) assert.ok(Math.abs(shown[side]! - printed[side]!) <= 0.3, `${designer} / ${sheet}`);
  }
  assert.equal(sizes(true, { width: 300, height: 180 }).designer, '30 × 18 cm');
  const without = sizes(false, { width: 300, height: 180 });
  assert.equal(without.designer, '');
  assert.equal(without.sheet, null);
});

test('asymmetric retained sizes, tiny geometry and missing optional previews retain exact editable production facts', () => {
  const source = fixture();
  source.imageUrls = {};
  source.geometry.steps[0]!.heightFraction = 0.25;
  source.geometry.views[0]!.placements[0]!.rect.width = 0.01;
  const mapped = buildBuyerDesigner(source, { locale: 'en', storeName: 'Store' });
  assert.equal(mapped.config.previewUnavailable, true);
  assert.deepEqual(mapped.config.positions[0]?.sizeBounds, [{ width: 0.5, maximumHeight: 7.5 }]);
  assert.deepEqual(mapped.config.colors[0]?.images, {});
  assert.deepEqual(mapped.config.positions[0]?.dimensions, [5]);
});

test('only a variant without stock is sold out, not one that the theme says this Market does not offer', () => {
  const source = fixture();
  const [first] = source.variants;
  assert.ok(first);
  source.variants = ['S', 'M', 'L'].map((size, index) => ({
    ...first,
    id: `${221 + index}`,
    label: `Blue / ${size}`,
    available: size !== 'S',
    selectedOptions: [
      { name: 'Color', value: 'Blue' },
      { name: 'Size', value: size },
    ],
  }));
  const cells = (unavailableVariantIds?: ReadonlySet<string>) =>
    buildBuyerDesigner(source, { locale: 'en', storeName: 'Store', unavailableVariantIds }).config.variantMatrix?.map(
      ({ variantId, available, soldOut }) => [variantId, available, soldOut],
    );
  assert.deepEqual(cells(), [
    ['221', false, true],
    ['222', true, undefined],
    ['223', true, undefined],
  ]);
  assert.deepEqual(cells(new Set(['221', '222'])), [
    ['221', false, true],
    ['222', false, undefined],
    ['223', true, undefined],
  ]);
});

test('a variant that the theme leaves out is not offered, unless its list may be cut off or fits nothing', () => {
  const source = fixture();
  const [first] = source.variants;
  assert.ok(first);
  const all = ['Blue', 'Red'].flatMap((color, row) =>
    ['S', 'M'].map((size, column) => ({
      ...first,
      id: `${221 + row * 2 + column}`,
      label: `${color} / ${size}`,
      selectedOptions: [
        { name: 'Color', value: color },
        { name: 'Size', value: size },
      ],
    })),
  );
  source.variants = all;
  const offered = (listed?: string[], unavailable: string[] = []) => {
    const { config } = buildBuyerDesigner(source, {
      locale: 'en',
      storeName: 'Store',
      ...(listed ? { listedVariantIds: new Set(listed) } : {}),
      unavailableVariantIds: new Set(unavailable),
    });
    return config.variantMatrix?.map(({ variantId, available }) => `${variantId}${available ? '' : ' off'}`);
  };
  const everything = ['221', '222', '223', '224'];
  assert.deepEqual(offered(['221', '222', '223']), ['221', '222', '223'], 'one size');
  assert.deepEqual(offered(['222', '223', '224']), ['222', '223', '224'], 'the first variant');
  assert.deepEqual(offered(['221', '222']), ['221', '222'], 'every size of a colour');
  assert.deepEqual(offered(['221', '222', '223', '224'], ['224']), ['221', '222', '223', '224 off'], 'sold out');
  // An older theme file has no list, and a page kept from before the product changed has one that fits nothing.
  assert.deepEqual(offered(), everything);
  assert.deepEqual(offered([]), everything);
  assert.deepEqual(offered(['901', '902']), everything);
  // Liquid lists at most 250 variants: a list that long says nothing about the variants it leaves out.
  const others = (count: number) => Array.from({ length: count }, (_, index) => `${1000 + index}`);
  assert.deepEqual(offered(['221', ...others(249)]), everything);
  assert.deepEqual(offered(['221', ...others(248)]), ['221']);
});
