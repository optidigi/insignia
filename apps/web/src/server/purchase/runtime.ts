import type { PurchaseHttpServices } from './http.ts';

let configured: PurchaseHttpServices | undefined;
let pending: Promise<PurchaseHttpServices | undefined> | undefined;
export async function purchaseServices(): Promise<PurchaseHttpServices | undefined> {
  if (configured) return configured;
  if (!pending)
    pending = import('./production.ts')
      .then((module) => module.createProductionPurchaseServices())
      .then((value) => {
        configured = value;
        return value;
      })
      .catch(() => undefined);
  return pending;
}
