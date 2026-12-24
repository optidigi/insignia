import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import type { DesignerState } from '../../../frontend/designer/src/designer-state.ts';
import type { BuyerConfig } from '../src/buyer.ts';
import { required } from './support.mts';

// The product changes while a shopper customizes it (#1301): what still fits stays, what doesn't is left out and said.
const bundle = await build({
  stdin: {
    contents:
      'export * from "../../frontend/designer/src/designer-state.ts"; export { designerAlias } from "../../frontend/designer/src/live-config.ts"; export { buildBuyerDesigner } from "./src/designer/published.ts";',
    resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const temporary = await mkdtemp(join(tmpdir(), 'insignia-product-changed-'));
after(() => rm(temporary, { recursive: true, force: true }));
const moduleFile = join(temporary, 'designer.mjs');
await writeFile(moduleFile, required(bundle.outputFiles[0]).text);
const { createDesignerState, designerReducer, followProduct, buildBuyerDesigner, designerAlias } = (await import(
  pathToFileURL(moduleFile).href
)) as typeof import('../../../frontend/designer/src/designer-state.ts') &
  typeof import('../../../frontend/designer/src/live-config.ts') &
  typeof import('../src/designer/published.ts');

const variant = (id: string, color: string, size: string) => ({
  id,
  label: `${color} / ${size}`,
  available: true,
  selectedOptions: [
    { name: 'Color', value: color },
    { name: 'Size', value: size },
  ],
  baseUnitMinor: '2000',
});
const side = (id: string) => ({
  id,
  image: { revisionId: 'photo', width: 1000, height: 1000 },
  variantImages: [],
  placements: [{ id, rect: { centerX: 0.5, centerY: 0.5, width: 0.4, height: 0.4 } }],
});
/** Front and back, printed or embroidered, small or large; blue and red shirts in S and L; wrapped or not. */
function shirt(): BuyerConfig {
  return {
    version: 'm7-config-v1',
    productId: '11',
    revisionId: 'first',
    contentHash: 'a'.repeat(64),
    title: 'Shirt',
    shopCurrency: 'EUR',
    methods: [
      { id: 'print', label: 'Print' },
      { id: 'embroidery', label: 'Embroidery' },
    ],
    placements: ['front', 'back'].map((id) => ({
      id,
      label: id,
      allowedMethodIds: ['print', 'embroidery'],
      allowedStepIds: ['small', 'large'],
      logoLaterAllowed: true,
    })),
    steps: [
      { id: 'small', label: 'Small' },
      { id: 'large', label: 'Large' },
    ],
    options: [
      {
        id: 'wrap',
        label: 'Wrapping',
        values: [
          { id: 'plain', label: 'Plain' },
          { id: 'gift', label: 'Gift' },
        ],
      },
    ],
    variants: [
      variant('101', 'Blue', 'S'),
      variant('102', 'Blue', 'L'),
      variant('103', 'Red', 'S'),
      variant('104', 'Red', 'L'),
    ],
    geometry: {
      version: 'm5-geometry-v1',
      views: [side('front'), side('back')],
      steps: [
        { id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 100, height: 100 } },
        { id: 'large', widthFraction: 0.9, heightFraction: 0.9, physicalMm: { width: 180, height: 180 } },
      ],
    },
    imageUrls: { photo: 'https://assets.example.test/photo.png' },
    decorationPrices: ['front', 'back'].flatMap((placementId) =>
      ['print', 'embroidery'].flatMap((methodId) =>
        ['small', 'large'].map((stepId) => ({ placementId, methodId, stepId, minor: '500' })),
      ),
    ),
    ready: true,
  };
}
type Mapped = ReturnType<typeof buildBuyerDesigner>;
const mapped = (source: BuyerConfig) => buildBuyerDesigner(source, { locale: 'en', storeName: 'Store' });
/** As designer.tsx derives them. */
function rulesOf({ config }: Mapped): DesignerState['rules'] {
  return {
    product: config,
    positions: config.positions,
    productionOptions: (config.productionOptions ?? []).map((option) => ({
      id: option.id,
      valueIds: option.values.map((value) => value.id),
    })),
    colorIds: config.colors.map(({ id }) => id),
    sizeIds: config.sizes.map(({ id }) => id),
    availableSizes: Object.fromEntries(config.colors.map(({ id, availableSizeIds }) => [id, availableSizeIds])),
    ...(config.variantMatrix ? { variantMatrix: config.variantMatrix } : {}),
    maxQuantity: config.maxQuantity,
    deferablePositions: config.positions.filter(({ artworkLater }) => artworkLater).map(({ id }) => id),
  };
}
const cellOf = ({ config }: Mapped, variantId: string) => {
  const cell = config.variantMatrix?.find((entry) => entry.variantId === variantId);
  return cell && `${cell.rowId}:${cell.columnId}`;
};
const before = mapped(shirt());
/** On Review: the front printed large with a logo, the back embroidered small, artwork later; 3 blue S and 2 red L. */
function customizing(): DesignerState {
  const design = {
    id: 'design',
    prints: [
      { id: designerAlias('front'), method: designerAlias('print'), size: 1, artworkId: 'logo' },
      { id: designerAlias('back'), method: designerAlias('embroidery'), size: 0, artworkId: 'later' },
    ],
    quantities: { [required(cellOf(before, '101'))]: 3, [required(cellOf(before, '104'))]: 2 },
    options: [{ optionId: designerAlias('wrap'), valueId: designerAlias('gift') }],
    variants: [
      { variantId: '101', quantity: 3 },
      { variantId: '104', quantity: 2 },
    ],
  };
  const state = createDesignerState({
    rules: rulesOf(before),
    view: required(before.config.views[0]).id,
    color: required(before.config.colors[0]).id,
    prints: [],
    active: designerAlias('front'),
    expanded: null,
    artworks: [{ id: 'logo', name: 'Logo', url: '/logo.svg', width: 30, height: 20 }],
    designerOpen: true,
    initialDesign: design,
  });
  return designerReducer(state, { type: 'step-selected', step: 2 });
}
function follow(change: (source: BuyerConfig) => void, state = customizing()) {
  const source = shirt();
  source.revisionId = 'second';
  source.contentHash = 'b'.repeat(64);
  change(source);
  const next = mapped(source);
  const followed = followProduct(state, rulesOf(next));
  const named = (alias: string, ids: string[]) => ids.find((id) => designerAlias(id) === alias);
  return {
    step: followed.step,
    said: followed.recovery.kind === 'message' && followed.recovery.reason === 'product-changed',
    prints: followed.prints.map((print) => [
      named(print.id, ['front', 'back']),
      named(print.method, ['print', 'embroidery']),
      next.config.positions.find(({ id }) => id === print.id)?.sizeLabels?.[print.size],
    ]),
    quantities: Object.fromEntries(
      (next.config.variantMatrix ?? []).flatMap(({ rowId, columnId, variantId }) =>
        followed.quantities[`${rowId}:${columnId}`] ? [[variantId, followed.quantities[`${rowId}:${columnId}`]]] : [],
      ),
    ),
    kept: Object.values(followed.quantities).reduce((total, quantity) => (total ?? 0) + (quantity ?? 0), 0),
    active: named(followed.active, ['front', 'back']),
    view: next.config.positions.find(({ view }) => view === followed.view)?.id === followed.active,
    options: Object.values(followed.productionChoices),
    state: followed,
  };
}
const front = ['front', 'print', 'Large'];
const back = ['back', 'embroidery', 'Small'];
const items = { 101: 3, 104: 2 };

test('published again without a difference for the shopper: everything stays, and nothing is said', () => {
  const same = follow(() => {});
  assert.deepEqual([same.step, same.said, same.prints, same.quantities], [2, false, [front, back], items]);
  // A change to what this shopper didn't choose is not theirs to check.
  const elsewhere = follow((source) => {
    source.variants = source.variants.filter(({ id }) => id !== '103');
    required(source.placements[0]).allowedMethodIds = ['print'];
    source.decorationPrices = required(source.decorationPrices).filter(
      ({ placementId, methodId }) => placementId !== 'front' || methodId !== 'embroidery',
    );
  });
  assert.deepEqual(
    [elsewhere.step, elsewhere.said, elsewhere.prints, elsewhere.quantities],
    [2, false, [front, back], items],
  );
});

test('a changed price keeps everything and is said, for the artwork and for the product', () => {
  for (const change of [
    (source: BuyerConfig) => {
      required(
        required(source.decorationPrices).find((price) => price.placementId === 'front' && price.stepId === 'large'),
      ).minor = '900';
    },
    (source: BuyerConfig) => {
      required(source.variants[0]).baseUnitMinor = '2500';
    },
  ]) {
    const { step, said, prints, quantities } = follow(change);
    assert.deepEqual([step, said, prints, quantities], [2, true, [front, back], items]);
  }
});

test('a removed side, method or size leaves its place empty and opens that step; nothing takes its place', () => {
  const noFront = follow((source) => {
    source.placements = source.placements.filter(({ id }) => id !== 'front');
    source.geometry.views = source.geometry.views.filter(({ id }) => id !== 'front');
    source.decorationPrices = required(source.decorationPrices).filter(({ placementId }) => placementId !== 'front');
  });
  assert.deepEqual([noFront.step, noFront.said, noFront.prints, noFront.quantities], [0, true, [back], items]);
  assert.equal(noFront.active, 'back');
  for (const change of [
    (source: BuyerConfig) => {
      source.methods = source.methods.filter(({ id }) => id !== 'print');
      for (const placement of source.placements) placement.allowedMethodIds = ['embroidery'];
      source.decorationPrices = required(source.decorationPrices).filter(({ methodId }) => methodId !== 'print');
    },
    (source: BuyerConfig) => {
      required(source.placements[0]).allowedStepIds = ['small'];
      source.decorationPrices = required(source.decorationPrices).filter(
        ({ placementId, stepId }) => placementId !== 'front' || stepId !== 'large',
      );
    },
  ]) {
    const { step, said, prints, quantities, active, view } = follow(change);
    assert.deepEqual([step, said, prints, quantities], [0, true, [back], items]);
    assert.deepEqual([active, view], ['front', true], 'the empty place is in view');
  }
});

test('a size that only moved in the list stays the size the shopper chose', () => {
  const moved = follow((source) => {
    required(source.placements[0]).allowedStepIds = ['large'];
    source.decorationPrices = required(source.decorationPrices).filter(
      ({ placementId, stepId }) => placementId !== 'front' || stepId !== 'small',
    );
  });
  assert.deepEqual([moved.step, moved.said, moved.prints], [2, false, [front, back]]);
});

test('artwork to follow leaves its side when the side no longer takes it', () => {
  const { step, said, prints, active } = follow((source) => {
    required(source.placements[1]).logoLaterAllowed = false;
  });
  assert.deepEqual([step, said, prints, active], [0, true, [front], 'back']);
});

test('a deleted variant opens the quantities without its items; a sold-out one keeps them, marked as sold out', () => {
  const deleted = follow((source) => {
    source.variants = source.variants.filter(({ id }) => id !== '104');
  });
  assert.deepEqual([deleted.step, deleted.said, deleted.prints], [1, true, [front, back]]);
  assert.deepEqual([deleted.quantities, deleted.kept], [{ 101: 3 }, 3], 'and no quantity is left behind unseen');
  const soldOut = follow((source) => {
    required(source.variants[3]).available = false;
  });
  assert.deepEqual([soldOut.said, soldOut.quantities], [true, items]);
});

test('an option value that is gone is asked again', () => {
  const { step, said, options } = follow((source) => {
    required(source.options[0]).values = required(source.options[0]).values.filter(({ id }) => id !== 'gift');
    required(source.options[0]).values.push({ id: 'ribbon', label: 'Ribbon' });
  });
  assert.deepEqual([step, said, options], [1, true, []]);
});

test('a changed product says one thing: no second line about the price, and no failed price for a new option', () => {
  const dearer = (source: BuyerConfig) => {
    required(source.variants[0]).baseUnitMinor = '2500';
  };
  const adding = {
    ...customizing(),
    commit: { kind: 'preparing', requestId: 'add', design: { id: 'design', prints: [], quantities: {} } },
  } as DesignerState;
  const renewed = { type: 'cart-review-renewed', requestId: 'add' } as const;
  // The new price is there before or after the answer that Review shows new terms.
  for (const state of [
    designerReducer(follow(dearer, adding).state, renewed),
    follow(dearer, designerReducer(adding, renewed)).state,
  ]) {
    assert.deepEqual(state.recovery.kind === 'message' && state.recovery.reason, 'product-changed');
    assert.deepEqual(designerReducer(state, { type: 'recovery-dismissed' }).commit, { kind: 'idle' });
  }
  assert.deepEqual(designerReducer(adding, renewed).commit, { kind: 'idle', reviewUpdated: true });

  const failed = {
    type: 'cart-commit-failed',
    requestId: 'add',
    failure: { cause: 'generic', preparation: true },
  } as const;
  const asked = follow((source) => {
    source.options.push({ ...required(source.options[0]), id: 'card', label: 'Card' });
  }, adding);
  assert.deepEqual([asked.step, asked.said], [1, true]);
  assert.deepEqual(designerReducer(asked.state, failed).commit, { kind: 'idle' });
  assert.equal(designerReducer(adding, failed).commit.kind, 'failed');
});

test('a second change keeps the line, and following twice changes nothing more', () => {
  const once = follow((source) => {
    required(source.variants[0]).baseUnitMinor = '2500';
  });
  assert.equal(followProduct(once.state, once.state.rules), once.state);
  const twice = follow((source) => {
    required(source.variants[0]).baseUnitMinor = '2500';
    source.revisionId = 'third';
  }, once.state);
  assert.equal(twice.said, true, 'the shopper still has to check it');
});

test('a cart design opens with what the product still offers, and says whether that is all of it', () => {
  const group = before.desired({
    id: 'design',
    prints: customizing().prints,
    quantities: {},
    options: [{ optionId: designerAlias('wrap'), valueId: designerAlias('gift') }],
    variants: [
      { variantId: '101', quantity: 3 },
      { variantId: '104', quantity: 2 },
    ],
  });
  const whole = before.fit(group, 'opened');
  assert.equal(whole.complete, true);
  assert.deepEqual(before.restore(group, 'opened'), whole.design);
  const source = shirt();
  required(source.placements[1]).allowedMethodIds = ['print'];
  source.decorationPrices = required(source.decorationPrices).filter(
    ({ placementId, methodId }) => placementId !== 'back' || methodId !== 'embroidery',
  );
  source.variants = source.variants.filter(({ id }) => id !== '101');
  const changed = mapped(source);
  const { design, complete } = changed.fit(group, 'opened');
  assert.equal(complete, false);
  assert.deepEqual(
    design.prints.map(({ id }) => id),
    [designerAlias('front')],
  );
  assert.deepEqual(design.variants, [{ variantId: '104', quantity: 2 }]);
  assert.throws(() => changed.restore(group, 'opened'));
});

test('a place the shopper chose is not kept unseen on a side where artwork can’t be moved anymore', () => {
  const state = customizing();
  const placed = { ...state, prints: state.prints.map((print) => ({ ...print, position: { x: 60, y: 60 } })) };
  const next = follow(() => {}, placed);
  assert.deepEqual([next.step, next.said, next.prints], [0, true, [front, back]]);
  assert.ok(next.state.prints.every(({ position }) => position === undefined));
});
