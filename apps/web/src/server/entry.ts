import { startServer } from '@astrojs/node/server.js';
import { parseEntitlementPolicy } from '@insignia/application';
import { reportProcessErrors } from '@insignia/observability';
import { assertSelectedRuntimeAppIdentity } from '@insignia/shopify';
import { finishPublicationsOnStop } from './publication-drain.js';
import { startStorePlanLooks } from './store-plan.js';
import { webUsage } from './usage.js';

/**
 * The adapter's autostart drops listen failures, so an occupied port exited 0: this starts the
 * server itself. `astro preview` is unsupported.
 */
const LISTEN_ERRORS = ['EADDRINUSE', 'EADDRNOTAVAIL', 'EACCES'] as const;

reportProcessErrors(webUsage, 'server');
assertSelectedRuntimeAppIdentity(process.env);
// Local development may have none. A wrong one would otherwise only stop the admin and the Designer, and pass /live.
if (process.env.INSIGNIA_M5_ENTITLEMENT_POLICY_JSON)
  parseEntitlementPolicy(process.env.INSIGNIA_M5_ENTITLEMENT_POLICY_JSON);
const { server, done } = startServer();
finishPublicationsOnStop(server.server);
startStorePlanLooks(process.env);
done.catch(async (error: unknown) => {
  // Only a failed bind is fatal.
  if (server.server.listening) return;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const errorClass = LISTEN_ERRORS.find((known) => known === code) ?? 'LISTEN_FAILED';
  // Set first: if logging failed, the adapter would swallow that and the exit must still be
  // non-zero.
  process.exitCode = 1;
  try {
    const { webObservability } = await import('./observability.js');
    webObservability.logger.error('web_listen_failed', { errorClass });
    await webUsage.stop(1000);
  } catch {}
});
