import { useEffect, useState } from 'preact/hooks';
import { authenticatedJson } from './admin-request.js';
import type { BillingView } from './billing-view.js';
import { planFeatures } from './plan-features.js';

export function useMonthlyBilling(enabled: boolean) {
  const [view, setView] = useState<BillingView | null>(null);
  const [revision, setRevision] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void authenticatedJson<BillingView>('/api/admin/billing', { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setView(value);
      })
      // A failed read keeps the last view: null only while Billing has never been read.
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setRefreshing(false);
      });
    return () => controller.abort();
  }, [enabled, revision]);

  return {
    view,
    ...planFeatures(enabled, view),
    /** Billing is being read again; `view` is the last one read. */
    refreshing,
    /** Reads Billing again. `known`: what an accepted change just made true, kept even if the read fails. */
    refresh: (known?: Partial<BillingView>) => {
      if (!enabled) return;
      if (known) setView((previous) => previous && { ...previous, ...known });
      setRefreshing(true);
      setRevision((value) => value + 1);
    },
  };
}
