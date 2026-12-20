import { vi } from 'vitest';
import type { QuoteAuthorityPorts } from '../src/quote/accept-quote.js';

const hash = 'a'.repeat(64);
export const now = new Date('2026-11-01T05:30:00.000Z');
export const config = {
  version: 'm2-published-config-v1' as const,
  shopId: 'shop',
  productId: 'product',
  revisionId: 'revision',
  revisionContentHash: hash,
  shopCurrency: 'USD',
  methods: [{ id: 'method' }],
  placements: [{ id: 'front', allowedMethodIds: ['method'], allowedStepIds: ['step'], logoLaterAllowed: false }],
  productionOptions: [],
  pricingRules: [
    {
      id: 'final-price',
      scope: { kind: 'step' as const, placementId: 'front', stepId: 'step', methodId: 'method' },
      role: 'unit' as const,
      rate: { kind: 'fixed' as const, amount: { shopDecimal: '0.01', presentmentOverrides: [] } },
    },
  ],
};
export const group = {
  version: 'm2-customization-group-v1' as const,
  shopId: 'shop',
  productId: 'product',
  configRevisionId: 'revision',
  revisionContentHash: hash,
  design: {
    placements: [
      {
        placementId: 'front',
        methodId: 'method',
        stepId: 'step',
        artwork: { kind: 'revision' as const, revisionId: 'art' },
      },
    ],
    options: [],
  },
  variants: [{ variantId: 'variant', quantity: 2 }],
};
export const request = {
  shopId: 'shop',
  installationGeneration: '1',
  idempotencyKey: 'key',
  country: 'US',
  marketId: 'gid://shopify/Market/42',
  groups: [{ group, sellingPlanId: null }],
  capacity: { ordinaryLineCount: 0, inputBytes: 100 },
};

/** Every port of one acceptable quote: a two-item order of one product at a 0.01 surcharge. `saved` holds what the
 * store accepted; each issued set gets its own id, for the renewal window when there is one. */
export function quoteFixture() {
  const saved: unknown[] = [];
  let issuedSets = 0;
  const ports: QuoteAuthorityPorts = {
    clock: () => now,
    tenant: {
      getActive: vi.fn(async () => ({
        shopId: 'shop',
        installationGeneration: '1',
        shopifyShopGid: 'gid://shopify/Shop/7',
        authorizationGeneration: '11111111-1111-4111-8111-111111111111',
        authorizationEpoch: 1,
      })),
    },
    shop: {
      getContext: vi.fn(async () => ({
        shopId: 'shop',
        installationGeneration: '1',
        shopifyShopGid: 'gid://shopify/Shop/7',
        currency: 'USD',
        timezone: 'America/New_York',
      })),
    },
    entitlement: {
      getFresh: vi.fn(async () => ({
        active: true,
        freshness: 'fresh' as const,
        recognizedPolicyId: 'synthetic',
        policyVersion: 'test',
        trial: true,
        qualifyingUsageDisposition: 'NOT_METERED' as const,
      })),
    },
    publication: { getEffective: vi.fn(async () => ({ config, configId: 'cfg', operationId: 'op' })) },
    artwork: {
      readUsability: vi.fn<QuoteAuthorityPorts['artwork']['readUsability']>(async (input) =>
        input.choices.map((choice) => ({
          ...choice,
          shopId: input.shopId,
          installationGeneration: input.installationGeneration,
          status: 'usable' as const,
          lastFullyUsableLocalDay: 20760,
          observedAt: now.toISOString(),
        })),
      ),
    },
    catalog: {
      resolveVariantContext: vi.fn(async () => [
        {
          shopId: 'shop',
          installationGeneration: '1',
          productId: 'product',
          variantId: 'variant',
          productIdVerified: true as const,
          context: { country: 'US' },
          amount: '10.00',
          currencyCode: 'USD',
          sourceApiVersion: '2026-07',
          observedAt: '2026-11-01T05:29:00.000Z',
          freshUntil: '2026-11-01T05:34:00.000Z',
          correlation: { requestId: 'synthetic' },
        },
      ]),
    },
    currency: { exponent: () => 2 },
    leanContext: { assertSupported: vi.fn(async () => {}) },
    readiness: { assertReady: vi.fn(async () => {}) },
    authorization: {
      admit: vi.fn(),
      issue: vi.fn(async ({ quote, window }) => ({
        setId: `${(++issuedSets).toString().padStart(8, '0')}-2222-4222-8222-222222222222`,
        keyId: 7,
        publicKeyFingerprint: 'synthetic',
        firstValidDay: window?.issuedDay ?? quote.acceptedDay,
        lastValidDay: (window?.validThroughDay ?? quote.validThroughDay) + 30,
        validThroughDay: window?.validThroughDay ?? quote.validThroughDay,
        envelopeCarrier: 'envelope',
        members: quote.economics.lines.map((line: { lineIndex: number }) => ({
          lineIndex: line.lineIndex,
          carrier: `member${line.lineIndex}`,
        })),
      })),
    },
    store: {
      findCompleted: vi.fn(async () => null),
      accept: vi.fn(async (_input, commit) => {
        const value = await commit();
        saved.push(value);
        return value;
      }),
    },
    ids: { quoteId: () => '33333333-3333-4333-8333-333333333333' },
  };
  return { ports, saved };
}
