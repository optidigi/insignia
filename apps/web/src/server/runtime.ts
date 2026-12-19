import { createDurableCore, reportPoolClientErrors } from '@insignia/database';
import { databasePoolErrorReporter } from '@insignia/observability';
import { createPgBossRuntime } from '@insignia/worker';
import { Pool } from 'pg';
import { WEB_LOCKING_POOL_TIMEOUTS, WEB_QUEUE_POOL_TIMEOUTS } from './database-pool.js';
import { webObservability } from './observability.js';

type Runtime = {
  core: ReturnType<typeof createDurableCore>;
  queue: ReturnType<typeof createPgBossRuntime>;
};
let runtimePromise: Promise<Runtime> | undefined;

export async function webRuntime(): Promise<Runtime> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const connectionString = process.env.DATABASE_URL;
      if (!connectionString) throw new Error('Webhook ingress configuration is incomplete');
      const core = createDurableCore(
        reportPoolClientErrors(
          new Pool({ connectionString, ...WEB_LOCKING_POOL_TIMEOUTS }),
          databasePoolErrorReporter(webObservability.logger, 'web-runtime'),
        ),
      );
      const queue = createPgBossRuntime({
        connectionString,
        timeouts: WEB_QUEUE_POOL_TIMEOUTS,
        observability: webObservability,
        webhookHandoff: core.webhooks,
      });
      try {
        await queue.start();
      } catch (error) {
        await core.close();
        throw error;
      }
      return { core, queue };
    })().catch((error) => {
      runtimePromise = undefined;
      throw error;
    });
  }
  return runtimePromise;
}
