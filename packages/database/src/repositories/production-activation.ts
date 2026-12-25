import { type ActivationReadinessPort, createPublicationActivation } from '@insignia/application';
import type { Kysely } from 'kysely';
import type { Database } from '../client/database.js';
import { PgActivationStore } from './activation.js';
import {
  exactPublicationField,
  PgProductionPublication,
  type ProductionPublicationRemote,
  publicationProjection,
} from './production-publication.js';

/** Provider callbacks run under shop/install/config locks. Acquire or refresh offline credentials
 * before invoking this facade; callbacks must use bounded, prebound credentials or online grants,
 * not reenter core.credentials.acquire (which needs the same shop lock). */
export type ProductionActivationOptions = {
  appId: string;
  appClientId: string;
  remote: ProductionPublicationRemote;
  readiness: Omit<ActivationReadinessPort, 'observeProjection'>;
  now?: () => Date;
  maxObservationAgeMs: number;
  beforeWrite?: () => boolean;
};

/** Scoped server-only factory. Raw executor, store sessions and commit never escape. */
export function createProductionActivation(database: Kysely<Database>, options: ProductionActivationOptions) {
  if (!/^[1-9][0-9]*$/.test(options.appId)) throw new Error('Invalid trusted app identity');
  const store = new PgActivationStore(database, options.appClientId, options.beforeWrite);
  const now = options.now ?? (() => new Date());
  const coordinator = createPublicationActivation({
    store,
    now,
    maxObservationAgeMs: options.maxObservationAgeMs,
    readiness: {
      ...options.readiness,
      ...(options.beforeWrite ? { beforeWrite: options.beforeWrite } : {}),
      observeProjection: async (candidate) => {
        const projection = publicationProjection(candidate.desiredProjection);
        const tenant = {
          shopId: candidate.shopId,
          installationGeneration: candidate.scope.installationGeneration,
          shopifyShopId: candidate.shopifyShopId,
          appId: options.appId,
        };
        const targets = [
          { ...tenant, field: 'public_config' as const },
          { ...tenant, field: 'registration' as const, productId: candidate.productId },
          { ...tenant, field: 'policy' as const, productId: candidate.productId },
        ];
        // Time marks observation start, not completion; slow reads cannot refresh stale evidence.
        const observedAt = now().toISOString();
        const values = await Promise.all(targets.map((target) => options.remote.read(target)));
        const desired = [projection.publicConfig, projection.registrationReady, projection.policy];
        for (let i = 0; i < targets.length; i++) {
          const target = targets[i];
          const value = desired[i];
          if (!target || value === undefined || !exactPublicationField(values[i] ?? null, target, value))
            throw new Error('Remote activation projection drift');
        }
        return { projection, observedAt };
      },
    },
  });
  const publications = new PgProductionPublication(
    database,
    options.remote,
    options.appId,
    ({ shopId, installationGeneration }) =>
      coordinator.released({ shopId, installationGeneration, appClientId: options.appClientId }),
  );
  return {
    publications: {
      prepare: publications.prepare.bind(publications),
      advance: publications.advance.bind(publications),
    },
    advance: coordinator.advance,
  };
}
