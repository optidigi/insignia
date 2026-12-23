import { useEffect, useRef, useState } from 'preact/hooks';
import { chooseFreeProduct } from '../shared/free-product-choice';
import { productNumber } from '../shared/product-number.ts';
import type { useMonthlyBilling } from '../shared/use-monthly-billing.js';
import { seeFreeProductSlot, unseenFreeProductSlot } from './free-product-slot';

/** `chosen-live`: chosen from the notice of a published product, not from a publish refusal. */
type FreeChoice = 'idle' | 'saving' | 'chosen' | 'chosen-live' | 'changed' | 'owner' | 'failed';

/** Choosing this product for Free from its editor: after a publish refusal, or from a published product's notice. */
export function useFreeProductChoice({
  productId,
  activeRevision,
  billing,
  refused,
  onSettled,
}: {
  productId: string;
  /** The product's live version, null while it has none; undefined until the product is read. */
  activeRevision: string | null | undefined;
  billing: Pick<ReturnType<typeof useMonthlyBilling>, 'view' | 'refreshing' | 'refresh'>;
  /** A banner is explaining that another product holds Free. */
  refused: boolean;
  onSettled(chosen: boolean): void;
}) {
  const [choice, setChoice] = useState<FreeChoice>('idle');
  const busy = useRef(false);
  const chosenNotice = useRef<HTMLDivElement>(null);
  const seenSlot = useRef(unseenFreeProductSlot);
  const slot = seeFreeProductSlot(seenSlot.current, { productId, activeRevision, billing: billing.view });
  useEffect(() => {
    const published = slot.publishes !== seenSlot.current.publishes;
    seenSlot.current = slot;
    // Free only: a paid plan never reaches this, so it reads nothing more.
    if (published) billing.refresh();
  });
  const number = productNumber(productId);
  const chosen = choice === 'chosen' || choice === 'chosen-live';
  /** The Free choice the page last read (Billing, store owner on Free), sent as the compare-and-set expectation. */
  const expected = slot.holder;
  /** Another product, not marked deleted in Shopify, holds Free: choosing this one stops it. */
  const liveHolder = typeof expected === 'string' && expected !== number && !slot.holderDeleted;
  /** Free, and this published product isn't the Free product while the slot is free or held by a product marked
   * deleted in Shopify (§6.6): nothing to publish, so the editor offers the choice itself. A live holder is the
   * publish refusal's case, except right after a choice found one chosen meanwhile. Only the current plan decides
   * checkout, so a paid plan with a pending move to Free (whose Billing view also carries the Free choice) shows none;
   * it can choose ahead from the Products list. Paid plans read no Free fields. */
  const notChosen =
    !refused &&
    !chosen &&
    slot.currentPlanFree &&
    expected !== undefined &&
    expected !== number &&
    !!activeRevision &&
    (!liveHolder || choice === 'changed');
  const modalId = 'editor-choose-free-product-modal';
  async function choose() {
    if (!number || expected === undefined || billing.refreshing || busy.current) return;
    busy.current = true;
    setChoice('saving');
    let outcome: FreeChoice = 'failed';
    try {
      const result = await chooseFreeProduct(number, expected);
      outcome =
        result === 'selected' ? (notChosen ? 'chosen-live' : 'chosen') : result === 'changed' ? 'changed' : 'owner';
    } catch {
      outcome = 'failed';
    } finally {
      // Hidden while the dialog is still in the document: App Bridge loses a hide sent after it leaves.
      document.getElementById(modalId)?.dispatchEvent(Object.assign(new Event('command'), { command: '--hide' }));
      setChoice(outcome);
      busy.current = false;
      // Publish eligibility (and the holding product's name) and the current choice are read again either way.
      const selected = outcome === 'chosen' || outcome === 'chosen-live';
      billing.refresh(selected ? { freeProductId: number, freeProductDeleted: false } : undefined);
      onSettled(selected);
    }
  }
  useEffect(() => {
    // The refusal and its actions are gone: focus the outcome rather than leaving it on the page body.
    if (chosen) chosenNotice.current?.focus();
  }, [choice]);
  return {
    choice,
    chosen,
    chosenNotice,
    /** Whether the page knows the current choice, which a new one is compared with. */
    known: expected !== undefined,
    /** Billing is being read again after a choice: the choice waits for the current expectation. A failed read keeps
     * the last one, which the server compares before it changes anything. */
    refreshing: billing.refreshing,
    liveHolder,
    /** Billing says no product is chosen for Free yet. */
    noneChosen: expected === null,
    /** The store is on Free now and another product holds it, so publishing this one is refused. */
    heldByOther: slot.currentPlanFree && liveHolder,
    /** This product is the Free product of a store that is on Free now. */
    holdsFree: slot.currentPlanFree && number !== null && expected === number,
    notChosen,
    modalId,
    choose,
    reset: () => setChoice('idle'),
  };
}
