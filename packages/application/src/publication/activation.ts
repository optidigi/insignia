import { createHash } from 'node:crypto';
import {
  assertProductionFunctionArtifactReady,
  type ExpectedFunctionBuildPort,
  type FunctionArtifactScope,
  type FunctionObjectObservation,
  parseFunctionArtifactAttestation,
  type TrustedFunctionArtifactEvidencePort,
} from '../keys/artifact-attestation.js';
import type { KeyScope } from '../keys/crypto.js';
import { type PublicConfig, requireIssuanceReady } from '../keys/public-config.js';
import type { FunctionPresence } from '../keys/readiness.js';
import type {
  AvailabilityHold as AvailabilityHoldV1,
  AvailabilityScope,
  ProductAvailabilitySnapshot as ProductAvailabilitySnapshotV1,
} from './availability.js';
import {
  type AvailabilityHoldV2,
  isAvailabilityV2,
  type ProductAvailabilitySnapshotV2,
  sameAvailabilityV2,
  validAvailabilityV2,
} from './availability-v2.js';
import type {
  AnyAvailabilityHold as AvailabilityHold,
  ProductAvailabilityHoldV3Port as ProductAvailabilityHoldPort,
  AnyProductAvailabilitySnapshot as ProductAvailabilitySnapshot,
} from './availability-v3.js';
import {
  type AvailabilityHoldV3,
  AvailabilityProviderUnavailableError,
  availabilityV3AcknowledgementQualified,
  availabilityV3HeldSafe,
  availabilityV3OwnedHeld,
  availabilityV3Qualified,
  isAvailabilityV3,
  type ProductAvailabilitySnapshotV3,
  sameAvailabilityV3,
  validAvailabilityV3,
} from './availability-v3.js';
import type { ProductPolicyMode } from './projection.js';

export type AdmissionClass = 'FIRST_PUBLICATION' | 'MODE_CHANGE' | 'SAME_MODE';
export function classifyPublicationAdmission(input: {
  prior: { mode: ProductPolicyMode; installationGeneration: string } | null;
  proposed: { mode: ProductPolicyMode; installationGeneration: string };
  phase: string;
}): AdmissionClass {
  if (
    ![
      'prepared',
      'shop-config-written',
      'pending-written',
      'policy-written',
      'ready-written',
      'activation-pending',
      'active',
    ].includes(input.phase)
  )
    throw new Error('Publication is not eligible for admission');
  for (const revision of [input.prior, input.proposed]) {
    if (
      revision &&
      (!/^[1-9][0-9]*$/.test(revision.installationGeneration) || !['required', 'optional'].includes(revision.mode))
    )
      throw new Error('Invalid admission revision');
  }
  if (!input.prior || input.prior.installationGeneration !== input.proposed.installationGeneration)
    return 'FIRST_PUBLICATION';
  return input.prior.mode === input.proposed.mode ? 'SAME_MODE' : 'MODE_CHANGE';
}

export type ActivationIdentity = Readonly<{ shopId: string; configId: string; operationId: string }>;
export type ActivationStateKind =
  | 'WAITING_RELEASE'
  | 'WAITING_HOLD'
  | 'HOLD_INTENT'
  | 'ACQUISITION_PENDING'
  | 'HELD'
  | 'RESTORATION_PENDING'
  | 'RESTORATION_CLAIMED'
  | 'RESTORED'
  | 'RESOLVED'
  | 'OPERATOR_HOLD'
  | 'ABANDON_CLAIMED'
  | 'ABANDON_RESTORED';
export type ActivationState = Readonly<{
  kind: ActivationStateKind;
  hold: AvailabilityHold | null;
  evidenceDigest: string | null;
}>;
export type ActivationCandidate = ActivationIdentity &
  Readonly<{
    revisionId: string;
    revisionHash: string;
    operationSequence: string;
    scope: KeyScope;
    availabilityScope: AvailabilityScope;
    productId: string;
    mode: ProductPolicyMode;
    prior: { mode: ProductPolicyMode; installationGeneration: string } | null;
    phase: string;
    status: string;
    desiredProjection: unknown;
    desiredProjectionDigest: string;
    observedProjectionDigest: string | null;
    publicConfig: PublicConfig;
    selectedKeyId: number;
    state: ActivationState;
  }>;
export type ActivationEvidenceV1 = ActivationIdentity &
  Readonly<{
    version: 'm5-activation-evidence-v1';
    decisionVersion: 1;
    revisionId: string;
    revisionHash: string;
    operationSequence: string;
    installationGeneration: string;
    authorizationGeneration: string;
    authorizationEpoch: number;
    selectedKeyId: number;
    desiredProjectionDigest: string;
    observedProjectionDigest: string;
    artifactEvidenceDigest: string;
    artifactEvidenceRef: string;
    functionObservationDigest: string;
    functionObservation: FunctionObjectObservation;
    functionPresence: { transform: 'present'; validation: 'present' };
    admissionClass: AdmissionClass;
    hold: AvailabilityHoldV1 | null;
    holdObservation: ProductAvailabilitySnapshotV1 | null;
    createdAt: string;
    projectionObservedAt: string;
  }>;
