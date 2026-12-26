import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { MerchantDraftSchema, resolveVariantPhotoView, SelectedProductSetupSchema } from '@insignia/contracts';
import { type GeometryV1, validateGeometry } from '@insignia/visualizer/geometry';
import { buyerGeometry } from '../../src/server/merchant-preview/geometry.ts';
import { publicSelectedSetup } from '../../src/server/merchant-preview/selected-public.ts';
import {
  requireDesignerCanRead,
  selectedProductDraft,
  selectedPublicationProblems,
} from '../../src/server/selected-product.ts';
import { PUBLICATION_PROBLEM_CODES } from '../../src/shared/config-rejection.ts';

const previous = MerchantDraftSchema.parse({
  version: 'm5-merchant-draft-v1',
  mode: 'optional',
  shopCurrency: 'USD',
  methods: [],
  placements: [],
  productionOptions: [],
  pricingRules: [],
  geometry: { version: 'm5-geometry-v1', views: [{ id: 'front', placements: [], variantImages: [] }], steps: [] },
});
const setup = SelectedProductSetupSchema.parse({
  version: 'selected-product-setup-v1',
  methodBindings: {},
  product: {
    id: 'gid://shopify/Product/111',
    title: 'T-shirt',
    images: [{ id: 'product_111', url: 'https://cdn.shopify.com/front.jpg', width: 1000, height: 1200, alt: 'Front' }],
    methods: [
      { id: 'print', name: 'Print', pricing: 'fixed', amount: '3.50' },
      { id: 'stitch', name: 'Stitch', pricing: 'product', amount: '' },
    ],
    views: [
      {
        id: 'front',
        name: 'Front',
        imageUrl: 'https://cdn.shopify.com/front.jpg',
        imageWidth: 1000,
        imageHeight: 1200,
        calibration: {
          imageUrl: 'https://cdn.shopify.com/front.jpg',
          imageWidth: 1000,
          imageHeight: 1200,
          a: { x: 0.2, y: 0.5 },
          b: { x: 0.8, y: 0.5 },
          distanceCm: 30,
        },
        placements: [
          {
            id: 'chest',
            name: 'Chest',
            rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
            widthCm: '10',
            heightCm: '12',
            methodIds: ['print', 'stitch'],
            logoLaterAllowed: true,
            sizes: [
              { id: 'small', name: 'Small', widthPercent: '50', prices: { stitch: '0' } },
              { id: 'large', name: 'Large', widthPercent: '100', prices: {} },
            ],
          },
        ],
      },
    ],
  },
});
test('selected setup persists actual physical sizes and final prices without treating missing as free or adding defaults twice', () => {
  const draft = selectedProductDraft(setup, previous);
  assert.equal(draft.mode, 'required');
  assert.deepEqual(draft.selectedSetup, setup);
  assert.deepEqual(
    draft.pricingRules.map((rule) => rule.rate.kind === 'fixed' && rule.rate.amount.shopDecimal),
    ['3.50', '0', '3.50'],
  );
  assert.deepEqual((draft.geometry as { steps: unknown[] }).steps, [
    { id: 'chest:small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 50, height: 60 } },
    { id: 'chest:large', widthFraction: 1, heightFraction: 1, physicalMm: { width: 100, height: 120 } },
  ]);
  assert.deepEqual(
    selectedPublicationProblems(draft).map(({ message }) => message),
    [],
  );
});

test('absent and empty stored price labels produce the same selected draft', () => {
  const draft = selectedProductDraft(setup, previous);
  for (const labels of [undefined, {}, { prices: {} }]) {
    const saved = selectedProductDraft(setup, { ...draft, labels });
    assert.deepEqual(saved.labels?.prices, {});
    assert.deepEqual(saved, draft);
  }
});

test('an empty stored price label map still rejects an inherited value for a matching legacy rule ID', () => {
  const draft = selectedProductDraft(setup, previous);
  const [firstRule, ...otherRules] = draft.pricingRules;
  assert(firstRule);
  const retained = MerchantDraftSchema.parse({
    ...draft,
    pricingRules: [{ ...firstRule, id: 'toString' }, ...otherRules],
    labels: { ...draft.labels, prices: {} },
  });
  assert.throws(
    () => selectedProductDraft(setup, retained),
    (error: unknown) =>
      error instanceof Error &&
      'issues' in error &&
      Array.isArray(error.issues) &&
      error.issues.some(
        ({ code, path }) => code === 'invalid_type' && isDeepStrictEqual(path, ['labels', 'prices', firstRule.id]),
      ),
  );
});

test('a featured photo that Shopify also lists as media validates under either identity, so the editor may show it once', () => {
  const url = 'https://cdn.shopify.com/front.jpg';
  assert.equal(setup.product.images[0]?.url, url);
  const catalog = {
    id: setup.product.id,
    title: setup.product.title,
    status: 'ACTIVE' as const,
    imageUrl: url,
    images: [
      { id: 'product_111', url, width: 1000, height: 1200, alt: 'Front' },
      { id: 'image_9', url, width: 1000, height: 1200, alt: 'Front' },
    ],
    variants: [],
    variantsTruncated: false,
  };
  assert.deepEqual(
    selectedPublicationProblems(selectedProductDraft(setup, previous), catalog).map(({ message }) => message),
    [],
  );
  const deduplicated = structuredClone(setup);
  deduplicated.product.images = [{ id: 'image_9', url, width: 1000, height: 1200, alt: 'Front' }];
  const saved = selectedProductDraft(deduplicated, previous);
  assert.equal(
    (saved.geometry as { views: { image: { revisionId: string } }[] }).views[0]?.image.revisionId,
    'image_9',
  );
  assert.deepEqual(
    selectedPublicationProblems(saved, catalog).map(({ message }) => message),
    [],
  );
});

test('empty selected drafts can be saved but cannot authorize publication', () => {
  const empty = SelectedProductSetupSchema.parse({
    version: 'selected-product-setup-v1',
    methodBindings: {},
    product: { id: setup.product.id, title: 'T-shirt', images: [], views: [], methods: [] },
  });
  const draft = selectedProductDraft(empty, previous);
  assert.equal(draft.selectedSetup?.product.views.length, 0);
  assert.ok(selectedPublicationProblems(draft).map(({ message }) => message).length > 0);
});
test('price precision is never rounded and unowned image references cannot be projected', () => {
  const changed = structuredClone(setup);
  changed.product.methods[0]!.amount = '3.501';
  assert.throws(() => selectedProductDraft(changed, previous));
  changed.product.methods[0]!.amount = '3.50';
  changed.product.views[0]!.imageUrl = 'https://attacker.invalid/arbitrary.jpg';
  assert.throws(() => selectedProductDraft(changed, previous));
});

test('a price takes the decimals of the store currency', () => {
  const amounts = (shopCurrency: string, amount: string) => {
    const changed = structuredClone(setup);
    changed.product.methods[0]!.amount = amount;
    const draft = selectedProductDraft(changed, { ...previous, shopCurrency });
    return draft.pricingRules.flatMap((rule) => (rule.rate.kind === 'fixed' ? [rule.rate.amount.shopDecimal] : []));
  };
  assert.ok(amounts('JPY', '1500').includes('1500'));
  assert.ok(amounts('KWD', '1.505').includes('1.505'));
  assert.throws(() => amounts('KWD', '1,505'), /precision/, 'It can also mean 1505');
  assert.ok(amounts('IDR', '150000').includes('150000'));
  assert.throws(() => amounts('JPY', '3.50'), /precision/);
  assert.throws(() => amounts('XXX', '3.50'), /currency/);
});

function groupedSetup() {
  const value = structuredClone(setup);
  value.product.images.push({
    id: 'image_222',
    url: 'https://cdn.shopify.com/blue.jpg',
    width: 800,
    height: 1000,
    alt: 'Blue',
  });
  value.product.variantPhotos = {
    options: [
      {
        id: 'gid://shopify/ProductOption/10',
        name: 'Color',
        values: [
          { id: 'Red', label: 'Red' },
          { id: 'Blue', label: 'Blue' },
        ],
      },
    ],
    variants: [
      { id: 'gid://shopify/ProductVariant/201', optionValues: { 'gid://shopify/ProductOption/10': 'Red' } },
      { id: 'gid://shopify/ProductVariant/202', optionValues: { 'gid://shopify/ProductOption/10': 'Blue' } },
    ],
    groupingOptionIds: ['gid://shopify/ProductOption/10'],
    assignments: [
      { groupKey: '[["gid://shopify/ProductOption/10","Red"]]', viewId: 'front', useShared: true },
      {
        groupKey: '[["gid://shopify/ProductOption/10","Blue"]]',
        viewId: 'front',
        imageId: 'image_222',
        placementRects: { chest: { centerX: 0.4, centerY: 0.6, width: 0.3, height: 0.25 } },
      },
    ],
  };
  return value;
}
test('active photo grouping projects exact image and rectangle overrides while shared image and physical production sizes stay fixed', () => {
  const draft = selectedProductDraft(groupedSetup(), previous);
  const geometry = draft.geometry as {
    views: { image: unknown; variantImages: unknown[]; placements: unknown[] }[];
    steps: unknown[];
  };
  assert.deepEqual(geometry.views[0]!.image, { revisionId: 'product_111', width: 1000, height: 1200 });
  assert.deepEqual(geometry.views[0]!.variantImages, [
    { variantId: 'variant_202', image: { revisionId: 'image_222', width: 800, height: 1000 } },
  ]);
  assert.deepEqual(geometry.views[0]!.placements, [
    {
      id: 'chest',
      rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
      variantOverrides: [{ variantId: 'variant_202', rect: { centerX: 0.4, centerY: 0.6, width: 0.3, height: 0.25 } }],
    },
  ]);
  assert.deepEqual(geometry.steps, (selectedProductDraft(setup, previous).geometry as { steps: unknown[] }).steps);
});

test('publication requires every active appearance image and alignment, including transformed movement bounds', () => {
  const value = groupedSetup();
  const blue = value.product.variantPhotos!.assignments.pop()!;
  const main = selectedProductDraft(value, previous);
  assert.deepEqual(selectedPublicationProblems(main), [], 'without a photo of its own Blue shows the main photo');
  assert.deepEqual((main.geometry as GeometryV1).views[0]!.variantImages, []);
  delete blue.imageId;
  value.product.variantPhotos!.assignments.push(blue);
  assert.match(
    selectedPublicationProblems(selectedProductDraft(value, previous))
      .map(({ message }) => message)
      .join(' '),
    /image.*Blue/i,
  );
  const aligned = groupedSetup();
  aligned.product.variantPhotos!.assignments[1]!.needsAlignmentReview = true;
  assert.match(
    selectedPublicationProblems(selectedProductDraft(aligned, previous))
      .map(({ message }) => message)
      .join(' '),
    /alignment.*Blue/i,
  );
  delete aligned.product.variantPhotos!.assignments[1]!.needsAlignmentReview;
  aligned.product.views[0]!.placements[0]!.customPlacementAllowed = true;
  aligned.product.views[0]!.placements[0]!.movementRect = { centerX: 0.5, centerY: 0.5, width: 0.8, height: 0.8 };
  assert.match(
    selectedPublicationProblems(selectedProductDraft(aligned, previous))
      .map(({ message }) => message)
      .join(' '),
    /alignment.*Blue/i,
  );
});

test('an appearance is checked only where its photo or area differs from the view, and only once something is placed', () => {
  const value = groupedSetup();
  const [view] = value.product.views;
  const assignment = value.product.variantPhotos!.assignments[1]!;
  const asked = () => resolveVariantPhotoView(value.product, 'front', assignment.groupKey).needsAlignmentReview;
  assignment.needsAlignmentReview = true;
  assert.equal(asked(), true, 'another photo');

  const { placements } = view!;
  view!.placements = [];
  assert.equal(asked(), false, 'nothing is placed yet, so nothing can be confirmed either');
  view!.placements = placements;
  assert.equal(asked(), true, 'asked as soon as there is a placement');

  const rects = assignment.placementRects;
  view!.imageUrl = value.product.images.find((image) => image.id === assignment.imageId)!.url;
  assert.equal(asked(), true, 'the same photo with an area of its own');
  delete assignment.placementRects;
  assert.equal(asked(), false, 'the view’s own photo and areas: nothing to compare');
  assignment.placementRects = rects;
});

test('each publication problem carries a stable code and the names it mentions, so the admin can say it in any language', () => {
  const value = groupedSetup();
  delete value.product.variantPhotos!.assignments[1]!.imageId;
  const problems = selectedPublicationProblems(selectedProductDraft(value, previous));
  const missing = problems.find((problem) => problem.code === 'variant-image-required');
  assert.ok(missing, JSON.stringify(problems));
  assert.equal(missing.groupName, 'Blue');
  assert.equal(missing.viewName, value.product.views[0]!.name);
  assert.match(missing.message, /^Add an image for Blue · /, 'the English message stays for logs and API clients');
  for (const problem of problems) assert.ok(PUBLICATION_PROBLEM_CODES.includes(problem.code), problem.code);
});

function currentCatalogue(): import('../../src/shared/admin-view.ts').CatalogProduct {
  const value = groupedSetup().product;
  return {
    id: value.id,
    title: value.title,
    status: 'ACTIVE',
    imageUrl: value.images[0]!.url,
    images: value.images,
    variantsTruncated: false,
    options: [{ id: 'gid://shopify/ProductOption/10', name: 'Color', values: ['Red', 'Blue'] }],
    variants: [
      {
        id: 'gid://shopify/ProductVariant/201',
        title: 'Red',
        imageUrl: value.images[0]!.url,
        selectedOptions: [{ name: 'Color', value: 'Red' }],
      },
      {
        id: 'gid://shopify/ProductVariant/202',
        title: 'Blue',
        imageUrl: value.images[1]!.url,
        selectedOptions: [{ name: 'Color', value: 'Blue' }],
      },
    ],
  };
}
test('publication reconciles all authoring options, actual variants and referenced photos against fresh product-owned catalogue data', () => {
  const value = groupedSetup();
  assert.deepEqual(
    selectedPublicationProblems(selectedProductDraft(value, previous), currentCatalogue()).map(
      ({ message }) => message,
    ),
    [],
  );
  for (const mutate of [
    (catalog: ReturnType<typeof currentCatalogue>) => {
      catalog.id = 'gid://shopify/Product/999';
    },
    (catalog: ReturnType<typeof currentCatalogue>) => {
      catalog.variantsTruncated = true;
    },
    (catalog: ReturnType<typeof currentCatalogue>) => {
      catalog.variants.pop();
    },
    (catalog: ReturnType<typeof currentCatalogue>) => {
      catalog.variants.push({ ...catalog.variants[0]!, id: 'gid://shopify/ProductVariant/203' });
    },
    (catalog: ReturnType<typeof currentCatalogue>) => {
      catalog.variants[1]!.selectedOptions[0]!.value = 'Red';
    },
    (catalog: ReturnType<typeof currentCatalogue>) => {
      catalog.options![0]!.id = 'gid://shopify/ProductOption/999';
    },
    (catalog: ReturnType<typeof currentCatalogue>) => {
      catalog.options![0]!.name = 'Fabricated';
    },
    (catalog: ReturnType<typeof currentCatalogue>) => {
      catalog.options![0]!.values[1] = 'Green';
    },
    (catalog: ReturnType<typeof currentCatalogue>) => {
      catalog.images = [catalog.images![0]!];
    },
    (catalog: ReturnType<typeof currentCatalogue>) => {
      catalog.images![1]!.url = 'https://cdn.shopify.com/replaced.jpg';
    },
    (catalog: ReturnType<typeof currentCatalogue>) => {
      catalog.images![1]!.width = 900;
    },
  ]) {
    const catalog = structuredClone(currentCatalogue());
    mutate(catalog);
    assert.ok(
      selectedPublicationProblems(selectedProductDraft(value, previous), catalog).map(({ message }) => message).length >
        0,
    );
  }
});

test('assignment image identity is preserved even when catalog images share a URL', () => {
  const value = groupedSetup();
  value.product.images[1]!.url = value.product.images[0]!.url;
  const draft = selectedProductDraft(value, previous);
  assert.deepEqual((draft.geometry as { views: { variantImages: unknown[] }[] }).views[0]!.variantImages, [
    { variantId: 'variant_202', image: { revisionId: 'image_222', width: 800, height: 1000 } },
  ]);
  const catalog = currentCatalogue();
  assert.match(
    selectedPublicationProblems(draft, catalog)
      .map(({ message }) => message)
      .join(' '),
    /media changed/i,
  );
});

test('inactive cached group assignments are retained but never affect active geometry or publication coverage', () => {
  const value = groupedSetup();
  const photos = value.product.variantPhotos!;
  photos.options.push({ id: 'size', name: 'Size', values: [{ id: 'Small', label: 'Small' }] });
  photos.variants.forEach((variant) => {
    variant.optionValues.size = 'Small';
  });
  photos.assignments.push({
    groupKey: '[["size","Small"]]',
    viewId: 'front',
    imageId: 'image_222',
    needsAlignmentReview: true,
    placementRects: { chest: { centerX: 0.7, centerY: 0.7, width: 0.1, height: 0.1 } },
  });
  let draft = selectedProductDraft(value, previous);
  assert.deepEqual(
    selectedPublicationProblems(draft).map(({ message }) => message),
    [],
  );
  assert.deepEqual((draft.geometry as { views: { variantImages: unknown[] }[] }).views[0]!.variantImages, [
    { variantId: 'variant_202', image: { revisionId: 'image_222', width: 800, height: 1000 } },
  ]);
  photos.groupingOptionIds = [];
  draft = selectedProductDraft(value, previous);
  assert.deepEqual(
    (draft.geometry as { views: { variantImages: unknown[]; placements: { variantOverrides?: unknown[] }[] }[] })
      .views[0]!.variantImages,
    [],
  );
  assert.equal(
    (draft.geometry as { views: { placements: { variantOverrides?: unknown[] }[] }[] }).views[0]!.placements[0]!
      .variantOverrides,
    undefined,
  );
  assert.deepEqual(
    selectedPublicationProblems(draft).map(({ message }) => message),
    [],
  );
  assert.equal(draft.selectedSetup!.product.variantPhotos!.assignments.length, 3);
});
test('foreign image, unknown alignment placement and fabricated variant IDs cannot project', () => {
  const image = groupedSetup();
  image.product.variantPhotos!.assignments[1]!.imageId = 'foreign_image';
  assert.throws(() => selectedProductDraft(image, previous), /image/i);
  const area = groupedSetup();
  area.product.variantPhotos!.assignments[1]!.placementRects!.foreign_placement = {
    centerX: 0.5,
    centerY: 0.5,
    width: 0.2,
    height: 0.2,
  };
  assert.throws(() => selectedProductDraft(area, previous), /placement/i);
  const variant = groupedSetup();
  variant.product.variantPhotos!.variants[1]!.id = 'fabricated_variant';
  assert.throws(() => selectedProductDraft(variant, previous), /Shopify variant identity/);
});
test('qualified per-view image and per-placement alignment limits fail explicitly without truncation; shared defaults need no redundant overrides', () => {
  const value = groupedSetup();
  value.product.variantPhotos!.variants.push(
    ...Array.from({ length: 250 }, (_, index) => ({
      id: `gid://shopify/ProductVariant/${300 + index}`,
      optionValues: { 'gid://shopify/ProductOption/10': 'Blue' },
    })),
  );
  assert.throws(() => selectedProductDraft(value, previous), /qualified appearance capacity/);
  value.product.variantPhotos!.assignments[1]!.imageId = undefined;
  value.product.variantPhotos!.assignments[1]!.useShared = true;
  assert.throws(() => selectedProductDraft(value, previous), /qualified appearance capacity/);
  delete value.product.variantPhotos!.assignments[1]!.placementRects;
  const draft = selectedProductDraft(value, previous);
  assert.deepEqual((draft.geometry as { views: { variantImages: unknown[]; placements: unknown[] }[] }).views[0], {
    id: 'front',
    image: { revisionId: 'product_111', width: 1000, height: 1200 },
    variantImages: [],
    placements: [{ id: 'chest', rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 } }],
  });
});

