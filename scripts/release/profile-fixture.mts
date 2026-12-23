/** The running release of each Shopify app, for tests. Read from the list, so registering a release changes no test. */
import { readFileSync } from 'node:fs';
import { RUNTIME_RELEASE_PROFILES, SHOPIFY_APPS } from '../../packages/shopify/src/runtime-release-profile.ts';
import { releaseProfile } from './profiles.mts';
import { required } from './validation.mts';

export const PRODUCTION = required(RUNTIME_RELEASE_PROFILES.find(({ app }) => app === SHOPIFY_APPS.production));
export const STAGING = required(RUNTIME_RELEASE_PROFILES.find(({ app }) => app === SHOPIFY_APPS.staging));
/** The Function build the running production release names. */
export const PRODUCTION_FUNCTIONS = releaseProfile(PRODUCTION.name).functions;
const query = (path: string) => readFileSync(new URL(`../../extensions/${path}.graphql`, import.meta.url), 'utf8');
/** The input queries that build was released with: the source, until a build changes them. */
export const PRODUCTION_QUERIES = {
  transform: query('insignia-cart-transform/src/cart_transform_run'),
  validation: query('insignia-cart-validation/src/cart_validations_generate_run'),
};
