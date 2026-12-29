import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema, placementProductSchema, resolveVariantPhotoView } from '@insignia/contracts';
import { placementPublicationIssues } from '../../src/islands/selected-product-publication.ts';
import {
  productPhotoRemovedInShopify,
  sameAsPublished,
  selectedProductFromConfig,
  withFirstPhoto,
  withoutGoneUploads,
} from '../../src/islands/selected-product-view.ts';
import type { ConfigView } from '../../src/shared/admin-view.ts';

const image = { id: 'image_1', url: 'https://cdn.shopify.com/front.jpg', width: 1000, height: 1000, alt: 'Front' };
const saved = placementProductSchema.parse({
  id: 'gid://shopify/Product/111',
  title: 'Shirt',
  images: [image],
  methods: [],
  views: [
    {
      id: 'front',
      name: 'Front',
      imageUrl: image.url,
      imageWidth: 1000,
      imageHeight: 1000,
      placements: [
        {
          id: 'chest',
          name: 'Chest',
          rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
          widthCm: '10',
          heightCm: '10',
          methodIds: [],
          sizes: [{ id: 'small', name: 'Small', widthPercent: '100', prices: {} }],
          logoLaterAllowed: false,
          customPlacementAllowed: false,
        },
      ],
    },
  ],
  variantPhotos: {
    options: [
      {
        id: 'colour',
        name: 'Colour',
        values: [
          { id: 'Blue', label: 'Blue' },
          { id: 'Red', label: 'Red' },
        ],
      },
    ],
    variants: [
      { id: 'gid://shopify/ProductVariant/1', optionValues: { colour: 'Blue' } },
      { id: 'gid://shopify/ProductVariant/2', optionValues: { colour: 'Red' } },
    ],
    groupingOptionIds: ['colour'],
    assignments: [
      { groupKey: '[["colour","Blue"]]', viewId: 'front', imageId: 'image_1' },
      { groupKey: '[["colour","Red"]]', viewId: 'front', imageId: 'image_1' },
    ],
  },
});
function view(): ConfigView {
  return {
    product: {
      id: saved.id,
      title: 'Current shirt',
      status: 'ACTIVE',
      imageUrl: image.url,
      images: [image],
      options: [{ id: 'colour', name: 'Colour', values: ['Blue', 'Green'] }],
      variants: [
        {
          id: 'gid://shopify/ProductVariant/1',
          title: 'Blue',
          imageUrl: null,
          selectedOptions: [{ name: 'Colour', value: 'Blue' }],
        },
        {
          id: 'gid://shopify/ProductVariant/3',
          title: 'Green',
          imageUrl: null,
          selectedOptions: [{ name: 'Colour', value: 'Green' }],
        },
      ],
    },
    config: {
      configId: 'cfg',
      installationGeneration: '1',
      draftVersion: '1',
      currentShopCurrency: 'USD',
      draft: MerchantDraftSchema.parse({
        version: 'm5-merchant-draft-v1',
        mode: 'required',
        shopCurrency: 'USD',
        methods: [],
        placements: [],
        productionOptions: [],
        pricingRules: [],
        geometry: { version: 'm5-geometry-v1', views: [], steps: [] },
        selectedSetup: { version: 'selected-product-setup-v1', product: saved, methodBindings: {} },
      }),
      publication: {
        state: 'DRAFT',
        revisionId: null,
        sourceDraftVersion: null,
        requestKey: null,
        reason: null,
        functionReadiness: null,
      },
      publishEligibility: { allowed: false, reason: 'Incomplete' },
    },
  };
}
test('reloading current option metadata preserves valid photo assignments and requires review of removed appearances', () => {
  const product = selectedProductFromConfig(view());
  assert.deepEqual(
    product.variantPhotos?.options[0]?.values.map((v) => v.id),
    ['Blue', 'Green'],
  );
  assert.deepEqual(
    product.variantPhotos?.variants.map((v) => v.id),
    ['gid://shopify/ProductVariant/1', 'gid://shopify/ProductVariant/3'],
  );
  assert.deepEqual(product.variantPhotos?.assignments, [
    { groupKey: '[["colour","Blue"]]', viewId: 'front', imageId: 'image_1' },
  ]);
  assert.equal(product.views[0]?.needsAlignmentReview, true);
  assert.equal(product.title, 'Current shirt');
  assert.equal(saved.variantPhotos?.assignments.length, 2, 'Frozen source is unchanged');
});
test('truncated variant metadata cannot silently discard an existing authoring matrix', () => {
  const current = view();
  current.product.variantsTruncated = true;
  assert.throws(() => selectedProductFromConfig(current), /variant/i);
});
test('retained production choices and their saved labels survive selected authoring projection', () => {
  const current = view();
  if (!current.config) throw new Error('fixture');
  const prior = MerchantDraftSchema.parse(current.config.draft);
  current.config.draft = {
    ...prior,
    productionOptions: [{ id: 'thread', allowedValueIds: ['blue', 'red'] }],
    labels: { options: { thread: 'Thread colour' }, values: { thread: { blue: 'Blue', red: 'Red' } } },
  };
  const projected = selectedProductFromConfig(current);
  assert.deepEqual(projected.productionChoices, {
    definitions: [{ id: 'thread', allowedValueIds: ['blue', 'red'] }],
    labels: { options: { thread: 'Thread colour' }, values: { thread: { blue: 'Blue', red: 'Red' } } },
  });
});
test('older asymmetric decoration fractions remain distinct in selected authoring', () => {
  const current = view();
  if (!current.config) throw new Error('fixture');
  current.config.draft = MerchantDraftSchema.parse({
    version: 'm5-merchant-draft-v1',
    mode: 'required',
    shopCurrency: 'USD',
    methods: [{ id: 'print' }],
    placements: [{ id: 'chest', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: true }],
    productionOptions: [],
    pricingRules: [],
    geometry: {
      version: 'm5-geometry-v1',
      views: [
        {
          id: 'front',
          image: { revisionId: 'image_1', width: 1000, height: 1000 },
          variantImages: [],
          placements: [{ id: 'chest', rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 } }],
        },
      ],
      steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.25, physicalMm: { width: 100, height: 50 } }],
    },
  });
  const selected = selectedProductFromConfig(current),
    size = selected.views[0]?.placements[0]?.sizes[0];
  assert.equal(size?.widthPercent, '50');
  assert.equal(size && 'heightPercent' in size ? size.heightPercent : undefined, '25');
});

