import { startServer } from '@astrojs/node/server.js';
import { assertSelectedRuntimeAppIdentity } from '@insignia/shopify';
import { finishPublicationsOnStop } from './publication-drain.js';

/**
 * Built server entry (`dist/server/entry.mjs`). The adapter's own autostart drops a listen failure: its process-wide
 * unhandledRejection handler ignores rejections outside a request, so an occupied port used to exit 0 silently.
 * The adapter is therefore built without autostart and this module starts the same standalone server itself.
 * `astro preview` is not supported for this app (nothing uses it): this entry exports no `handler`.
 */
const LISTEN_ERRORS = ['EADDRINUSE', 'EADDRNOTAVAIL', 'EACCES'] as const;

// A deployment whose Shopify app is not its release profile's app never starts (exit 1, before listening).
assertSelectedRuntimeAppIdentity(process.env);
const { server, done } = startServer();
finishPublicationsOnStop(server.server);
done.catch(async (error: unknown) => {
  // Only a failed bind is fatal; any later server error keeps the adapter's existing behavior.
  if (server.server.listening) return;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const errorClass = LISTEN_ERRORS.find((known) => known === code) ?? 'LISTEN_FAILED';
  // Set first: if logging itself failed, the adapter would swallow that rejection and the exit must still be non-zero.
  process.exitCode = 1;
  try {
    const { webObservability } = await import('./observability.js');
    webObservability.logger.error('web_listen_failed', { errorClass });
  } catch {
    /* The non-zero exit still reports the failed bind. */
  }
});