function shirt(colors: number, sizes: number, views = 1, photosPer: 'colour' | 'variant' = 'colour') {
  const value = structuredClone(setup);
  const [color, size] = ['gid://shopify/ProductOption/10', 'gid://shopify/ProductOption/11'];
  const values = (name: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${name} ${index + 1}, organic cotton`);
  const colorValues = values('Colour', colors);
  const sizeValues = values('Size', sizes);
  const [front] = value.product.views;
  value.product.views = Array.from({ length: views }, (_, index) => ({
    ...structuredClone(front!),
    id: `view-${index}`,
    placements: front!.placements.map((placement) => ({ ...placement, id: `${placement.id}-${index}` })),
  }));
  const groups =
    photosPer === 'colour'
      ? colorValues.map((entry) => JSON.stringify([[color, entry]]))
      : colorValues.flatMap((entry) =>
          sizeValues.map((other) =>
            JSON.stringify([
              [color, entry],
              [size, other],
            ]),
          ),
        );
  const assignments = groups.flatMap((groupKey, group) =>
    value.product.views.map((view, index) => {
      const imageId = `image_${1000 + group * views + index}`;
      value.product.images.push({
        id: imageId,
        url: `https://cdn.shopify.com/s/files/1/0912/3456/7890/files/organic-cotton-shirt-${imageId}.jpg?v=1766480000`,
        width: 2048,
        height: 2048,
        alt: `Organic cotton shirt ${imageId}`,
      });
      return {
        groupKey,
        viewId: view.id,
        imageId,
        placementRects: {
          [view.placements[0]!.id]: {
            centerX: 0.4123456789012345,
            centerY: 0.6,
            width: 0.3123456789012345,
            height: 0.25,
          },
        },
      };
    }),
  );
  value.product.variantPhotos = {
    options: [
      { id: color, name: 'Colour', values: colorValues.map((id) => ({ id, label: id })) },
      { id: size, name: 'Size', values: sizeValues.map((id) => ({ id, label: id })) },
    ],
    variants: colorValues.flatMap((entry, row) =>
      sizeValues.map((other, column) => ({
        id: `gid://shopify/ProductVariant/${51234567890000 + row * sizes + column}`,
        label: `${entry} / ${other}`,
        optionValues: { [color]: entry, [size]: other },
      })),
    ),
    groupingOptionIds: photosPer === 'colour' ? [color] : [color, size],
    assignments,
  };
  return value;
}
test('14 colours in 8 sizes and 18 in 6 with a photo per colour can be saved, and so can 250 variants with one each, but not 251', () => {
  const entries = (value: ReturnType<typeof shirt>) => {
    const draft = selectedProductDraft(value, previous);
    assert.deepEqual(selectedPublicationProblems(draft), []);
    const [view] = validateGeometry(draft.geometry as GeometryV1).views;
    return [view?.variantImages.length, view?.placements[0]?.variantOverrides?.length];
  };
  assert.deepEqual(entries(shirt(14, 8)), [112, 112]);
  assert.deepEqual(entries(shirt(18, 6)), [108, 108]);
  assert.deepEqual(entries(shirt(25, 10, 2)), [250, 250]);
  assert.deepEqual(entries(shirt(25, 10, 1, 'variant')), [250, 250]);
  assert.throws(() => selectedProductDraft(shirt(251, 1), previous), { code: 'SETUP_CAPACITY_EXCEEDED' });
});
test('a setup the storefront could not read whole is refused on save', () => {
  const address = `https://${'a'.repeat(32)}.r2.cloudflarestorage.com/${'k'.repeat(180)}?${'s'.repeat(310)}`;
  const answer = (value: ReturnType<typeof shirt>, draft: { geometry: unknown }) => {
    const geometry = buyerGeometry(draft.geometry as GeometryV1);
    const imageUrls = Object.fromEntries(value.product.images.map(({ id }) => [id, address]));
    return JSON.stringify({
      selectedSetup: publicSelectedSetup(value, geometry, imageUrls),
      geometry,
      imageUrls,
      variants: value.product.variantPhotos!.variants.map(({ id, label, optionValues }) => ({
        id: id.split('/').at(-1),
        label,
        available: true,
        selectedOptions: Object.values(optionValues).map((entry) => ({ name: 'Colour', value: entry })),
        baseUnitMinor: '1999',
      })),
    }).length;
  };
  for (const value of [shirt(14, 8), shirt(25, 10, 4), shirt(25, 10, 1, 'variant')]) {
    const draft = selectedProductDraft(value, previous);
    assert.doesNotThrow(() => requireDesignerCanRead(draft));
    assert.ok(answer(value, draft) < 1_048_576);
  }
  const large = selectedProductDraft(shirt(25, 10, 3, 'variant'), previous);
  assert.throws(() => requireDesignerCanRead(large), {
    code: 'SETUP_CAPACITY_EXCEEDED',
    message: /too large for the Designer/,
  });
  assert.doesNotThrow(() => requireDesignerCanRead(selectedProductDraft(shirt(10, 10, 6, 'variant'), previous)));
});

