import { useEffect, useRef, useState } from 'preact/hooks';
import type { BillingView } from '../shared/billing-view.js';
import { productNumber } from '../shared/product-number.ts';
import type { useMonthlyBilling } from '../shared/use-monthly-billing.js';

/** Only the current plan counts: it decides what customers can buy and what can be published. */
export function usePlanPlace({
  productId,
  activeRevision,
  billing,
}: {
  productId: string;
  /** Undefined until the product is read and while its customization is being taken off. */
  activeRevision: string | null | undefined;
  billing: Pick<ReturnType<typeof useMonthlyBilling>, 'view' | 'refresh'>;
}) {
  const [outcome, setOutcome] = useState<'none' | 'ready' | 'live'>('none');
  const [choosing, setChoosing] = useState(false);
  const outcomeNotice = useRef<HTMLDivElement>(null);
  const number = productNumber(productId);
  const limit = billing.view?.includedProducts;
  const places = limit?.current?.places;
  /** A publish or take-off changes the places: until Billing is read again, its old answer doesn't count for this
   * product. */
  const seen = useRef<{ productId: string; revision: string | null } | null>(null);
  const [outdated, setOutdated] = useState<BillingView | null>(null);
  useEffect(() => {
    if (activeRevision === undefined) return;
    const changed = seen.current?.productId === productId && activeRevision !== seen.current.revision;
    seen.current = { productId, revision: activeRevision };
    if (!changed || places === undefined) return;
    if (activeRevision) setOutdated(billing.view);
    billing.refresh();
  }, [productId, activeRevision]);
  const included =
    (outdated !== null && outdated === billing.view) || (!!number && !!limit?.current?.productIds.includes(number));
  useEffect(() => {
    // The window and its button are gone: focus the outcome rather than leaving it on the page body.
    if (outcome !== 'none') outcomeNotice.current?.focus();
  }, [outcome]);
  return {
    choose: limit?.canChoose && places !== undefined ? () => setChoosing(true) : undefined,
    places,
    window:
      choosing && places !== undefined
        ? {
            places,
            publishing: number,
            onClose: () => setChoosing(false),
            onChanged: () => billing.refresh(),
          }
        : null,
    chosen(productIds: string[]): boolean {
      const now = !!number && productIds.includes(number);
      setOutcome(now ? (activeRevision ? 'live' : 'ready') : 'none');
      billing.refresh();
      return now;
    },
    outcome,
    outcomeNotice,
    reset: () => setOutcome('none'),
    included: places !== undefined && included,
    full: places !== undefined && !included && (limit?.current?.productIds.length ?? 0) >= places,
    leftOut: places !== undefined && !included && !!activeRevision && outcome === 'none',
  };
}
