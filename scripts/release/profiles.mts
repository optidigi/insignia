/** Closed reviewed profiles: what the per-shop verifier compares a store against (the app,
 * the scopes and the Function build). `versionId` names the app version the profile was made
 * for; it labels the trusted release record and the web/worker request, and is not read from
 * Shopify. Which version is Active app-wide is governed by process (CI, staging, manual
 * promote), not by the verifier. Selection never grants access. */
import assert from 'node:assert/strict';
import a11yQuantityBinding from '../../deployment/m5-runtime/native-a11y-quantity-release-binding.json' with {
  type: 'json',
};
import allOrdersBinding from '../../deployment/m5-runtime/native-allorders-release-binding.json' with { type: 'json' };
import batchBinding from '../../deployment/m5-runtime/native-batch-release-binding.json' with { type: 'json' };
import behaviorCandidate from '../../deployment/m5-runtime/native-behavior-release-binding.json' with { type: 'json' };
import buyerFixesBinding from '../../deployment/m5-runtime/native-buyer-fixes-release-binding.json' with {
  type: 'json',
};
import canonicalHostBinding from '../../deployment/m5-runtime/native-canonical-host-release-binding.json' with {
  type: 'json',
};
import canonicalBinding from '../../deployment/m5-runtime/native-canonical-release-binding.json' with { type: 'json' };
import cartLineV3Binding from '../../deployment/m5-runtime/native-cart-line-v3-release-binding.json' with {
  type: 'json',
};
import cartCandidate from '../../deployment/m5-runtime/native-cart-release-binding.json' with { type: 'json' };
import cartRepairBinding from '../../deployment/m5-runtime/native-cart-repair-release-binding.json' with {
  type: 'json',
};
import cartFixBinding from '../../deployment/m5-runtime/native-cartfix-release-binding.json' with { type: 'json' };
import dependencyRefreshBinding from '../../deployment/m5-runtime/native-dependency-refresh-release-binding.json' with {
  type: 'json',
};
import designerIntentBinding from '../../deployment/m5-runtime/native-designer-intent-release-binding.json' with {
  type: 'json',
};
import designerBinding from '../../deployment/m5-runtime/native-designer-release-binding.json' with { type: 'json' };
import escapeOnceBinding from '../../deployment/m5-runtime/native-escape-once-release-binding.json' with {
  type: 'json',
};
import fixedCandidate from '../../deployment/m5-runtime/native-fixed-release-binding.json' with { type: 'json' };
import functionsRenewBinding from '../../deployment/m5-runtime/native-functions-renew-release-binding.json' with {
  type: 'json',
};
import loadingCandidate from '../../deployment/m5-runtime/native-loading-release-binding.json' with { type: 'json' };
import marketDialogBinding from '../../deployment/m5-runtime/native-market-dialog-release-binding.json' with {
  type: 'json',
};
import merchantBatchBinding from '../../deployment/m5-runtime/native-merchant-batch-release-binding.json' with {
  type: 'json',
};
import namesBinding from '../../deployment/m5-runtime/native-names-release-binding.json' with { type: 'json' };
import networkAccessBinding from '../../deployment/m5-runtime/native-network-access-release-binding.json' with {
  type: 'json',
};
import noAllOrdersBinding from '../../deployment/m5-runtime/native-noallorders-release-binding.json' with {
  type: 'json',
};
import parityCandidate from '../../deployment/m5-runtime/native-parity-release-binding.json' with { type: 'json' };
import performanceCandidate from '../../deployment/m5-runtime/native-performance-release-binding.json' with {
  type: 'json',
};
import preReviewPerformanceBinding from '../../deployment/m5-runtime/native-pre-review-performance-e73f2a69-release-binding.json' with {
  type: 'json',
};
import qaGuidanceBinding from '../../deployment/m5-runtime/native-qa-guidance-81434785-release-binding.json' with {
  type: 'json',
};
import recoveryCandidate from '../../deployment/m5-runtime/native-recovery-release-binding.json' with { type: 'json' };
import reinstallBinding from '../../deployment/m5-runtime/native-reinstall-release-binding.json' with { type: 'json' };
import repairMessagesBinding from '../../deployment/m5-runtime/native-repair-messages-release-binding.json' with {
  type: 'json',
};
import reviewCartCandidate from '../../deployment/m5-runtime/native-review-cart-release-binding.json' with {
  type: 'json',
};
import reviewMarketBinding from '../../deployment/m5-runtime/native-review-market-release-binding.json' with {
  type: 'json',
};
import reviewNavBinding from '../../deployment/m5-runtime/native-review-nav-release-binding.json' with { type: 'json' };
import reviewReadinessBinding from '../../deployment/m5-runtime/native-review-readiness-849a38e1-release-binding.json' with {
  type: 'json',
};
import scope60Binding from '../../deployment/m5-runtime/native-scope60-release-binding.json' with { type: 'json' };
import scopesBinding from '../../deployment/m5-runtime/native-scopes-release-binding.json' with { type: 'json' };
import selectedOnlyCandidate from '../../deployment/m5-runtime/native-selected-fixed-release-binding.json' with {
  type: 'json',
};
import sessionDraftsBinding from '../../deployment/m5-runtime/native-session-drafts-release-binding.json' with {
  type: 'json',
};
import speedCandidate from '../../deployment/m5-runtime/native-speed-release-binding.json' with { type: 'json' };
import startupCandidate from '../../deployment/m5-runtime/native-startup-release-binding.json' with { type: 'json' };
import stickyKeyboardBinding from '../../deployment/m5-runtime/native-sticky-keyboard-release-binding.json' with {
  type: 'json',
};
import nativeThemeCandidate from '../../deployment/m5-runtime/native-theme-release-binding.json' with { type: 'json' };
import uiFixBinding from '../../deployment/m5-runtime/native-uifix-release-binding.json' with { type: 'json' };
import unsupportedRepairBinding from '../../deployment/m5-runtime/native-unsupported-repair-release-binding.json' with {
  type: 'json',
};
import productionStaging5Binding from '../../deployment/m5-runtime/prod-staging5-33e9328b-20261211-release-binding.json' with {
  type: 'json',
};
import productionStaging6Binding from '../../deployment/m5-runtime/prod-staging6-3280e251-20261213-release-binding.json' with {
  type: 'json',
};
import productionStaging7Binding from '../../deployment/m5-runtime/prod-staging7-b9374691-20261213-release-binding.json' with {
  type: 'json',
};
import productionStaging8Binding from '../../deployment/m5-runtime/prod-staging8-959c9972-20261214-release-binding.json' with {
  type: 'json',
};
import productionStaging9Binding from '../../deployment/m5-runtime/prod-staging9-3b5f199e-20261214-release-binding.json' with {
  type: 'json',
};
import productionStaging10Binding from '../../deployment/m5-runtime/prod-staging10-bc27d511-20261215-release-binding.json' with {
  type: 'json',
};
import productionStaging11Binding from '../../deployment/m5-runtime/prod-staging11-f6b20fe9-20261216-release-binding.json' with {
  type: 'json',
};
import productionStaging12Binding from '../../deployment/m5-runtime/prod-staging12-4b9fb6c7-20261219-release-binding.json' with {
  type: 'json',
};
import refreshCandidate from '../../deployment/m5-runtime/selected-refresh-release-binding.json' with { type: 'json' };
import selectedCandidate from '../../deployment/m5-runtime/selected-ui-release-binding.json' with { type: 'json' };
import proxyCandidate from '../../deployment/m8-journey/app-proxy-release-binding.json' with { type: 'json' };
import cookieThemeCandidate from '../../deployment/m8-journey/cookie-theme-release-binding.json' with { type: 'json' };
import leanMarketsCandidate from '../../deployment/m8-journey/lean-markets-release-binding.json' with { type: 'json' };
import privacyCandidate from '../../deployment/m8-journey/lean-privacy-release-binding.json' with { type: 'json' };
import previewThemeCandidate from '../../deployment/m8-journey/preview-theme-release-binding.json' with {
  type: 'json',
};
import candidate from '../../deployment/m8-journey/release-binding.json' with { type: 'json' };
import themeCandidate from '../../deployment/m8-journey/theme-release-binding.json' with { type: 'json' };
import type { AcceptedShopifyApiVersion } from '../../packages/application/src/shopify/api-version.ts';