test('calibration cannot use fabricated source pixel dimensions and geometry limits report their actual qualified bounds', () => {
  const value = groupedSetup();
  value.product.views[0]!.imageWidth = 900;
  value.product.views[0]!.calibration!.imageWidth = 900;
  assert.match(
    selectedPublicationProblems(selectedProductDraft(value, previous), currentCatalogue())
      .map(({ message }) => message)
      .join(' '),
    /image dimensions/i,
  );
  const views = structuredClone(setup);
  views.product.views = Array.from({ length: 17 }, (_, index) => ({
    ...structuredClone(setup.product.views[0]!),
    id: `view_${index}`,
    placements: [],
  }));
  assert.throws(() => selectedProductDraft(views, previous), /16 views/);
});

test('a product can be published without measuring; an outdated or cleared measurement gives no sizes', () => {
  const steps = (input: typeof setup) =>
    (selectedProductDraft(input, previous).geometry as GeometryV1).steps.map((step) => step.physicalMm);
  const cleared = structuredClone(setup);
  delete cleared.product.views[0]!.calibration;
  assert.deepEqual(steps(cleared), [undefined, undefined]);
  assert.deepEqual(selectedPublicationProblems(selectedProductDraft(cleared, previous)), []);

  const outdated = structuredClone(setup);
  outdated.product.views[0]!.calibration!.imageUrl = 'https://cdn.shopify.com/earlier.jpg';
  assert.deepEqual(steps(outdated), [undefined, undefined]);
  assert.deepEqual(selectedPublicationProblems(selectedProductDraft(outdated, previous)), []);
});

