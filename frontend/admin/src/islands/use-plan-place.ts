import { useEffect, useRef, useState } from 'preact/hooks';
import type { BillingView } from '../shared/billing-view.js';
import { productNumber } from '../shared/product-number.ts';
import type { useMonthlyBilling } from '../shared/use-monthly-billing.js';

/** This product's place in a plan that includes a limited number of customizable products (#1332), as the editor shows
 * it: the current plan only, because that decides what customers can buy and what can be published. */
export function usePlanPlace({
  productId,
  activeRevision,
  billing,
}: {
  productId: string;
  /** The product's live version, null while it has none; undefined until the product is read and while its
   * customization is being taken off. */
  activeRevision: string | null | undefined;
  billing: Pick<ReturnType<typeof useMonthlyBilling>, 'view' | 'refresh'>;
}) {
  /** `live`: chosen for a published product, not after a publish refusal. */
  const [outcome, setOutcome] = useState<'none' | 'ready' | 'live'>('none');
  const [choosing, setChoosing] = useState(false);
  const outcomeNotice = useRef<HTMLDivElement>(null);
  const number = productNumber(productId);
  const limit = billing.view?.includedProducts;
  const places = limit?.current?.places;
  /** An accepted publish took a place in its own transaction. Until Billing is read again, its older answer doesn't
   * count for this product. Customization that was taken off freed one (#1357). */
  const seen = useRef<{ productId: string; revision: string | null } | null>(null);
  const [outdated, setOutdated] = useState<BillingView | null>(null);
  useEffect(() => {
    if (activeRevision === undefined) return;
    const changed = seen.current?.productId === productId && activeRevision !== seen.current.revision;
    seen.current = { productId, revision: activeRevision };
    // Without a limit nothing changed, so nothing is read again.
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
    /** Opens the window; absent for staff who can't choose and while the plan isn't known. */
    choose: limit?.canChoose && places !== undefined ? () => setChoosing(true) : undefined,
    /** How many products the current plan includes; undefined while it isn't known or has no limit. */
    places,
    /** The open window's own properties. */
    window:
      choosing && places !== undefined
        ? {
            places,
            publishing: number,
            onClose: () => setChoosing(false),
            onChanged: () => billing.refresh(),
          }
        : null,
    /** After the store owner saved: whether this product is one of the products now. */
    chosen(productIds: string[]): boolean {
      const now = !!number && productIds.includes(number);
      setOutcome(now ? (activeRevision ? 'live' : 'ready') : 'none');
      billing.refresh();
      return now;
    },
    outcome,
    outcomeNotice,
    reset: () => setOutcome('none'),
    /** The current plan includes this product. */
    included: places !== undefined && included,
    /** Every place is taken by other products. */
    full: places !== undefined && !included && (limit?.current?.productIds.length ?? 0) >= places,
    /** The product is published, but the current plan doesn't include it, so customers can't buy it. */
    leftOut: places !== undefined && !included && !!activeRevision && outcome === 'none',
  };
}
