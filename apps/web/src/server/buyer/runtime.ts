import { createBuyerBootstrap } from './bootstrap.ts';
import type { BuyerServices } from './service.ts';

let configured: BuyerServices | undefined;
let pending: Promise<BuyerServices | undefined> | undefined;
export async function buyerServices(): Promise<BuyerServices | undefined> {
  if (configured) return configured;
  pending ??= createBuyerBootstrap()
    .then((value) => {
      configured = value;
      return value;
    })
    .catch(() => undefined);
  return pending;
}
