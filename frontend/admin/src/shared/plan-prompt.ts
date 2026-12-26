/** Only a fresh read that found no subscription qualifies, never a busy or failed one. */
const pricingPlans = /^https:\/\/admin\.shopify\.com\/store\/[a-z0-9][a-z0-9-]*\/charges\/[a-z0-9-]+\/pricing_plans$/;
const promptedKey = 'insignia:plan-selection-prompted';

export function planPageUrl(managementUrl: unknown): string | null {
  return typeof managementUrl === 'string' && pricingPlans.test(managementUrl) ? managementUrl : null;
}

export function planSelectionTarget(view: unknown): string | null {
  if (!view || typeof view !== 'object') return null;
  const { status, managementUrl } = view as { status?: unknown; managementUrl?: unknown };
  return status === 'inactive' ? planPageUrl(managementUrl) : null;
}

/** One automatic prompt per browser session; without storage none, so it can never loop. */
export function claimPlanSelectionPrompt(storage: () => Pick<Storage, 'getItem' | 'setItem'>): boolean {
  try {
    const session = storage();
    if (session.getItem(promptedKey) !== null) return false;
    session.setItem(promptedKey, '1');
    return session.getItem(promptedKey) !== null;
  } catch {
    return false;
  }
}
