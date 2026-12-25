import {
  type ActivationAdvanceOptions,
  type ActivationIdentity,
  type ActivationReadinessPort,
  activationDigest,
  availabilityV3HeldSafe,
  availabilityV3OwnedHeld,
  createPublicationActivation,
  isAvailabilityV3,
  type ProductAvailabilityHoldV3Port,
  sameAvailabilityV3,
  type TrustedAvailabilityRecoveryAuthorityPort,
} from '@insignia/application';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../client/database.js';
import { PgActivationStore } from './activation.js';
import { createAvailabilityRecovery } from './availability-recovery.js';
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
  availability: ProductAvailabilityHoldV3Port;
  readiness: Omit<ActivationReadinessPort, 'observeProjection'>;
  now?: () => Date;
  maxObservationAgeMs: number;
  beforeWrite?: () => boolean;
  recoveryAuthority?: TrustedAvailabilityRecoveryAuthorityPort;
  /** Staging measurement: publish without setting the product to DRAFT. */
  skipHold?: boolean;
};
function createActivation(database: Kysely<Database>, options: ProductionActivationOptions) {
  if (!/^[1-9][0-9]*$/.test(options.appId)) throw new Error('Invalid trusted app identity');
  const store = new PgActivationStore(database, options.appClientId, options.beforeWrite, options.skipHold);
  const now = options.now ?? (() => new Date());
  const coordinator = createPublicationActivation({
    store,
    availability: options.availability,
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
          shopifyShopId: candidate.availabilityScope.shopifyShopId,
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
  const publications = new PgProductionPublication(database, options.remote, options.appId, {
    established: async (identity) => {
      const record = await store.read(identity);
      const hold = record?.state.hold;
      if (options.skipHold && !hold) return { isFresh: () => true };
      if (
        record?.state.kind !== 'HELD' ||
        hold?.version !== 'm5-availability-hold-v3' ||
        !hold?.held ||
        !availabilityV3OwnedHeld(hold) ||
        hold.operationId !== identity.operationId ||
        hold.before.productId !== identity.productId ||
        hold.before.scope.shopId !== identity.shopId ||
        hold.before.scope.installationGeneration !== identity.installationGeneration ||
        hold.before.scope.appClientId !== options.appClientId
      )
        return null;
      const observed = await options.availability.observe(hold.before.scope, hold);
      const establishedAt = now().getTime();
      const time = observed.current ? Date.parse(observed.current.observedAt) : Number.NaN;
      if (
        !(
          observed.kind === 'HELD' &&
          observed.hold.held !== null &&
          observed.current.productId === hold.held.productId &&
          observed.current.state === 'unavailable' &&
          activationDigest(observed.current.scope) === activationDigest(hold.held.scope) &&
          isAvailabilityV3(observed.current) &&
          sameAvailabilityV3(observed.current, hold.held) &&
          availabilityV3HeldSafe(observed.current, hold.before) &&
          Number.isFinite(time) &&
          Number.isFinite(establishedAt) &&
          time <= establishedAt &&
          establishedAt - time <= options.maxObservationAgeMs
        )
      )
        return null;
      let lastCheckedAt = establishedAt;
      return {
        isFresh: () => {
          const at = now().getTime();
          const valid = Number.isFinite(at) && at >= lastCheckedAt && at - time <= options.maxObservationAgeMs;
          lastCheckedAt = at;
          return valid;
        },
      };
    },
  });
  return {
    publications: {
      prepare: publications.prepare.bind(publications),
      advance: publications.advance.bind(publications),
    },
    recover: createAvailabilityRecovery(database, { ...options, now }),
    advance: coordinator.advance,
    read: (identity: Parameters<typeof store.read>[0]) => store.read(identity),
  };
}

/** Scoped server-only factory. Raw executor, store sessions and commit never escape. */
export function createProductionActivation(database: Kysely<Database>, options: ProductionActivationOptions) {
  return {
    ...createActivation(database, options),
    /** #1161: one advance of a publish at a time. An advance commits its claim and sends the status write in two
     * transactions; another request between them would find a claim without its write and stop for the operator.
     * The lock and both transactions use one connection, so a crash releases them together.
     * The pool's server timeout (45 s) must fire before its client timeout (50 s): a client that gave up on the lock first
     * would return its connection to the pool, where the lock could still be granted and stay held. */
    advance: (identity: ActivationIdentity, advanceOptions?: ActivationAdvanceOptions) =>
      database.connection().execute(async (connection) => {
        const lock = sql`hashtextextended(${`publication-advance:${identity.shopId}:${identity.operationId}`},0)`;
        await sql`SELECT pg_advisory_lock(${lock})`.execute(connection);
        try {
          return await createActivation(connection, options).advance(identity, advanceOptions);
        } finally {
          await sql`SELECT pg_advisory_unlock(${lock})`.execute(connection);
        }
      }),
  };
}
