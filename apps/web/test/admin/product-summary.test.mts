import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CatalogProduct } from '../../src/server/admin/contracts.ts';
import { productSummary } from '../../src/server/admin/product-summary.ts';

const product: CatalogProduct = {
  id: 'gid://shopify/Product/111',
  title: 'Wax',
  status: 'ACTIVE',
  imageUrl: null,
  tags: [],
  collections: [],
  variants: [],
};
/** A saved setup with these print locations, each using the one method. */
function setup(locations: string[], method = 'Print') {
  return {
    version: 'selected-product-setup-v1',
    methodBindings: {},
    product: {
      id: product.id,
      title: product.title,
      images: [{ id: 'photo', url: 'https://cdn.shopify.com/wax.jpg', width: 800, height: 800, alt: '' }],
      methods: [{ id: 'print', name: method, pricing: 'fixed', amount: '3.50' }],
      views: [
        {
          id: 'front',
          name: 'Front',
          imageUrl: 'https://cdn.shopify.com/wax.jpg',
          imageWidth: 800,
          imageHeight: 800,
          placements: locations.map((name, index) => ({
            id: `location-${index}`,
            name,
            rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
            widthCm: '10',
            heightCm: '10',
            methodIds: ['print'],
            sizes: [{ id: `small-${index}`, name: 'Small', widthPercent: '100', prices: {} }],
            logoLaterAllowed: true,
            customPlacementAllowed: false,
          })),
        },
      ],
    },
  };
}
const draft = (selectedSetup: ReturnType<typeof setup>) => ({
  version: 'm5-merchant-draft-v1',
  mode: 'required',
  shopCurrency: 'EUR',
  methods: [],
  placements: [],
  productionOptions: [],
  pricingRules: [],
  geometry: {},
  selectedSetup,
});
const presentation = (selectedSetup: ReturnType<typeof setup>) => ({
  version: 'm5-presentation-v1',
  labels: {},
  selectedSetup,
});

test('a published product lists what it was published with, not later unpublished edits', () => {
  const summary = productSummary(product, {
    draft: draft(setup([])),
    draftVersion: '3',
    published: true,
    publishedPresentation: presentation(setup(['Chest'])),
  });
  assert.deepEqual(summary.configurationSummary, {
    state: 'published',
    draftVersion: '3',
    methods: ['Print'],
    locations: ['Chest'],
  });
  // Method usage counts and method changes concern the draft the merchant edits.
  assert.deepEqual(summary.methodSetup, []);
});

test('a product without a newer draft, or never published, lists its draft', () => {
  for (const published of [true, false])
    assert.deepEqual(
      productSummary(product, {
        draft: draft(setup(['Back'])),
        draftVersion: '1',
        published,
        publishedPresentation: null,
      }).configurationSummary,
      { state: published ? 'published' : 'draft', draftVersion: '1', methods: ['Print'], locations: ['Back'] },
    );
});