export type ActivationEvidenceV2 = Omit<
  ActivationEvidenceV1,
  'version' | 'decisionVersion' | 'hold' | 'holdObservation'
> &
  Readonly<{
    version: 'm5-activation-evidence-v2';
    decisionVersion: 2;
    hold: AvailabilityHoldV2 | null;
    holdObservation: ProductAvailabilitySnapshotV2 | null;
  }>;
export type ActivationEvidenceV3 = Omit<
  ActivationEvidenceV1,
  'version' | 'decisionVersion' | 'hold' | 'holdObservation'
> &
  Readonly<{
    version: 'm5-activation-evidence-v3';
    decisionVersion: 3;
    hold: AvailabilityHoldV3 | null;
    holdObservation: ProductAvailabilitySnapshotV3 | null;
  }>;
export type ActivationEvidence = ActivationEvidenceV1 | ActivationEvidenceV2 | ActivationEvidenceV3;
/** Server composition supplies trusted deployment provenance. Never construct from request bodies or unsigned env JSON. */
export type ActivationReadinessPort = Readonly<{
  /** Ephemeral caller authority; never persisted into historical evidence. */
  beforeWrite?: () => boolean;
  expectedBuild: ExpectedFunctionBuildPort;
  trustedEvidence: TrustedFunctionArtifactEvidencePort;
  /** Ownership reconciliation must include active deployments, enabled validation and blockOnFailure flags. */
  observeFunctions(scope: FunctionArtifactScope): Promise<{
    transform: FunctionPresence;
    validation: FunctionPresence;
    observation: FunctionObjectObservation | null;
  }>;
  observeProjection(candidate: ActivationCandidate): Promise<{ projection: unknown; observedAt: string }>;
  /** Synchronous merchant-local day from preloaded trusted context; no awaited IO at the decision boundary. */
  currentDay(candidate: ActivationCandidate, now: Date): number;
}>;
/** Internal persistence seam. The database facade exposes only the coordinator, never these sessions. */
export interface ActivationSession {
  readonly candidate: ActivationCandidate;
  save(state: ActivationState): Promise<void>;
  commit(evidence: ActivationEvidence): Promise<string>;
}
export interface ActivationStore {
  /** Locks shop, installation, config, operation and key scope through the last observation and commit. */
  locked<T>(identity: ActivationIdentity, action: (session: ActivationSession) => Promise<T>): Promise<T>;
}
export type ActivationResult = Readonly<{
  kind:
    | 'WAITING_RELEASE'
    | 'WAITING_HOLD'
    | 'HELD'
    | 'PUBLICATION_PENDING'
    | 'ACTIVATED_RESTORATION_PENDING'
    | 'ACTIVE'
    | 'OPERATOR_HOLD'
    /** #466: the operation was abandoned (claimed or restored); nothing was observed or written. */
    | 'ABANDONED';
  evidenceDigest: string | null;
}>;
/** #656 O4: `acquireAfterHoldIntent` lets an advance that commits the hold intent go on to the acquisition,
 * which it otherwise leaves to the next advance. The acquisition still commits ACQUISITION_PENDING in its own
 * transaction after the intent, and still reads the product before its write. */
export type ActivationAdvanceOptions = Readonly<{
  acquireAfterHoldIntent?: boolean;
  /** #656 S2: this publish request's own read of the pre-hold snapshot, started before its command. It answers
   * synchronously: the snapshot once that read has settled with one, and null while it is still running, after
   * it failed or when nothing was read, so the locked step that asks never waits for it. An advance that would
   * read the snapshot for a hold intent uses it as `before` instead, only if it is a qualified V3 snapshot of this
   * candidate's exact product and availability scope (shop, installation generation, Shopify shop, app) and
   * observed within `maxObservationAgeMs`; otherwise (unsettled, absent, failed, other, stale) it reads the
   * snapshot itself as before. It is not a check: the acquisition still reads the product and requires it
   * unchanged before its write. Never pass a snapshot read by another request. */
  snapshotAhead?: () => ProductAvailabilitySnapshot | null;
}>;
export class ActivationFenceError extends Error {}
/** #466: thrown by the store before any fence or provider IO when the activation is ABANDON_* or
 * the phase is `abandoned`. The coordinator returns ABANDONED and never rewrites the state. */
export class PublicationAbandoned extends Error {
  constructor() {
    super('Publication was abandoned');
    this.name = 'PublicationAbandoned';
  }
}

/** One acknowledgement rule for every restore of an owned v3 hold (after activation and after
 * abandonment): an unavailable original needs no write, otherwise a qualified ACK of that state. */
export function restorationAcknowledgementQualified(
  hold: AvailabilityHoldV3,
  acknowledgement: unknown,
  productId: string,
  scope: AvailabilityScope,
): boolean {
  if (hold.before.state === 'unavailable' && (acknowledgement === undefined || acknowledgement === null)) return true;
  return (
    availabilityV3AcknowledgementQualified(acknowledgement) &&
    acknowledgement.productId === productId &&
    acknowledgement.state === hold.before.state &&
    activationDigest(acknowledgement.scope) === activationDigest(scope)
  );
}
/** A restore outcome that returned the product exactly to its original state. */
export function restorationSettled(
  hold: AvailabilityHoldV3,
  outcome: { kind: string; current: unknown; acknowledgement?: unknown },
  productId: string,
  scope: AvailabilityScope,
): boolean {
  const current = outcome.current;
  return (
    outcome.kind === 'RESTORED' &&
    isAvailabilityV3(current) &&
    validAvailabilityV3(current) &&
    current.productId === productId &&
    activationDigest(current.scope) === activationDigest(scope) &&
    current.state === hold.before.state &&
    isAvailabilityV3(hold.before) &&
    sameAvailabilityV3(current, hold.before) &&
    restorationAcknowledgementQualified(hold, outcome.acknowledgement, productId, scope)
  );
}

