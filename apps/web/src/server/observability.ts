import {
  createObservability,
  describeUnexpectedError,
  type OriginDenialDiagnostic,
  type SystemFailureDiagnostic,
} from '@insignia/observability';

export const webObservability = createObservability();

export const logOriginDenial = (denial: OriginDenialDiagnostic): void =>
  webObservability.logger.warn('request_origin_denied', { originDenial: denial });

export type SystemFailureRecorder = (failure: SystemFailureDiagnostic) => void;

export const logSystemFailure: SystemFailureRecorder = (failure) =>
  webObservability.logger.error('system_request_failed', { systemFailure: failure });

/** Never the message, shop, topic, HMAC or payload. */
export function recordSystemFailure(
  record: SystemFailureRecorder | undefined,
  systemRoute: SystemFailureDiagnostic['systemRoute'],
  error: unknown,
): void {
  try {
    record?.({ systemRoute, ...describeUnexpectedError(error) });
  } catch {}
}
