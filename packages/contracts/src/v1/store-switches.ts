/** What the dashboard can give or take, on top of the plan (specification §6.6). A name here is the plan policy's. */
export const SWITCHABLE_FEATURES = ['m5.logo-later', 'm5.copy-setup', 'm5.production-tools'] as const;
export type SwitchableFeature = (typeof SWITCHABLE_FEATURES)[number];
/** Who gets a feature. `test_stores` get it on top of the stores whose plan has it. */
export const FEATURE_AUDIENCES = ['plan', 'test_stores', 'everyone'] as const;
export type FeatureAudience = (typeof FEATURE_AUDIENCES)[number];

/** The number of products is an exception too, but has no audience. */
export const INCLUDED_PRODUCTS = 'included-products';
export type StoreException = {
  allowed: boolean;
  /** Only for `INCLUDED_PRODUCTS`, where null means no limit. */
  places: number | null;
  /** From this moment on it no longer counts. */
  endsAt: string | null;
};
/** Stored facts, not the decision: `grantedAccess` in the application package decides. */
export type StoreSwitches = {
  testStore: boolean;
  /** Left out: by plan. */
  audiences: { [feature in SwitchableFeature]?: FeatureAudience };
  exceptions: { [name in SwitchableFeature | typeof INCLUDED_PRODUCTS]?: StoreException };
};
