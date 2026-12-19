/** Deployment selects a closed reviewed target, never release authority.
 * Every consumer still independently reads and qualifies trusted release evidence. */
export type RuntimeReleaseProfileName =
  | 'prod-staging12-4b9fb6c7-20261219'
  | 'prod-staging11-f6b20fe9-20261216'
  | 'prod-staging10-bc27d511-20261215'
  | 'prod-staging9-3b5f199e-20261214'
  | 'prod-staging8-959c9972-20261214'
  | 'prod-staging7-b9374691-20261213'
  | 'prod-staging6-3280e251-20261213'
  | 'prod-staging5-33e9328b-20261211'
  | 'staging-insignia-staging-12-4b9fb6c7'
  | 'staging-insignia-staging-11-f6b20fe9'
  | 'staging-insignia-staging-10-bc27d511'
  | 'staging-insignia-staging-9-3b5f199e'
  | 'staging-insignia-staging-8-959c9972'
  | 'staging-insignia-staging-7-b9374691'
  | 'staging-insignia-staging-6-3280e251'
  | 'staging-insignia-staging-5-6a32f870'
  | 'staging-insignia-staging-4'
  | 'staging-insignia-staging-3'
  | 'native-qa-guidance-81434785'
  | 'native-pre-review-performance-e73f2a69'
  | 'native-review-readiness-849a38e1'
  | 'native-dependency-refresh-4991bcf9'
  | 'native-designer-intent-8e69c5ef'
  | 'native-escape-once-bcb6cd16'
  | 'native-cart-repair-2ed66ade'
  | 'native-sticky-keyboard-1127c3e2'
  | 'native-market-dialog-fdd262ea'
  | 'native-network-access-f57facc8'
  | 'native-review-market-6967baed'
  | 'native-scope60-9b677033'
  | 'native-noallorders-fc8f9e08'
  | 'native-batch-9b677033'
  | 'native-names-b8616d2a'
  | 'native-reinstall-eb2ce476'
  | 'native-cartfix-3075eac9'
  | 'native-uifix-565679f7'
  | 'native-allorders-c0bb261a'
  | 'native-scopes-e896db0a'
  | 'native-designer-d2002a28'
  | 'native-merchant-batch-a03b41ba'
  | 'native-a11y-quantity-9b5dbdee'
  | 'native-session-drafts-c78a8179'
  | 'native-repair-messages-bf512171'
  | 'native-buyer-fixes-fb436e16'
  | 'native-canonical-host-aa3b6166'
  | 'native-cart-line-v3-aa3b6166'
  | 'native-functions-renew-8fffc9de'
  | 'native-cart-repair-eb386d22'
  | 'native-canonical-313b12ad'
  | 'native-review-nav-8a7ee446'
  | 'native-loading-defd05b0'
  | 'native-review-cart-1f4595f'
  | 'native-startup-771bb8f'
  | 'native-recovery-e2c3dc5'
  | 'native-speed-e52be93'
  | 'native-performance-b2729a6'
  | 'native-parity-466a687'
  | 'native-behavior-6b6c15e'
  | 'native-selected-fixed-81830c6'
  | 'native-cart-fd9cc61'
  | 'native-fixed-5c04fa8'
  | 'native-theme-ced0143'
  | 'selected-ui-aab4a4b'
  | 'selected-ui-f48efa2'
  | 'm5-functions-9c2e56b42fbf'
  | 'm8-read-orders-617057f'
  | 'm8-app-proxy-3d2a02e'
  | 'm8-theme-c8d8713'
  | 'm8-cookie-91b35ab'
  | 'm8-preview-28443bd'
  | 'lean-markets-7b17cd9'
  | 'lean-privacy-theme-23fd116';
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
const PRODUCTION_APP = SHOPIFY_APPS.production;
const profiles = Object.freeze({
  /** Inactive production Staging 12 uses the 4b9fb6c7 theme and the production Staging 11 Function build. */
  'prod-staging12-4b9fb6c7-20261219': Object.freeze({
    name: 'prod-staging12-4b9fb6c7-20261219' as const,
    activeVersionRef: '1303231791105',
    functionsSourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
    app: PRODUCTION_APP,
  }),
  /** Inactive production Staging 11 uses the f6b20fe9 theme and the production Staging 10 Function build. */
  'prod-staging11-f6b20fe9-20261216': Object.freeze({
    name: 'prod-staging11-f6b20fe9-20261216' as const,
    activeVersionRef: '1299267125249',
    functionsSourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
    app: PRODUCTION_APP,
  }),
  /** Inactive production version `prod-staging10-bc27d511-20261215`: the Staging 10 theme extension (main bc27d511,
   * #1022 US spelling, Designer frame title, batched eligibility, per-language Designer chunks) and the required scope
   * `unauthenticated_read_product_listings` (#962) on the production app; Functions and their module IDs unchanged. */
  'prod-staging10-bc27d511-20261215': Object.freeze({
    name: 'prod-staging10-bc27d511-20261215' as const,
    activeVersionRef: '1296795500545',
    functionsSourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
    app: PRODUCTION_APP,
  }),
  /** Production version `prod-staging9-3b5f199e-20261214`: the Staging 9 theme extension (main 3b5f199e,
   * #995 Designer wording, #1003 too-large-to-check copy, #1005 later embed start) on the production app; Functions,
   * their module IDs and app configuration unchanged. */
  'prod-staging9-3b5f199e-20261214': Object.freeze({
    name: 'prod-staging9-3b5f199e-20261214' as const,
    activeVersionRef: '1295624372225',
    functionsSourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
    app: PRODUCTION_APP,
  }),
  /** Production version `prod-staging8-959c9972-20261214`: main 959c9972 (#975, API 2026-10) on the
   * production app, as insignia-staging-8-959c9972. Functions built at 2026-10 (new Function modules), webhooks at
   * 2026-10 plus `products/delete`, and the theme extension rebuilt from the 959c9972 CI build with translated block
   * schemas. */
  'prod-staging8-959c9972-20261214': Object.freeze({
    name: 'prod-staging8-959c9972-20261214' as const,
    activeVersionRef: '1295160803329',
    functionsSourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
    app: PRODUCTION_APP,
  }),
  /** Production version `prod-staging7-b9374691-20261213`: the Staging 7 theme extension (main b9374691,
   * #947 unsupported-Market refusal wins over sold-out Customise) on the production app; Functions, their module IDs
   * and app configuration unchanged. */
  'prod-staging7-b9374691-20261213': Object.freeze({
    name: 'prod-staging7-b9374691-20261213' as const,
    activeVersionRef: '1293466009601',
    functionsSourceCommit: '47527babe77a8db745a7f0cb03ad9e0cea787a07',
    app: PRODUCTION_APP,
  }),
  /** Production version `prod-staging6-3280e251-20261213`: the Staging 6 theme extension (main 3280e251,
   * #901 sold-out Customise) on the production app; Functions, their module IDs and app configuration unchanged. */
  'prod-staging6-3280e251-20261213': Object.freeze({
    name: 'prod-staging6-3280e251-20261213' as const,
    activeVersionRef: '1293353353217',
    functionsSourceCommit: '47527babe77a8db745a7f0cb03ad9e0cea787a07',
    app: PRODUCTION_APP,
  }),
  'prod-staging5-33e9328b-20261211': Object.freeze({
    name: 'prod-staging5-33e9328b-20261211' as const,
    activeVersionRef: '1291182505985',
    functionsSourceCommit: '47527babe77a8db745a7f0cb03ad9e0cea787a07',
    app: PRODUCTION_APP,
  }),
  /** Insignia Staging version `insignia-staging-12-4b9fb6c7` uses the theme build from main 4b9fb6c7 and the
   * Staging 11 Function build. */
  'staging-insignia-staging-12-4b9fb6c7': Object.freeze({
    name: 'staging-insignia-staging-12-4b9fb6c7' as const,
    activeVersionRef: '1302893035521',
    functionsSourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
    app: SHOPIFY_APPS.staging,
  }),
  /** Insignia Staging version `insignia-staging-11-f6b20fe9` uses the theme build from main f6b20fe9 and the
   * Staging 10 Function build. */
  'staging-insignia-staging-11-f6b20fe9': Object.freeze({
    name: 'staging-insignia-staging-11-f6b20fe9' as const,
    activeVersionRef: '1299179339777',
    functionsSourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
    app: SHOPIFY_APPS.staging,
  }),
  /** "Insignia Staging" version `insignia-staging-10-bc27d511`: Staging 9 with the theme extension rebuilt from
   * main bc27d511 (#1022 US spelling, Designer frame title, batched eligibility, per-language Designer chunks) and the
   * required scope `unauthenticated_read_product_listings` (#962); Functions unchanged. */
  'staging-insignia-staging-10-bc27d511': Object.freeze({
    name: 'staging-insignia-staging-10-bc27d511' as const,
    activeVersionRef: '1296666296321',
    functionsSourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
    app: SHOPIFY_APPS.staging,
  }),
  /** "Insignia Staging" version `insignia-staging-9-3b5f199e`: Staging 8 with the theme extension rebuilt from
   * main 3b5f199e (#995 Designer wording, #1003 too-large-to-check copy, #1005 later embed start); Functions and app
   * configuration unchanged. */
  'staging-insignia-staging-9-3b5f199e': Object.freeze({
    name: 'staging-insignia-staging-9-3b5f199e' as const,
    activeVersionRef: '1295623684097',
    functionsSourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
    app: SHOPIFY_APPS.staging,
  }),
  /** "Insignia Staging" version `insignia-staging-8-959c9972`: main 959c9972 (#975, API 2026-10). Functions built at
   * 2026-10 (new Function modules), webhooks at 2026-10 plus `products/delete`, and the theme extension rebuilt from
   * the 959c9972 CI build with translated block schemas. */
  'staging-insignia-staging-8-959c9972': Object.freeze({
    name: 'staging-insignia-staging-8-959c9972' as const,
    activeVersionRef: '1295007547393',
    functionsSourceCommit: '959c997295e4a395192d77610bc30f29377b94ef',
    app: SHOPIFY_APPS.staging,
  }),
  /** "Insignia Staging" version `insignia-staging-7-b9374691`: Staging 6 with the theme extension rebuilt from
   * main b9374691 (#947 unsupported-Market refusal wins over sold-out Customise); Functions and app configuration
   * unchanged. */
  'staging-insignia-staging-7-b9374691': Object.freeze({
    name: 'staging-insignia-staging-7-b9374691' as const,
    activeVersionRef: '1293462929409',
    functionsSourceCommit: '47527babe77a8db745a7f0cb03ad9e0cea787a07',
    app: SHOPIFY_APPS.staging,
  }),
  /** "Insignia Staging" version `insignia-staging-6-3280e251`: Staging 5 with the theme extension rebuilt from
   * main 3280e251 (#901 sold-out Customise); Functions and app configuration unchanged. */
  'staging-insignia-staging-6-3280e251': Object.freeze({
    name: 'staging-insignia-staging-6-3280e251' as const,
    activeVersionRef: '1293328842753',
    functionsSourceCommit: '47527babe77a8db745a7f0cb03ad9e0cea787a07',
    app: SHOPIFY_APPS.staging,
  }),
  'staging-insignia-staging-5-6a32f870': Object.freeze({
    name: 'staging-insignia-staging-5-6a32f870' as const,
    activeVersionRef: '1289858547713',
    functionsSourceCommit: '47527babe77a8db745a7f0cb03ad9e0cea787a07',
    app: SHOPIFY_APPS.staging,
  }),
  /** "Insignia Staging" version `insignia-staging-4`; Function build rustRefreshFunctions (main 47527bab). */
  'staging-insignia-staging-4': Object.freeze({
    name: 'staging-insignia-staging-4' as const,
    activeVersionRef: '1284106977281',
    functionsSourceCommit: '47527babe77a8db745a7f0cb03ad9e0cea787a07',
    app: SHOPIFY_APPS.staging,
  }),
  /** "Insignia Staging" version `insignia-staging-3`; same Function source as native-qa-guidance-81434785. */
  'staging-insignia-staging-3': Object.freeze({
    name: 'staging-insignia-staging-3' as const,
    activeVersionRef: '1274776518657',
    functionsSourceCommit: '4991bcf9043764aabf28b0c040d5b71609c7a8c0',
    app: SHOPIFY_APPS.staging,
  }),
  'native-qa-guidance-81434785': Object.freeze({
    name: 'native-qa-guidance-81434785' as const,
    activeVersionRef: '1269561884673',
    functionsSourceCommit: '4991bcf9043764aabf28b0c040d5b71609c7a8c0',
    app: PRODUCTION_APP,
  }),
  'native-pre-review-performance-e73f2a69': Object.freeze({
    name: 'native-pre-review-performance-e73f2a69' as const,
    activeVersionRef: '1269249933313',
    functionsSourceCommit: '4991bcf9043764aabf28b0c040d5b71609c7a8c0',
    app: PRODUCTION_APP,
  }),
  'native-review-readiness-849a38e1': Object.freeze({
    name: 'native-review-readiness-849a38e1' as const,
    activeVersionRef: '1268027162625',
    functionsSourceCommit: '4991bcf9043764aabf28b0c040d5b71609c7a8c0',
    app: PRODUCTION_APP,
  }),
  'native-dependency-refresh-4991bcf9': Object.freeze({
    name: 'native-dependency-refresh-4991bcf9' as const,
    activeVersionRef: '1267604848641',
    functionsSourceCommit: '4991bcf9043764aabf28b0c040d5b71609c7a8c0',
    app: PRODUCTION_APP,
  }),
  'native-designer-intent-8e69c5ef': Object.freeze({
    name: 'native-designer-intent-8e69c5ef' as const,
    activeVersionRef: '1266368151553',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-escape-once-bcb6cd16': Object.freeze({
    name: 'native-escape-once-bcb6cd16' as const,
    activeVersionRef: '1265289363457',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-cart-repair-2ed66ade': Object.freeze({
    name: 'native-cart-repair-2ed66ade' as const,
    activeVersionRef: '1265206460417',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-sticky-keyboard-1127c3e2': Object.freeze({
    name: 'native-sticky-keyboard-1127c3e2' as const,
    activeVersionRef: '1264667197441',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-market-dialog-fdd262ea': Object.freeze({
    name: 'native-market-dialog-fdd262ea' as const,
    activeVersionRef: '1264361504769',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-network-access-f57facc8': Object.freeze({
    name: 'native-network-access-f57facc8' as const,
    activeVersionRef: '1263405170689',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-review-market-6967baed': Object.freeze({
    name: 'native-review-market-6967baed' as const,
    activeVersionRef: '1263125463041',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-scope60-9b677033': Object.freeze({
    name: 'native-scope60-9b677033' as const,
    activeVersionRef: '1257303638017',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-noallorders-fc8f9e08': Object.freeze({
    name: 'native-noallorders-fc8f9e08' as const,
    activeVersionRef: '1248762724353',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-batch-9b677033': Object.freeze({
    name: 'native-batch-9b677033' as const,
    activeVersionRef: '1234668191745',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-names-b8616d2a': Object.freeze({
    name: 'native-names-b8616d2a' as const,
    activeVersionRef: '1234277105665',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-reinstall-eb2ce476': Object.freeze({
    name: 'native-reinstall-eb2ce476' as const,
    activeVersionRef: '1232902225921',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-cartfix-3075eac9': Object.freeze({
    name: 'native-cartfix-3075eac9' as const,
    activeVersionRef: '1227332452353',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-uifix-565679f7': Object.freeze({
    name: 'native-uifix-565679f7' as const,
    activeVersionRef: '1226879205377',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-allorders-c0bb261a': Object.freeze({
    name: 'native-allorders-c0bb261a' as const,
    activeVersionRef: '1225110192129',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-scopes-e896db0a': Object.freeze({
    name: 'native-scopes-e896db0a' as const,
    activeVersionRef: '1222703742977',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-designer-d2002a28': Object.freeze({
    name: 'native-designer-d2002a28' as const,
    activeVersionRef: '1222232834049',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-merchant-batch-a03b41ba': Object.freeze({
    name: 'native-merchant-batch-a03b41ba' as const,
    activeVersionRef: '1211378860033',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-a11y-quantity-9b5dbdee': Object.freeze({
    name: 'native-a11y-quantity-9b5dbdee' as const,
    activeVersionRef: '1207622696961',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-session-drafts-c78a8179': Object.freeze({
    name: 'native-session-drafts-c78a8179' as const,
    activeVersionRef: '1206211837953',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-repair-messages-bf512171': Object.freeze({
    name: 'native-repair-messages-bf512171' as const,
    activeVersionRef: '1205994881025',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-buyer-fixes-fb436e16': Object.freeze({
    name: 'native-buyer-fixes-fb436e16' as const,
    activeVersionRef: '1205760688129',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-canonical-host-aa3b6166': Object.freeze({
    name: 'native-canonical-host-aa3b6166' as const,
    activeVersionRef: '1203782746113',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-cart-line-v3-aa3b6166': Object.freeze({
    name: 'native-cart-line-v3-aa3b6166' as const,
    activeVersionRef: '1202999689217',
    functionsSourceCommit: 'aa3b6166eb2b4679f27e1b7f128d914137ba8412',
    app: PRODUCTION_APP,
  }),
  'native-functions-renew-8fffc9de': Object.freeze({
    name: 'native-functions-renew-8fffc9de' as const,
    activeVersionRef: '1202733449217',
    functionsSourceCommit: '8fffc9debc2bad4914aaa22dca82d8fdf272de5d',
    app: PRODUCTION_APP,
  }),
  'native-cart-repair-eb386d22': Object.freeze({
    name: 'native-cart-repair-eb386d22' as const,
    activeVersionRef: '1202503778305',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-canonical-313b12ad': Object.freeze({
    name: 'native-canonical-313b12ad' as const,
    activeVersionRef: '1201385144321',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-review-nav-8a7ee446': Object.freeze({
    name: 'native-review-nav-8a7ee446' as const,
    activeVersionRef: '1201192632321',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-loading-defd05b0': Object.freeze({
    name: 'native-loading-defd05b0' as const,
    activeVersionRef: '1201128341505',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-review-cart-1f4595f': Object.freeze({
    name: 'native-review-cart-1f4595f' as const,
    activeVersionRef: '1200729554945',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-startup-771bb8f': Object.freeze({
    name: 'native-startup-771bb8f' as const,
    activeVersionRef: '1200333160449',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-recovery-e2c3dc5': Object.freeze({
    name: 'native-recovery-e2c3dc5' as const,
    activeVersionRef: '1199953805313',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-speed-e52be93': Object.freeze({
    name: 'native-speed-e52be93' as const,
    activeVersionRef: '1199807692801',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-performance-b2729a6': Object.freeze({
    name: 'native-performance-b2729a6' as const,
    activeVersionRef: '1199754706945',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-parity-466a687': Object.freeze({
    name: 'native-parity-466a687' as const,
    activeVersionRef: '1199503441921',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-behavior-6b6c15e': Object.freeze({
    name: 'native-behavior-6b6c15e' as const,
    activeVersionRef: '1199244476417',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-selected-fixed-81830c6': Object.freeze({
    name: 'native-selected-fixed-81830c6' as const,
    activeVersionRef: '1199166783489',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-cart-fd9cc61': Object.freeze({
    name: 'native-cart-fd9cc61' as const,
    activeVersionRef: '1199122513921',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-fixed-5c04fa8': Object.freeze({
    name: 'native-fixed-5c04fa8' as const,
    activeVersionRef: '1198986199041',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'native-theme-ced0143': Object.freeze({
    name: 'native-theme-ced0143' as const,
    activeVersionRef: '1198938357761',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'selected-ui-aab4a4b': Object.freeze({
    name: 'selected-ui-aab4a4b' as const,
    activeVersionRef: '1197668466689',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'selected-ui-f48efa2': Object.freeze({
    name: 'selected-ui-f48efa2' as const,
    activeVersionRef: '1196974997505',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'lean-privacy-theme-23fd116': Object.freeze({
    name: 'lean-privacy-theme-23fd116' as const,
    activeVersionRef: '1171218169857',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'lean-markets-7b17cd9': Object.freeze({
    name: 'lean-markets-7b17cd9' as const,
    activeVersionRef: '1169137696769',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'm5-functions-9c2e56b42fbf': Object.freeze({
    name: 'm5-functions-9c2e56b42fbf' as const,
    activeVersionRef: '1163229200385',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'm8-read-orders-617057f': Object.freeze({
    name: 'm8-read-orders-617057f' as const,
    activeVersionRef: '1165513097217',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'm8-preview-28443bd': Object.freeze({
    name: 'm8-preview-28443bd' as const,
    activeVersionRef: '1168157736961',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'm8-cookie-91b35ab': Object.freeze({
    name: 'm8-cookie-91b35ab' as const,
    activeVersionRef: '1166710865921',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'm8-theme-c8d8713': Object.freeze({
    name: 'm8-theme-c8d8713' as const,
    activeVersionRef: '1166552825857',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
  'm8-app-proxy-3d2a02e': Object.freeze({
    name: 'm8-app-proxy-3d2a02e' as const,
    activeVersionRef: '1166090010625',
    functionsSourceCommit: '9b94149272d1b62c34f44dda3bde209e80b4ae22',
    app: PRODUCTION_APP,
  }),
});
export function resolveRuntimeReleaseProfile(name: unknown = 'm5-functions-9c2e56b42fbf') {
  if (typeof name !== 'string' || !Object.hasOwn(profiles, name))
    throw new Error('Reviewed runtime release profile required');
  return profiles[name as RuntimeReleaseProfileName];
}

/** The app identity of the reviewed profile whose sole Active version is `activeVersionRef`.
 * Version ids are global in Shopify, so a version names one app. */
export function runtimeReleaseAppForVersion(activeVersionRef: string): ShopifyAppIdentity {
  const apps = new Set(
    Object.values(profiles)
      .filter((profile) => profile.activeVersionRef === activeVersionRef)
      .map((profile) => profile.app),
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
