/** The only list of release profiles, and what each expects of a store. Web and worker read it from this package; the
 * release scripts read this source file (scripts/release/profiles.mts), so it stays free of imports. Selecting a profile
 * grants nothing: web and worker compare it with what Shopify shows for the store (`assertStoreRelease`). */

/** The Shopify app a release profile's versions belong to. A profile binds versions of exactly
 * one app; staging (the "Insignia Staging" app) gets its own profiles, never prod's. */
export interface ShopifyAppIdentity {
  readonly appId: string;
  readonly appClientId: string;
  /** App handle in Shopify admin URLs, e.g. `/charges/<handle>/pricing_plans`. */
  readonly appHandle: string;
  /** The app's own origin (APP_URL): signing checks the running server against it. */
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
/** The scopes a store must have granted. A write scope includes its read. */
export const REQUIRED_SCOPES: readonly string[] = Object.freeze([
  'write_products',
  'write_cart_transforms',
  'write_validations',
  'read_orders',
  'write_app_proxy',
]);
/** What Shopify can show of a Function build. It never shows the Wasm. */
export interface FunctionBuild {
  readonly sourceCommit: string;
  /** Its extensions' `api_version`. Every build names it, so a new build cannot silently inherit an older version. */
  readonly apiVersion: '2026-07' | '2026-10';
  readonly transform: { readonly inputQuerySha256: string };
  readonly validation: { readonly inputQuerySha256: string };
}
/** Reads header flags 3: a set signed at a company's own garment prices, for its Shopify location only (#1228,
 * docs/architecture/CART-LINE-V3.md). Merged as 34019d1b (#1259); Staging 19 is the first release that ships it. */
const COMPANY_PRICE_BUILD: FunctionBuild = Object.freeze({
  sourceCommit: '34019d1b5a61d9e2c9344bba45c21f5510c5d131',
  apiVersion: '2026-10',
  transform: { inputQuerySha256: 'b2839750c8c3c5eb324abe77b89a276aea0f96d852e09d2b8e6be5d79f1e3520' },
  validation: { inputQuerySha256: 'a2adb4d16d6be035cec3bf3f3891274660210e3492093af13bff3ae3dd91f208' },
});
/** Validation refuses customized items of a product whose customization was taken off (#1387). Merged as 3c41ce41 (#1390);
 * Staging 23 is the first release that ships it. */
const REMOVED_PRODUCT_BUILD: FunctionBuild = Object.freeze({
  sourceCommit: '3c41ce4142d5ffd24acaaedb76a3ee6395d66e4d',
  apiVersion: '2026-10',
  transform: { inputQuerySha256: 'b2839750c8c3c5eb324abe77b89a276aea0f96d852e09d2b8e6be5d79f1e3520' },
  validation: { inputQuerySha256: '4b2b302de40ce9f5168eeed3dec4eff75f485148124925f38d51f62750c77ed5' },
});
interface ReleaseProfileEntry {
  /** The value of `INSIGNIA_RELEASE_PROFILE`. */
  readonly name: string;
  /** The Shopify app version the profile was made for. */
  readonly activeVersionRef: string;
  /** The Function build that version runs. */
  readonly functions: FunctionBuild;
  readonly app: ShopifyAppIdentity;
  /** Whether the worker may admit purchases made under this release. Required, so every new profile decides it. */
  readonly admitsPurchases: boolean;
  /** The highest header flags its Functions read (docs/architecture/CART-LINE-V3.md), so the server may sign them:
   * 1 signs each garment's own price, 3 also a company's prices for its location. Older Functions refuse such a cart.
   * In production not 3 before the live check with an order submitted as a draft has passed (implementation plan §5.3, "Company buyers"). */
  readonly maxLineFlags: 1 | 3;
}
/** The running release of each environment, and its rollback if this server can sign for it. Older images carry their own
 * list. To register a release, follow deployment/release-verifier/README.md, "Adding a release profile". */
const entries = [
  {
    name: 'prod-staging21b-6dab481b-20261223',
    activeVersionRef: '1308188803073',
    functions: COMPANY_PRICE_BUILD,
    app: SHOPIFY_APPS.production,
    admitsPurchases: true,
    maxLineFlags: 1,
  },
  {
    name: 'staging-insignia-staging-27-0cafc81e',
    activeVersionRef: '1311515344897',
    functions: REMOVED_PRODUCT_BUILD,
    app: SHOPIFY_APPS.staging,
    admitsPurchases: true,
    maxLineFlags: 3,
  },
  // The rollback of Staging 27. Remove it and its binding file once Staging 28 is live.
  {
    name: 'staging-insignia-staging-26-c57a0572',
    activeVersionRef: '1311376736257',
    functions: REMOVED_PRODUCT_BUILD,
    app: SHOPIFY_APPS.staging,
    admitsPurchases: true,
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

/** The app identity of the reviewed profile whose sole Active version is `activeVersionRef`.
 * Version ids are global in Shopify, so a version names one app. */
export function runtimeReleaseAppForVersion(activeVersionRef: string): ShopifyAppIdentity {
  const apps = new Set(
    RUNTIME_RELEASE_PROFILES.filter((profile) => profile.activeVersionRef === activeVersionRef).map(
      (profile) => profile.app,
    ),
  );
  if (apps.size !== 1) throw new Error('Reviewed runtime release version required');
  const [app] = apps;
  return app as ShopifyAppIdentity;
}

/** Startup check: the deployment's Shopify app (`SHOPIFY_CLIENT_ID`, `INSIGNIA_SHOPIFY_APP_ID`) must be
 * the app the selected release profile's versions belong to. A staging app with a production profile
 * (or the reverse) would otherwise verify and admit against the wrong app's releases. */
export function assertRuntimeAppIdentity(
  profile: { readonly app: ShopifyAppIdentity },
  env: { readonly SHOPIFY_CLIENT_ID?: string | undefined; readonly INSIGNIA_SHOPIFY_APP_ID?: string | undefined },
): void {
  if (env.SHOPIFY_CLIENT_ID !== profile.app.appClientId || env.INSIGNIA_SHOPIFY_APP_ID !== profile.app.appId)
    throw new Error('Release profile belongs to a different Shopify app');
}

/** Web and worker startup: a deployment that selects a release profile (`INSIGNIA_RELEASE_PROFILE`)
 * must run as that profile's Shopify app. Unset (local development and tests) selects nothing to check. */
export function assertSelectedRuntimeAppIdentity(env: {
  readonly INSIGNIA_RELEASE_PROFILE?: string | undefined;
  readonly SHOPIFY_CLIENT_ID?: string | undefined;
  readonly INSIGNIA_SHOPIFY_APP_ID?: string | undefined;
}): void {
  if (env.INSIGNIA_RELEASE_PROFILE === undefined) return;
  assertRuntimeAppIdentity(resolveRuntimeReleaseProfile(env.INSIGNIA_RELEASE_PROFILE), env);
}