test('ambiguous or unsupported historical price components cannot silently change on first selected save', () => {
  const price = {
    id: 'price',
    role: 'unit',
    scope: { kind: 'step', placementId: 'chest', stepId: 'small', methodId: 'print' },
    rate: { kind: 'fixed', amount: { shopDecimal: '3.50', presentmentOverrides: [] } },
  };
  for (const rules of [
    [price, { ...price, id: 'extra' }],
    [{ ...price, methodUnitMultiplicity: 'perPlacement' }],
    [{ ...price, scope: { kind: 'step', placementId: 'chest', stepId: 'small' } }],
    [{ ...price, rate: { kind: 'fixed', amount: { shopDecimal: '-1.00', presentmentOverrides: [] } } }],
  ]) {
    const current = view();
    if (!current.config) throw new Error('fixture');
    const draft = MerchantDraftSchema.parse(current.config.draft);
    delete draft.selectedSetup;
    draft.methods = [{ id: 'print' }];
    draft.placements = [
      { id: 'chest', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: true },
    ];
    draft.geometry = {
      version: 'm5-geometry-v1',
      views: [
        {
          id: 'front',
          image: { revisionId: 'image_1', width: 1000, height: 1000 },
          variantImages: [],
          placements: [{ id: 'chest', rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 } }],
        },
      ],
      steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 100, height: 100 } }],
    };
    draft.pricingRules = MerchantDraftSchema.shape.pricingRules.parse(rules);
    current.config.draft = draft;
    assert.throws(() => selectedProductFromConfig(current), /historical pricing/i);
    assert.deepEqual(MerchantDraftSchema.parse(current.config.draft).pricingRules, rules);
  }
});

