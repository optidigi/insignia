import {
  type MerchantDraft,
  MerchantDraftSchema,
  MerchantPreferencesViewSchema,
  MethodCatalogViewSchema,
  type SelectedProductSetup,
  SelectedProductSetupSchema,
} from '@insignia/contracts';
import type { ConfigView } from '../../../src/shared/admin-view.ts';

export const authority = 'a'.repeat(64);
export const methodId = 'cc756ade-f50a-4f5c-94b7-fd320a7a75e6';
export const imageUrl = 'https://cdn.shopify.com/synthetic-selected/hoodie-front.jpg';
const rect = { centerX: 0.38, centerY: 0.315, width: 0.18, height: 0.15 };
export const setup = SelectedProductSetupSchema.parse({
  version: 'selected-product-setup-v1',
  product: {
    id: 'gid://shopify/Product/111',
    title: 'Synthetic selected hoodie',
    images: [{ id: 'product_111', url: imageUrl, width: 1000, height: 1000, alt: 'Synthetic owned hoodie' }],
    methods: [{ id: methodId, name: 'Printing', explanation: 'Full colour', pricing: 'fixed', amount: '3.50' }],
    views: [
      {
        id: 'front',
        name: 'Front',
        imageUrl,
        imageWidth: 1000,
        imageHeight: 1000,
        calibration: {
          imageUrl,
          imageWidth: 1000,
          imageHeight: 1000,
          a: { x: 0, y: 0 },
          b: { x: 0.5, y: 0 },
          distanceCm: 50,
        },
        placements: [
          {
            id: 'chest',
            name: 'Right chest',
            rect,
            widthCm: '18',
            heightCm: '15',
            methodIds: [methodId],
            logoLaterAllowed: true,
            customPlacementAllowed: false,
            sizes: [{ id: 'small', name: 'Small', widthPercent: '50', prices: {} }],
          },
        ],
      },
    ],
  },
  methodBindings: {
    [methodId]: {
      catalogMethodId: methodId,
      observedVersion: '1',
      name: { source: 'catalog', value: 'Printing' },
      explanation: { source: 'catalog', value: 'Full colour' },
      translations: {},
      prices: {
        default: { source: 'catalog', value: '3.50' },
        '["chest","small"]': { source: 'catalog', value: '3.50' },
      },
      review: null,
    },
  },
});
export const draft = MerchantDraftSchema.parse({
  version: 'm5-merchant-draft-v1',
  mode: 'required',
  shopCurrency: 'USD',
  methods: [{ id: methodId }],
  placements: [{ id: 'chest', allowedMethodIds: [methodId], allowedStepIds: ['chest:small'], logoLaterAllowed: true }],
  productionOptions: [],
  pricingRules: [
    {
      id: `price:chest:small:${methodId}`,
      scope: { kind: 'step', placementId: 'chest', stepId: 'chest:small', methodId },
      role: 'unit',
      rate: { kind: 'fixed', amount: { shopDecimal: '3.50', presentmentOverrides: [] } },
    },
  ],
  labels: {
    methods: { [methodId]: 'Printing' },
    placements: { chest: 'Right chest' },
    steps: { 'chest:small': 'Small' },
    views: { front: 'Front' },
  },
  geometry: {
    version: 'm5-geometry-v1',
    views: [
      {
        id: 'front',
        image: { revisionId: 'product_111', width: 1000, height: 1000 },
        variantImages: [],
        placements: [{ id: 'chest', rect }],
      },
    ],
    steps: [{ id: 'chest:small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 90, height: 75 } }],
  },
  selectedSetup: setup,
});
export const preferences = MerchantPreferencesViewSchema.parse({
  version: 'merchant-preferences-v1',
  authority,
  canEdit: true,
  shop: 'selected-browser.myshopify.com',
  guidanceVersion: '0',
  wordingVersion: '0',
  notificationsVersion: '0',
  usageStatisticsVersion: '0',
  notifications: { customerArtworkEmail: true },
  usageStatistics: true,
  guidance: { dismissed: false, completedSteps: [] },
  overlays: { en: { locale: 'en', messages: {} } },
});
export const catalog = MethodCatalogViewSchema.parse({
  canEdit: true,
  authority,
  currency: 'USD',
  shop: preferences.shop,
  methods: [
    {
      version: '1',
      currency: 'USD',
      configuration: {
        id: methodId,
        name: 'Printing',
        explanation: 'Full colour',
        pricing: 'fixed',
        amount: '3.50',
        assignment: 'manual',
        productIds: ['111'],
        tags: [],
        tagMatch: 'any',
      },
    },
  ],
});
export const product: ConfigView['product'] = {
  id: setup.product.id,
  title: setup.product.title,
  status: 'ACTIVE',
  imageUrl,
  variants: [
    {
      id: 'gid://shopify/ProductVariant/11',
      title: 'Navy / M',
      imageUrl,
      selectedOptions: [{ name: 'Size', value: 'M' }],
    },
  ],
  variantsTruncated: false,
  images: setup.product.images,
  tags: [],
  collections: [],
  collectionsTruncated: false,
  methodSetup: [{ methodId, locations: 1, pricedLocations: 1 }],
  configurationSummary: { state: 'draft', methods: ['Printing'], locations: ['Right chest'] },
  onlineStoreUrl: 'https://hoodies.example.test/products/hoodie',
  onlineStorePreviewUrl: null,
};

export function selectedConfigView(
  currentDraft: MerchantDraft = structuredClone(draft),
  version = '1',
  exists = true,
  state: 'DRAFT' | 'REMOTE_PENDING' | 'ACTIVE' = 'DRAFT',
  published: SelectedProductSetup | null = null,
): ConfigView {
  return {
    product,
    config: exists
      ? {
          configId: 'cfg-selected-111',
          installationGeneration: '1',
          draftVersion: version,
          draft: currentDraft,
          currentShopCurrency: 'USD',
          publishedSetup: published,
          publication: {
            state,
            revisionId: state === 'DRAFT' ? null : 'revision-selected-111',
            sourceDraftVersion: state === 'DRAFT' ? null : version,
            requestKey: state === 'DRAFT' ? null : 'm5pub_cfg-selected-111_2_1',
            activeRevisionId: state === 'ACTIVE' ? 'revision-selected-111' : null,
            reason: null,
            functionReadiness: 'ready',
          },
          publishEligibility: { allowed: true, reason: null },
        }
      : null,
  };
}
