/** The running release of each Shopify app, for tests. Read from the list, so registering a release changes no test. */
import { RUNTIME_RELEASE_PROFILES, SHOPIFY_APPS } from '../../packages/shopify/src/runtime-release-profile.ts';
import { required } from './validation.mts';

export const PRODUCTION = required(RUNTIME_RELEASE_PROFILES.find(({ app }) => app === SHOPIFY_APPS.production));
export const STAGING = required(RUNTIME_RELEASE_PROFILES.find(({ app }) => app === SHOPIFY_APPS.staging));
