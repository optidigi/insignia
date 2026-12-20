import { type ActivationIdentity, activationDigest } from './activation.js';
import {
  type AvailabilityHoldV3,
  type AvailabilityScope,
  availabilityV3Qualified,
  type ProductAvailabilitySnapshotV3,
  sameAvailabilityV3,
  scheduleSemanticsV3,
  validAvailabilityV3,
} from './availability-v3.js';

/** Shopify's definite answer that the shop has no such product. Like the exact original state it ends a hold:
 * nothing is left to put back. A failed or unclear read is never recorded as one. */
export type ProductAbsence = Readonly<{
  version: 'm5-product-absence-v1';
  scope: AvailabilityScope;
  productId: string;
  observedAt: string;
}>;
export type RecoveryObservation = ProductAvailabilitySnapshotV3 | ProductAbsence;
const isProductAbsence = (value: RecoveryObservation): value is ProductAbsence =>
  value.version === 'm5-product-absence-v1';

export type AvailabilityRecoveryRequest = ActivationIdentity & { commandKey: string };
export type AvailabilityRecoveryContext = AvailabilityRecoveryRequest &
  Readonly<{
    currentScope: AvailabilityScope;
    hold: AvailabilityHoldV3;
    observed: RecoveryObservation;
  }>;
/** Server-owned, authenticated operator decision source. A browser value, generic
 * environment JSON or automatic status match is not this authority. No production
 * source is supplied. Operator must establish settlement of all outstanding writes. */
export interface TrustedAvailabilityRecoveryAuthorityPort {
  read(context: AvailabilityRecoveryContext): Promise<unknown | null>;
}
export type AvailabilityRecoveryDecision = AvailabilityRecoveryRequest &
  Readonly<{
    version: 'm5-availability-recovery-decision-v3';
    decisionRef: string;
    actorRef: string;
    currentScopeDigest: string;
    holdDigest: string;
    observedSnapshotDigest: string;
    outstandingWrites: 'SETTLED_BY_TRUSTED_OPERATOR';
    reviewedAt: string;
    expiresAt: string;
  }>;
export type AvailabilityRecoveryResolution = AvailabilityRecoveryRequest &
  Readonly<{
    version: 'm5-availability-resolution-v3';
    outcome: 'ORIGINAL_STATE_OBSERVED' | 'PRODUCT_DELETED_OBSERVED';
    currentScope: AvailabilityScope;
    originalHold: AvailabilityHoldV3;
    reviewedObservation: RecoveryObservation;
    observed: RecoveryObservation;
    decision: AvailabilityRecoveryDecision;
    activationEvidenceDigest: string | null;
    createdAt: string;
  }>;

/** Provider identity/version/state, deliberately excluding the fresh read timestamp. */
export function availabilitySnapshotIdentityDigest(snapshot: RecoveryObservation): string {
  if (isProductAbsence(snapshot))
    return activationDigest({ version: snapshot.version, scope: snapshot.scope, productId: snapshot.productId });
  if (!validAvailabilityV3(snapshot)) throw new Error('Invalid v3 recovery observation');
  return activationDigest({
    version: snapshot.version,
    scope: snapshot.scope,
    productId: snapshot.productId,
    state: snapshot.state,
    effectiveDigest: snapshot.effectiveDigest,
    anchorDigest: snapshot.anchorDigest,
    scheduled: scheduleSemanticsV3(snapshot.visibleScheduledOrStaged),
  });
}

/** Validates a previously reviewed operator decision; never infers approval from
 * current status, zero activity, a timeout, or a missing mutation response. */
export function validateAvailabilityRecoveryDecision(
  value: unknown,
  context: AvailabilityRecoveryContext,
  now: Date,
  maxAgeMs: number,
): AvailabilityRecoveryDecision {
  const invalid = (): never => {
    throw new Error('Trusted availability recovery decision unavailable or mismatched');
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const record = value as Record<string, unknown>;
  const fields = [
    'version',
    'shopId',
    'configId',
    'operationId',
    'commandKey',
    'decisionRef',
    'actorRef',
    'currentScopeDigest',
    'holdDigest',
    'observedSnapshotDigest',
    'outstandingWrites',
    'reviewedAt',
    'expiresAt',
  ];
  if (Object.getPrototypeOf(record) !== Object.prototype && Object.getPrototypeOf(record) !== null) return invalid();
  if (
    Reflect.ownKeys(record).length !== fields.length ||
    !Reflect.ownKeys(record).every(
      (key) =>
        typeof key === 'string' &&
        fields.includes(key) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(record, key) ?? {}, 'value'),
    )
  )
    return invalid();
  if (
    record.version !== 'm5-availability-recovery-decision-v3' ||
    ['shopId', 'configId', 'operationId', 'commandKey'].some(
      (key) => record[key] !== context[key as keyof AvailabilityRecoveryRequest],
    ) ||
    record.outstandingWrites !== 'SETTLED_BY_TRUSTED_OPERATOR' ||
    record.currentScopeDigest !== activationDigest(context.currentScope) ||
    record.holdDigest !== activationDigest(context.hold) ||
    record.observedSnapshotDigest !== availabilitySnapshotIdentityDigest(context.observed) ||
    !['decisionRef', 'actorRef'].every(
      (key) => typeof record[key] === 'string' && /^[A-Za-z0-9][A-Za-z0-9:/._-]{0,255}$/.test(record[key] as string),
    )
  )
    return invalid();
  if (
    !['reviewedAt', 'expiresAt'].every(
      (key) =>
        typeof record[key] === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(record[key] as string),
    )
  )
    return invalid();
  const reviewed = Date.parse(record.reviewedAt as string),
    expires = Date.parse(record.expiresAt as string);
  if (
    !Number.isFinite(reviewed) ||
    !Number.isFinite(expires) ||
    new Date(reviewed).toISOString() !== record.reviewedAt ||
    new Date(expires).toISOString() !== record.expiresAt
  )
    return invalid();
  const observed = Date.parse(context.observed.observedAt),
    at = now.getTime();
  if (
    ![reviewed, expires, observed, at, maxAgeMs].every(Number.isFinite) ||
    maxAgeMs < 0 ||
    reviewed > at ||
    observed > at ||
    expires <= at ||
    expires <= reviewed ||
    at - reviewed > maxAgeMs ||
    at - observed > maxAgeMs
  )
    return invalid();
  return structuredClone(record) as unknown as AvailabilityRecoveryDecision;
}

/** Observation-only closure: the exact original state, or no product at all. Does not attribute the
 * remote restoration to this process and never authorizes a write over drift. Current installation scope
 * may differ after reinstall; original product/shop/app identity must remain exact. */
export function recoveryOutcome(context: AvailabilityRecoveryContext): AvailabilityRecoveryResolution['outcome'] {
  const before = context.hold.before,
    current = context.observed,
    scope = context.currentScope;
  if (
    context.hold.operationId !== context.operationId ||
    before.scope.shopId !== context.shopId ||
    scope.shopId !== context.shopId ||
    scope.appClientId !== before.scope.appClientId ||
    scope.shopifyShopId !== before.scope.shopifyShopId ||
    activationDigest(current.scope) !== activationDigest(scope) ||
    current.productId !== before.productId ||
    (!isProductAbsence(current) &&
      (!availabilityV3Qualified(before) ||
        !availabilityV3Qualified(current) ||
        !sameAvailabilityV3({ ...before, scope }, current)))
  )
    throw new Error('Original v3 availability not observed; operator hold retained');
  return isProductAbsence(current) ? 'PRODUCT_DELETED_OBSERVED' : 'ORIGINAL_STATE_OBSERVED';
}
