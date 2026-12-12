import { createDurableCore, reportPoolClientErrors } from '@insignia/database';
import { createObservability, databasePoolErrorReporter } from '@insignia/observability';
import { Pool } from 'pg';
import { createPgBossRuntime } from './runtime.js';

/** Share the worker LOGIN ceiling of four across independent pools.
 * Handoff holds a core transaction while awaiting queue IO, so neither pool
 * can consume the whole budget. */
export function createWorkerDatabase(
  connectionString: string,
  credentialKeys: NonNullable<Parameters<typeof createDurableCore>[1]>['credentialKeys'],
) {
  const observability = createObservability();
  const pool = reportPoolClientErrors(
    new Pool({
      max: 2,
      connectionString,
      connectionTimeoutMillis: 5000,
      query_timeout: 10000,
      statement_timeout: 10000,
    }),
    databasePoolErrorReporter(observability.logger, 'worker-core'),
  );
  const core = createDurableCore(pool, { credentialKeys });
  const queue = createPgBossRuntime({
    max: 2,
    connectionString,
    credentialKeysReady: true,
    webhookHandoff: core.webhooks,
    observability,
  });
  return { pool, core, queue };
}
