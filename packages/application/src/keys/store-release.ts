import type { FunctionPresence } from './readiness.js';

/** What Shopify answered about one store: its installed app and both Functions, compared with the running release. */
export type StoreRelease = Readonly<{
  shopId: string;
  installationGeneration: string;
  observedAt: string;
  transform: FunctionPresence;
  validation: FunctionPresence;
  /** Null when Shopify names another app, or no installation. */
  installation: Readonly<{ id: string; missingScopes: readonly string[] }> | null;
}>;
export type StoreReleaseTarget = Readonly<{
  shopId: string;
  installationGeneration: string;
  /** The stored Shopify installation ID; null (never observed) is refused. */
  externalInstallationId: string | null;
}>;
export const STORE_RELEASE_MAX_AGE_MS = 30_000;

/** The store does not have the installation, scopes or Functions this release needs. */
export class StoreReleaseError extends Error {
  constructor(readonly reason: 'installation' | 'scopes' | 'functions_not_blocking' | 'functions') {
    super(`Store does not match this release: ${reason}`);
    this.name = 'StoreReleaseError';
  }
}
/** A store observation is too old to act on. Nothing was signed or written; observing again can succeed. */
export class StaleStoreObservationError extends Error {
  constructor() {
    super('Store observation is too old');
    this.name = 'StaleStoreObservationError';
  }
}
export function assertFreshObservation(observedAt: number, now: Date, maxAgeMs: number): void {
  const age = now.getTime() - observedAt;
  if (!(age >= 0 && age <= maxAgeMs)) throw new StaleStoreObservationError();
}

/** The one check before a store gets signed prices, a live publish or an admitted purchase. */
export function assertStoreRelease(
  observed: StoreRelease,
  target: StoreReleaseTarget,
  now: Date,
  maxAgeMs = STORE_RELEASE_MAX_AGE_MS,
): void {
  if (
    observed.shopId !== target.shopId ||
    observed.installationGeneration !== target.installationGeneration ||
    !observed.installation ||
    observed.installation.id !== target.externalInstallationId
  )
    throw new StoreReleaseError('installation');
  if (observed.installation.missingScopes.length) throw new StoreReleaseError('scopes');
  // A customized line is never signed while a failed Function run would let a cart through (spec §6.2).
  if (observed.transform === 'non_blocking' || observed.validation === 'non_blocking')
    throw new StoreReleaseError('functions_not_blocking');
  if (observed.transform !== 'present' || observed.validation !== 'present') throw new StoreReleaseError('functions');
  assertFreshObservation(Date.parse(observed.observedAt), now, maxAgeMs);
}
