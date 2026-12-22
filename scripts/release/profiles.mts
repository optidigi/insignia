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
 * when the rebuilt Wasm differs. Change it only with a reviewed new build. This one reads header flag 1: a set that signs
 * each garment's own price also checks out in another country at equal prices (#1237, docs/architecture/CART-LINE-V3.md).
 * Its Transform also copies a line's readable label, with a new input query.
 * No app version runs it yet: the first one that does adds its source commit to `functionBuilds`. */
export const CURRENT_FUNCTION_BUILD = {
  /** Its extensions' `api_version`. */
  apiVersion: '2026-10' as const,
  transform: {
    inputQuerySha256: 'a8f7773d7d36eb9da82f00a779c66c5b671d738e39af9dcb0a731d59f1f645bb',
    wasmSha256: 'd60ea2e60d92df261fe68ec1710531ba5c4f46abfa88c841e4ba9c1f26a73859',
  },
  validation: {
    inputQuerySha256: '0d9db52b381ade3c5bfd6afb864e76b0c15b9bcc6c30d64ee196a49a29aa96f5',
    wasmSha256: '3a24cc73fba63d8f3d370297f271dc68d4812158ab2dd49caa78ecd5c25892bf',
  },
};
/** Only changes a refusal text: a product that must be customized but was added plain gets its own, merged as 4d16bfb6
 * (#1241). Staging 17 is the first release that ships it. */
const REQUIRED_PRODUCT_TEXT_BUILD = {
  sourceCommit: '4d16bfb64c5e5d8bc631653049c20f490f73d739',
  apiVersion: '2026-10' as const,
  transform: {
    inputQuerySha256: 'cabeeee0ec266246d60ee9ceca2a77e8354067785fa40061cbf4d434aec8fe8a',
    wasmSha256: '175cdb40550b942c865322afa3a7ffd8cbef0f01d8e18dd5efa8738c6765ad78',
  },
  validation: {
    inputQuerySha256: '0d9db52b381ade3c5bfd6afb864e76b0c15b9bcc6c30d64ee196a49a29aa96f5',
    wasmSha256: '4bae948461efd4f3daaed8c29dead30b808dd50617752b8e891429eeb6b65d97',
  },
};
/** Knows every currency Shopify offers (#1230) and, with a new input query, refuses customized lines of a company buyer
 * (Shopify B2B), merged as 353d1b8e (#1231). Staging 16 is the first release that ships it. */
const COMPANY_REFUSAL_BUILD = {
  sourceCommit: '353d1b8e48b6f2fb778823703505baee4474a4f3',
  apiVersion: '2026-10' as const,
  transform: {
    inputQuerySha256: 'cabeeee0ec266246d60ee9ceca2a77e8354067785fa40061cbf4d434aec8fe8a',
    wasmSha256: '175cdb40550b942c865322afa3a7ffd8cbef0f01d8e18dd5efa8738c6765ad78',
  },
  validation: {
    inputQuerySha256: '0d9db52b381ade3c5bfd6afb864e76b0c15b9bcc6c30d64ee196a49a29aa96f5',
    wasmSha256: 'd236c364ecfb861b148deff906733a34ccffc7a250407892e42db62d23783dcf',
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
      ...SPLIT_LINE_BUILD,
      targetModules: targetModules('45533d90-f2ea-4aa2-9ffc-cc57cf9d032e', 'b4a9ec5e-ae07-4e46-8893-782669405f21'),
    },
  },
  {
    app: SHOPIFY_APPS.staging,
    functions: {
      ...REQUIRED_PRODUCT_TEXT_BUILD,
      targetModules: targetModules('d29ee1fc-6f65-4b8d-922d-09e9da090590', 'df8841fb-9c17-4a6e-b05f-7f551809d4b3'),
    },
  },
  {
    app: SHOPIFY_APPS.staging,
    functions: {
      ...COMPANY_REFUSAL_BUILD,
      targetModules: targetModules('d29ee1fc-6f65-4b8d-922d-09e9da090590', '7d59257b-4fbb-4b26-9eef-906c0025a1b9'),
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
