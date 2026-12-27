/** Web and release scripts read the profiles here, so this file stays free of imports. Selecting one
 * grants nothing: it is compared with what Shopify shows for the store (`assertStoreRelease`). */

/** A profile binds versions of exactly one app; staging gets its own profiles, never prod's. */
export interface ShopifyAppIdentity {
  readonly appId: string;
  readonly appClientId: string;
  /** As in `/charges/<handle>/pricing_plans`. */
  readonly appHandle: string;
  /** APP_URL: signing checks the running server against it. */
  readonly appOrigin: string;
}
export const SHOPIFY_APPS = Object.freeze({
  production: Object.freeze({
    appId: '429028933633',
    appClientId: '1443cf6d03d39edae7c101a943c5c684',
    appHandle: 'insignia-1',
    appOrigin: 'https://app.insigniacustomizer.com',
  }),
  staging: Object.freeze({
    appId: '454004244481',
    appClientId: '10e4569ab23b399437095bed15d68842',
    appHandle: 'insignia-staging-2',
    appOrigin: 'https://app-staging.insigniacustomizer.com',
  }),
} satisfies Record<string, ShopifyAppIdentity>);
/** A write scope includes its read. */
export const REQUIRED_SCOPES: readonly string[] = Object.freeze([
  'write_products',
  'write_cart_transforms',
  'write_validations',
  'read_orders',
  'write_app_proxy',
]);
/** What Shopify can show of a Function build; it never shows the Wasm. */
export interface FunctionBuild {
  readonly sourceCommit: string;
  /** Every build names it, so a new build cannot silently inherit an older version. */
  readonly apiVersion: '2026-07' | '2026-10';
  readonly transform: { readonly inputQuerySha256: string };
  readonly validation: { readonly inputQuerySha256: string };
}
/** Reads header flags 3: a set signed at a company's own garment prices (docs/architecture/CART-LINE-V3.md). */
const COMPANY_PRICE_BUILD: FunctionBuild = Object.freeze({
  sourceCommit: '34019d1b5a61d9e2c9344bba45c21f5510c5d131',
  apiVersion: '2026-10',
  transform: { inputQuerySha256: 'b2839750c8c3c5eb324abe77b89a276aea0f96d852e09d2b8e6be5d79f1e3520' },
  validation: { inputQuerySha256: 'a2adb4d16d6be035cec3bf3f3891274660210e3492093af13bff3ae3dd91f208' },
});
/** Validation refuses customized items of a product whose customization was taken off. */
const REMOVED_PRODUCT_BUILD: FunctionBuild = Object.freeze({
  sourceCommit: '3c41ce4142d5ffd24acaaedb76a3ee6395d66e4d',
  apiVersion: '2026-10',
  transform: { inputQuerySha256: 'b2839750c8c3c5eb324abe77b89a276aea0f96d852e09d2b8e6be5d79f1e3520' },
  validation: { inputQuerySha256: '4b2b302de40ce9f5168eeed3dec4eff75f485148124925f38d51f62750c77ed5' },
});
/** No longer asks Shopify for the Market, and refuses a line without a signed base price. */
const NO_MARKET_BUILD: FunctionBuild = Object.freeze({
  sourceCommit: 'f1e6813cfb70feebec850fe53e93e1a5c87144c8',
  apiVersion: '2026-10',
  transform: { inputQuerySha256: 'ea82c73f6d7471e7f509774786e06ce5eda11b6448ea3a8d6fdf77070e6e9471' },
  validation: { inputQuerySha256: 'ea207f0d01972648defc43053150516e455a46653f1f5df005c9821f6baf7c74' },
});
interface ReleaseProfileEntry {
  /** The value of `INSIGNIA_RELEASE_PROFILE`. */
  readonly name: string;
  readonly activeVersionRef: string;
  readonly functions: FunctionBuild;
  readonly app: ShopifyAppIdentity;
  /** Highest header flags its Functions read, so the server may sign them; older Functions refuse such a cart.
   * Not 3 in production before the live draft-order check passed (specification §5.3, "Company buyers"). */
  readonly maxLineFlags: 1 | 3;
}
/** The running release of each environment, and its rollback if this server can sign for it. To add one, follow
 * deployment/m5-runtime/README.md, "Adding a release profile". */
const entries = [
  {
    name: 'prod-staging21b-6dab481b-20261223',
    activeVersionRef: '1308188803073',
    functions: COMPANY_PRICE_BUILD,
    app: SHOPIFY_APPS.production,
    maxLineFlags: 1,
  },
  {
    name: 'staging-insignia-staging-29-409bc3eb',
    activeVersionRef: '1313753137153',
    functions: NO_MARKET_BUILD,
    app: SHOPIFY_APPS.staging,
    maxLineFlags: 3,
  },
  {
    name: 'staging-insignia-staging-28-4aaf9271',
    activeVersionRef: '1312320684033',
    functions: NO_MARKET_BUILD,
    app: SHOPIFY_APPS.staging,
    maxLineFlags: 3,
  },
  // The rollback of Staging 28. Remove it and its binding file once Staging 29 is live.
  {
    name: 'staging-insignia-staging-27-0cafc81e',
    activeVersionRef: '1311515344897',
    functions: REMOVED_PRODUCT_BUILD,
    app: SHOPIFY_APPS.staging,
    maxLineFlags: 3,
  },
] as const satisfies readonly ReleaseProfileEntry[];
export type RuntimeReleaseProfileName = (typeof entries)[number]['name'];
export type RuntimeReleaseProfile = ReleaseProfileEntry & { readonly name: RuntimeReleaseProfileName };
export const RUNTIME_RELEASE_PROFILES: readonly RuntimeReleaseProfile[] = Object.freeze(
  entries.map((entry) => Object.freeze(entry)),
);
/** There is no default: a missing name is refused like an unknown one. */
export function resolveRuntimeReleaseProfile(name: unknown): RuntimeReleaseProfile {
  const profile = RUNTIME_RELEASE_PROFILES.find((candidate) => candidate.name === name);
  if (!profile) throw new Error('Reviewed runtime release profile required');
  return profile;
}

/** A staging app with a production profile (or the reverse) would sign against the wrong app's releases. */
export function assertRuntimeAppIdentity(
  profile: { readonly app: ShopifyAppIdentity },
  env: { readonly SHOPIFY_CLIENT_ID?: string | undefined; readonly INSIGNIA_SHOPIFY_APP_ID?: string | undefined },
): void {
  if (env.SHOPIFY_CLIENT_ID !== profile.app.appClientId || env.INSIGNIA_SHOPIFY_APP_ID !== profile.app.appId)
    throw new Error('Release profile belongs to a different Shopify app');
}

/** Unset (local development and tests) there is nothing to check. */
export function assertSelectedRuntimeAppIdentity(env: {
  readonly INSIGNIA_RELEASE_PROFILE?: string | undefined;
  readonly SHOPIFY_CLIENT_ID?: string | undefined;
  readonly INSIGNIA_SHOPIFY_APP_ID?: string | undefined;
}): void {
  if (env.INSIGNIA_RELEASE_PROFILE === undefined) return;
  assertRuntimeAppIdentity(resolveRuntimeReleaseProfile(env.INSIGNIA_RELEASE_PROFILE), env);
}
