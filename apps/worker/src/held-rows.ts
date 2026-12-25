import type { Observability, RuntimeErrorClass } from '@insignia/observability';

const HELD_ROW_SIGNAL_PERIOD_MS = 3_600_000;
const PRIVACY_HOLD_PERIOD_MS = 86_400_000;
const PRIVACY_HOLD_CLASSES: ReadonlySet<RuntimeErrorClass> = new Set([
  'ShopPrivacyAuthorityRequired',
  'SHOP_PRIVACY_DEPENDENCY_PENDING',
]);

/**
 * An unchanged count repeats hourly at error, or daily at warn for privacy holds; metrics still
 * count every pass.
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
