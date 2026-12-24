/** What the per-shop verifier compares a store against: the app, the scopes and the Function build of each release
 * profile. The profiles themselves are listed once, in packages/shopify/src/runtime-release-profile.ts. `versionId`
 * names the app version the profile was made for; it labels the trusted release record and the web/worker request, and
 * is not read from Shopify. Which version is Active app-wide is governed by process (CI, staging, manual promote), not
 * by the verifier. Selection never grants access. */
import assert from 'node:assert/strict';
import type { AcceptedShopifyApiVersion } from '../../packages/application/src/shopify/api-version.ts';
// The source file, not the built package: this also runs where the workspace is not built (check:rust).
import { RUNTIME_RELEASE_PROFILES, SHOPIFY_APPS } from '../../packages/shopify/src/runtime-release-profile.ts';

/** Required scopes of every kept release. Scopes a store may still lack are the collector's OPTIONAL_GRANTS. */
const grants = [
  'write_products',
  'read_products',
  'read_publications',
  'read_cart_transforms',
  'read_validations',
  'write_cart_transforms',
  'write_validations',
  'read_orders',
  'read_app_proxy',
  'write_app_proxy',
];
/** Function API versions a build may name: ACCEPTED_SHOPIFY_API_VERSIONS in @insignia/application (spec §6.10).
 * Kept here so the packaged verifier needs no runtime import from the packages; profiles.test.mts keeps them equal. */
export const FUNCTION_API_VERSIONS: readonly AcceptedShopifyApiVersion[] = Object.freeze(['2026-07', '2026-10']);
/** The Shopify Functions API version a build was made for (its extensions' `api_version`). Every build names it, so
 * a new build cannot silently inherit an older version. The release record and Function ownership compare what
 * Shopify reports against this value. */
export function functionApiVersion(build: { readonly apiVersion: string }): AcceptedShopifyApiVersion {
  const version = build.apiVersion;
  assert.ok((FUNCTION_API_VERSIONS as readonly string[]).includes(version), 'unsupported_function_api_version');
  return version as AcceptedShopifyApiVersion;
}
/** The Function modules of a build (`config.module_id`, read back from App Management) with their fixed targets. */
const targetModules = (transform: string, validation: string) => ({
  transform: { moduleId: transform, target: 'cart.transform.run', export: 'cart_transform_run' },
  validation: {
    moduleId: validation,
    target: 'cart.validations.generate.run',
    export: 'cart_validations_generate_run',
  },
});
/** The Wasm the current source must reproduce with rust-toolchain.toml; `pnpm check:rust` (CI Functions suite) fails
 * when the rebuilt Wasm differs. Change it only with a reviewed new build. In this one Validation refuses customized items
 * of a product whose customization was taken off (#1387). Merged as 3c41ce41 (#1390); Staging 23 is the first release
 * that ships it. */
export const CURRENT_FUNCTION_BUILD = {
  sourceCommit: '3c41ce4142d5ffd24acaaedb76a3ee6395d66e4d',
  /** Its extensions' `api_version`. */
  apiVersion: '2026-10' as const,
  transform: {
    inputQuerySha256: 'b2839750c8c3c5eb324abe77b89a276aea0f96d852e09d2b8e6be5d79f1e3520',
    wasmSha256: 'eeae0ad1ca4929b8a19ce651f5799c1f330ce1bbd4992f6b7843a9edd9fe8b44',
  },
  validation: {
    inputQuerySha256: '4b2b302de40ce9f5168eeed3dec4eff75f485148124925f38d51f62750c77ed5',
    wasmSha256: '4d04e8e565df16365c66cf564834be2c72207768705720c03017ee90d8f85497',
  },
};
/** A plain product no longer takes the price from the designs beside it, and Validation's message names it, with a new
 * input query (#1295). Merged as aa356e16 (#1327); Staging 22 is the first release that ships it. */
const PLAIN_PRODUCT_BUILD = {
  sourceCommit: 'aa356e16eaf871fa94bbf539a9838a3dc6dda9c2',
  apiVersion: '2026-10' as const,
  transform: {
    inputQuerySha256: 'b2839750c8c3c5eb324abe77b89a276aea0f96d852e09d2b8e6be5d79f1e3520',
    wasmSha256: 'eeae0ad1ca4929b8a19ce651f5799c1f330ce1bbd4992f6b7843a9edd9fe8b44',
  },
  validation: {
    inputQuerySha256: '4b2b302de40ce9f5168eeed3dec4eff75f485148124925f38d51f62750c77ed5',
    wasmSha256: '3de5a3e6046d78837193bb0739579551baa62aed911dd108359fc9e6608ebb9c',
  },
};
/** Reads header flags 3: a set signed at a company's own garment prices, for its Shopify location only (#1228,
 * docs/architecture/CART-LINE-V3.md). Both input queries ask for that location. Merged as 34019d1b (#1259); Staging 19 is
 * the first release that ships it. */