const grants = [
  'write_products',
  'read_products',
  'read_publications',
  'read_product_listings',
  'read_cart_transforms',
  'read_validations',
  'write_cart_transforms',
  'write_validations',
];
/** Function artifacts each profile's version runs. `targetModules` are the Function modules'
 * fixed target configuration for that build (recorded in the trusted release record).
 * Profiles before the functions-renew transition preserve the original 9b94149 build. */
const originalFunctions = {
  sourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
  /** Its extensions' `api_version`. */
  apiVersion: '2026-07' as const,
  transform: {
    inputQuerySha256: '8d93a08697dd56e4aa3f857c3509e4d828a5f4195cb2e8cd878749c3e5729053',
    wasmSha256: '49248769ae4ce578af7c5e7fa77f8c230c8fd4f45b2d673c22cfed87ff946576',
  },
  validation: {
    inputQuerySha256: 'a0cd5d7262514c134efc8e9ce964b25b877ce56fc10d0cba6bdd1af82f2dc8c5',
    wasmSha256: '3193f60bbb29cdc473ce7ae73e88d1064ca7be2f03da2aade4e17ae1390366c6',
  },
  targetModules: {
    transform: {
      moduleId: '7eda302a-3e57-4bc6-b1d0-351935e7d757',
      target: 'cart.transform.run',
      export: 'cart_transform_run',
    },
    validation: {
      moduleId: 'd22718a8-1d61-4421-b352-63366af929ce',
      target: 'cart.validations.generate.run',
      export: 'cart_validations_generate_run',
    },
  },
}; /** Built from merge 8fffc9de (Function sources identical to PR293 merge c19069bc)
 * with scripts/functions/build-wasm.mts; owner authorized the byte change. */