test('saved sizes are the millimetres they always were, for any area and percentage', () => {
  const before = (view: (typeof setup)['product']['views'][number], widthPercent: string, heightPercent: string) => {
    const { imageWidth, imageHeight, a, b, distanceCm } = view.calibration!;
    const pixelsPerCm = Math.hypot((b.x - a.x) * imageWidth, (b.y - a.y) * imageHeight) / distanceCm;
    const { rect } = view.placements[0]!;
    const widthCm = (rect.width * imageWidth) / pixelsPerCm;
    const heightCm = (rect.height * imageHeight) / pixelsPerCm;
    return {
      width: Math.round(widthCm * 10 * (Number(widthPercent) / 100) * 1000) / 1000,
      height: Math.round(heightCm * 10 * (Number(heightPercent) / 100) * 1000) / 1000,
    };
  };
  let seed = 1362;
  const random = (from: number, to: number) => {
    seed = (seed * 48271) % 2147483647;
    return from + (seed / 2147483647) * (to - from);
  };
  const percent = () => String(Number(random(1, 100).toFixed(Math.floor(random(0, 4)))));
  for (let round = 0; round < 1000; round++) {
    const input = structuredClone(setup);
    const view = input.product.views[0]!;
    const image = { imageWidth: Math.round(random(300, 5000)), imageHeight: Math.round(random(300, 5000)) };
    Object.assign(view, image);
    Object.assign(input.product.images[0]!, { width: image.imageWidth, height: image.imageHeight });
    Object.assign(view.calibration!, image, {
      a: { x: random(0, 0.4), y: random(0, 1) },
      b: { x: random(0.5, 1), y: random(0, 1) },
      distanceCm: Number(random(2, 300).toFixed(1)),
    });
    const placement = view.placements[0]!;
    placement.rect = { centerX: 0.5, centerY: 0.5, width: random(0.05, 0.9), height: random(0.05, 0.9) };
    const own = { widthPercent: percent(), heightPercent: percent() };
    const shared = percent();
    placement.sizes = [
      { id: 'small', name: 'Small', widthPercent: shared, prices: {} },
      { id: 'large', name: 'Large', ...own, prices: {} },
    ];
    assert.deepEqual(
      (selectedProductDraft(input, previous).geometry as GeometryV1).steps.map((step) => step.physicalMm),
      [before(view, shared, shared), before(view, own.widthPercent, own.heightPercent)],
    );
  }
});

