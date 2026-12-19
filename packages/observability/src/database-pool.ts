import { describeUnexpectedError, type UnexpectedErrorDiagnostic, validUnexpectedError } from './errors.js';
import type { RuntimeLogDetails } from './events.js';

/** Every process-owned `pg` pool, by owner: a lost connection is logged under the pool that held it. */
export const DATABASE_POOLS = [
  'worker-core',
  'worker-artwork',
  'worker-signer',
  'worker-publication-hold',
  'web-runtime',
  'web-admin',
  'web-buyer',
  'web-purchase',
  'web-notification',
] as const;
/** A pooled connection Postgres ended: the pool's name, the error's class and its SQLSTATE or socket code. */
export type DatabasePoolErrorDiagnostic = Pick<UnexpectedErrorDiagnostic, 'errorClass' | 'errorCode'> & {
  databasePool: (typeof DATABASE_POOLS)[number];
};

/** Logs each lost pooled connection as `database_pool_client_error`; see `reportPoolClientErrors`. A failing log line
 * is swallowed, since it runs inside pg's socket handler, where a throw would end the process. */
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