const renewedFunctions = {
  sourceCommit: '8fffc9debc2bad4914aaa22dca82d8fdf272de5d',
  /** Its extensions' `api_version`. */
  apiVersion: '2026-07' as const,
  transform: {
    inputQuerySha256: '8d93a08697dd56e4aa3f857c3509e4d828a5f4195cb2e8cd878749c3e5729053',
    wasmSha256: 'f5979b61ba46c9ca315324500b1bedf806949ebf8fb8979494e0bdaf68e392f6',
  },
  validation: {
    inputQuerySha256: '5baff05ac4b1967bc7c9b461b7d6a8956344ddd8c9233708534e8814b34ebcc4',
    wasmSha256: '4a3e7495245e8716b976ff3c3816c4e144114883edd317afc38fdf84b369f9ec',
  },
  targetModules: {
    transform: {
      moduleId: 'cf3f4c5b-6e51-4140-a542-35aa352a7c9c',
      target: 'cart.transform.run',
      export: 'cart_transform_run',
    },
    validation: {
      moduleId: '4416125b-6b7d-40b2-a283-5090c0fe2540',
      target: 'cart.validations.generate.run',
      export: 'cart_validations_generate_run',
    },
  },
}; /** Built from merge aa3b6166 (cart-line v3 Functions and input queries) with
 * scripts/functions/build-wasm.mts; CI foundation 42932707400 built identical bytes.
 * Owner authorized the byte/behavior change and the single v3 cutover. */
const cartLineV3Functions = {
  sourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
  /** Its extensions' `api_version`. */
  apiVersion: '2026-07' as const,
  transform: {
    inputQuerySha256: '02ab5bcee805fba94dff9309a2e55cb1998651ca42fdba8564872ba891fd16ac',
    wasmSha256: '5c8708b578383d54f78b79534a3141515296f7b3864bce9852af0c678dbed677',
  },
  validation: {
    inputQuerySha256: '5867e61f07dbb4d6417df401b5ffbc47f0175eca1d00f7792621150713b18d7e',
    wasmSha256: '6c362b36a5cf3eba77dcf9accc64bf0ae3225d77c97dd01bcc9d3e0e1ea83de4',
  },
  targetModules: {
    transform: {
      moduleId: '826a9059-f6c2-49ff-861a-7155b1f848fb',
      target: 'cart.transform.run',
      export: 'cart_transform_run',
    },
    validation: {
      moduleId: '076bfef2-e925-4f68-bcb8-7398df7305c6',
      target: 'cart.validations.generate.run',
      export: 'cart_validations_generate_run',
    },
  },
}; /** Both Function binaries are from the reviewed dependency refresh and foundation run 45805199245. */
const dependencyRefreshFunctions = {
  sourceCommit: '4991bcf9043764aabf28b0c040d5b71609c7a8c0',
  /** Its extensions' `api_version`. */
  apiVersion: '2026-07' as const,
  transform: {
    inputQuerySha256: '02ab5bcee805fba94dff9309a2e55cb1998651ca42fdba8564872ba891fd16ac',
    wasmSha256: '98f240a894be1860c8491f01c1004d673ebf7ddda52c86ecb8ca716834680b1a',
  },
  validation: {
    inputQuerySha256: '5867e61f07dbb4d6417df401b5ffbc47f0175eca1d00f7792621150713b18d7e',
    wasmSha256: '9eaf1dcb9004f484ae791ba99d0edbff27d9fe4991ee919fcffd7c716d9c7732',
  },
  targetModules: {
    transform: {
      moduleId: '30886b08-6a7b-436f-9245-aab0bccbee30',
      target: 'cart.transform.run',
      export: 'cart_transform_run',
    },
    validation: {
      moduleId: '69b6edb6-1cad-48f7-8adc-db2defaeacbc',
      target: 'cart.validations.generate.run',
      export: 'cart_validations_generate_run',
    },
  },
}; /** The Shopify app each profile's versions belong to; same values as SHOPIFY_APPS in
 * packages/shopify/src/runtime-release-profile.ts (profiles.test.mts keeps them equal). */
