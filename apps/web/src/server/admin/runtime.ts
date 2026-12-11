import { resolveRuntimeReleaseProfile } from '@insignia/shopify';
import type { AdminServices } from './contracts.js';
import { createProductionAdminServices } from './production.js';
import { createReleaseVerificationClient } from './release-verification.js';
import { signingOwnerConfiguration } from './signing-owner-configuration.js';

let services: AdminServices | undefined;

export function adminServices(): AdminServices | undefined {
  if (services) return services;
  try {
    services = createProductionAdminServices(
      process.env,
      undefined,
      undefined,
      undefined,
      signingOwnerConfiguration(process.env),
      createReleaseVerificationClient(
        undefined,
        resolveRuntimeReleaseProfile(process.env.INSIGNIA_RELEASE_PROFILE).activeVersionRef,
      ),
    );
  } catch {
    return undefined;
  }
  return services;
}