/** Stable, JSON-only digest; rejects credentials/classes/accessors instead of serializing them implicitly. */
export function activationDigest(value: unknown): string {
  const ancestors = new Set<object>();
  function encode(part: unknown): string {
    if (part === null || typeof part === 'string' || typeof part === 'boolean') return JSON.stringify(part);
    if (typeof part === 'number' && Number.isFinite(part)) return JSON.stringify(part);
    if (typeof part !== 'object' || ancestors.has(part)) throw new Error('Invalid activation evidence JSON');
    ancestors.add(part);
    try {
      if (Array.isArray(part)) {
        if (Reflect.ownKeys(part).length !== part.length + 1) throw new Error('Invalid evidence array fields');
        const values: string[] = [];
        for (let i = 0; i < part.length; i++) {
          const descriptor = Object.getOwnPropertyDescriptor(part, i);
          if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('Evidence array accessor or hole');
          values.push(encode(descriptor.value));
        }
        return `[${values.join(',')}]`;
      }
      if (![Object.prototype, null].includes(Object.getPrototypeOf(part))) throw new Error('Nonplain evidence');
      const keys = Object.keys(part).sort();
      if (keys.length !== Reflect.ownKeys(part).length) throw new Error('Invalid evidence fields');
      return `{${keys
        .map((key) => {
          const descriptor = Object.getOwnPropertyDescriptor(part, key);
          if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('Evidence accessor');
          return `${JSON.stringify(key)}:${encode(descriptor.value)}`;
        })
        .join(',')}}`;
    } finally {
      ancestors.delete(part);
    }
  }
  return createHash('sha256').update(encode(value)).digest('hex');
}
function snapshotShape(snapshot: ProductAvailabilitySnapshot | null): snapshot is ProductAvailabilitySnapshot {
  if (!snapshot) return false;
  if (isAvailabilityV3(snapshot)) return validAvailabilityV3(snapshot);
  if (isAvailabilityV2(snapshot)) return validAvailabilityV2(snapshot);
  return Boolean(
    snapshot &&
      ['available', 'unavailable', 'archived', 'unlisted'].includes(snapshot.state) &&
      typeof snapshot.providerVersion === 'string' &&
      snapshot.providerVersion.length > 0 &&
      snapshot.providerVersion.length <= 256 &&
      typeof snapshot.visibilityDigest === 'string' &&
      /^[a-f0-9]{64}$/.test(snapshot.visibilityDigest) &&
      typeof snapshot.observedAt === 'string',
  );
}
function exactSnapshot(a: ProductAvailabilitySnapshot, b: ProductAvailabilitySnapshot): boolean {
  if (isAvailabilityV3(a) || isAvailabilityV3(b))
    return isAvailabilityV3(a) && isAvailabilityV3(b) && sameAvailabilityV3(a, b);
  if (isAvailabilityV2(a) || isAvailabilityV2(b))
    return isAvailabilityV2(a) && isAvailabilityV2(b) && sameAvailabilityV2(a, b);
  return (
    snapshotShape(a) &&
    snapshotShape(b) &&
    a.productId === b.productId &&
    activationDigest(a.scope) === activationDigest(b.scope) &&
    a.state === b.state &&
    a.providerVersion === b.providerVersion &&
    a.visibilityDigest === b.visibilityDigest
  );
}
/** Synchronous calendar work at an activation decision must finish within this
 * window. A merchant day is equal at both ends of it, and local days only move
 * forward, so the day also holds at every clock read inside it. Decisions in the
 * window before merchant midnight are refused rather than raced. */
const CALENDAR_DECISION_WINDOW_MS = 1000;
function fresh(observedAt: string, now: Date, age: number): void {
  const time = Date.parse(observedAt);
  if (!Number.isFinite(now.getTime()) || !Number.isFinite(time) || time > now.getTime() || now.getTime() - time > age)
    throw new Error('Stale activation observation');
}