test('first selected load retains the actual variant photo and placement alignment of an older draft', () => {
  const current = view();
  assert.ok(current.config);
  current.product.options = [{ id: 'gid://shopify/ProductOption/10', name: 'Colour', values: ['Blue', 'Green'] }];
  current.product.imagesTruncated = false;
  current.product.variantsTruncated = false;
  const variantImage = { ...image, id: 'image_2', url: 'https://cdn.shopify.com/green.jpg' };
  current.product.images = [image, variantImage];
  const rect = { centerX: 0.4, centerY: 0.45, width: 0.3, height: 0.15 };
  current.config.draft = MerchantDraftSchema.parse({
    version: 'm5-merchant-draft-v1',
    mode: 'required',
    shopCurrency: 'USD',
    methods: [{ id: 'print' }],
    placements: [{ id: 'chest', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: true }],
    productionOptions: [],
    pricingRules: [],
    geometry: {
      version: 'm5-geometry-v1',
      views: [
        {
          id: 'front',
          image: { revisionId: 'image_1', width: 1000, height: 1000 },
          variantImages: [{ variantId: 'variant_3', image: { revisionId: 'image_2', width: 1000, height: 1000 } }],
          placements: [
            {
              id: 'chest',
              rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
              variantOverrides: [{ variantId: '3', rect }],
            },
          ],
        },
      ],
      steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.25, physicalMm: { width: 100, height: 50 } }],
    },
  });
  const product = selectedProductFromConfig(current);
  const resolved = resolveVariantPhotoView(product, 'front', '[["gid://shopify/ProductOption/10","Green"]]');
  assert.equal(resolved.status, 'ready');
  if (resolved.status !== 'ready') throw new Error('Expected actual variant appearance');
  assert.equal(resolved.view.imageUrl, variantImage.url);
  assert.deepEqual(resolved.view.placements[0]?.rect, rect);
});

const featured = { ...image, id: 'product_111' };
const second = { ...image, id: 'image_2', url: 'https://cdn.shopify.com/back.jpg', alt: 'Back' };

test('a featured photo listed twice appears once in a new setup, keeping the stable media identity', () => {
  const current = view();
  current.config = null;
  current.product.images = [featured, image, second];
  assert.deepEqual(
    selectedProductFromConfig(current).images.map((item) => item.id),
    ['image_1', 'image_2'],
  );
});

test('a saved draft that references the featured identity shows the photo once and keeps its view and appearances', () => {
  const current = view();
  assert.ok(current.config);
  const draft = MerchantDraftSchema.parse(current.config.draft);
  assert.ok(draft.selectedSetup);
  draft.selectedSetup.product = placementProductSchema.parse({
    ...saved,
    images: [featured, image],
    variantPhotos: {
      ...saved.variantPhotos,
      assignments: [{ groupKey: '[["colour","Blue"]]', viewId: 'front', imageId: 'product_111' }],
    },
  });
  current.config.draft = draft;
  current.product.images = [featured, image, second];
  const product = selectedProductFromConfig(current);
  assert.deepEqual(
    product.images.map((item) => item.id),
    ['image_1', 'image_2'],
  );
  assert.equal(product.views[0]?.imageUrl, image.url);
  assert.deepEqual(product.variantPhotos?.assignments, [
    { groupKey: '[["colour","Blue"]]', viewId: 'front', imageId: 'image_1' },
  ]);
});

test('a published geometry that references the featured identity still resolves its view image', () => {
  const current = view();
  assert.ok(current.config);
  current.product.images = [featured, image];
  current.config.draft = MerchantDraftSchema.parse({
    version: 'm5-merchant-draft-v1',
    mode: 'required',
    shopCurrency: 'USD',
    methods: [{ id: 'print' }],
    placements: [{ id: 'chest', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: true }],
    productionOptions: [],
    pricingRules: [],
    geometry: {
      version: 'm5-geometry-v1',
      views: [
        {
          id: 'front',
          image: { revisionId: 'product_111', width: 1000, height: 1000 },
          variantImages: [],
          placements: [{ id: 'chest', rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 } }],
        },
      ],
      steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 100, height: 100 } }],
    },
  });
  const product = selectedProductFromConfig(current);
  assert.equal(product.views[0]?.imageUrl, image.url);
  assert.equal(product.views[0]?.needsAlignmentReview, undefined);
  assert.deepEqual(
    product.images.map((item) => item.id),
    ['product_111'],
    'the identity the saved geometry uses is kept, so a save still recognises its prior image',
  );
});

function renamedView(values: string[], variants: { id: string; colour: string }[]): ConfigView {
  const current = view();
  current.product.options = [{ id: 'colour', name: 'Colour', values }];
  current.product.variants = variants.map((variant) => ({
    id: variant.id,
    title: variant.colour,
    imageUrl: null,
    selectedOptions: [{ name: 'Colour', value: variant.colour }],
  }));
  return current;
}

