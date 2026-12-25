import { RUNTIME_RELEASE_PROFILES } from '@insignia/shopify';

export function companyPricesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return RUNTIME_RELEASE_PROFILES.some(
    ({ name, maxLineFlags }) => name === env.INSIGNIA_RELEASE_PROFILE && maxLineFlags === 3,
  );
}
