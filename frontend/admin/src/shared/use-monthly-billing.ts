import { useEffect, useState } from 'preact/hooks';
import { authenticatedJson } from './admin-request.js';
import type { BillingView } from './billing-view.js';
import { planFeatures } from './plan-features.js';

export function useMonthlyBilling(enabled: boolean) {
  const [view, setView] = useState<BillingView | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void authenticatedJson<BillingView>('/api/admin/billing', { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setView(value);
      })
      // A failed read keeps the last view: null only while Billing has never been read.
      .catch(() => undefined);
    return () => controller.abort();
  }, [enabled, revision]);

  return {
    view,
    ...planFeatures(enabled, view),
    /** Reads Billing again. */
    refresh: () => {
      if (enabled) setRevision((value) => value + 1);
    },
  };
}