test('renaming a colour value in Shopify keeps its photo assignment and needs no review', () => {
  const product = selectedProductFromConfig(
    renamedView(
      ['Navy', 'Red'],
      [
        { id: 'gid://shopify/ProductVariant/1', colour: 'Navy' },
        { id: 'gid://shopify/ProductVariant/2', colour: 'Red' },
      ],
    ),
  );
  assert.deepEqual(product.variantPhotos?.assignments, [
    { groupKey: '[["colour","Navy"]]', viewId: 'front', imageId: 'image_1' },
    { groupKey: '[["colour","Red"]]', viewId: 'front', imageId: 'image_1' },
  ]);
  assert.equal(product.views[0]?.needsAlignmentReview, undefined);
});

test('swapping two colour names moves each photo with its variant', () => {
  const twoImages = structuredClone(saved);
  twoImages.variantPhotos!.assignments = [
    { groupKey: '[["colour","Blue"]]', viewId: 'front', imageId: 'image_blue' },
    { groupKey: '[["colour","Red"]]', viewId: 'front', imageId: 'image_red' },
  ];
  twoImages.images = [
    image,
    { ...image, id: 'image_blue', url: 'https://cdn.shopify.com/blue.jpg' },
    { ...image, id: 'image_red', url: 'https://cdn.shopify.com/red.jpg' },
  ];
  const current = renamedView(
    ['Red', 'Blue'],
    [
      { id: 'gid://shopify/ProductVariant/1', colour: 'Red' },
      { id: 'gid://shopify/ProductVariant/2', colour: 'Blue' },
    ],
  );
  const config = current.config!;
  config.draft = MerchantDraftSchema.parse({
    ...(config.draft as object),
    selectedSetup: { version: 'selected-product-setup-v1', product: twoImages, methodBindings: {} },
  });
  const product = selectedProductFromConfig(current);
  const byKey = Object.fromEntries((product.variantPhotos?.assignments ?? []).map((a) => [a.groupKey, a.imageId]));
  assert.deepEqual(byKey, { '[["colour","Red"]]': 'image_blue', '[["colour","Blue"]]': 'image_red' });
  assert.equal(product.views[0]?.needsAlignmentReview, undefined);
});

test('a photo with a new address asks for an alignment review only where something is placed', () => {
  for (const placed of [true, false]) {
    const product = structuredClone(saved);
    if (!placed) product.views[0]!.placements = [];
    const current = view();
    current.product.images = [{ ...image, url: `${image.url}?v=2` }];
    current.product.options = [{ id: 'colour', name: 'Colour', values: ['Blue', 'Red'] }];
    current.product.variants = ['Blue', 'Red'].map((value, index) => ({
      id: `gid://shopify/ProductVariant/${index + 1}`,
      title: value,
      imageUrl: null,
      selectedOptions: [{ name: 'Colour', value }],
    }));
    const config = current.config!;
    config.draft = MerchantDraftSchema.parse({
      ...(config.draft as object),
      selectedSetup: { version: 'selected-product-setup-v1', product, methodBindings: {} },
    });
    const [front] = selectedProductFromConfig(current).views;
    assert.equal(front?.imageUrl, `${image.url}?v=2`);
    assert.equal(front.needsAlignmentReview, placed ? true : undefined);
  }
});

test('a colour whose variants were deleted still loses its photo and asks for review', () => {
  const product = selectedProductFromConfig(
    renamedView(['Navy'], [{ id: 'gid://shopify/ProductVariant/1', colour: 'Navy' }]),
  );
  assert.deepEqual(product.variantPhotos?.assignments, [
    { groupKey: '[["colour","Navy"]]', viewId: 'front', imageId: 'image_1' },
  ]);
  assert.equal(product.views[0]?.needsAlignmentReview, true);
});

test('T3b-2: a published Shopify photo that is no longer one of the product’s images in Shopify is noticed on open', () => {
  const published = (product = saved): ConfigView => {
    const value = view();
    value.product.imagesTruncated = false;
    value.config!.publishedSetup = { version: 'selected-product-setup-v1', product, methodBindings: {} };
    return value;
  };
  assert.equal(productPhotoRemovedInShopify(published()), false, 'every photo the setup uses is still in Shopify');
  const removed = published();
  removed.product.images = [{ ...image, id: 'image_2', url: 'https://cdn.shopify.com/other.jpg' }];
  assert.equal(productPhotoRemovedInShopify(removed), true);
  const draftOnly = view();
  draftOnly.product.imagesTruncated = false;
  draftOnly.product.images = [{ ...image, id: 'image_2', url: 'https://cdn.shopify.com/other.jpg' }];
  assert.equal(
    productPhotoRemovedInShopify(draftOnly),
    false,
    'a photo only the unpublished draft uses is not claimed',
  );
  const truncated = published();
  truncated.product.images = [{ ...image, id: 'image_2', url: 'https://cdn.shopify.com/other.jpg' }];
  truncated.product.imagesTruncated = true;
  assert.equal(productPhotoRemovedInShopify(truncated), false, 'an incomplete image list claims nothing');
  const unknown = published();
  delete unknown.product.images;
  assert.equal(productPhotoRemovedInShopify(unknown), false, 'without a fresh image list nothing is claimed');
  const upload = { ...image, id: 'upload_0f0f0f0f-0000-4000-8000-000000000000', url: 'insignia-upload://a' };
  const uploadOnly = placementProductSchema.parse({
    ...saved,
    images: [upload],
    views: [{ ...saved.views[0]!, imageUrl: upload.url }],
    variantPhotos: undefined,
  });
  const uploaded = published(uploadOnly);
  uploaded.product.images = [];
  assert.equal(productPhotoRemovedInShopify(uploaded), false, 'Insignia uploads are never Shopify photos');
});

