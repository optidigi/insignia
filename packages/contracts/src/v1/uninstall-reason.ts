/** Why a store left, as its merchant chose in Shopify's list. `other` is also for words that we don't know. */
export const UNINSTALL_REASONS = [
  'features',
  'too_expensive',
  'not_using',
  'closing_or_pausing',
  'testing_apps',
  'not_working',
  'support',
  'other',
] as const;
export type UninstallReason = (typeof UNINSTALL_REASONS)[number];
