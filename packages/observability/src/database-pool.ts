import { describeUnexpectedError, type UnexpectedErrorDiagnostic, validUnexpectedError } from './errors.js';
import type { RuntimeLogDetails } from './events.js';

export const DATABASE_POOLS = [
  'worker-core',
  'worker-artwork',
  'worker-signer',
  'web-runtime',
  'web-admin',
  'web-buyer',
  'web-purchase',
  'web-notification',
  'web-usage',
  'web-plans',
] as const;
export type DatabasePoolErrorDiagnostic = Pick<UnexpectedErrorDiagnostic, 'errorClass' | 'errorCode'> & {
  databasePool: (typeof DATABASE_POOLS)[number];
};

/** A failing log line is swallowed: this runs in pg's socket handler, where a throw would end the process. */
export function databasePoolErrorReporter(
  logger: { warn(event: 'database_pool_client_error', details: RuntimeLogDetails): void },
  databasePool: DatabasePoolErrorDiagnostic['databasePool'],
): (error: unknown) => void {
  return (error) => {
    try {
      const { errorClass, errorCode } = describeUnexpectedError(error);
      logger.warn('database_pool_client_error', {
        databasePoolError: { databasePool, errorClass, ...(errorCode === undefined ? {} : { errorCode }) },
      });
    } catch {
      // The lost connection is already discarded; only its log line is missing.
    }
  };
}

export function databasePoolErrorDetails(input: RuntimeLogDetails) {
  const f = input.databasePoolError;
  if (
    !f ||
    !DATABASE_POOLS.includes(f.databasePool) ||
    !validUnexpectedError({ errorClass: f.errorClass, errorCode: f.errorCode })
  )
    throw new Error('Invalid database pool diagnostic');
  return {
    databasePool: f.databasePool,
    errorClass: f.errorClass,
    ...(f.errorCode === undefined ? {} : { errorCode: f.errorCode }),
  };
}
