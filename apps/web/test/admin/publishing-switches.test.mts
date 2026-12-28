import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MerchantDraft, StoreSwitches } from '@insignia/contracts';
import type { DurableCore } from '@insignia/database';
import type { AdminActor } from '../../src/server/admin/contracts.ts';
import type { MerchantCatalog } from '../../src/server/admin/merchant-catalog.ts';
import { createMerchantEntitlement } from '../../src/server/admin/merchant-entitlement.ts';
import { byPlan } from '../http-fixtures.mts';

const now = new Date('2026-12-29T12:00:00.000Z');
const actor = { tenantShopId: 'tenant', shopId: 'gid://shopify/Shop/1', installationGeneration: '1' } as AdminActor;
const plans = [
  { planHandle: 'insignia-free', policyId: 'free', features: ['base', 'm5.one-product'] },
  { planHandle: 'insignia-pro', policyId: 'pro', features: ['base', 'm5.logo-later'] },
].map((plan) => ({ ...plan, billing: 'recurring-only' as const }));

async function publish(
  plan: 'insignia-free' | 'insignia-pro',
  switches: Partial<StoreSwitches>,
  { logoLater = false, active = true } = {},
) {
  const { readEligibility } = createMerchantEntitlement({
    core: {
      tenants: {
        getActiveProviderScope: async () => ({
          shopId: 'tenant',
          installationGeneration: '1',
          shopifyShopId: '1',
          shopDomain: 'one.myshopify.com',
          externalInstallationId: null,
        }),
      },
      storeSwitches: { read: async () => ({ ...byPlan, ...switches }) },
      // Products 1 and 2 are published; the one to publish is 9.
      includedProducts: {
        read: async (_scope: unknown, places: number) => ({ productIds: ['1', '2'].slice(0, places) }),
      },
    } as unknown as DurableCore,
    sessions: { active: async () => {}, grant: () => {}, timeZone: () => null } as never,
    catalog: { presence: async () => ({ deleted: [] }) } as unknown as MerchantCatalog,
    commerce: {
      appId: 'gid://shopify/App/7',
      appHandle: 'insignia',
      policy: {
        catalog: { policyVersion: 'test', maxAgeMs: 60_000, plans },
        features: { base: 'base', required: 'base', logoLater: 'm5.logo-later', options: 'base', pricing: 'base' },
      },
      partner: {
        read: async () => ({
          schemaVersion: 'm4-active-subscription-v1',
          sourceApiVersion: '2026-07',
          appId: 'gid://shopify/App/7',
          shopId: actor.shopId,
          observedAt: now.toISOString(),
          active,
          billingPeriod: 'EVERY_30_DAYS',
          cancelAtEndOfCycle: false,
          trialEndsAt: null,
          currentBillingCycle: { startTime: '2026-12-01T00:00:00.000Z', endTime: '2026-12-31T00:00:00.000Z' },
          items: [{ handle: plan, price: { kind: 'flat', active: true }, usage: null }],
          pendingUpdate: null,
        }),
      } as never,
    },
    now: () => now,
  });
  const draft = {
    mode: 'required',
    placements: [{ logoLaterAllowed: logoLater }],
    productionOptions: [],
    pricingRules: [],
  };
  const answer = await (await readEligibility(actor))(draft as unknown as MerchantDraft, 'gid://shopify/Product/9');
  return answer.allowed ? ['allowed', answer.places ?? null] : answer.code;
}
const exception = (allowed: boolean) => ({ 'm5.logo-later': { allowed, places: null, endsAt: null } });
const places = (value: number | null) => ({ 'included-products': { allowed: true, places: value, endsAt: null } });

test('publishing follows the switches of the store', async () => {
  const logoLater = { logoLater: true };
  assert.equal(await publish('insignia-free', {}), 'FREE_PRODUCT_TAKEN');
  assert.deepEqual(await publish('insignia-free', { exceptions: places(3) }), ['allowed', 3]);
  assert.deepEqual(await publish('insignia-free', { exceptions: places(null) }), ['allowed', null]);
  assert.equal(await publish('insignia-pro', { exceptions: places(2) }), 'FREE_PRODUCT_TAKEN');
  assert.deepEqual(await publish('insignia-pro', {}, logoLater), ['allowed', null]);
  assert.equal(await publish('insignia-pro', { exceptions: exception(false) }, logoLater), 'LOGO_LATER_PLAN_REQUIRED');
  const given = { exceptions: { ...exception(true), ...places(null) } };
  assert.deepEqual(await publish('insignia-free', given, logoLater), ['allowed', null]);
  assert.equal(await publish('insignia-free', given, { active: false }), 'PLAN_FEATURE_REQUIRED');
});
