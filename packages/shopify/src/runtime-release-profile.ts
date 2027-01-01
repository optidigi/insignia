/** Web and release scripts read the profiles here, so this file stays free of imports. Selecting one
 * grants nothing: it is compared with what Shopify shows for the store (`assertStoreRelease`). */

/** A profile binds versions of exactly one app; the staging test app gets its own profiles, never production's. */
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
/** Refuses customized items of a product whose customization was taken off, and a line without a signed base price. */
const NO_MARKET_BUILD: FunctionBuild = Object.freeze({
  sourceCommit: 'f1e6813cfb70feebec850fe53e93e1a5c87144c8',
  apiVersion: '2026-10',
  transform: { inputQuerySha256: 'ea82c73f6d7471e7f509774786e06ce5eda11b6448ea3a8d6fdf77070e6e9471' },
  validation: { inputQuerySha256: 'ea207f0d01972648defc43053150516e455a46653f1f5df005c9821f6baf7c74' },
});
/** Takes 64 customized lines of 500,000 pieces each; earlier builds take 32 lines and 10,000 pieces in the cart. */
const LARGER_ORDERS_BUILD: FunctionBuild = Object.freeze({
  sourceCommit: '4cfe9c8d46dba107539ed5ab331c8d707e0bf06d',
  apiVersion: '2026-10',
  transform: { inputQuerySha256: '184dc3b7a97710870e8ef997e3081d9ea4c87e53ef072b01dc95b821d8d5637b' },
  validation: { inputQuerySha256: '97c24e927f28dd71985958d52c834c23745c2ad30d4915eb213ee7a723b7e475' },
});
interface ReleaseProfileEntry {
  /** The value of `INSIGNIA_RELEASE_PROFILE`. */
  readonly name: string;
  readonly activeVersionRef: string;
  readonly functions: FunctionBuild;
  readonly app: ShopifyAppIdentity;
  /** Highest header flags its Functions read, so the server may sign them; older Functions refuse such a cart. */
  readonly maxLineFlags: 1 | 3;
  /** Most customized lines that its Functions read. The server refuses a larger cart, and shows shoppers this limit and
   * the limit on pieces that belongs to it (`releaseCartCapacity`). */
  readonly maxLines: 32 | 64;
}
/** Production's running release, its next one and its rollback if this server can sign for it, and the test app's
 * newest. To add one, follow deployment/m5-runtime/README.md, "Adding a release profile". */
const entries = [
  {
    name: 'prod-release55-f5de6c5c-20270101',
    activeVersionRef: '1320695103489',
    functions: LARGER_ORDERS_BUILD,
    app: SHOPIFY_APPS.production,
    maxLineFlags: 3,
    maxLines: 64,
  },
  {
    name: 'prod-release47-15a81e94-20270101',
    activeVersionRef: '1320150761473',
    functions: LARGER_ORDERS_BUILD,
    app: SHOPIFY_APPS.production,
    maxLineFlags: 3,
    maxLines: 64,
  },
  {
    name: 'prod-release37-c8f1665a-20261230',
    activeVersionRef: '1318411436033',
    functions: NO_MARKET_BUILD,
    app: SHOPIFY_APPS.production,
    maxLineFlags: 3,
    maxLines: 32,
  },
  {
    name: 'staging-insignia-staging-30-ad59f28f',
    activeVersionRef: '1313831059457',
    functions: NO_MARKET_BUILD,
    app: SHOPIFY_APPS.staging,
    maxLineFlags: 3,
    maxLines: 32,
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
