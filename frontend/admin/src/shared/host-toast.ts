export type HostToast = { show(message: string, options?: { duration?: number }): unknown };

/** Shopify's App Bridge toast, when the embedded admin provides one. Pages keep their own fallback without it. */
export const hostToast = (): HostToast | undefined =>
  (window as unknown as { shopify?: { toast?: HostToast } }).shopify?.toast;
