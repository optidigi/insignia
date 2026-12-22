import { createCustomerTranslator } from '@insignia/ui-localization/customer';
import { useEffect, useRef, useState } from 'preact/hooks';
import { itemCount } from '../../../../frontend/designer/src/item-count';
import { portFailure } from '../../../../frontend/designer/src/port-failure';
import type { DesignerQuoteReview } from '../../../../frontend/designer/src/quote-review';
import { reviewMoney } from '../../../../frontend/designer/src/quote-review';
import { repairFailureView } from './repair-failure';
import { type RepairAction, type RepairOffer, type RepairState, repairView } from './repair-state';
export function DesignerRepair({
  locale,
  wording,
  repair,
  requestCloseSignal,
  onAction,
  onClose,
}: {
  locale?: string;
  wording?: import('@insignia/contracts').MerchantCustomerWordingView;
  repair: RepairState;
  /** Counts the host's close requests (Escape outside this frame, the browser's Back button). */
  requestCloseSignal: number;
  onAction(action: RepairAction): Promise<DesignerQuoteReview | undefined>;
  onClose(): void;
}) {
  const { t, message, formatLocale, moneyLocale } = createCustomerTranslator(locale, {
    wordingOverlay: wording?.overlays[createCustomerTranslator(locale).canonicalRequestedLocale ?? 'en'] ?? null,
  });
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState<ReturnType<typeof repairFailureView>>(),
    [review, setReview] = useState<DesignerQuoteReview>();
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
      setFailure(repairFailureView(portFailure(error), formatLocale));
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
  const view = repairView(repair);
  const leadingRetry = view.actions.some((offered) => offered.action === 'retry' && offered.primary);
  // Fixed slots, so the buttons keep their places (and focus) when a removal review replaces them.
  function offer(kind: RepairOffer['action']) {
    const offered = view.actions.find((candidate) => candidate.action === kind);
    return (
      offered && (
        <button
          type="button"
          className={offered.primary ? 'primary-button' : 'text-action'}
          disabled={busy}
          onClick={() => void action(kind)}
        >
          {t(offered.label)}
        </button>
      )
    );
  }
  return (
    <main className="admin-preview-message">
      <section aria-label={t(view.label)}>
        <div className="section-heading">
          <h1>{t(view.heading)}</h1>
        </div>
        {view.help && <p>{t(view.help)}</p>}
        {failure && (
          <p className="cart-submit-error" role="alert">
            {message(failure.message)}
          </p>
        )}
        <div className="dialog-actions">
          {review ? (
            <>
              {!!review.removed?.length && (
                <>
                  <h2>{t('customer:recovery.removedItems')}</h2>
                  <ul className="removed-items">
                    {review.removed.map((item) => (
                      <li key={`${item.label} ${item.detail}`}>
                        <bdi>{item.label || t('customer:review.customizedProduct')}</bdi>
                        {item.detail && (
                          <>
                            {' · '}
                            <bdi>{item.detail}</bdi>
                          </>
                        )}{' '}
                        · {t('customer:quantities.quantityCount', itemCount(item.quantity, formatLocale))}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {review.groups.length ? (
                <>
                  <h2>{t('customer:recovery.remainingItems')}</h2>
                  <dl className="review-costs">
                    {review.groups.map((group) => (
                      <div key={group.id}>
                        <dt>
                          {group.label || t('customer:review.customizedProduct')} ·{' '}
                          {t('customer:quantities.quantityCount', itemCount(group.quantity, formatLocale))}
                        </dt>
                        <dd>
                          {group.totalMinor === undefined
                            ? t('common:summary.unavailable')
                            : reviewMoney(review, group.totalMinor, moneyLocale)}
                        </dd>
                      </div>
                    ))}
                  </dl>
                  <strong>
                    {review.totalMinor === undefined
                      ? t('common:summary.unavailable')
                      : reviewMoney(review, review.totalMinor, moneyLocale)}
                  </strong>
                </>
              ) : (
                // Nothing customized remains: no empty list or zero total, just what the removal does.
                <p>{t('customer:recovery.removeAllSummary')}</p>
              )}
              <button type="button" className="primary-button" disabled={busy} onClick={() => void action('confirm')}>
                {t(failure?.retry ? 'common:actions.retry' : 'customer:recovery.confirmRemoval')}
              </button>
              <button type="button" className="text-action" disabled={busy} onClick={() => setReview(undefined)}>
                {t('common:actions.cancel')}
              </button>
            </>
          ) : (
            <>
              {offer('cart')}
              {leadingRetry && offer('retry')}
              {offer('start')}
              {offer('remove-group')}
              {offer('remove-all')}
            </>
          )}
          {!review && !leadingRetry && offer('retry')}
          <button type="button" className="text-action" disabled={busy} onClick={onClose}>
            {t('common:actions.close')}
          </button>
        </div>
      </section>
    </main>
  );
}
