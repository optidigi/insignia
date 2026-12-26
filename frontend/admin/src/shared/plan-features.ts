import type { BillingView } from './billing-view.js';

export interface PlanFeatures {
  productionTools: boolean;
  logoLater: boolean | null;
  productionToolsUpgrade: boolean;
}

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

/** `turn-off`: on although the plan lacks it. An unknown plan never blocks the switch. */
export function logoLaterSetting(allowed: boolean | null, on: boolean): 'available' | 'upgrade' | 'turn-off' {
  if (allowed !== false) return 'available';
  return on ? 'turn-off' : 'upgrade';
}
