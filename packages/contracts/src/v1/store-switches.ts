/** What the plan policy calls each thing that a setup can need from its plan. */
export const PLAN_RULES = {
  base: 'm5.configure',
  required: 'm5.required',
  logoLater: 'm5.logo-later',
  options: 'm5.production-options',
  pricing: 'm5.pricing',
} as const;
/** What the dashboard can give or take, on top of the plan (specification §6.6). A name here is the plan policy's. */
export const SWITCHABLE_FEATURES = [PLAN_RULES.logoLater, 'm5.copy-setup', 'm5.production-tools'] as const;
export type SwitchableFeature = (typeof SWITCHABLE_FEATURES)[number];
/**
 * Who gets a feature. Each one is on top of the stores whose plan has it. A number from 1 to 99 is a share: that
 * percentage of the other stores, and our test stores.
 */
export type FeatureAudience = 'plan' | 'test_stores' | 'everyone' | number;

/** The number of products is an exception too, but has no audience. */
export const INCLUDED_PRODUCTS = 'included-products';
export type StoreException = {
  allowed: boolean;
  /** Only for `INCLUDED_PRODUCTS`, where null means no limit. */
  places: number | null;
  /** From this moment on it no longer counts. */
  endsAt: string | null;
};
/** One change gives a feature to at most so many stores, or takes it back. */
export const MAX_STORES_AT_ONCE = 100;
export const MAX_GROUP_NAME = 60;

/** Stored facts, not the decision: `decideFeature` in the application package decides. */
export type StoreSwitches = {
  shopId: string;
  /** Marked by us. */
  testStore: boolean;
  /** Shopify says so. */
  developmentStore: boolean;
  /** Left out: by plan. */
  audiences: { [feature in SwitchableFeature]?: FeatureAudience };
  /** Only a plan gives these now. Who had one by us keeps its audience and exceptions, and has it again afterwards. */
  paused: readonly SwitchableFeature[];
  exceptions: { [name in SwitchableFeature | typeof INCLUDED_PRODUCTS]?: StoreException };
};
