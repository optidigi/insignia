import type { BillingView } from './billing-view.js';

export interface PlanFeatures {
  productionTools: boolean;
  setupCopy: boolean;
  logoLater: boolean | null;
  productionToolsUpgrade: boolean;
  setupCopyUpgrade: boolean;
}

export function planFeatures(
  monthlyBilling: boolean,
  view: Pick<BillingView, 'productionTools' | 'setupCopy' | 'logoLater'> | null,
): PlanFeatures {
  if (!monthlyBilling)
    return {
      productionTools: true,
      setupCopy: true,
      logoLater: true,
      productionToolsUpgrade: false,
      setupCopyUpgrade: false,
    };
  // Billing sends `logoLater` only for a recognized plan, so its presence is what makes the plan known.
  const known = typeof view?.logoLater === 'boolean';
  return {
    productionTools: view?.productionTools === true,
    setupCopy: view?.setupCopy === true,
    logoLater: view?.logoLater ?? null,
    productionToolsUpgrade: known && view?.productionTools === false,
    setupCopyUpgrade: known && view?.setupCopy === false,
  };
}

/** `turn-off`: on although the plan lacks it. An unknown plan never blocks the switch. */
export function logoLaterSetting(allowed: boolean | null, on: boolean): 'available' | 'upgrade' | 'turn-off' {
  if (allowed !== false) return 'available';
  return on ? 'turn-off' : 'upgrade';
}
