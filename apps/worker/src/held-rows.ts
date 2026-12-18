import type { Observability, RuntimeErrorClass } from '@insignia/observability';

/** An unchanged held-row count is repeated at most this often. */
const HELD_ROW_SIGNAL_PERIOD_MS = 3_600_000;
/** A privacy hold can stay unchanged for weeks (#1032): these repeat daily, at warn. */
const PRIVACY_HOLD_PERIOD_MS = 86_400_000;
const PRIVACY_HOLD_CLASSES: ReadonlySet<RuntimeErrorClass> = new Set([
  'ShopPrivacyAuthorityRequired',
  'SHOP_PRIVACY_DEPENDENCY_PENDING',
]);

/**
 * Rows a maintenance pass cannot resolve stay held for hours or days, and every pass sees them again.
 * Per error class, `queue_job_rejected` is logged at error when the class appears and when its count
 * changes. An unchanged count is repeated at most hourly at error, or for the privacy hold classes at
 * most daily at warn; a class that clears is logged once at info. Metrics stay with the caller and still
 * count every pass. A failed log leaves the state unchanged, so the next pass tries again.
 */
export function createHeldRowReporter(now: () => number = Date.now) {
  const held = new Map<RuntimeErrorClass, { count: number; loggedAt: number }>();
  return {
    report(
      logger: Pick<Observability['logger'], 'error' | 'info' | 'warn'>,
      errorClass: RuntimeErrorClass,
      count: number,
    ) {
      const prior = held.get(errorClass);
      if (!count) {
        if (!prior) return;
        logger.info('queue_job_rejection_cleared', { errorClass });
        held.delete(errorClass);
        return;
      }
      const at = now();
      const unchanged = prior?.count === count;
      const privacyHold = PRIVACY_HOLD_CLASSES.has(errorClass);
      const period = privacyHold ? PRIVACY_HOLD_PERIOD_MS : HELD_ROW_SIGNAL_PERIOD_MS;
      if (unchanged && at - prior.loggedAt < period) return;
      logger[unchanged && privacyHold ? 'warn' : 'error']('queue_job_rejected', { errorClass, count });
      held.set(errorClass, { count, loggedAt: at });
    },
  };
}
export type HeldRowReporter = ReturnType<typeof createHeldRowReporter>;
