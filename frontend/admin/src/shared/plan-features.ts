import type { BillingView } from './billing-view.js';

export interface PlanFeatures {
  /** Setup copying and batch production files. False until the plan is known. */
  productionTools: boolean;
  /** Collecting artwork after checkout; null until the plan is known. */
  logoLater: boolean | null;
  /** The plan is known and lacks production tools, so their disabled actions can say Insignia Pro has them. */
  productionToolsUpgrade: boolean;
}

/** The plan features the admin can offer. Without monthly billing nothing is plan-limited. */
export function planFeatures(
  monthlyBilling: boolean,
  view: Pick<BillingView, 'productionTools' | 'logoLater'> | null,
): PlanFeatures {
  if (!monthlyBilling) return { productionTools: true, logoLater: true, productionToolsUpgrade: false };
  // Billing sends `logoLater` only for a recognized plan, so its presence is what makes the plan known.
  const known = typeof view?.logoLater === 'boolean';
  return {
    productionTools: view?.productionTools === true,
    logoLater: view?.logoLater ?? null,
    productionToolsUpgrade: known && view?.productionTools === false,
  };
}

/**
 * How the "Allow orders without artwork" switch is offered. `upgrade`: the plan lacks it, so it can't be
 * turned on. `turn-off`: it is on although the plan lacks it (for example after a downgrade), so it stays
 * visible and can only be turned off. An unknown plan never blocks it; publishing checks the plan again.
 */
export function logoLaterSetting(allowed: boolean | null, on: boolean): 'available' | 'upgrade' | 'turn-off' {
  if (allowed !== false) return 'available';
  return on ? 'turn-off' : 'upgrade';
}