/** Bounded retry entry point. Intent commits precede every availability mutation; recovery always observes first. */
export function createPublicationActivation(input: {
  store: ActivationStore;
  availability: ProductAvailabilityHoldPort;
  readiness: ActivationReadinessPort;
  now?: () => Date;
  maxObservationAgeMs: number;
}) {
  if (!Number.isFinite(input.maxObservationAgeMs) || input.maxObservationAgeMs < 0)
    throw new Error('Invalid freshness budget');
  const now = input.now ?? (() => new Date());
  const result = (kind: ActivationResult['kind'], candidate: ActivationCandidate): ActivationResult => ({
    kind,
    evidenceDigest: candidate.state.evidenceDigest,
  });
  function writeAuthorized() {
    if (input.readiness.beforeWrite && !input.readiness.beforeWrite()) throw new Error('Activation authority expired');
  }
  async function release(candidate: ActivationCandidate) {
    const scope: FunctionArtifactScope = {
      shopId: candidate.shopId,
      installationGeneration: candidate.scope.installationGeneration,
      appClientId: candidate.availabilityScope.appClientId,
    };
    const expectedBuild = await input.readiness.expectedBuild.read(scope);
    const attestation = await input.readiness.trustedEvidence.read(scope);
    const functions = await input.readiness.observeFunctions(scope);
    if (functions.transform !== 'present' || functions.validation !== 'present')
      throw new Error('Active Function deployments not ready');
    const observation = functions.observation;
    assertProductionFunctionArtifactReady({
      scope,
      expectedBuild,
      attestation,
      observation,
      now: now(),
      maxObservationAgeMs: input.maxObservationAgeMs,
    });
    return {
      expectedBuild,
      attestation: parseFunctionArtifactAttestation(attestation),
      observation: structuredClone(observation) as FunctionObjectObservation,
    };
  }
  function decisionReady(
    c: ActivationCandidate,
    artifact: Awaited<ReturnType<typeof release>>,
    remote: { projection: unknown; observedAt: string },
    hold: ProductAvailabilitySnapshot | null,
  ) {
    writeAuthorized();
    const calendarStartedAt = now();
    if (!Number.isFinite(calendarStartedAt.getTime())) throw new Error('Invalid activation decision clock');
    // Calendar work is synchronous but takes real time, so the clock moves
    // while it runs. The accepted day must hold at the instant every check
    // below uses, without provider I/O or mutation retry: it is proven for a
    // bounded window, calendar work must finish inside that window, and the
    // decision instant is the clock read after that work.
    const window = Math.min(CALENDAR_DECISION_WINDOW_MS, input.maxObservationAgeMs);
    const acceptedDay = input.readiness.currentDay(c, calendarStartedAt);
    if (
      input.readiness.currentDay(c, calendarStartedAt) !== acceptedDay ||
      input.readiness.currentDay(c, new Date(calendarStartedAt.getTime() + window)) !== acceptedDay
    )
      throw new Error('Merchant day changed during activation decision');
    const decisionAt = now();
    if (
      !Number.isFinite(decisionAt.getTime()) ||
      decisionAt.getTime() < calendarStartedAt.getTime() ||
      decisionAt.getTime() - calendarStartedAt.getTime() > window
    )
      throw new Error('Activation calendar calculation exceeded decision budget');
    requireIssuanceReady({ config: c.publicConfig, keyId: c.selectedKeyId, acceptedDay });
    // No awaited operation after this complete synchronous revalidation before commit/dispatch.
    assertProductionFunctionArtifactReady({
      scope: {
        shopId: c.shopId,
        installationGeneration: c.scope.installationGeneration,
        appClientId: c.availabilityScope.appClientId,
      },
      expectedBuild: artifact.expectedBuild,
      attestation: artifact.attestation,
      observation: artifact.observation,
      now: decisionAt,
      maxObservationAgeMs: input.maxObservationAgeMs,
    });
    fresh(remote.observedAt, decisionAt, input.maxObservationAgeMs);
    if (hold) fresh(hold.observedAt, decisionAt, input.maxObservationAgeMs);
    writeAuthorized();
    return decisionAt;
  }
  /** `reuse`: the port's own read of the hold earlier in this step, with no write since (#656). */
  async function held(
    session: ActivationSession,
    reuse?: ProductAvailabilitySnapshot,
  ): Promise<ProductAvailabilitySnapshot | null> {
    const c = session.candidate;
    const hold = c.state.hold;
    if (!hold) return null;
    if (hold.version !== 'm5-availability-hold-v3') {
      await session.save({ ...c.state, kind: 'OPERATOR_HOLD' });
      return null;
    }
    if (
      (hold.held === null &&
        (hold.before.state !== 'unavailable' ||
          hold.acquisitionAcknowledgement !== undefined ||
          !availabilityV3HeldSafe(hold.before))) ||
      (hold.held && !availabilityV3OwnedHeld(hold))
    ) {
      await session.save({ ...c.state, kind: 'OPERATOR_HOLD' });
      return null;
    }
    const observed = await input.availability.observe(c.availabilityScope, hold, reuse);
    if (
      observed.kind !== 'HELD' ||
      !observed.hold.held ||
      !exactSnapshot(observed.current, observed.hold.held) ||
      activationDigest(observed.hold.before) !== activationDigest(hold.before) ||
      observed.hold.operationId !== c.operationId ||
      observed.hold.version !== 'm5-availability-hold-v3' ||
      !isAvailabilityV3(observed.current) ||
      !availabilityV3HeldSafe(observed.current, hold.before) ||
      observed.current.state !== 'unavailable' ||
      observed.current.productId !== c.productId ||
      activationDigest(observed.current.scope) !== activationDigest(c.availabilityScope) ||
      (hold.held !== null && !exactSnapshot(hold.held, observed.current))
    ) {
      await session.save({ ...c.state, kind: 'OPERATOR_HOLD' });
      return null;
    }
    fresh(observed.current.observedAt, now(), input.maxObservationAgeMs);
    await session.save({ ...c.state, kind: 'HELD', hold: { ...hold, held: hold.held ?? observed.hold.held } });
    return observed.current;
  }
  /** #656: the Function release check and the projection read are independent, so they run together.
   * Callers act on a release failure first, as when release was read before the projection. */
  const releaseAndProjection = (c: ActivationCandidate) =>
    Promise.allSettled([release(c), input.readiness.observeProjection(c)] as const);
  /** #656 S2: the request's snapshot read ahead, if it has settled and may stand in for a pre-hold snapshot read
   * of `c` now. Synchronous: an unsettled read is not waited for. The hold intent then runs the same checks on it
   * as on its own read. Never throws. */
  function usableAhead(
    ahead: ActivationAdvanceOptions['snapshotAhead'],
    c: ActivationCandidate,
  ): ProductAvailabilitySnapshot | null {
    try {
      const snapshot = ahead?.() ?? null;
      if (
        !snapshot ||
        !isAvailabilityV3(snapshot) ||
        !availabilityV3Qualified(snapshot) ||
        snapshot.productId !== c.productId ||
        activationDigest(snapshot.scope) !== activationDigest(c.availabilityScope)
      )
        return null;
      fresh(snapshot.observedAt, now(), input.maxObservationAgeMs);
      return snapshot;
    } catch {
      return null;
    }
  }
  const coordinator = {
    async advance(identity: ActivationIdentity, options: ActivationAdvanceOptions = {}): Promise<ActivationResult> {
      try {
        // A fresh token exists only for this invocation, after durable acquisition intent commits.
        let dispatchAcquisition = false;
        let dispatchRestoration = false;
        // #656: a restore's release and projection, read once before its claim commits in this advance.
        let restorationReads: Awaited<ReturnType<typeof releaseAndProjection>> | null = null;
        let resumeAfterConcurrentActivation = false;
        let holdIntentCommitted = false;
        const prepared = await input.store.locked(identity, async (session): Promise<ActivationResult | null> => {
          const c = session.candidate;
          if (c.state.kind === 'OPERATOR_HOLD') return result('OPERATOR_HOLD', c);
          if (
            c.state.hold &&
            c.state.hold.version !== 'm5-availability-hold-v3' &&
            !['RESTORED', 'RESOLVED', 'ABANDON_RESTORED'].includes(c.state.kind)
          ) {
            await session.save({ ...c.state, kind: 'OPERATOR_HOLD' });
            return result('OPERATOR_HOLD', c);
          }
          if (c.status === 'activated') {
            const hold = c.state.hold;
            const receipt = hold?.version === 'm5-availability-hold-v3' ? hold.restorationReceipt : undefined;
            const claim = hold?.version === 'm5-availability-hold-v3' ? hold.restorationClaim : undefined;
            if (
              c.state.kind === 'RESTORATION_CLAIMED' &&
              hold?.version === 'm5-availability-hold-v3' &&
              hold.operationId === c.operationId &&
              hold.held &&
              claim &&
              receipt?.version === 'm5-availability-restoration-receipt-v3' &&
              receipt.kind === 'NOT_DISPATCHED' &&
              receipt.acknowledgement === null &&
              receipt.compensation === undefined &&
              // A failed pre-write read observed nothing (current null); restore() rereads and
              // requires the owned held snapshot before any write, so it may rearm too (#466).
              (receipt.current === null ||
                (isAvailabilityV3(receipt.current) &&
                  exactSnapshot(receipt.current, hold.held) &&
                  receipt.current.state === 'unavailable' &&
                  receipt.current.productId === c.productId &&
                  activationDigest(receipt.current.scope) === activationDigest(c.availabilityScope))) &&
              claim.version === 'm5-availability-restoration-claim-v3' &&
              claim.operationId === c.operationId &&
              claim.productId === c.productId &&
              activationDigest(claim.scope) === activationDigest(c.availabilityScope) &&
              claim.restoreReserved === true &&
              claim.compensationReserved === true
            ) {
              const digest = activationDigest(receipt);
              if (claim.settledNoDispatchReceiptDigest !== digest) {
                const reads = await releaseAndProjection(c);
                if (reads[0].status === 'rejected') return result('ACTIVATED_RESTORATION_PENDING', c);
                restorationReads = reads;
                writeAuthorized();
                await session.save({
                  ...c.state,
                  hold: { ...hold, restorationClaim: { ...claim, settledNoDispatchReceiptDigest: digest } },
                });
                dispatchRestoration = true;
              }
            }
            if (c.state.kind === 'RESTORATION_PENDING') {
              const reads = await releaseAndProjection(c);
              if (reads[0].status === 'rejected') return result('ACTIVATED_RESTORATION_PENDING', c);
              restorationReads = reads;
              writeAuthorized();
              // Commit a one-use claim before any restore can be dispatched.
              // No later invocation can reconstruct this local capability from
              // unchanged readback or a timeout: the earlier write may be in flight.
              if (c.state.hold?.version !== 'm5-availability-hold-v3') throw new Error('V3 restoration hold required');
              await session.save({
                ...c.state,
                kind: 'RESTORATION_CLAIMED',
                hold: {
                  ...c.state.hold,
                  restorationClaim: {
                    version: 'm5-availability-restoration-claim-v3',
                    scope: c.availabilityScope,
                    productId: c.productId,
                    operationId: c.operationId,
                    restoreReserved: true,
                    compensationReserved: true,
                  },
                },
              });
              dispatchRestoration = true;
            }
            return null;
          }
          const admission = classifyPublicationAdmission({
            prior: c.prior,
            proposed: { mode: c.mode, installationGeneration: c.scope.installationGeneration },
            phase: c.phase,
          });
          if (admission === 'SAME_MODE') return null;
          if (c.state.kind === 'HOLD_INTENT') {
            writeAuthorized();
            await session.save({ ...c.state, kind: 'ACQUISITION_PENDING' });
            dispatchAcquisition = true;
            return null;
          }
          if (c.state.hold) return null;
          // #656: the release check and the pre-hold snapshot are independent reads, so they run
          // together. A release failure still waits without a hold intent. #656 S2: the request's snapshot read
          // ahead stands in for the read only if it passes the checks below; otherwise it is read here.
          const [released, snapshot] = await Promise.allSettled([
            release(c),
            usableAhead(options.snapshotAhead, c) ?? input.availability.snapshot(c.availabilityScope, c.productId),
          ]);
          if (released.status === 'rejected') {
            await session.save({ ...c.state, kind: 'WAITING_RELEASE' });
            return result('WAITING_RELEASE', c);
          }
          if (snapshot.status === 'rejected') throw snapshot.reason;
          const before = structuredClone(snapshot.value);
          if (!snapshotShape(before) || !isAvailabilityV3(before) || !availabilityV3Qualified(before))
            throw new Error('Hold snapshot malformed or future intent unqualified');
          if (
            before.productId !== c.productId ||
            activationDigest(before.scope) !== activationDigest(c.availabilityScope)
          )
            throw new Error('Hold scope mismatch');
          fresh(before.observedAt, now(), input.maxObservationAgeMs);
          writeAuthorized();
          await session.save({
            ...c.state,
            kind: 'HOLD_INTENT',
            hold: { version: 'm5-availability-hold-v3', operationId: c.operationId, before, held: null },
          });
          holdIntentCommitted = true;
          return result('WAITING_HOLD', c);
        });
        // #656 O4: the hold intent is committed; the acquisition starts again from it, as the next advance would.
        if (prepared)
          return holdIntentCommitted && options.acquireAfterHoldIntent ? coordinator.advance(identity) : prepared;
        const outcome = await input.store.locked(identity, async (session): Promise<ActivationResult> => {
          let c = session.candidate;
          if (c.state.kind === 'OPERATOR_HOLD') return result('OPERATOR_HOLD', c);
          if (c.status === 'activated') {
            if (!c.state.evidenceDigest) throw new Error('Activated publication lacks immutable evidence');
            if (c.state.kind === 'RESTORED') return result('ACTIVE', c);
            // Another invocation may have committed activation between our two
            // transactions. We did not acquire its restoration claim.
            if (c.state.kind === 'RESTORATION_PENDING') {
              resumeAfterConcurrentActivation = true;
              return result('ACTIVATED_RESTORATION_PENDING', c);
            }
            if (!c.state.hold?.held || c.state.kind !== 'RESTORATION_CLAIMED')
              throw new Error('Missing restoration intent');
            if (!dispatchRestoration) {
              const observed = await input.availability.observe(c.availabilityScope, c.state.hold);
              if (observed.kind === 'HELD' && exactSnapshot(observed.current, c.state.hold.held)) {
                fresh(observed.current.observedAt, now(), input.maxObservationAgeMs);
                return result('ACTIVATED_RESTORATION_PENDING', c);
              }
              await session.save({ ...c.state, kind: 'OPERATOR_HOLD' });
              return result('OPERATOR_HOLD', c);
            }
            // Read together in this advance, just before the claim committed (#656).
            if (restorationReads?.[0].status !== 'fulfilled') throw new Error('Missing restoration readiness');
            const restorationArtifact = restorationReads[0].value;
            const projected = restorationReads[1];
            let restorationProjection: { projection: unknown; observedAt: string };
            try {
              if (projected.status === 'rejected') throw projected.reason;
              const remote = projected.value;
              restorationProjection = remote;
              fresh(remote.observedAt, now(), input.maxObservationAgeMs);
              if (activationDigest(remote.projection) !== c.desiredProjectionDigest)
                throw new Error('Restoration policy drift');
              requireIssuanceReady({
                config: c.publicConfig,
                keyId: c.selectedKeyId,
                acceptedDay: input.readiness.currentDay(c, now()),
              });
            } catch {
              await session.save({ ...c.state, kind: 'OPERATOR_HOLD' });
              return result('OPERATOR_HOLD', c);
            }
            // A restore response may have been lost. Never overwrite a changed remote snapshot.
            let observation: Awaited<ReturnType<typeof input.availability.observe>>;
            try {
              observation = await input.availability.observe(c.availabilityScope, c.state.hold);
            } catch (error) {
              // The one-use claim is already committed; without this observation it cannot
              // dispatch, so make the stop visible exactly as an unobservable hold was before.
              if (!(error instanceof AvailabilityProviderUnavailableError)) throw error;
              await session.save({ ...c.state, kind: 'OPERATOR_HOLD' });
              return result('OPERATOR_HOLD', c);
            }
            if (observation.kind !== 'HELD' || !exactSnapshot(observation.current, c.state.hold.held)) {
              await session.save({ ...c.state, kind: 'OPERATOR_HOLD' });
              return result('OPERATOR_HOLD', c);
            }
            fresh(observation.current.observedAt, now(), input.maxObservationAgeMs);
            let lastDecision = decisionReady(
              c,
              restorationArtifact,
              restorationProjection,
              observation.current,
            ).getTime();
            const beforeSend = () => {
              try {
                const at = decisionReady(c, restorationArtifact, restorationProjection, observation.current).getTime();
                if (at < lastDecision) return false;
                lastDecision = at;
                return true;
              } catch {
                return false;
              }
            };
            // The restore's exact-held pre-write check reuses this observation: nothing wrote since (#656).
            const response = await input.availability.restore(
              c.availabilityScope,
              c.state.hold,
              observation.current,
              beforeSend,
              observation.current,
            );
            const acknowledgementQualified = restorationAcknowledgementQualified(
              c.state.hold as AvailabilityHoldV3,
              response.acknowledgement,
              c.productId,
              c.availabilityScope,
            );
            // A clean no-write DRAFT readback cannot erase scheduling in a supplied ACK.
            const restored =
              response.kind === 'RESTORED' && !acknowledgementQualified
                ? { ...response, kind: 'CONFLICT' as const }
                : response;
            if (c.state.hold.version === 'm5-availability-hold-v3') {
              if (
                (restored.acknowledgement && restored.acknowledgement.version !== 'm5-availability-mutation-ack-v3') ||
                (restored.current && !isAvailabilityV3(restored.current))
              )
                throw new Error('V3 restoration returned legacy evidence');
              await session.save({
                ...session.candidate.state,
                hold: {
                  ...c.state.hold,
                  restorationReceipt: {
                    version: 'm5-availability-restoration-receipt-v3',
                    kind: restored.kind,
                    acknowledgement: restored.acknowledgement ?? null,
                    current: restored.current as ProductAvailabilitySnapshotV3 | null,
                    ...('compensation' in restored && restored.compensation
                      ? { compensation: restored.compensation }
                      : {}),
                  },
                },
              });
            }
            if (restored.kind === 'RESTORATION_PENDING' || restored.kind === 'NOT_DISPATCHED')
              return result('ACTIVATED_RESTORATION_PENDING', c);
            const valid = restorationSettled(
              c.state.hold as AvailabilityHoldV3,
              restored,
              c.productId,
              c.availabilityScope,
            );
            if (valid && restored.current) fresh(restored.current.observedAt, now(), input.maxObservationAgeMs);
            await session.save({ ...session.candidate.state, kind: valid ? 'RESTORED' : 'OPERATOR_HOLD' });
            return result(valid ? 'ACTIVE' : 'OPERATOR_HOLD', c);
          }
          const admission = classifyPublicationAdmission({
            prior: c.prior,
            proposed: { mode: c.mode, installationGeneration: c.scope.installationGeneration },
            phase: c.phase,
          });
          let holdObservation: ProductAvailabilitySnapshot | null = null;
          const deciding = c.phase === 'activation-pending' && c.status === 'observed';
          if (admission !== 'SAME_MODE') {
            if (!c.state.hold) return result('WAITING_HOLD', c);
            let acquired: ProductAvailabilitySnapshot | undefined;
            if (dispatchAcquisition && c.state.kind === 'ACQUISITION_PENDING') {
              writeAuthorized();
              const observed = await input.availability.acquire(c.availabilityScope, c.state.hold);
              if (
                observed.kind === 'HELD' &&
                observed.hold.version === c.state.hold.version &&
                observed.hold.operationId === c.operationId &&
                activationDigest(observed.hold.before) === activationDigest(c.state.hold.before)
              ) {
                await session.save({ ...c.state, kind: 'HELD', hold: observed.hold });
                acquired = observed.current;
              } else {
                const acknowledgement = observed.kind === 'CONFLICT' ? observed.acknowledgement : undefined;
                await session.save({
                  ...c.state,
                  kind: 'OPERATOR_HOLD',
                  hold:
                    c.state.hold.version === 'm5-availability-hold-v3' &&
                    acknowledgement?.version === 'm5-availability-mutation-ack-v3'
                      ? { ...c.state.hold, acquisitionAcknowledgement: acknowledgement }
                      : c.state.hold,
                });
                return result('OPERATOR_HOLD', c);
              }
            }
            // An activation decision observes the hold once, after its projection read (below); every
            // other step observes it here (#656). After an acquisition in this step, that observation
            // reuses the acquisition's own held readback: nothing wrote since.
            if (acquired || !deciding) {
              try {
                holdObservation = await held(session, acquired);
              } catch (error) {
                // The owned acquisition receipt is evidence on its own. A follow-up read that
                // observed nothing (e.g. Shopify throttling) must not roll it back; commit HELD
                // and let the next invocation observe again.
                if (acquired && error instanceof AvailabilityProviderUnavailableError)
                  return result('HELD', session.candidate);
                throw error;
              }
              if (!holdObservation) return result('OPERATOR_HOLD', c);
              c = session.candidate;
            }
          }
          if (!deciding) return result(admission === 'SAME_MODE' ? 'PUBLICATION_PENDING' : 'HELD', c);
          const [released, projected] = await releaseAndProjection(c);
          if (released.status === 'rejected') {
            // A decision that has not observed its hold in this step still checks it before waiting for a
            // release, so a hold broken outside Insignia becomes OPERATOR_HOLD during a Function-release
            // outage (#656 review). Only this failure path adds the read; a successful decision observes
            // the hold once, after its projection read.
            if (admission !== 'SAME_MODE' && !holdObservation) {
              holdObservation = await held(session);
              if (!holdObservation) return result('OPERATOR_HOLD', c);
              c = session.candidate;
            }
            await session.save({ ...c.state, kind: 'WAITING_RELEASE' });
            return result('WAITING_RELEASE', c);
          }
          const at = now();
          requireIssuanceReady({
            config: c.publicConfig,
            keyId: c.selectedKeyId,
            acceptedDay: input.readiness.currentDay(c, at),
          });
          if (projected.status === 'rejected') {
            await session.save({ ...c.state, kind: 'OPERATOR_HOLD' });
            return result('OPERATOR_HOLD', c);
          }
          const remote = projected.value;
          fresh(remote.observedAt, now(), input.maxObservationAgeMs);
          const digest = activationDigest(remote.projection);
          if (
            digest !== c.desiredProjectionDigest ||
            digest !== c.observedProjectionDigest ||
            activationDigest(c.desiredProjection) !== digest
          ) {
            await session.save({ ...c.state, kind: 'OPERATOR_HOLD' });
            return result('OPERATOR_HOLD', c);
          }
          // Hold and Functions are reobserved after the potentially slow projection read, immediately
          // before commit. The two reads are independent, so they run together (#656).
          const [observedHold, rereleased] = await Promise.allSettled([
            admission === 'SAME_MODE' ? null : held(session),
            release(c),
          ]);
          if (observedHold.status === 'rejected') throw observedHold.reason;
          if (admission !== 'SAME_MODE') {
            holdObservation = observedHold.value;
            if (!holdObservation) return result('OPERATOR_HOLD', c);
          }
          if (rereleased.status === 'rejected') {
            await session.save({
              ...session.candidate.state,
              kind: 'WAITING_RELEASE',
            });
            return result('WAITING_RELEASE', session.candidate);
          }
          const artifact = rereleased.value;
          fresh(remote.observedAt, now(), input.maxObservationAgeMs);
          if (holdObservation) fresh(holdObservation.observedAt, now(), input.maxObservationAgeMs);
          requireIssuanceReady({
            config: c.publicConfig,
            keyId: c.selectedKeyId,
            acceptedDay: input.readiness.currentDay(c, now()),
          });
          const decisionAt = decisionReady(c, artifact, remote, holdObservation);
          if (
            admission !== 'SAME_MODE' &&
            (session.candidate.state.hold?.version !== 'm5-availability-hold-v3' ||
              !holdObservation ||
              !isAvailabilityV3(holdObservation))
          )
            throw new Error('V3 activation hold binding missing');
          const evidence: ActivationEvidenceV3 = {
            ...identity,
            version: 'm5-activation-evidence-v3',
            decisionVersion: 3,
            revisionId: c.revisionId,
            revisionHash: c.revisionHash,
            operationSequence: c.operationSequence,
            installationGeneration: c.scope.installationGeneration,
            authorizationGeneration: c.scope.authorizationGeneration,
            authorizationEpoch: c.scope.authorizationEpoch,
            selectedKeyId: c.selectedKeyId,
            desiredProjectionDigest: c.desiredProjectionDigest,
            observedProjectionDigest: digest,
            artifactEvidenceDigest: activationDigest(artifact.attestation),
            artifactEvidenceRef: artifact.attestation.appVersionRef as string,
            functionObservationDigest: activationDigest(artifact.observation),
            functionObservation: artifact.observation,
            functionPresence: { transform: 'present', validation: 'present' },
            admissionClass: admission,
            hold: admission === 'SAME_MODE' ? null : (session.candidate.state.hold as AvailabilityHoldV3),
            holdObservation: holdObservation as ProductAvailabilitySnapshotV3 | null,
            createdAt: decisionAt.toISOString(),
            projectionObservedAt: remote.observedAt,
          };
          const evidenceDigest = await session.commit(evidence);
          return { kind: evidence.hold ? 'ACTIVATED_RESTORATION_PENDING' : 'ACTIVE', evidenceDigest };
        });
        // Only restart preparation for an undispatched intent committed by a
        // concurrent activation. Claimed/ambiguous writes never enter this path.
        return resumeAfterConcurrentActivation ? coordinator.advance(identity) : outcome;
      } catch (error) {
        if (error instanceof PublicationAbandoned) return { kind: 'ABANDONED', evidenceDigest: null };
        if (error instanceof ActivationFenceError) return { kind: 'OPERATOR_HOLD', evidenceDigest: null };
        throw error;
      }
    },
  };
  return coordinator;
}
