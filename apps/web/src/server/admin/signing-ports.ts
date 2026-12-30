import * as signingApplication from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import {
  type createAdminOnlineIdentity,
  createFunctionOwnershipReconciler,
  createPublicationAdminAdapter,
  expectedReleaseFunctions,
  type OnlineStaffGrant,
  type resolveRuntimeReleaseProfile,
} from '@insignia/shopify';
import type { SignerClient } from '../signer-client.ts';
import type { SigningProvisionPorts } from './signing-provision.js';
import type { StaffSessions } from './staff-session.ts';
import { type ShopCredentials, storeTransport } from './store-transport.ts';

export function createSigningPorts({
  core,
  app: { appId, appClientId, appOrigin },
  releaseProfile,
  shopify,
  sessions,
  shop,
  signer,
}: {
  core: DurableCore;
  app: { appId: string; appClientId: string; appOrigin: string };
  releaseProfile: ReturnType<typeof resolveRuntimeReleaseProfile>;
  shopify: ReturnType<typeof createAdminOnlineIdentity>;
  sessions: Pick<StaffSessions, 'exchangeOnline'>;
  shop: ShopCredentials | null;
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
      const transport = storeTransport({
        shop,
        owner: online.accountOwner === true,
        staff: {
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
