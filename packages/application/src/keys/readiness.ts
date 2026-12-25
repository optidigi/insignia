import type { KeyScope } from './crypto.js';
import { type PublicConfig, publishedConfigMatches, requireIssuanceReady } from './public-config.js';
import { assertFreshObservation, assertStoreRelease, type StoreRelease } from './store-release.js';

/** The published Function config differs from the expected projection (beyond tolerated closed keys). */
export class PublicConfigDriftError extends Error {
  constructor() {
    super('Public Function config unobserved or drifted');
    this.name = 'PublicConfigDriftError';
  }
}

/** `non_blocking`: a new store's deployment before Shopify runs it, without blockOnFailure (spec §6.2). */
export type FunctionPresence = 'present' | 'non_blocking' | 'missing' | 'duplicate' | 'drift' | 'unknown';
export type QuoteIssuanceReadinessInput = {
  scope: KeyScope;
  selectedKeyId: number;
  acceptedDay: number;
  desired: PublicConfig;
  observed: { value: string; observedAt: Date };
  now: Date;
  maxObservationAgeMs: number;
  release: StoreRelease;
  /** The stored Shopify installation ID. */
  externalInstallationId: string | null;
  effectiveRevision: boolean;
};

/** Fail closed immediately before signing; a Shopify Admin readback is only observation, not propagation proof. */
export function assertQuoteIssuanceReady(input: QuoteIssuanceReadinessInput): void {
  const { scope, desired, observed } = input;
  if (
    desired.scope.shopId !== scope.shopId ||
    desired.scope.installationGeneration !== scope.installationGeneration ||
    desired.scope.authorizationGeneration !== scope.authorizationGeneration ||
    desired.scope.authorizationEpoch !== scope.authorizationEpoch
  )
    throw new Error('Signing scope changed');
  requireIssuanceReady({ config: desired, keyId: input.selectedKeyId, acceptedDay: input.acceptedDay });
  if (!publishedConfigMatches(desired, observed.value)) throw new PublicConfigDriftError();
  if (!input.effectiveRevision) throw new Error('ProductConfig revision is not active');
  // Freshness last: repeating the request only helps when age is the one thing wrong.
  assertStoreRelease(
    input.release,
    {
      shopId: scope.shopId,
      installationGeneration: scope.installationGeneration,
      externalInstallationId: input.externalInstallationId,
    },
    input.now,
    input.maxObservationAgeMs,
  );
  assertFreshObservation(observed.observedAt.getTime(), input.now, input.maxObservationAgeMs);
}