export const SHOPIFY_APPS = {
  production: {
    appId: '429028933633',
    appClientId: '1443cf6d03d39edae7c101a943c5c684',
    appHandle: 'insignia-1',
    appOrigin: 'https://app.insigniacustomizer.com',
  },
  staging: {
    appId: '454004244481',
    appClientId: '10e4569ab23b399437095bed15d68842',
    appHandle: 'insignia-staging-2',
    appOrigin: 'https://app-staging.insigniacustomizer.com',
  },
} as const;
const PRODUCTION_APP = SHOPIFY_APPS.production;
/** Rust 1.100.1 and curve25519-dalek 5.1.0 (Renovate #764, #769), merged as 47527bab (#783): same
 * Function source and input queries as dependencyRefreshFunctions, new Wasm bytes. First released as
 * "Insignia Staging" version `insignia-staging-4`; `targetModules` are that version's Function modules
 * read back from App Management (`config.module_id`). */
const rustRefreshFunctions = {
  sourceCommit: '47527babe77a8db745a7f0cb03ad9e0cea787a07',
  /** Its extensions' `api_version`. */
  apiVersion: '2026-07' as const,
  transform: {
    inputQuerySha256: dependencyRefreshFunctions.transform.inputQuerySha256,
    wasmSha256: '1a37de24d11693ad8e4a9a1b45d1218be757709fd914384977f8f05704490b12',
  },
  validation: {
    inputQuerySha256: dependencyRefreshFunctions.validation.inputQuerySha256,
    wasmSha256: '43d207ccf6dcfb16d03e340abcf7c4235a070d84a4420eedb632fce3b9470e07',
  },
  targetModules: {
    transform: {
      moduleId: '882990d6-2a9d-454a-b662-db15d91e2bfd',
      target: 'cart.transform.run',
      export: 'cart_transform_run',
    },
    validation: {
      moduleId: '975e2b2b-ea92-4762-8066-d13aa91db960',
      target: 'cart.validations.generate.run',
      export: 'cart_validations_generate_run',
    },
  },
};
/** Production uses the same Function binaries as Staging 5 under its own existing registrations. */
const productionStaging5Functions = {
  ...rustRefreshFunctions,
  targetModules: {
    transform: {
      ...rustRefreshFunctions.targetModules.transform,
      moduleId: productionStaging5Binding.functionModuleIds.transform,
    },
    validation: {
      ...rustRefreshFunctions.targetModules.validation,
      moduleId: productionStaging5Binding.functionModuleIds.validation,
    },
  },
};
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
/** Function API 2026-10 (PR-C, spec §6.10) with serde 1.0.230 and serde_json 1.0.157 (Renovate #728), merged as
 * 959c9972 (#975): same Function source and input queries as rustRefreshFunctions, extensions and schemas at
 * 2026-10, new Wasm bytes. First released as "Insignia Staging" version `insignia-staging-8-959c9972`;
 * `targetModules` are that version's Function modules read back from App Management (`config.module_id`). */
const apiVersion202610Functions = {
  sourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
  /** Its extensions' `api_version`. */
  apiVersion: '2026-10' as const,
  transform: {
    inputQuerySha256: rustRefreshFunctions.transform.inputQuerySha256,
    wasmSha256: '81b9730819d42db36de2befc5af143a037d96fef29f2f529976879dc9bd19aad',
  },
  validation: {
    inputQuerySha256: rustRefreshFunctions.validation.inputQuerySha256,
    wasmSha256: '909fb140331f9f83977a5237e490dce99d2f636298d86d0f6ee43a615cfffe4c',
  },
  targetModules: {
    transform: {
      moduleId: '7c638c18-43a5-4a72-9003-711d87051540',
      target: 'cart.transform.run',
      export: 'cart_transform_run',
    },
    validation: {
      moduleId: '43d2101a-8a26-452e-a061-b7c9bd5b11c9',
      target: 'cart.validations.generate.run',
      export: 'cart_validations_generate_run',
    },
  },
};
/** Production runs the apiVersion202610Functions binaries under its own existing registrations: Shopify gave the
 * 2026-10 Wasm new Function modules on the production app too (`prod-staging8-959c9972-20261214`). */
