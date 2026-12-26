import type { AdminServices } from './contracts.js';
import { createProductionAdminServices } from './production.js';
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
    );
  } catch {
    return undefined;
  }
  return services;
}
