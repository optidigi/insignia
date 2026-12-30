import { createAdminReadCredentialSource } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import { createShopifyOfflineRefreshTransport } from '@insignia/shopify';
import {
  credentialLifecycle,
  credentialReauthReporter,
  credentialRefusalHeldReporter,
  credentialUnpersistedReporter,
} from '../../../worker/src/handlers.ts';
import { webObservability } from './observability.ts';

/** The shop's offline token, refreshed when needed. Takes the shop's lock. */
export function createShopCredentials({
  core,
  now,
  ...app
}: {
  core: DurableCore;
  clientId: string;
  clientSecret: string;
  fetchImpl: typeof fetch;
  now?: () => Date;
}) {
  return createAdminReadCredentialSource({
    tenants: core.tenants,
    credentials: credentialLifecycle(core),
    refresh: createShopifyOfflineRefreshTransport({ ...app, now }),
    now,
    onReauthRequired: credentialReauthReporter(webObservability),
    onRefusalHeld: credentialRefusalHeldReporter(webObservability),
    onRefreshUnpersisted: credentialUnpersistedReporter(webObservability),
  });
}
