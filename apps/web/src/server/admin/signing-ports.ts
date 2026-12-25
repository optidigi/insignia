import * as signingApplication from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import {
  type createAdminOnlineIdentity,
  createFunctionOwnershipReconciler,
  createPublicationAdminAdapter,
  createPublicationAdminHttpTransport,
  expectedReleaseFunctions,
  type OnlineStaffGrant,
  type resolveRuntimeReleaseProfile,
} from '@insignia/shopify';
import type { SignerClient } from '../signer-client.ts';
import type { SigningProvisionPorts } from './signing-provision.js';
import type { StaffSessions } from './staff-session.ts';

/** What creating a store's signing key uses: staff identity, the signer process and the store's own Admin API. */
export function createSigningPorts({
  core,
  app: { appId, appClientId, appOrigin },
  releaseProfile,
  shopify,
  sessions,
  signer,
}: {
  core: DurableCore;
  app: { appId: string; appClientId: string; appOrigin: string };
  releaseProfile: ReturnType<typeof resolveRuntimeReleaseProfile>;
  shopify: ReturnType<typeof createAdminOnlineIdentity>;
  sessions: Pick<StaffSessions, 'exchangeOnline'>;
  signer: Pick<SignerClient, 'provision'>;
}): Omit<SigningProvisionPorts, 'journal'> {
  return {
    releaseProfile: releaseProfile.name,
    app: signingApplication,
    core,
    identity: {
      verify: (token) => shopify.verify(token),
      readInstallation: (online, budgetMs) => shopify.readInstallation(online, budgetMs),
      exchangeOnline: sessions.exchangeOnline,
    },
    runtimeIdentity: { appClientId, appId, appOrigin },
    signer,
    now: () => new Date(),
    bindProvider(online: OnlineStaffGrant, isCurrent, tenant) {
      const transport = createPublicationAdminHttpTransport({
        credentials: {
          async acquire(input) {
            if (input.shopId !== tenant.shopId || input.installationGeneration !== tenant.installationGeneration)
              return { kind: 'inactive' as const };
            try {
              await isCurrent();
            } catch {
              return { kind: 'inactive' as const };
            }
            return {
              kind: 'usable' as const,
              shopDomain: online.shop,
              accessToken: online.accessToken,
              accessExpiresAt: new Date(online.expiresAtMs),
            };
          },
        },
      });
      const functions = createFunctionOwnershipReconciler({ transport });
      return {
        admin: createPublicationAdminAdapter({ transport }),
        observeStore: (input) =>
          functions.readRelease(input, expectedReleaseFunctions(appClientId, releaseProfile.functions)),
      };
    },
  };
}
