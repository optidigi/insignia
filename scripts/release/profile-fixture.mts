/** The running release of each Shopify app, for tests. Read from the list, so registering a release changes no test. */
import { readFileSync } from 'node:fs';
import { RUNTIME_RELEASE_PROFILES, SHOPIFY_APPS } from '../../packages/shopify/src/runtime-release-profile.ts';
import { releaseProfile } from './profiles.mts';
import { required } from './validation.mts';

export const PRODUCTION = required(RUNTIME_RELEASE_PROFILES.find(({ app }) => app === SHOPIFY_APPS.production));
export const STAGING = required(RUNTIME_RELEASE_PROFILES.find(({ app }) => app === SHOPIFY_APPS.staging));
/** The Function build the running production release names. */
export const PRODUCTION_FUNCTIONS = releaseProfile(PRODUCTION.name).functions;
// The running build still asks for the Market and for the marker of the first signing format, and its Validation predates
// the product title and the short names that make room for it. Drop the replacements once production runs a newer build.
const query = (path: string) =>
  readFileSync(new URL(`../../extensions/${path}.graphql`, import.meta.url), 'utf8')
    .replace(/^#.*\n/, '')
    .replace(/^( *)line: attribute.*\n/m, '$&$1legacy: attribute(key: "_insignia_member_v2") { value }\n')
    .replace(/^ {2}localization \{.*(?= \}$)/m, '$& market { id }')
    .replace(
      '      cost { sum: subtotalAmount { amount code: currencyCode } }\n',
      '      cost {\n        amountPerQuantity { currencyCode }\n        subtotalAmount { amount currencyCode }\n      }\n',
    )
    .replace('plan: sellingPlanAllocation { p: sellingPlan', 'sellingPlanAllocation { sellingPlan')
    .replace('item: merchandise', 'merchandise')
    .replace('p: product', 'product')
    .replace('            t: title\n', '')
    .replace(/ [rs]: (metafield\(key: "insignia_(registration|policy)_v2"\)) \{ v: value \}/g, ' $2: $1 { value }');
/** The input queries that build was released with: the source, until a build changes them. */
export const PRODUCTION_QUERIES = {
  transform: query('insignia-cart-transform/src/cart_transform_run'),
  validation: query('insignia-cart-validation/src/cart_validations_generate_run'),
};