test('variant artwork movement scales with its aligned placement while retaining permitted production area', () => {
  const value = groupedSetup();
  value.product.views[0]!.placements[0]!.customPlacementAllowed = true;
  value.product.views[0]!.placements[0]!.movementRect = { centerX: 0.5, centerY: 0.5, width: 0.4, height: 0.4 };
  const resolved = resolveVariantPhotoView(
    value.product,
    'front',
    value.product.variantPhotos!.assignments[1]!.groupKey,
  );
  assert.equal(resolved.needsAlignmentReview, false);
  assert.equal(resolved.view.calibration, undefined);
  const area = resolved.view.placements[0]!.movementRect!;
  assert.equal(area.centerX, 0.4);
  assert.equal(area.centerY, 0.6);
  assert.ok(Math.abs(area.width - 0.6) < 1e-12);
  assert.ok(Math.abs(area.height - 0.5) < 1e-12);
  assert.deepEqual(value.product.views[0]!.placements[0]!.movementRect, {
    centerX: 0.5,
    centerY: 0.5,
    width: 0.4,
    height: 0.4,
  });
});

test('full-length selected method and step identities project bounded stable pricing rule identities', () => {
  const changed = structuredClone(setup);
  const placement = changed.product.views[0]!.placements[0]!;
  placement.id = 'p'.repeat(128);
  placement.sizes = [{ id: 's'.repeat(128), name: 'Small', widthPercent: '100', prices: {} }];
  changed.product.methods = [
    { id: 'm'.repeat(128), name: 'Print', pricing: 'fixed', amount: '3.50' },
    { id: 'm'.repeat(127) + 'n', name: 'Second', pricing: 'fixed', amount: '4.00' },
  ];
  placement.methodIds = changed.product.methods.map((method) => method.id);
  const draft = selectedProductDraft(changed, previous);
  assert.equal(draft.pricingRules.length, 2);
  assert(draft.pricingRules.every((rule) => rule.id.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(rule.id)));
  assert.equal(new Set(draft.pricingRules.map((rule) => rule.id)).size, 2);
  const original = new Map(
    draft.pricingRules.map((rule) => [rule.scope.kind === 'step' ? rule.scope.methodId : undefined, rule.id]),
  );
  placement.methodIds.reverse();
  const reordered = selectedProductDraft(changed, previous);
  for (const rule of reordered.pricingRules)
    assert.equal(rule.id, original.get(rule.scope.kind === 'step' ? rule.scope.methodId : undefined));
});

