import { createCustomerTranslator } from '@insignia/ui-localization/customer';
import { useEffect, useRef, useState } from 'preact/hooks';
import { itemCount } from '../../../../frontend/designer/src/item-count';
import { portFailure } from '../../../../frontend/designer/src/port-failure';
import type { RemovedItem } from './removed-items';
import { repairFailureView } from './repair-failure';

export type RepairAction = 'remove-all' | 'confirm' | 'retry';
/**
 * A cart write whose outcome is unknown, even with no visible line (#339). For one that Shopify didn't answer, removal
 * is the only remedy, so it is the primary action and the help says why it is needed. After an answered one Retry is
 * enough: it goes on with the cart as it is.
 */
export function DesignerRepair({
  locale,
  wording,
  requestCloseSignal,
  onAction,
  onClose,
}: {
  locale?: string;
  wording?: import('@insignia/contracts').MerchantCustomerWordingView;
  /** Counts the host's close requests (Escape outside this frame, the browser's Back button). */
  requestCloseSignal: number;
  onAction(action: RepairAction): Promise<RemovedItem[] | undefined>;
  onClose(): void;
}) {
  const { t, message, formatLocale } = createCustomerTranslator(locale, {
    wordingOverlay: wording?.overlays[createCustomerTranslator(locale).canonicalRequestedLocale ?? 'en'] ?? null,
  });
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState<ReturnType<typeof repairFailureView>>(),
    [review, setReview] = useState<RemovedItem[]>();
  // Escape reads the latest state through a ref: effects flush after paint, so a listener that closed over
  // `busy`/`review` would act on stale state for a tick after a re-render and drop or misroute a quick key.
  const latest = useRef({ busy, review, onClose });
  latest.current = { busy, review, onClose };
  async function action(kind: RepairAction) {
    if (busy) return;
    setBusy(true);
    setFailure(undefined);
    try {
      const next = await onAction(kind);
      if (next) setReview(next);
    } catch (error) {
      setFailure(repairFailureView(portFailure(error)));
    } finally {
      setBusy(false);
    }
  }
  // An open removal confirmation closes first, and nothing happens while an action is pending (Close is disabled then).
  function requestClose() {
    const { busy: pending, review: open, onClose: close } = latest.current;
    if (pending) return;
    if (open) setReview(undefined);
    else close();
  }
  // A request answered before this view appeared is not its own.
  const answeredClose = useRef(requestCloseSignal);
  useEffect(() => {
    if (requestCloseSignal === answeredClose.current) return;
    answeredClose.current = requestCloseSignal;
    requestClose();
  }, [requestCloseSignal]);
  useEffect(() => {
    // §8.1: Escape does exactly what Close does. Keys pressed in this frame never reach the host dialog,
    // so the view handles them. Capture on window so the suspended Designer behind this view sees the key as handled.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      requestClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  return (
    <main className="admin-preview-message">
      <section aria-label={t('customer:recovery.repairRequired')}>
        <div className="section-heading">
          <h1>{t('customer:recovery.repairRequired')}</h1>
        </div>
        <p>{t('customer:recovery.unresolvedWriteHelp')}</p>
        {failure && (
          <p className="cart-submit-error" role="alert">
            {message(failure.message)}
          </p>
        )}
        <div className="dialog-actions">
          {review ? (
            <>
              {!!review.length && (
                <>
                  <h2>{t('customer:recovery.removedItems')}</h2>
                  <ul className="removed-items">
                    {review.map((item) => (
                      <li key={item.label}>
                        <bdi>{item.label || t('customer:review.customizedProduct')}</bdi> ·{' '}
                        {t('customer:quantities.quantityCount', itemCount(item.quantity, formatLocale))}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <p>{t('customer:recovery.removeAllSummary')}</p>
              <button type="button" className="primary-button" disabled={busy} onClick={() => void action('confirm')}>
                {t(failure?.retry ? 'common:actions.retry' : 'customer:recovery.confirmRemoval')}
              </button>
              <button type="button" className="text-action" disabled={busy} onClick={() => setReview(undefined)}>
                {t('common:actions.cancel')}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="primary-button"
                disabled={busy}
                onClick={() => void action('remove-all')}
              >
                {t('customer:recovery.removeAll')}
              </button>
              <button type="button" className="text-action" disabled={busy} onClick={() => void action('retry')}>
                {t('common:actions.retry')}
              </button>
            </>
          )}
          <button type="button" className="text-action" disabled={busy} onClick={onClose}>
            {t('common:actions.close')}
          </button>
        </div>
      </section>
    </main>
  );
}
