import { describe, expect, it } from 'vitest';
import { AdminConfigViewSchema, AdminPublishEligibilityCodeSchema } from './admin-view.js';

const product = { id: 'gid://shopify/Product/1', title: 'T-shirt', status: 'ACTIVE', imageUrl: null, variants: [] };

describe('admin config view: a new store preparing', () => {
  it('carries an optional ISO time a publish can succeed from, and refuses anything else', () => {
    expect(AdminConfigViewSchema.parse({ product, config: null }).storePreparingUntil).toBeUndefined();
    expect(
      AdminConfigViewSchema.parse({ product, config: null, storePreparingUntil: '2026-12-13T17:14:27.000Z' })
        .storePreparingUntil,
    ).toBe('2026-12-13T17:14:27.000Z');
    for (const storePreparingUntil of ['soon', '2026-12-13', 1])
      expect(AdminConfigViewSchema.safeParse({ product, config: null, storePreparingUntil }).success).toBe(false);
  });
});

describe('admin config view: why a product cannot be published', () => {
  const view = (publishEligibility: object) => ({
    product,
    config: {
      configId: 'c',
      installationGeneration: '1',
      draftVersion: '1',
      draft: {
        version: 'm5-merchant-draft-v1',
        mode: 'required',
        shopCurrency: 'USD',
        methods: [{ id: 'print' }],
        placements: [{ id: 'front', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: false }],
        productionOptions: [],
        pricingRules: [],
        geometry: {
          version: 'm5-geometry-v1',
          views: [
            {
              id: 'front',
              image: { revisionId: 'product_111', width: 800, height: 900 },
              variantImages: [],
              placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.3 } }],
            },
          ],
          steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 80, height: 60 } }],
        },
      },
      currentShopCurrency: 'USD',
      publication: {
        state: 'DRAFT',
        revisionId: null,
        sourceDraftVersion: null,
        requestKey: null,
        reason: null,
        requiresAllChannelHold: null,
        functionReadiness: null,
      },
      publishEligibility,
    },
  });
  const read = (publishEligibility: object) =>
    AdminConfigViewSchema.parse(view(publishEligibility)).config?.publishEligibility;
  it('keeps a known refusal code, and reads one from a newer server as none instead of failing the view', () => {
    for (const refusalCode of AdminPublishEligibilityCodeSchema.options)
      expect(read({ allowed: false, reason: 'x', refusalCode })?.refusalCode).toBe(refusalCode);
    expect(read({ allowed: true, reason: null })?.refusalCode).toBeUndefined();
    expect(read({ allowed: false, reason: 'x', refusalCode: 'FROM_A_NEWER_SERVER' })).toEqual({
      allowed: false,
      reason: 'x',
    });
  });
  it('keeps `code` at the one value pages from before `refusalCode` parse', () => {
    expect(read({ allowed: false, reason: 'x', code: 'FREE_PRODUCT_TAKEN' })?.code).toBe('FREE_PRODUCT_TAKEN');
    expect(AdminConfigViewSchema.safeParse(view({ allowed: false, reason: 'x', code: 'OTHER' })).success).toBe(false);
  });
});