test('canonical tuple migration preserves only the legacy price label for the exact placement, step and method', () => {
  const changed = structuredClone(setup);
  const view = changed.product.views[0],
    area = view?.placements[0];
  assert(view && area);
  changed.product.methods = [
    { id: 'print', name: 'Print', pricing: 'fixed', amount: '1.00' },
    { id: 'd:print', name: 'Other', pricing: 'fixed', amount: '2.00' },
  ];
  view.placements = [
    {
      ...area,
      id: 'a:b',
      methodIds: ['print'],
      sizes: [{ id: 'c:d', name: 'Small', widthPercent: '100', prices: {} }],
    },
    {
      ...area,
      id: 'a',
      methodIds: ['d:print'],
      sizes: [{ id: 'b:c', name: 'Small', widthPercent: '100', prices: {} }],
    },
  ];
  const current = selectedProductDraft(changed, previous);
  assert.equal(new Set(current.pricingRules.map((rule) => rule.id)).size, 2);
  const geometry = current.geometry as { steps: { id: string }[] };
  const legacy = MerchantDraftSchema.parse({
    ...current,
    placements: current.placements.map((placement, index) => ({
      ...placement,
      allowedStepIds: [index ? 'a:b:c' : 'a:b:c:d'],
    })),
    geometry: {
      ...geometry,
      steps: geometry.steps.map((step, index) => ({ ...step, id: index ? 'a:b:c' : 'a:b:c:d' })),
    },
    pricingRules: current.pricingRules.map((rule, index) => ({
      ...rule,
      id: index ? 'legacy-other' : 'legacy-print',
      scope: { ...rule.scope, stepId: index ? 'a:b:c' : 'a:b:c:d' },
    })),
    labels: {
      ...current.labels,
      prices: { 'legacy-print': 'Print label', 'legacy-other': 'Other label', 'removed-price': 'Obsolete' },
    },
  });
  const migrated = selectedProductDraft(changed, legacy);
  assert.equal(migrated.labels?.prices?.[migrated.pricingRules[0]!.id], 'Print label');
  assert.equal(migrated.labels?.prices?.[migrated.pricingRules[1]!.id], 'Other label');
  assert.equal(Object.keys(migrated.labels?.prices ?? {}).length, 2);

  const [currentPrint] = current.pricingRules;
  const [, migratedOther] = migrated.pricingRules;
  assert(currentPrint && migratedOther);
  const ambiguous = selectedProductDraft(changed, {
    ...legacy,
    pricingRules: [...legacy.pricingRules, currentPrint],
  });
  assert.deepEqual(ambiguous.labels?.prices, { [migratedOther.id]: 'Other label' });

  const ambiguousWithUnlabeledLegacy = selectedProductDraft(changed, {
    ...legacy,
    pricingRules: [currentPrint, ...legacy.pricingRules],
    labels: { ...legacy.labels, prices: { [currentPrint.id]: 'Current label' } },
  });
  assert.deepEqual(ambiguousWithUnlabeledLegacy.labels?.prices, {});
});

