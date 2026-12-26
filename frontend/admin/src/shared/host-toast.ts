export type HostToast = { show(message: string, options?: { duration?: number }): unknown };

export const hostToast = (): HostToast | undefined =>
  (window as unknown as { shopify?: { toast?: HostToast } }).shopify?.toast;