test('a setup whose uploaded photos are gone opens without them and knows each view and appearance that showed one', () => {
  const upload = (digit: string) => ({
    id: `upload_${digit.repeat(8)}-1111-4111-8111-111111111111`,
    url: `https://insignia.test/${digit}`,
    width: 1000,
    height: 1000,
    alt: '',
  });
  const front = upload('1');
  const blue = upload('2');
  const kept = upload('3');
  const spare = upload('4');
  const measured = {
    imageUrl: front.url,
    imageWidth: 1000,
    imageHeight: 1000,
    a: { x: 0.2, y: 0.5 },
    b: { x: 0.8, y: 0.5 },
    distanceCm: 30,
  };
  const product = placementProductSchema.parse({
    ...saved,
    images: [image, front, blue, kept, spare],
    views: [
      { ...saved.views[0], imageUrl: front.url, calibration: measured },
      { ...saved.views[0], id: 'back', name: 'Back', imageUrl: kept.url },
    ],
    variantPhotos: {
      ...saved.variantPhotos,
      assignments: [
        { groupKey: '[["colour","Blue"]]', viewId: 'back', imageId: blue.id },
        { groupKey: '[["colour","Red"]]', viewId: 'back', imageId: kept.id },
      ],
    },
  });
  assert.deepEqual(withoutGoneUploads(product, [front, blue, kept, spare]), { product, gone: new Set() });

  const opened = withoutGoneUploads(product, [kept]);
  assert.deepEqual(
    opened.product.images.map((item) => item.id),
    [image.id, kept.id],
  );
  assert.deepEqual(
    opened.product.views.map((item) => [item.imageUrl, item.calibration]),
    [
      ['', measured],
      [kept.url, undefined],
    ],
  );
  assert.deepEqual([...opened.gone], ['views.front.imageUrl', 'variantPhotos.back.[["colour","Blue"]]']);
  const asked = (value: typeof product) =>
    placementPublicationIssues(value, 'EUR')
      .filter((issue) => opened.gone.has(issue.key))
      .map((issue) => issue.reason);
  assert.deepEqual(asked(product), []);
  assert.deepEqual(asked(opened.product), ['image-required', 'variant-image-required']);
});

test('#1369: a product nobody set up starts with its first Shopify photo, which is never stored by itself', () => {
  const photo = (id: string) => ({ ...image, id, url: `https://cdn.shopify.com/${id}.jpg` });
  const listed = (...ids: string[]) => ({ ...saved, images: ids.map(photo), views: [], variantPhotos: undefined });
  const blank = MerchantDraftSchema.parse({
    version: 'm5-merchant-draft-v1',
    mode: 'required',
    shopCurrency: 'EUR',
    productionOptions: [],
    geometry: { version: 'm5-geometry-v1', views: [{ id: 'front', placements: [], variantImages: [] }], steps: [] },
    methods: [],
    placements: [],
    pricingRules: [],
  });
  const config = (draft: unknown) => ({ draft }) as ConfigView['config'];
  const start = (ids: string[], stored: ConfigView['config'] = null) =>
    withFirstPhoto({ config: stored }, listed(...ids), 'first', 'View').views.map((view) => [view.name, view.imageUrl]);
  const first = [['View 1', photo('image_1').url]];
  assert.deepEqual(start(['image_1', 'image_2']), first);
  assert.deepEqual(start(['product_111', 'image_1']), first, 'a still from a video is no photo');
  assert.deepEqual(start(['image_1'], config(blank)), first, 'a removed setup starts again');
  assert.deepEqual(start([]), []);
  assert.deepEqual(start(['product_111', 'variant_11', 'upload_1']), []);
  const emptied = {
    ...blank,
    selectedSetup: { version: 'selected-product-setup-v1', product: listed('image_1'), methodBindings: {} },
  };
  assert.deepEqual(start(['image_1'], config(emptied)), [], 'saved without views stays empty');
  const own = { ...saved, images: [photo('image_9')] };
  assert.equal(withFirstPhoto({ config: null }, own, 'first', 'View'), own, 'a view that is there stays');
});