test('only the first retained rule for the same step and method can supply its price label', () => {
  const draft = selectedProductDraft(setup, previous);
  const [first, ...rest] = draft.pricingRules;
  assert(first);
  const duplicate = { ...first, id: 'legacy-duplicate' };
  const retained = MerchantDraftSchema.parse({
    ...draft,
    pricingRules: [first, duplicate, ...rest],
    labels: { ...draft.labels, prices: { [duplicate.id]: 'Retained label' } },
  });

  assert.deepEqual(selectedProductDraft(setup, retained).labels?.prices, {});
  assert.deepEqual(
    selectedProductDraft(setup, { ...retained, pricingRules: [duplicate, first, ...rest] }).labels?.prices,
    { [first.id]: 'Retained label' },
  );
});

test('copied retained production choices project into independently saved core definitions and labels', () => {
  const copied = structuredClone(setup);
  copied.product.productionChoices = {
    definitions: [{ id: 'new_thread', allowedValueIds: ['new_blue'] }],
    labels: { options: { new_thread: 'Thread colour' }, values: { new_thread: { new_blue: 'Blue' } } },
  };
  const draft = selectedProductDraft(copied, {
    ...previous,
    productionOptions: [{ id: 'old', allowedValueIds: ['old_value'] }],
    labels: { options: { old: 'Old' }, values: { old: { old_value: 'Old value' } } },
  });
  assert.deepEqual(draft.productionOptions, [{ id: 'new_thread', allowedValueIds: ['new_blue'] }]);
  assert.deepEqual(draft.labels?.options, { new_thread: 'Thread colour' });
  assert.deepEqual(draft.labels?.values, { new_thread: { new_blue: 'Blue' } });
  assert.deepEqual(copied.product.productionChoices.labels.options, { new_thread: 'Thread colour' });
});
test('retained asymmetric sizes preserve actual calibrated width and height independently', () => {
  const selected = SelectedProductSetupSchema.parse({
    version: 'selected-product-setup-v1',
    methodBindings: {},
    product: {
      id: 'gid://shopify/Product/111',
      title: 'Shirt',
      images: [{ id: 'image_1', url: 'https://cdn.shopify.com/front.jpg', width: 1000, height: 1000, alt: 'Front' }],
      methods: [{ id: 'print', name: 'Print', pricing: 'fixed', amount: '1.00' }],
      views: [
        {
          id: 'front',
          name: 'Front',
          imageUrl: 'https://cdn.shopify.com/front.jpg',
          imageWidth: 1000,
          imageHeight: 1000,
          calibration: {
            imageUrl: 'https://cdn.shopify.com/front.jpg',
            imageWidth: 1000,
            imageHeight: 1000,
            a: { x: 0, y: 0 },
            b: { x: 0.5, y: 0 },
            distanceCm: 50,
          },
          placements: [
            {
              id: 'chest',
              name: 'Chest',
              rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
              widthCm: '20',
              heightCm: '20',
              methodIds: ['print'],
              logoLaterAllowed: true,
              sizes: [{ id: 'small', name: 'Small', widthPercent: '50', heightPercent: '25', prices: {} }],
            },
          ],
        },
      ],
    },
  });
  const draft = selectedProductDraft(selected, previous);
  const geometry = validateGeometry(draft.geometry as GeometryV1);
  assert.equal(geometry.steps[0]?.widthFraction, 0.5);
  assert.equal(geometry.steps[0]?.heightFraction, 0.25);
  assert.deepEqual(geometry.steps[0]?.physicalMm, { width: 100, height: 50 });
});
