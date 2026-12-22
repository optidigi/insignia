import { RUNTIME_RELEASE_PROFILES } from '@insignia/shopify';

/** Whether checkout can sell to companies (Shopify B2B) at their own prices, as the active release profile says. */
export function companyPricesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return RUNTIME_RELEASE_PROFILES.some(
    ({ name, maxLineFlags }) => name === env.INSIGNIA_RELEASE_PROFILE && maxLineFlags === 3,
  );
}