const productionStaging8Functions = {
  ...apiVersion202610Functions,
  targetModules: {
    transform: {
      ...apiVersion202610Functions.targetModules.transform,
      moduleId: productionStaging8Binding.functionModuleIds.transform,
    },
    validation: {
      ...apiVersion202610Functions.targetModules.validation,
      moduleId: productionStaging8Binding.functionModuleIds.validation,
    },
  },
};
/** Every reviewed Function build a profile can name. */
export const FUNCTION_BUILDS = {
  originalFunctions,
  renewedFunctions,
  cartLineV3Functions,
  dependencyRefreshFunctions,
  rustRefreshFunctions,
  productionStaging5Functions,
  apiVersion202610Functions,
  productionStaging8Functions,
};
/** The Wasm the current source must reproduce with rust-toolchain.toml; `pnpm check:rust` (CI
 * Functions suite) fails when the rebuilt Wasm differs. Change it only with a reviewed new build. */
export const CURRENT_FUNCTION_BUILD = apiVersion202610Functions;

const profiles = {
  /** Inactive production Staging 12 uses the 4b9fb6c7 theme build. Shopify retained all 16 registrations
   * and the 15 non-theme configurations from production Staging 11. */
  'prod-staging12-4b9fb6c7-20261219': {
    versionId: productionStaging12Binding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: productionStaging8Functions,
    app: PRODUCTION_APP,
  },
  /** Inactive production Staging 11 uses the f6b20fe9 theme build. Shopify retained all 16 registrations
   * and the 15 non-theme configurations from production Staging 10. */
  'prod-staging11-f6b20fe9-20261216': {
    versionId: productionStaging11Binding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: productionStaging8Functions,
    app: PRODUCTION_APP,
  },
  /** Inactive production version `prod-staging10-bc27d511-20261215`, created 15 December 2026 from the Staging 10
   * theme build (main bc27d511: #1022 US spelling, Designer frame title, batched eligibility, per-language Designer
   * chunks) with the required scope `unauthenticated_read_product_listings` (#962). App Management readback found the
   * same 16 modules and registrations as prod-staging9-3b5f199e-20261214 with only the theme extension and the app
   * access scopes changed; the Function modules keep their IDs and configuration, so the profile reuses that Function
   * build. The grants are unchanged too: the new scope is in the collector's OPTIONAL_GRANTS. */
  'prod-staging10-bc27d511-20261215': {
    versionId: productionStaging10Binding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: productionStaging8Functions,
    app: PRODUCTION_APP,
  },
  /** Production version `prod-staging9-3b5f199e-20261214`, created 14 December 2026 from the Staging 9
   * theme build (main 3b5f199e: #995 Designer review rows and stepper wording, #1003 too-large-to-check artwork copy,
   * #1005 later embed start and clean-cart skip). App Management readback found the same 16 modules and registrations
   * as prod-staging8-959c9972-20261214 with only the theme extension changed; the Function modules keep their IDs and
   * configuration, so the profile reuses that Function build. */
  'prod-staging9-3b5f199e-20261214': {
    versionId: productionStaging9Binding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: productionStaging8Functions,
    app: PRODUCTION_APP,
  },
  /** Production version `prod-staging8-959c9972-20261214`, created 14 December 2026 from main 959c9972
   * (#975, API 2026-10), as insignia-staging-8-959c9972 on staging: both Function modules with the
   * apiVersion202610Functions Wasm at 2026-10 (new production Function modules), the webhooks at 2026-10 plus a
   * `products/delete` subscription, and the theme extension rebuilt from the 959c9972 CI build (translated block
   * schemas). App Management readback found the prod-staging7-b9374691-20261213 registrations plus one new webhook
   * subscription; grants are unchanged. */
  'prod-staging8-959c9972-20261214': {
    versionId: productionStaging8Binding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: productionStaging8Functions,
    app: PRODUCTION_APP,
  },
  /** Production version `prod-staging7-b9374691-20261213`, created 13 December 2026 from the Staging 7
   * theme build (main b9374691, #947 unsupported-Market refusal wins over sold-out Customise). App Management readback
   * found the same 15 modules and registrations as prod-staging6-3280e251-20261213 with only the theme extension
   * changed; the Function modules keep their IDs and configuration, so the profile reuses that Function build. */
  'prod-staging7-b9374691-20261213': {
    versionId: productionStaging7Binding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: productionStaging5Functions,
    app: PRODUCTION_APP,
  },
  /** Production version `prod-staging6-3280e251-20261213`, created 13 December 2026 from the Staging 6
   * theme build (main 3280e251, #901 sold-out Customise). App Management readback found the same 15 modules and
   * registrations as prod-staging5-33e9328b-20261211 with only the theme extension changed; the Function modules
   * keep their IDs and configuration, so the profile reuses that Function build. */
  'prod-staging6-3280e251-20261213': {
    versionId: productionStaging6Binding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: productionStaging5Functions,
    app: PRODUCTION_APP,
  },
  'prod-staging5-33e9328b-20261211': {
    versionId: productionStaging5Binding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: productionStaging5Functions,
    app: PRODUCTION_APP,
  },
  /** Insignia Staging version `insignia-staging-12-4b9fb6c7`, created inactive on 19 December 2026 from the main
   * 4b9fb6c7 CI theme build. App Management readback found the same 16 registrations and all 15 non-theme
   * modules as Staging 11 (moduleHash 811e7c82e5bc0cfa6c9a30f26de14eb2cc52a34d364a026064f9419219d1cfa7). */
  'staging-insignia-staging-12-4b9fb6c7': {
    versionId: '1302893035521',
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: apiVersion202610Functions,
    app: SHOPIFY_APPS.staging,
  },
  /** Insignia Staging version `insignia-staging-11-f6b20fe9`, created inactive on 16 December 2026 from the main
   * f6b20fe9 CI theme build. App Management readback found the same 16 registrations and all 15 non-theme
   * modules as Staging 10 (moduleHash 2130adf4fcd8fd8a26ccde5bd5ef415b0c805c0f9046e489f7dda3ecb7d21151). */
  'staging-insignia-staging-11-f6b20fe9': {
    versionId: '1299179339777',
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: apiVersion202610Functions,
    app: SHOPIFY_APPS.staging,
  },
  /** Insignia Staging version `insignia-staging-10-bc27d511`, created 15 December 2026 from the main bc27d511 CI
   * theme build (#1022 US spelling, Designer frame title, batched eligibility, per-language Designer chunks) with the
   * required scope `unauthenticated_read_product_listings` (#962). App Management readback (moduleHash
   * f0dbf5fda10635edf72eb0901cbd118de1182840a69affadfc7a64f526d0bd35) found the same 16 modules and registrations as
   * insignia-staging-9 with only the theme extension and the app access scopes changed. The Function modules keep their
   * IDs and configuration, so the Function build is unchanged. The grants are unchanged too: the new scope is in the
   * collector's OPTIONAL_GRANTS, so a store keeps verifying before and after its staff accept it. */
  'staging-insignia-staging-10-bc27d511': {
    versionId: '1296666296321',
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: apiVersion202610Functions,
    app: SHOPIFY_APPS.staging,
  },
  /** Insignia Staging version `insignia-staging-9-3b5f199e`, created 14 December 2026 from the main 3b5f199e CI
   * theme build (#995 Designer review rows and stepper wording, #1003 too-large-to-check artwork copy, #1005 later
   * embed start and clean-cart skip). App Management readback found the same 16 modules and registrations as
   * insignia-staging-8 with only the theme extension changed; Functions and grants are unchanged. */
  'staging-insignia-staging-9-3b5f199e': {
    versionId: '1295623684097',
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: apiVersion202610Functions,
    app: SHOPIFY_APPS.staging,
  },
  /** Insignia Staging version `insignia-staging-8-959c9972`, created 14 December 2026 from main 959c9972 (#975,
   * API 2026-10): both Function modules with the apiVersion202610Functions Wasm at 2026-10, the webhooks at 2026-10
   * plus a `products/delete` subscription, and the theme extension rebuilt from the 959c9972 CI build (translated
   * block schemas). App Management readback found the insignia-staging-7 registrations plus one new webhook
   * subscription; grants are unchanged. */
  'staging-insignia-staging-8-959c9972': {
    versionId: '1295007547393',
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: apiVersion202610Functions,
    app: SHOPIFY_APPS.staging,
  },
  /** Insignia Staging version `insignia-staging-7-b9374691`, created 13 December 2026 from the main b9374691 CI
   * theme build (#947 unsupported-Market refusal wins over sold-out Customise). App Management readback found the
   * same 15 modules and registrations as insignia-staging-6 with only the theme extension changed; Functions and
   * grants are unchanged. */
  'staging-insignia-staging-7-b9374691': {
    versionId: '1293462929409',
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: rustRefreshFunctions,
    app: SHOPIFY_APPS.staging,
  },
  /** Insignia Staging version `insignia-staging-6-3280e251`, released 13 December 2026: the theme extension
   * rebuilt from the main 3280e251 CI build (#901 sold-out Customise). App Management readback found the same
   * 15 modules as insignia-staging-5 with only the theme extension changed; Functions and grants are unchanged. */
  'staging-insignia-staging-6-3280e251': {
    versionId: '1293328842753',
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: rustRefreshFunctions,
    app: SHOPIFY_APPS.staging,
  },
  /** Inactive Insignia Staging candidate from main 6a32f870. App Management readback found only
   * the theme extension configuration changed from insignia-staging-4. */
  'staging-insignia-staging-5-6a32f870': {
    versionId: '1289858547713',
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: rustRefreshFunctions,
    app: SHOPIFY_APPS.staging,
  },
  /** "Insignia Staging" (shopify.app.staging.toml), version `insignia-staging-4`
   * (gid://shopify/Version/1284106977281), released on 2026-12-07 from main 47527bab: both Function
   * extensions built with Rust 1.100.1 (byte-identical to the rustRefreshFunctions pins), theme files
   * byte-identical to insignia-staging-3's. Only the two Function modules changed; the grants are
   * production's, as for insignia-staging-3. */
  'staging-insignia-staging-4': {
    versionId: '1284106977281',
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: rustRefreshFunctions,
    app: SHOPIFY_APPS.staging,
  },
  /** "Insignia Staging" (shopify.app.staging.toml), version `insignia-staging-3`
   * (gid://shopify/Version/1274776518657), released on 2026-12-01 with both Function extensions
   * built with Rust 1.100.0 (byte-identical to the dependencyRefreshFunctions pins) and the theme
   * extension from the main CI build. The staging toml declares the same scopes and optional
   * scopes as shopify.app.prod.toml, so grants and Functions equal production's
   * native-qa-guidance-81434785. */
  'staging-insignia-staging-3': {
    versionId: '1274776518657',
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: dependencyRefreshFunctions,
    app: SHOPIFY_APPS.staging,
  },
  'native-qa-guidance-81434785': {
    versionId: qaGuidanceBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: dependencyRefreshFunctions,
    app: PRODUCTION_APP,
  },
  'native-pre-review-performance-e73f2a69': {
    versionId: preReviewPerformanceBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: dependencyRefreshFunctions,
    app: PRODUCTION_APP,
  },
  'native-review-readiness-849a38e1': {
    versionId: reviewReadinessBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: dependencyRefreshFunctions,
    app: PRODUCTION_APP,
  },
  'native-dependency-refresh-4991bcf9': {
    versionId: dependencyRefreshBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: dependencyRefreshFunctions,
    app: PRODUCTION_APP,
  },
  'native-designer-intent-8e69c5ef': {
    versionId: designerIntentBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  'native-escape-once-bcb6cd16': {
    versionId: escapeOnceBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  'native-cart-repair-2ed66ade': {
    versionId: unsupportedRepairBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  'native-sticky-keyboard-1127c3e2': {
    versionId: stickyKeyboardBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  'native-market-dialog-fdd262ea': {
    versionId: marketDialogBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  'native-network-access-f57facc8': {
    versionId: networkAccessBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  'native-review-market-6967baed': {
    versionId: reviewMarketBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same 14 modules as noallorders, created by CLI so the theme files are uploaded (the Dashboard version lacked them).
  'native-scope60-9b677033': {
    versionId: scope60Binding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same theme, Functions and every non-access module as batch; read_all_orders leaves the required scopes (App Store 3.2.1).
  'native-noallorders-fc8f9e08': {
    versionId: noAllOrdersBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same Functions (incl. merchant-facing titles), non-theme modules, blocks, snippets and locales as names; theme assets change (PR 574).
  'native-batch-9b677033': {
    versionId: batchBinding.versionId,
    grants: [...grants, 'read_orders', 'read_all_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same Function wasm, queries, targets, non-theme modules, blocks, snippets and locales as reinstall; theme assets change and both
  // Function modules carry merchant-facing title/description (PR 566).
  'native-names-b8616d2a': {
    versionId: namesBinding.versionId,
    grants: [...grants, 'read_orders', 'read_all_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same Functions, non-theme modules, blocks and snippets as cartfix; theme assets change (PR 553).
  'native-reinstall-eb2ce476': {
    versionId: reinstallBinding.versionId,
    grants: [...grants, 'read_orders', 'read_all_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same Functions, non-theme modules, blocks and locales as uifix; only theme assets change (PR 546).
  'native-cartfix-3075eac9': {
    versionId: cartFixBinding.versionId,
    grants: [...grants, 'read_orders', 'read_all_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same Functions and non-theme modules as allorders; theme assets, cart-repair block and locales change (PR 542).
  'native-uifix-565679f7': {
    versionId: uiFixBinding.versionId,
    grants: [...grants, 'read_orders', 'read_all_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same theme, Functions and modules as scopes; only read_all_orders joins the required app_access scopes.
  'native-allorders-c0bb261a': {
    versionId: allOrdersBinding.versionId,
    grants: [...grants, 'read_orders', 'read_all_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same theme and Functions as designer; only the app_access scopes change (spec §6.1 baseline required).
  'native-scopes-e896db0a': {
    versionId: scopesBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same Functions as cart-line v3 and every non-theme module of merchant-batch; only theme assets change.
  'native-designer-d2002a28': {
    versionId: designerBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same Functions as cart-line v3 and every non-theme module of a11y-quantity; only theme assets change.
  'native-merchant-batch-a03b41ba': {
    versionId: merchantBatchBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same Functions as cart-line v3 and every non-theme module of session-drafts; only theme assets change.
  'native-a11y-quantity-9b5dbdee': {
    versionId: a11yQuantityBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same Functions as cart-line v3 and every non-theme module of repair-messages; only theme assets and the German locale change.
  'native-session-drafts-c78a8179': {
    versionId: sessionDraftsBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same Functions as cart-line v3 and every non-theme module of buyer-fixes; only theme assets change.
  'native-repair-messages-bf512171': {
    versionId: repairMessagesBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same Functions as cart-line v3 and every non-theme module of canonical-host; only theme assets change.
  'native-buyer-fixes-fb436e16': {
    versionId: buyerFixesBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  // Same Functions and theme as cart-line v3; only app URLs move to app.insigniacustomizer.com.
  'native-canonical-host-aa3b6166': {
    versionId: canonicalHostBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  'native-cart-line-v3-aa3b6166': {
    versionId: cartLineV3Binding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: cartLineV3Functions,
    app: PRODUCTION_APP,
  },
  'native-functions-renew-8fffc9de': {
    versionId: functionsRenewBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: renewedFunctions,
    app: PRODUCTION_APP,
  },
  'native-cart-repair-eb386d22': {
    versionId: cartRepairBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-canonical-313b12ad': {
    versionId: canonicalBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-review-nav-8a7ee446': {
    versionId: reviewNavBinding.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-loading-defd05b0': {
    versionId: loadingCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-review-cart-1f4595f': {
    versionId: reviewCartCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-startup-771bb8f': {
    versionId: startupCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-recovery-e2c3dc5': {
    versionId: recoveryCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-speed-e52be93': {
    versionId: speedCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-performance-b2729a6': {
    versionId: performanceCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-parity-466a687': {
    versionId: parityCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-behavior-6b6c15e': {
    versionId: behaviorCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-selected-fixed-81830c6': {
    versionId: selectedOnlyCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-cart-fd9cc61': {
    versionId: cartCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-fixed-5c04fa8': {
    versionId: fixedCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'native-theme-ced0143': {
    versionId: nativeThemeCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'selected-ui-aab4a4b': {
    versionId: refreshCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'selected-ui-f48efa2': {
    versionId: selectedCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'lean-privacy-theme-23fd116': {
    versionId: privacyCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'lean-markets-7b17cd9': {
    versionId: leanMarketsCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy', 'read_markets'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'm5-functions-9c2e56b42fbf': {
    versionId: '1163229200385',
    grants,
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'm8-read-orders-617057f': {
    versionId: candidate.versionId,
    grants: [...grants, 'read_orders'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'm8-preview-28443bd': {
    versionId: previewThemeCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'm8-cookie-91b35ab': {
    versionId: cookieThemeCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'm8-theme-c8d8713': {
    versionId: themeCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
  'm8-app-proxy-3d2a02e': {
    versionId: proxyCandidate.versionId,
    grants: [...grants, 'read_orders', 'read_app_proxy', 'write_app_proxy'],
    functions: originalFunctions,
    app: PRODUCTION_APP,
  },
};
function required<T>(value: T | undefined): T {
  assert(value !== undefined);
  return value;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
freeze(profiles);
function isProfileName(value: unknown): value is keyof typeof profiles {
  return typeof value === 'string' && Object.hasOwn(profiles, value);
}
export function releaseProfile(name: unknown = 'm5-functions-9c2e56b42fbf') {
  assert.ok(isProfileName(name), 'reviewed_release_profile_required');
  return required(profiles[name]);
}
export type ReleaseProfile = ReturnType<typeof releaseProfile>;
export const releaseProfileNames = () => Object.keys(profiles);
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