type Follows = Record<string, 'catalog' | 'product'>;
const priced = (methods: Record<string, string>, sizes: Record<string, string>, follows: Follows | null) => ({
  product: placementProductSchema.parse({
    ...saved,
    methods: Object.entries(methods).map(([id, amount]) => ({
      id,
      name: id,
      explanation: '',
      pricing: amount ? 'fixed' : 'product',
      amount,
    })),
    views: saved.views.map((view) => ({
      ...view,
      placements: view.placements.map((placement) => ({
        ...placement,
        id: 'chest',
        methodIds: ['used'],
        sizes: Object.entries(sizes).map(([id, price]) => ({
          id,
          name: id,
          widthPercent: '50',
          prices: price ? { used: price } : {},
        })),
      })),
    })),
  }),
  bindings: follows
    ? Object.fromEntries(
        Object.keys(methods).map((id) => [
          id,
          {
            catalogMethodId: id,
            observedVersion: '1',
            name: { source: 'catalog' as const, value: id },
            explanation: { source: 'catalog' as const, value: '' },
            translations: {},
            prices: Object.fromEntries(
              Object.entries(follows).map(([size, source]) => [
                size === 'default' ? size : JSON.stringify(['chest', size]),
                { source, value: '5.00' },
              ]),
            ),
            review: null,
          },
        ]),
      )
    : {},
});

test('whether one price for the method follows it is a change to publish, also at the same amount', () => {
  const price = (follows: Follows | null) => priced({ used: '5.00' }, { small: '' }, follows);
  const own = price({ default: 'product', small: 'product' });
  const follows = price({ default: 'catalog', small: 'catalog' });
  assert.equal(sameAsPublished(follows, own), false);
  assert.equal(sameAsPublished(own, follows), false);
  assert.equal(sameAsPublished(own, own), true);
  assert.equal(sameAsPublished(follows, follows), true);
  assert.equal(sameAsPublished(price(null), price(null)), true, 'a setup from before links were stored');
  assert.equal(sameAsPublished(price(null), own), true, 'without a link a price is the product’s own');
  assert.equal(sameAsPublished(follows, price({ default: 'catalog' })), true, 'only the one price counts');
});

test('whether a size follows the method is a change to publish, also at the same amount', () => {
  const sizes = (small: 'catalog' | 'product', large = '') =>
    priced({ used: '' }, { small: '5.00', other: '9.00', large }, { small, other: 'product', large: small });
  assert.equal(sameAsPublished(sizes('catalog'), sizes('product')), false);
  assert.equal(sameAsPublished(sizes('product'), sizes('catalog')), false);
  assert.equal(sameAsPublished(sizes('catalog'), sizes('catalog')), true);
  const unpriced = (large: 'catalog' | 'product') => priced({ used: '' }, { small: '5.00', large: '' }, { large });
  assert.equal(sameAsPublished(unpriced('catalog'), unpriced('product')), true, 'a size without a price isn’t offered');
});

test('#1345: a new price of a method that no placement uses leaves nothing to publish', () => {
  const method = (id: string, amount: string) => ({ id, name: id, explanation: '', pricing: 'fixed', amount });
  const product = (used: string, unused: string, methodIds = ['used']) => ({
    bindings: {},
    product: placementProductSchema.parse({
      ...saved,
      methods: [method('used', used), method('unused', unused)],
      views: saved.views.map((view) => ({
        ...view,
        placements: view.placements.map((placement) => ({ ...placement, methodIds })),
      })),
    }),
  });
  assert.equal(sameAsPublished(product('5.00', '6.00'), product('5.00', '5.00')), true);
  assert.equal(sameAsPublished(product('6.00', '5.00'), product('5.00', '5.00')), false);
  assert.equal(sameAsPublished(product('5.00', '5.00', ['used', 'unused']), product('5.00', '5.00')), false);
  assert.equal(sameAsPublished(product('5.00', '5.00', []), product('5.00', '5.00')), false);
});