const COMPANY_PRICE_BUILD = {
  sourceCommit: '34019d1b5a61d9e2c9344bba45c21f5510c5d131',
  apiVersion: '2026-10' as const,
  transform: {
    inputQuerySha256: 'b2839750c8c3c5eb324abe77b89a276aea0f96d852e09d2b8e6be5d79f1e3520',
    wasmSha256: '537854cac5f933e52ac5eeda66c2913eec387305083dcc4e9114f412d1642bec',
  },
  validation: {
    inputQuerySha256: 'a2adb4d16d6be035cec3bf3f3891274660210e3492093af13bff3ae3dd91f208',
    wasmSha256: '89df9ffa827a79a183ec8ac43921a6638e0bbe4c489eaef336b8bc14e595ab5b',
  },
};
/** Accepts a split signed cart line (owner decision, 21 December 2026; docs/architecture/CART-LINE-V3.md), merged as
 * 75db1b4c (#1198). Staging 13 is the first release that ships it. Currencies: the 43 of the first list. */
const SPLIT_LINE_BUILD = {
  sourceCommit: '75db1b4c1a9113fc1d3f9576a7b45ab598997bc2',
  apiVersion: '2026-10' as const,
  transform: {
    inputQuerySha256: '02ab5bcee805fba94dff9309a2e55cb1998651ca42fdba8564872ba891fd16ac',
    wasmSha256: 'f9069a887be2b3cbb028de72661cac43a83618d17e6ee37f1468f3f61fd8b9f4',
  },
  validation: {
    inputQuerySha256: '5867e61f07dbb4d6417df401b5ffbc47f0175eca1d00f7792621150713b18d7e',
    wasmSha256: 'aa62c30bdf85f17577c66677894e3caf67b315e668792881c298a9f6b3812afc',
  },
};
/** Every reviewed Function build the profiles run. Shopify gives each app its own modules for the same Wasm. */
const functionBuilds = [
  {
    app: SHOPIFY_APPS.production,
    functions: {
      ...COMPANY_PRICE_BUILD,
      targetModules: targetModules('3426878e-4140-4574-9160-f5867b03b89e', '6a5496fb-0fbc-4372-8a97-84cd6dcdd0c9'),
    },
  },
  {
    app: SHOPIFY_APPS.production,
    functions: {
      ...SPLIT_LINE_BUILD,
      targetModules: targetModules('45533d90-f2ea-4aa2-9ffc-cc57cf9d032e', 'b4a9ec5e-ae07-4e46-8893-782669405f21'),
    },
  },
  {
    app: SHOPIFY_APPS.staging,
    functions: {
      ...CURRENT_FUNCTION_BUILD,
      targetModules: targetModules('ebf7d20b-a1a5-488f-9e80-9bbe85f6a87f', '776e9be4-a128-444c-b8bd-a1f2c45858a6'),
    },
  },
  {
    app: SHOPIFY_APPS.staging,
    functions: {
      ...PLAIN_PRODUCT_BUILD,
      targetModules: targetModules('ebf7d20b-a1a5-488f-9e80-9bbe85f6a87f', '802108e5-2898-49bc-be61-665f1a422918'),
    },
  },
  {
    app: SHOPIFY_APPS.staging,
    functions: {
      ...COMPANY_PRICE_BUILD,
      targetModules: targetModules('1a85c81b-2c5d-40fc-8f7b-d851f0e06d1e', '352cc8f5-61b8-4889-8259-7c3a619c4528'),
    },
  },
];
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
const profiles = new Map<unknown, ReleaseProfile>(
  RUNTIME_RELEASE_PROFILES.map(({ name, activeVersionRef, functionsSourceCommit, app }) => {
    const build = functionBuilds.find(
      (candidate) => candidate.app === app && candidate.functions.sourceCommit === functionsSourceCommit,
    );
    assert.ok(build, 'reviewed_function_build_required');
    return [name, freeze({ versionId: activeVersionRef, grants, functions: build.functions, app })];
  }),
);
export interface ReleaseProfile {
  readonly versionId: string;
  readonly grants: readonly string[];
  readonly functions: (typeof functionBuilds)[number]['functions'];
  readonly app: (typeof RUNTIME_RELEASE_PROFILES)[number]['app'];
}
/** There is no default: a missing name is refused like an unknown one. */
export function releaseProfile(name: unknown): ReleaseProfile {
  const profile = profiles.get(name);
  assert.ok(profile, 'reviewed_release_profile_required');
  return profile;
}
/** Startup check: when the deployment names its Shopify app (`SHOPIFY_CLIENT_ID`,
 * `INSIGNIA_SHOPIFY_APP_ID`), it must be the app the selected profile's versions belong to. The
 * verifier itself takes the app only from the profile. */
export function assertProfileAppIdentity(profile: ReleaseProfile, env: Record<string, string | undefined>) {
  for (const [name, expected] of [
    ['SHOPIFY_CLIENT_ID', profile.app.appClientId],
    ['INSIGNIA_SHOPIFY_APP_ID', profile.app.appId],
  ] as const)
    assert.ok(env[name] === undefined || env[name] === expected, 'release_profile_app_mismatch');
}
