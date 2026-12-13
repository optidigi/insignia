import { describe, expect, it } from 'vitest';
import { required } from '../../test/fixture-assertions.js';
import { classifyPublicationAdmission } from './activation.js';

describe('publication admission', () => {
  it('requires a hold for first publication including after reinstall', () => {
    expect(
      classifyPublicationAdmission({
        prior: null,
        proposed: { mode: 'optional', installationGeneration: '2' },
        phase: 'prepared',
      }),
    ).toBe('FIRST_PUBLICATION');
    expect(
      classifyPublicationAdmission({
        prior: { mode: 'required', installationGeneration: '1' },
        proposed: { mode: 'required', installationGeneration: '2' },
        phase: 'activation-pending',
      }),
    ).toBe('FIRST_PUBLICATION');
  });
});

import { publicKeyFromSeed } from '../keys/crypto.js';
import { buildPublicConfig } from '../keys/public-config.js';
import {
  type ActivationAdvanceOptions,
  type ActivationCandidate,
  type ActivationEvidence,
  ActivationFenceError,
  type ActivationSession,
  type ActivationState,
  activationDigest,
  createPublicationActivation,
} from './activation.js';
import type { AvailabilityScope } from './availability.js';
import type {
  ProductAvailabilityHoldV3Port as ProductAvailabilityHoldPort,
  ProductAvailabilitySnapshotV3 as ProductAvailabilitySnapshot,
} from './availability-v3.js';
import { AvailabilityProviderUnavailableError, validAvailabilityV3 } from './availability-v3.js';

function record(value: unknown): Record<string, unknown> {
  const isRecord = (input: unknown): input is Record<string, unknown> =>
    input !== null && typeof input === 'object' && !Array.isArray(input);
  if (!isRecord(value)) throw new Error('Expected synthetic attestation object');
  return value;
}
const now = new Date('2026-10-01T12:00:00.000Z');
function fixture(priorMode: 'required' | 'optional' | null = null, mode: 'required' | 'optional' = 'required') {
  let clock = now;
  let delayFinalDay = false;
  let busyCalendar = false;
  let delayRestorationProjection = false;
  let reactivateDuringProjection = false;
  let failProjection = false;
  let failSnapshot = false;
  let finalDayReads = 0;
  let midnightClockRead: number | null = null;
  let clockReads = 0;
  const clockNow = () => {
    if (midnightClockRead !== null && ++clockReads === midnightClockRead) clock = new Date(clock.getTime() + 1);
    return new Date(clock);
  };
  const scope = {
    shopId: 'synthetic-shop',
    installationGeneration: '1',
    authorizationGeneration: '11111111-1111-4111-8111-111111111111',
    authorizationEpoch: 0,
  };
  const availabilityScope: AvailabilityScope = {
    shopId: scope.shopId,
    installationGeneration: '1',
    shopifyShopId: 'gid://shopify/Shop/1',
    appClientId: 'a'.repeat(32),
  };
  let candidate: ActivationCandidate = {
    shopId: scope.shopId,
    configId: 'config',
    operationId: 'operation',
    revisionId: 'revision',
    revisionHash: 'a'.repeat(64),
    operationSequence: '1',
    scope,
    availabilityScope,
    productId: 'gid://shopify/Product/42',
    mode,
    prior: priorMode ? { mode: priorMode, installationGeneration: '1' } : null,
    phase: 'activation-pending',
    status: 'observed',
    desiredProjection: { synthetic: true },
    desiredProjectionDigest: activationDigest({ synthetic: true }),
    observedProjectionDigest: activationDigest({ synthetic: true }),
    publicConfig: buildPublicConfig({
      scope,
      keys: [
        {
          id: 7,
          publicKey: publicKeyFromSeed(new Uint8Array(32).fill(42)),
          state: 'active',
          firstDay: 20000,
          lastDay: 30000,
        },
      ],
    }),
    selectedKeyId: 7,
    state: { kind: 'WAITING_RELEASE', hold: null, evidenceDigest: null },
  };
  let evidence: ActivationEvidence | null = null;
  let stateAtAcquisition: ActivationState | null = null;
  let stateAtRestore: ActivationState | null = null;
  let restoreClock: Date | null = null;
  let crashBeforeAcquire = false;
  let crashBeforeRestore = false;
  let crashAfterNoDispatchClaim = false;
  let crashAcquire = false;
  let crashRestore = false;
  let unsupportedRestorationAck = false;
  let omitRestorationAck = false;
  let unresolvedRestore: 'pending' | 'throw' | 'original' | 'not-dispatched' | null = null;
  let failCommit = false;
  let fenced = false;
  let observations = 0;
  let failObservations = 0;
  let observationFailure: 'transient' | 'deterministic' = 'transient';
  let acquisitions = 0;
  let restores = 0;
  const commits: string[] = [];
  // The product reads each acquisition made before its status write, in order with its writes (#656 O4).
  const providerCalls: string[] = [];
  let current: ProductAvailabilitySnapshot = {
    scope: availabilityScope,
    productId: candidate.productId,
    state: 'available',
    version: 'm5-product-availability-snapshot-v3',
    providerUpdatedAt: '2026-10-01T11:00:00.000Z',
    effectiveAnchors: [],
    visibleScheduledOrStaged: [],
    effectiveVisibility: {
      publishedPublicationIds: [],
      onlineStore: { publishedAtPresent: false, urlPresent: false },
      publicationEvidence: [],
      publishedAt: null,
      onlineStoreUrl: null,
    },
    anchorDigest: activationDigest([]),
    effectiveDigest: activationDigest({
      publishedPublicationIds: [],
      onlineStore: { publishedAtPresent: false, urlPresent: false },
    }),
    receivedAt: now.toISOString(),
    observedAt: now.toISOString(),
  };
  const availability: ProductAvailabilityHoldPort = {
    snapshot: async () => {
      providerCalls.push('snapshot');
      if (failSnapshot) throw new AvailabilityProviderUnavailableError('provider_unavailable');
      return current;
    },
    acquire: async (_scope, hold) => {
      if (hold.version !== 'm5-availability-hold-v3') throw new Error('synthetic operation requires v3');
      if (crashBeforeAcquire) {
        crashBeforeAcquire = false;
        throw new Error('crash before provider dispatch');
      }
      stateAtAcquisition = structuredClone(candidate.state);
      providerCalls.push('acquire');
      acquisitions++;
      current = { ...current, state: 'unavailable', providerUpdatedAt: '2026-10-01T11:01:00.000Z' };
      if (crashAcquire) {
        crashAcquire = false;
        throw new Error('lost acquisition response');
      }
      return {
        kind: 'HELD',
        current,
        hold: {
          ...hold,
          held: current,
          acquisitionAcknowledgement: {
            version: 'm5-availability-mutation-ack-v3' as const,
            scope: current.scope,
            productId: current.productId,
            state: current.state,
            providerUpdatedAt: current.providerUpdatedAt,
            effectiveVisibility: current.effectiveVisibility,
            observedAt: current.observedAt,
            receivedAt: current.receivedAt,
          },
        },
      };
    },
    observe: async (_scope, hold, reuse) => {
      if (hold.version !== 'm5-availability-hold-v3') throw new Error('synthetic operation requires v3');
      observations++;
      if (failObservations > 0) {
        failObservations--;
        if (observationFailure === 'deterministic') throw new Error('synthetic deterministic observation failure');
        throw new AvailabilityProviderUnavailableError('throttled');
      }
      // Models the port's read reuse (#656): a caller's own read from earlier in the step, with no status
      // write since, stands in for a new read, so a merchant change after that read is not seen.
      const read = reuse as ProductAvailabilitySnapshot | undefined;
      const seen = read ?? current;
      return seen.state === 'unavailable'
        ? {
            kind: 'HELD',
            current: read ?? { ...current, observedAt: clock.toISOString(), receivedAt: clock.toISOString() },
            hold: { ...hold, held: seen },
          }
        : { kind: 'CONFLICT', current: seen };
    },
    restore: async (_scope, hold) => {
      if (hold.version !== 'm5-availability-hold-v3') throw new Error('new synthetic operation requires v3');
      stateAtRestore = structuredClone(candidate.state);
      restoreClock = new Date(clock);
      restores++;
      if (unresolvedRestore === 'not-dispatched') return { kind: 'NOT_DISPATCHED', current: structuredClone(current) };
      if (unresolvedRestore === 'pending') return { kind: 'RESTORATION_PENDING', current: null };
      if (unresolvedRestore === 'throw') throw new Error('unsettled restore response');
      if (unresolvedRestore === 'original') {
        current = {
          ...hold.before,
          providerUpdatedAt: '2026-10-01T11:02:00.000Z',
          observedAt: clock.toISOString(),
          receivedAt: clock.toISOString(),
        };
        return { kind: 'RESTORATION_PENDING', current };
      }
      current = {
        ...hold.before,
        providerUpdatedAt: '2026-10-01T11:02:00.000Z',
        observedAt: clock.toISOString(),
        receivedAt: clock.toISOString(),
      };
      if (crashRestore) {
        crashRestore = false;
        throw new Error('lost restoration response');
      }
      if (omitRestorationAck) return { kind: 'RESTORED', current };
      return {
        kind: 'RESTORED',
        current,
        acknowledgement: {
          version: 'm5-availability-mutation-ack-v3' as const,
          scope: current.scope,
          productId: current.productId,
          state: current.state,
          providerUpdatedAt: current.providerUpdatedAt,
          effectiveVisibility: unsupportedRestorationAck
            ? {
                ...current.effectiveVisibility,
                publicationEvidence: [
                  {
                    publicationId: 'gid://shopify/Publication/999',
                    isPublished: false,
                    publishDate: '2099-01-01T00:00:00.000Z',
                  },
                ],
              }
            : current.effectiveVisibility,
          observedAt: current.observedAt,
          receivedAt: current.receivedAt,
        },
      };
    },
  };
  const artifactScope = { shopId: scope.shopId, installationGeneration: '1', appClientId: 'a'.repeat(32) };
  const transform = {
    functionId: 'transform',
    handle: 'transform',
    apiType: 'cart_transform' as const,
    apiVersion: '2026-07',
    inputQuerySha256: 'c'.repeat(64),
    wasmSha256: 'd'.repeat(64),
  };
  const validation = {
    ...transform,
    functionId: 'validation',
    handle: 'validation',
    apiType: 'cart_checkout_validation' as const,
  };
  // Injected synthetic premise only. This test never writes a production release record.
  const build = {
    ...artifactScope,
    schemaVersion: 1 as const,
    sourceCommit: 'e'.repeat(40),
    appVersionRef: 'synthetic-release',
    devPreviewRef: null,
    transform,
    validation,
  };
  let attestation: unknown = {
    ...build,
    evidenceKind: 'RELEASE_BOUND',
    observedAt: now.toISOString(),
    expiresAt: '2026-10-02T12:00:00.000Z',
  };
  const { wasmSha256: _t, ...transformObject } = transform;
  const { wasmSha256: _v, ...validationObject } = validation;
  let observation = {
    ...artifactScope,
    observedAt: now.toISOString(),
    transform: transformObject,
    validation: validationObject,
  };
  let projection: unknown = candidate.desiredProjection;
  let functionReads = 0;
  let missingDeployment = false;
  let driftOnFinal = false;
  let failReleaseReadAt: number | null = null;
  let rollsDay = false;
  let dayReads = 0;
  const store = {
    locked: async <T>(_identity: unknown, action: (session: ActivationSession) => Promise<T>) => {
      if (fenced) throw new ActivationFenceError('reinstall/epoch/supersession');
      if (
        crashAfterNoDispatchClaim &&
        candidate.state.hold?.version === 'm5-availability-hold-v3' &&
        candidate.state.hold.restorationClaim?.settledNoDispatchReceiptDigest
      ) {
        crashAfterNoDispatchClaim = false;
        throw new Error('crash after consuming no-dispatch proof');
      }
      if (crashBeforeRestore && candidate.state.kind === 'RESTORATION_CLAIMED') {
        crashBeforeRestore = false;
        throw new Error('crash after restore claim before dispatch');
      }
      const before = structuredClone(candidate);
      const previousEvidence = evidence;
      try {
        const settled = await action({
          get candidate() {
            return candidate;
          },
          save: async (state) => {
            candidate = { ...candidate, state };
          },
          commit: async (value) => {
            evidence = value;
            if (failCommit) throw new Error('crash between evidence and activation');
            const digest = activationDigest(value);
            candidate = {
              ...candidate,
              phase: 'active',
              status: 'activated',
              state: {
                ...candidate.state,
                kind: value.hold ? 'RESTORATION_PENDING' : 'RESTORED',
                evidenceDigest: digest,
              },
            };
            return digest;
          },
        });
        // Each transaction's committed state, in commit order (#656 O4).
        commits.push(candidate.state.kind);
        return settled;
      } catch (error) {
        candidate = before;
        evidence = previousEvidence;
        throw error;
      }
    },
  };
  // The port promises serialization; model the production row-lock boundary.
  const unlocked = store.locked;
  let lockTail = Promise.resolve();
  store.locked = async <T>(identity: unknown, action: (session: ActivationSession) => Promise<T>) => {
    const previous = lockTail;
    let release!: () => void;
    lockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await unlocked(identity, action);
    } finally {
      release();
    }
  };
  const restart = () =>
    createPublicationActivation({
      store,
      availability,
      now: clockNow,
      maxObservationAgeMs: 1000,
      readiness: {
        expectedBuild: { read: async () => build },
        trustedEvidence: { read: async () => attestation },
        observeFunctions: async () => {
          functionReads++;
          if (functionReads === failReleaseReadAt) throw new Error('synthetic Function read failure');
          return {
            transform: 'present',
            validation: missingDeployment ? 'missing' : 'present',
            observation: driftOnFinal && functionReads >= 2 ? { ...observation, validation: null } : observation,
          };
        },
        observeProjection: async () => {
          if (failProjection) throw new Error('synthetic projection read failure');
          // The merchant reactivates the product while the projection read is in flight.
          if (reactivateDuringProjection) {
            reactivateDuringProjection = false;
            await new Promise((resolve) => setImmediate(resolve));
            current = { ...current, state: 'available', providerUpdatedAt: '2026-10-01T11:04:00.000Z' };
          }
          // A slow read finishes 2 s later, after the release reads started with it (#656) are checked.
          if (delayRestorationProjection && candidate.status === 'activated') {
            await new Promise((resolve) => setImmediate(resolve));
            clock = new Date(now.getTime() + 2000);
          }
          return { projection, observedAt: clock.toISOString() };
        },
        currentDay: (_candidate, at) => {
          // Each calendar computation outlasts a clock tick, as on a busy process.
          if (busyCalendar) clock = new Date(clock.getTime() + 1);
          if (midnightClockRead !== null) return Math.floor(at.getTime() / 86400000);
          if (delayFinalDay && ++finalDayReads > 1) clock = new Date(now.getTime() + 2000);
          return rollsDay && dayReads++ > 0 ? 20728 : 20727;
        },
      },
    });
  const advance = (options?: ActivationAdvanceOptions) =>
    restart().advance({ shopId: scope.shopId, configId: 'config', operationId: 'operation' }, options);
  return {
    advance,
    commits,
    providerCalls,
    persistUnsupportedBefore: () => {
      const hold = candidate.state.hold;
      if (hold?.version !== 'm5-availability-hold-v3') throw new Error('expected v3');
      const unsupported = {
        publicationId: 'gid://shopify/Publication/999',
        isPublished: false,
        publishDate: '2099-01-01T00:00:00.000Z',
      };
      candidate = {
        ...candidate,
        state: {
          ...candidate.state,
          hold: {
            ...hold,
            before: {
              ...hold.before,
              effectiveVisibility: {
                ...hold.before.effectiveVisibility,
                publicationEvidence: [...hold.before.effectiveVisibility.publicationEvidence, unsupported],
              },
              visibleScheduledOrStaged: [unsupported],
            },
          },
        },
      };
    },
    set failObservations(value: number) {
      failObservations = value;
    },
    set observationFailure(value: 'transient' | 'deterministic') {
      observationFailure = value;
    },
    get observations() {
      return observations;
    },
    persistUnheldDraftAck: () => {
      const hold = candidate.state.hold;
      if (hold?.version !== 'm5-availability-hold-v3' || !hold.held || !hold.acquisitionAcknowledgement)
        throw new Error('expected acquired v3');
      const unsupported = {
        publicationId: 'gid://shopify/Publication/999',
        isPublished: false,
        publishDate: '2099-01-01T00:00:00.000Z',
      };
      candidate = {
        ...candidate,
        state: {
          ...candidate.state,
          hold: {
            ...hold,
            before: hold.held,
            held: null,
            acquisitionAcknowledgement: {
              ...hold.acquisitionAcknowledgement,
              effectiveVisibility: {
                ...hold.acquisitionAcknowledgement.effectiveVisibility,
                publicationEvidence: [unsupported],
              },
            },
          },
        },
      };
    },
    set omitRestorationAck(value: boolean) {
      omitRestorationAck = value;
    },
    useOriginalDraft: () => {
      current = { ...current, state: 'unavailable' };
    },
    set unsupportedRestorationAck(value: boolean) {
      unsupportedRestorationAck = value;
    },
    persistLegacyHold: () => {
      const before = {
        scope: availabilityScope,
        productId: candidate.productId,
        state: 'available' as const,
        providerVersion: 'historical-provider-version',
        visibilityDigest: 'b'.repeat(64),
        observedAt: now.toISOString(),
      };
      candidate = {
        ...candidate,
        state: {
          kind: 'HOLD_INTENT',
          evidenceDigest: null,
          hold: { version: 'm5-availability-hold-v1', operationId: candidate.operationId, before, held: null },
        },
      };
    },
    persistV2Hold: () => {
      candidate = {
        ...candidate,
        state: {
          kind: 'RESTORATION_PENDING',
          evidenceDigest: null,
          hold: {
            version: 'm5-availability-hold-v2',
            operationId: candidate.operationId,
            before: {
              version: 'm5-product-availability-snapshot-v2',
              scope: availabilityScope,
              productId: candidate.productId,
              state: 'available',
              providerUpdatedAt: '2026-10-01T11:00:00.000Z',
              configuredIntent: { includedPublicationIds: [], publicationSettings: [], scheduled: [] },
              intentDigest: activationDigest({ includedPublicationIds: [], publicationSettings: [], scheduled: [] }),
              effectiveVisibility: current.effectiveVisibility,
              effectiveDigest: current.effectiveDigest,
              observedAt: now.toISOString(),
              receivedAt: now.toISOString(),
            },
            held: null,
          },
        },
      };
    },
    advanceDiagnostic: () => {
      current = { ...current, providerUpdatedAt: '2026-10-01T11:03:00.000Z' };
    },
    set crashBeforeRestore(value: boolean) {
      crashBeforeRestore = value;
    },
    set crashAfterNoDispatchClaim(value: boolean) {
      crashAfterNoDispatchClaim = value;
    },
    set unresolvedRestore(value: 'pending' | 'throw' | 'original' | 'not-dispatched' | null) {
      unresolvedRestore = value;
    },
    armMidnightRead: (read: number) => {
      midnightClockRead = read;
      clockReads = 0;
      clock = new Date('2026-10-01T23:59:59.999Z');
      current = { ...current, observedAt: clock.toISOString(), receivedAt: clock.toISOString() };
      observation = { ...observation, observedAt: clock.toISOString() };
      attestation = { ...record(attestation), observedAt: clock.toISOString() };
      candidate = {
        ...candidate,
        publicConfig: {
          ...candidate.publicConfig,
          keys: candidate.publicConfig.keys.map((key) => ({ ...key, lastDay: 20729 })),
        },
      };
    },
    set delayRestorationProjection(value: boolean) {
      delayRestorationProjection = value;
    },
    set reactivateDuringProjection(value: boolean) {
      reactivateDuringProjection = value;
    },
    set failProjection(value: boolean) {
      failProjection = value;
    },
    set failSnapshot(value: boolean) {
      failSnapshot = value;
    },
    set delayFinalDay(value: boolean) {
      delayFinalDay = value;
    },
    set busyCalendar(value: boolean) {
      busyCalendar = value;
    },
    get candidate() {
      return candidate;
    },
    get evidence() {
      return evidence;
    },
    get current() {
      return current;
    },
    get acquisitions() {
      return acquisitions;
    },
    get restores() {
      return restores;
    },
    get stateAtAcquisition() {
      return stateAtAcquisition;
    },
    get stateAtRestore() {
      return stateAtRestore;
    },
    get restoreClock() {
      return restoreClock;
    },
    set phase(phase: string) {
      candidate = { ...candidate, phase };
    },
    mismatchArtifact: (field: 'sourceCommit' | 'appVersionRef' | 'inputQuerySha256' | 'wasmSha256') => {
      const value = record(attestation);
      attestation =
        field === 'sourceCommit' || field === 'appVersionRef'
          ? { ...value, [field]: field === 'sourceCommit' ? 'f'.repeat(40) : 'synthetic-other-release' }
          : { ...value, transform: { ...build.transform, [field]: 'f'.repeat(64) } };
    },
    nonproductionEvidence: (kind: 'SOURCE_ONLY' | 'DEV_PREVIEW_OBSERVED') => {
      attestation = {
        ...build,
        appVersionRef: null,
        devPreviewRef: kind === 'DEV_PREVIEW_OBSERVED' ? 'synthetic-preview' : null,
        evidenceKind: kind,
        observedAt: now.toISOString(),
        expiresAt: '2026-10-02T12:00:00.000Z',
      };
    },
    set attestation(value: unknown) {
      attestation = value;
    },
    set staleObservation(value: boolean) {
      if (value) observation = { ...observation, observedAt: '2026-10-01T11:00:00.000Z' };
    },
    set projection(value: unknown) {
      projection = value;
    },
    set missingDeployment(value: boolean) {
      missingDeployment = value;
    },
    set driftOnFinal(value: boolean) {
      driftOnFinal = value;
    },
    /** Fails only the Function read this many reads from now (1 = the next one). */
    failReleaseRead: (after: number) => {
      failReleaseReadAt = functionReads + after;
    },
    set crashBeforeAcquire(value: boolean) {
      crashBeforeAcquire = value;
    },
    set crashAcquire(value: boolean) {
      crashAcquire = value;
    },
    set crashRestore(value: boolean) {
      crashRestore = value;
    },
    set failCommit(value: boolean) {
      failCommit = value;
    },
    set fenced(value: boolean) {
      fenced = value;
    },
    invalidSnapshot: () => {
      current = { ...current, anchorDigest: '' };
    },
    drift: () => {
      current = { ...current, state: 'available' };
    },
    rollDay: () => {
      rollsDay = true;
      candidate = {
        ...candidate,
        publicConfig: {
          ...candidate.publicConfig,
          keys: candidate.publicConfig.keys.map((key) => ({ ...key, lastDay: 20729 })),
        },
      };
    },
    expireKey: () => {
      candidate = {
        ...candidate,
        publicConfig: {
          ...candidate.publicConfig,
          keys: candidate.publicConfig.keys.map((key) => ({ ...key, lastDay: 20727 })),
        },
      };
    },
  };
}

describe('production activation coordinator with injected synthetic boundary fixtures', () => {
  it.each([
    ['required', 'optional'],
    ['optional', 'required'],
  ] as const)('holds on %s to %s', (priorMode, mode) => {
    expect(
      classifyPublicationAdmission({
        prior: { mode: priorMode, installationGeneration: '1' },
        proposed: { mode, installationGeneration: '1' },
        phase: 'activation-pending',
      }),
    ).toBe('MODE_CHANGE');
  });
  it('rejects noncurrent/conflicted operation input to the classifier', () => {
    expect(() =>
      classifyPublicationAdmission({
        prior: null,
        proposed: { mode: 'required', installationGeneration: '1' },
        phase: 'operator-hold',
      }),
    ).toThrow();
  });
  it('activates the exact same-mode revision once without touching availability', async () => {
    const f = fixture('required');
    expect((await f.advance()).kind).toBe('ACTIVE');
    const original = f.evidence;
    expect((await f.advance()).kind).toBe('ACTIVE');
    expect(f.evidence).toBe(original);
    expect(f.acquisitions).toBe(0);
    expect(f.restores).toBe(0);
    expect(f.evidence).toMatchObject({
      admissionClass: 'SAME_MODE',
      hold: null,
      selectedKeyId: 7,
      operationSequence: '1',
    });
  });
  it('persists acquisition intent and restoration pending before dispatch and restores only after activation', async () => {
    const f = fixture();
    expect((await f.advance()).kind).toBe('WAITING_HOLD');
    expect(f.acquisitions).toBe(0);
    expect((await f.advance()).kind).toBe('ACTIVATED_RESTORATION_PENDING');
    expect(f.stateAtAcquisition).toMatchObject({ kind: 'ACQUISITION_PENDING', hold: { held: null } });
    expect(f.evidence).toMatchObject({ admissionClass: 'FIRST_PUBLICATION', hold: { held: { state: 'unavailable' } } });
    expect(f.restores).toBe(0);
    expect((await f.advance()).kind).toBe('ACTIVE');
    expect(f.stateAtRestore).toMatchObject({ kind: 'RESTORATION_CLAIMED', evidenceDigest: expect.any(String) });
    expect(f.current.state).toBe('available');
  });
  it.each([null, { evidenceKind: 'SOURCE_ONLY' }, { evidenceKind: 'DEV_PREVIEW_OBSERVED' }])(
    'missing/nonproduction artifact never acquires or activates (%j)',
    async (artifact) => {
      const f = fixture();
      f.attestation = artifact;
      expect((await f.advance()).kind).toBe('WAITING_RELEASE');
      expect(f.evidence).toBeNull();
      expect(f.acquisitions).toBe(0);
    },
  );
  it('stale Function observation blocks the no-hold path', async () => {
    const f = fixture('required');
    f.staleObservation = true;
    expect((await f.advance()).kind).toBe('WAITING_RELEASE');
    expect(f.evidence).toBeNull();
  });
  it('Function drift on the final check blocks commit', async () => {
    const f = fixture('required');
    f.driftOnFinal = true;
    expect((await f.advance()).kind).toBe('WAITING_RELEASE');
    expect(f.evidence).toBeNull();
  });
  it('a selected key outside the complete offer validity window blocks commit', async () => {
    const f = fixture('required');
    f.expireKey();
    await expect(f.advance()).rejects.toThrow('Signing key is not issuance ready');
    expect(f.evidence).toBeNull();
  });
  it('crash before hold preserves availability', async () => {
    const f = fixture();
    f.fenced = true;
    expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
    expect(f.acquisitions).toBe(0);
    expect(f.current.state).toBe('available');
  });
  it('lost hold response stays unattributable even if observation reports DRAFT; no second acquire', async () => {
    const f = fixture();
    await f.advance();
    f.crashAcquire = true;
    await expect(f.advance()).rejects.toThrow('lost acquisition response');
    expect(f.candidate.state.kind).toBe('ACQUISITION_PENDING');
    expect(f.current.state).toBe('unavailable');
    expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
    expect(f.evidence).toBeNull();
    expect(f.acquisitions).toBe(1);
  });
  for (const acknowledgement of ['absent', 'qualified', 'unsupported legacy false']) {
    const unsupportedAck = acknowledgement === 'unsupported legacy false';
    it(`original DRAFT restoration ${acknowledgement} ACK`, async () => {
      const f = fixture();
      f.useOriginalDraft();
      f.phase = 'prepared';
      await f.advance();
      expect((await f.advance()).kind).toBe('HELD');
      f.phase = 'activation-pending';
      expect((await f.advance()).kind).toBe('ACTIVATED_RESTORATION_PENDING');
      f.unsupportedRestorationAck = unsupportedAck;
      f.omitRestorationAck = acknowledgement === 'absent';
      expect((await f.advance()).kind).toBe(unsupportedAck ? 'OPERATOR_HOLD' : 'ACTIVE');
      const hold = f.candidate.state.hold;
      if (hold?.version !== 'm5-availability-hold-v3') throw new Error('expected v3');
      expect(hold.restorationReceipt?.kind).toBe(unsupportedAck ? 'CONFLICT' : 'RESTORED');
      expect(hold.restorationReceipt?.acknowledgement?.effectiveVisibility.publicationEvidence.length ?? 0).toBe(
        unsupportedAck ? 1 : 0,
      );
      if (acknowledgement === 'absent') expect(hold.restorationReceipt?.acknowledgement).toBeNull();
      await f.advance();
      expect(f.restores).toBe(1);
    });
  }
  it('unheld original DRAFT incident cannot regain authority through an observation port', async () => {
    const f = fixture();
    f.phase = 'prepared';
    await f.advance();
    expect((await f.advance()).kind).toBe('HELD');
    f.persistUnheldDraftAck();
    f.phase = 'activation-pending';
    const observations = f.observations;
    expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
    expect(f.observations).toBe(observations);
    expect(f.evidence).toBeNull();
    expect(f.restores).toBe(0);
    expect(f.acquisitions).toBe(1);
  });
  it('unsupported legacy false original persisted hold cannot authorize activation or restoration', async () => {
    const f = fixture();
    f.phase = 'prepared';
    await f.advance();
    expect((await f.advance()).kind).toBe('HELD');
    f.persistUnsupportedBefore();
    f.phase = 'activation-pending';
    expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
    expect(f.evidence).toBeNull();
    expect(f.restores).toBe(0);
    expect(f.acquisitions).toBe(1);
  });
  it('crash after hold before publication preserves the owned hold for restart', async () => {
    const f = fixture();
    f.phase = 'prepared';
    await f.advance();
    expect((await f.advance()).kind).toBe('HELD');
    expect(f.evidence).toBeNull();
    f.phase = 'activation-pending';
    expect((await f.advance()).kind).toBe('ACTIVATED_RESTORATION_PENDING');
    expect(f.acquisitions).toBe(1);
  });
  it('#446: a failed observation right after acquisition keeps the owned held receipt, not an operator hold', async () => {
    const f = fixture();
    f.phase = 'prepared';
    expect((await f.advance()).kind).toBe('WAITING_HOLD');
    f.failObservations = 1;
    // Before the fix the throw rolled the HELD receipt back to ACQUISITION_PENDING; the
    // product stayed Draft and the next attempt could only record OPERATOR_HOLD.
    expect((await f.advance()).kind).toBe('HELD');
    expect(f.candidate.state).toMatchObject({
      kind: 'HELD',
      hold: { held: { state: 'unavailable' }, acquisitionAcknowledgement: expect.any(Object) },
    });
    f.failObservations = 1;
    await expect(f.advance()).rejects.toBeInstanceOf(AvailabilityProviderUnavailableError);
    expect(f.candidate.state.kind).toBe('HELD');
    expect((await f.advance()).kind).toBe('HELD');
    f.phase = 'activation-pending';
    expect((await f.advance()).kind).toBe('ACTIVATED_RESTORATION_PENDING');
    expect((await f.advance()).kind).toBe('ACTIVE');
    expect(f.acquisitions).toBe(1);
    expect(f.current.state).toBe('available');
  });
  it('#446 review: a deterministic failure right after acquisition still ends in operator hold', async () => {
    const f = fixture();
    f.phase = 'prepared';
    expect((await f.advance()).kind).toBe('WAITING_HOLD');
    f.observationFailure = 'deterministic';
    f.failObservations = 1;
    await expect(f.advance()).rejects.toThrow('synthetic deterministic observation failure');
    expect(f.candidate.state.kind).toBe('ACQUISITION_PENDING');
    expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
    expect(f.acquisitions).toBe(1);
  });
  it('#446 review: a throttled observation after the committed restore claim records operator hold', async () => {
    const f = fixture();
    expect((await f.advance()).kind).toBe('WAITING_HOLD');
    expect((await f.advance()).kind).toBe('ACTIVATED_RESTORATION_PENDING');
    f.failObservations = 1;
    // Before: the claim was consumed, the throw rolled back, and every later run reported
    // ACTIVATED_RESTORATION_PENDING with no restore and no operator signal.
    expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
    expect(f.candidate.state.kind).toBe('OPERATOR_HOLD');
    expect(f.restores).toBe(0);
    expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
  });
  it('crash between evidence insertion and effective activation rolls both back', async () => {
    const f = fixture('required');
    f.failCommit = true;
    await expect(f.advance()).rejects.toThrow('crash between evidence and activation');
    expect(f.evidence).toBeNull();
    expect(f.candidate.status).toBe('observed');
    f.failCommit = false;
    expect((await f.advance()).kind).toBe('ACTIVE');
  });
  it('crash after commit resumes restoration without rewriting historical evidence', async () => {
    const f = fixture();
    await f.advance();
    await f.advance();
    const evidence = f.evidence;
    expect((await f.advance()).kind).toBe('ACTIVE');
    expect(f.evidence).toBe(evidence);
    expect(f.acquisitions).toBe(1);
  });
  it('lost restore response never replays over an unowned remote state', async () => {
    const f = fixture();
    await f.advance();
    await f.advance();
    f.crashRestore = true;
    await expect(f.advance()).rejects.toThrow('lost restoration response');
    expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
    expect(f.restores).toBe(1);
    expect(f.evidence).not.toBeNull();
  });
  it.each(['pending', 'throw'] as const)(
    'an unsettled %s restore is never redispatched while the hold remains observed',
    async (outcome) => {
      const f = fixture();
      await f.advance();
      await f.advance();
      const evidence = f.evidence;
      f.unresolvedRestore = outcome;
      if (outcome === 'throw') await expect(f.advance()).rejects.toThrow('unsettled restore response');
      else expect((await f.advance()).kind).toBe('ACTIVATED_RESTORATION_PENDING');
      expect(f.restores).toBe(1);
      expect(f.current.state).toBe('unavailable');
      for (let i = 0; i < 3; i++) expect((await f.advance()).kind).toBe('ACTIVATED_RESTORATION_PENDING');
      expect(f.restores).toBe(1);
      expect(f.evidence).toBe(evidence);
    },
  );
  it('a lost invocation after the committed restore claim never dispatches on restart', async () => {
    const f = fixture();
    await f.advance();
    await f.advance();
    const evidence = f.evidence;
    f.crashBeforeRestore = true;
    await expect(f.advance()).rejects.toThrow('crash after restore claim before dispatch');
    expect(f.candidate.state.kind).toBe('RESTORATION_CLAIMED');
    expect((await f.advance()).kind).toBe('ACTIVATED_RESTORATION_PENDING');
    expect(f.restores).toBe(0);
    expect(f.evidence).toBe(evidence);
  });
  it.each(['before activation', 'after activation'])(
    'merchant changes while held become operator hold (%s)',
    async (boundary) => {
      const f = fixture();
      if (boundary === 'before activation') f.phase = 'prepared';
      await f.advance();
      await f.advance();
      f.drift();
      if (boundary === 'before activation') f.phase = 'activation-pending';
      expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
      expect(f.restores).toBe(0);
      expect(f.candidate.state.kind).toBe('OPERATOR_HOLD');
    },
  );
  it.each(['reinstall', 'epoch change', 'supersession'])(
    'fences %s while held without provider restoration',
    async () => {
      const f = fixture();
      await f.advance();
      await f.advance();
      f.fenced = true;
      expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
      expect(f.restores).toBe(0);
    },
  );
  it('remote policy drift while held blocks activation and restoration', async () => {
    const f = fixture();
    f.phase = 'prepared';
    await f.advance();
    await f.advance();
    f.phase = 'activation-pending';
    f.projection = { synthetic: 'drift' };
    expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
    expect(f.evidence).toBeNull();
    expect(f.restores).toBe(0);
  });
});

describe('#656 review: overlapped activation reads keep the hold and release order', () => {
  it.each(['with its acquisition', 'on an earlier hold'] as const)(
    'a merchant reactivating the product during the projection read stops a decision %s',
    async (when) => {
      const f = fixture();
      if (when === 'on an earlier hold') {
        f.phase = 'prepared';
        expect((await f.advance()).kind).toBe('WAITING_HOLD');
        expect((await f.advance()).kind).toBe('HELD');
        f.phase = 'activation-pending';
      } else expect((await f.advance()).kind).toBe('WAITING_HOLD');
      f.reactivateDuringProjection = true;
      // The final hold check reads the product after the projection read; neither an earlier read of
      // this step nor one started with the projection read may stand in for it.
      expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
      expect(f.candidate.state.kind).toBe('OPERATOR_HOLD');
      expect(f.current.state).toBe('available');
      expect(f.evidence).toBeNull();
      expect(f.acquisitions).toBe(1);
      expect(f.restores).toBe(0);
    },
  );
  it.each(['with its acquisition', 'on an earlier hold'] as const)(
    'a broken hold wins over a failed final release check for a decision %s',
    async (when) => {
      const f = fixture();
      if (when === 'on an earlier hold') {
        f.phase = 'prepared';
        expect((await f.advance()).kind).toBe('WAITING_HOLD');
        expect((await f.advance()).kind).toBe('HELD');
        f.phase = 'activation-pending';
      } else expect((await f.advance()).kind).toBe('WAITING_HOLD');
      f.reactivateDuringProjection = true;
      // The first release check passes; only the final one, read together with the hold, fails.
      f.failReleaseRead(2);
      expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
      expect(f.candidate.state.kind).toBe('OPERATOR_HOLD');
      expect(f.current.state).toBe('available');
      expect(f.evidence).toBeNull();
      expect(f.restores).toBe(0);
    },
  );
  it.each(['same mode', 'first publication on an earlier hold'] as const)(
    'when the release check and the projection read both fail, a %s decision waits for the release',
    async (when) => {
      const f = fixture(when === 'same mode' ? 'required' : null);
      if (when !== 'same mode') {
        f.phase = 'prepared';
        expect((await f.advance()).kind).toBe('WAITING_HOLD');
        expect((await f.advance()).kind).toBe('HELD');
        f.phase = 'activation-pending';
      }
      f.attestation = null;
      f.failProjection = true;
      expect((await f.advance()).kind).toBe('WAITING_RELEASE');
      expect(f.candidate.state.kind).toBe('WAITING_RELEASE');
      expect(f.evidence).toBeNull();
    },
  );
  it('when the release check and the pre-hold snapshot both fail, publication waits for the release', async () => {
    const f = fixture();
    f.attestation = null;
    f.failSnapshot = true;
    expect((await f.advance()).kind).toBe('WAITING_RELEASE');
    expect(f.candidate.state).toMatchObject({ kind: 'WAITING_RELEASE', hold: null });
    expect(f.acquisitions).toBe(0);
  });
  it('a decision during a release outage still observes its hold and stops on an external change', async () => {
    const f = fixture();
    f.phase = 'prepared';
    expect((await f.advance()).kind).toBe('WAITING_HOLD');
    expect((await f.advance()).kind).toBe('HELD');
    f.phase = 'activation-pending';
    f.attestation = null;
    const observed = f.observations;
    expect((await f.advance()).kind).toBe('WAITING_RELEASE');
    expect(f.observations).toBe(observed + 1);
    expect(f.candidate.state).toMatchObject({ kind: 'WAITING_RELEASE', hold: { held: { state: 'unavailable' } } });
    // The merchant reactivates the product while the release is still unavailable.
    f.drift();
    expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
    expect(f.candidate.state.kind).toBe('OPERATOR_HOLD');
    expect(f.evidence).toBeNull();
    expect(f.restores).toBe(0);
  });
});

it('rechecks selected key validity when the merchant day changes during final observations', async () => {
  const f = fixture('required');
  f.rollDay();
  await expect(f.advance()).rejects.toThrow('Signing key is not issuance ready');
  expect(f.evidence).toBeNull();
});

it('keeps availability held if remote policy drifts after activation commit before restoration', async () => {
  const f = fixture();
  await f.advance();
  await f.advance();
  f.projection = { synthetic: 'post-commit-drift' };
  expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
  expect(f.restores).toBe(0);
  expect(f.evidence).not.toBeNull();
});

it('existing Function objects cannot stand in for enabled deployments with blockOnFailure', async () => {
  const f = fixture('required');
  f.missingDeployment = true;
  expect((await f.advance()).kind).toBe('WAITING_RELEASE');
  expect(f.evidence).toBeNull();
});

it('missing availability version/visibility evidence never becomes an owned hold', async () => {
  const f = fixture();
  f.invalidSnapshot();
  await expect(f.advance()).rejects.toThrow('Hold snapshot malformed');
  expect(f.acquisitions).toBe(0);
});

it('an acquisition intent with unknown dispatch outcome is observed and never blindly resent', async () => {
  const f = fixture();
  await f.advance();
  f.crashBeforeAcquire = true;
  await expect(f.advance()).rejects.toThrow('crash before provider dispatch');
  expect(f.candidate.state.kind).toBe('ACQUISITION_PENDING');
  expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
  expect(f.acquisitions).toBe(0);
});

it.each(['SOURCE_ONLY', 'DEV_PREVIEW_OBSERVED'] as const)(
  'well-formed %s evidence cannot activate production',
  async (kind) => {
    const f = fixture();
    f.nonproductionEvidence(kind);
    expect((await f.advance()).kind).toBe('WAITING_RELEASE');
    expect(f.evidence).toBeNull();
    expect(f.acquisitions).toBe(0);
  },
);

it.each(['sourceCommit', 'appVersionRef', 'inputQuerySha256', 'wasmSha256'] as const)(
  'mismatched release %s blocks activation',
  async (field) => {
    const f = fixture('required');
    f.mismatchArtifact(field);
    expect((await f.advance()).kind).toBe('WAITING_RELEASE');
    expect(f.evidence).toBeNull();
  },
);

it('evidence array accessors and hidden extras are rejected without invoking code', () => {
  let invoked = false;
  const value = [1];
  Object.defineProperty(value, '0', {
    enumerable: true,
    get: () => {
      invoked = true;
      return 1;
    },
  });
  expect(() => activationDigest(value)).toThrow();
  expect(invoked).toBe(false);
  const extra = [1];
  Object.defineProperty(extra, 'hidden', { value: 'ignored' });
  expect(() => activationDigest(extra)).toThrow();
  expect(activationDigest([1, { b: true, a: null }])).toBe(activationDigest([1, { a: null, b: true }]));
});

it('a delayed final day computation cannot commit expired release/projection evidence', async () => {
  const f = fixture('required');
  f.delayFinalDay = true;
  await expect(f.advance()).rejects.toThrow();
  expect(f.evidence).toBeNull();
});

it.each(['activation', 'restoration'] as const)(
  'the %s decision settles when every calendar computation crosses a clock tick',
  async (phase) => {
    const f = fixture(phase === 'activation' ? 'required' : null);
    f.busyCalendar = true;
    if (phase === 'activation') {
      expect((await f.advance()).kind).toBe('ACTIVE');
      expect(f.evidence).not.toBeNull();
      return;
    }
    expect((await f.advance()).kind).toBe('WAITING_HOLD');
    expect((await f.advance()).kind).toBe('ACTIVATED_RESTORATION_PENDING');
    expect((await f.advance()).kind).toBe('ACTIVE');
    expect(f.restores).toBe(1);
  },
);

it('a decision whose bounded calendar window reaches merchant midnight is refused', async () => {
  const f = fixture('required');
  f.armMidnightRead(Number.MAX_SAFE_INTEGER);
  await expect(f.advance()).rejects.toThrow('Merchant day changed during activation decision');
  expect(f.evidence).toBeNull();
});

it.each(['activation', 'restoration'] as const)(
  'the %s decision uses one exact midnight instant for key coverage',
  async (phase) => {
    // Enumerated independent timing schedules, not retries. Each fixture advances
    // one specified clock read across midnight by exactly 1 ms.
    for (let read = 1; read <= 12; read++) {
      const f = fixture(phase === 'activation' ? 'required' : null);
      if (phase === 'restoration') {
        await f.advance();
        await f.advance();
      }
      f.armMidnightRead(read);
      try {
        await f.advance();
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
      }
      if (phase === 'activation' && f.evidence) {
        const day = Math.floor(Date.parse(f.evidence.createdAt) / 86400000);
        expect(20729).toBeGreaterThanOrEqual(day + 2);
      }
      if (phase === 'restoration' && f.restores > 0) {
        // Claiming is not dispatch. A real restore can occur only if the final
        // key check was valid at its captured instant; crossing before that check
        // leaves it claimed/pending with no provider call.
        expect(f.stateAtRestore?.kind).toBe('RESTORATION_CLAIMED');
        expect(20729).toBeGreaterThanOrEqual(Math.floor(required(f.restoreClock).getTime() / 86400000) + 2);
      }
    }
  },
);

it('independent original-state readback after an ambiguous restore does not close dispatch ownership', async () => {
  const f = fixture();
  await f.advance();
  await f.advance();
  const evidence = f.evidence;
  f.unresolvedRestore = 'original';
  expect((await f.advance()).kind).toBe('ACTIVATED_RESTORATION_PENDING');
  expect(f.candidate.state.kind).toBe('RESTORATION_CLAIMED');
  expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
  expect(f.restores).toBe(1);
  expect(f.evidence).toBe(evidence);
});

it('a slow restoration projection read must not dispatch over expired release observations', async () => {
  const f = fixture();
  await f.advance();
  await f.advance();
  const immutable = f.evidence;
  f.delayRestorationProjection = true;
  await expect(f.advance()).rejects.toThrow();
  expect(f.restores).toBe(0);
  expect(f.evidence).toBe(immutable);
  expect(f.candidate.state.kind).toBe('RESTORATION_CLAIMED');
});

it('new coordinator operations persist v3-only hold intents and explicit v3 activation evidence', async () => {
  const f = fixture();
  await f.advance();
  await f.advance();
  expect(f.stateAtAcquisition?.hold?.version).toBe('m5-availability-hold-v3');
  expect(f.evidence).toMatchObject({ version: 'm5-activation-evidence-v3', decisionVersion: 3 });
});

it('unresolved historical v1 holds are operator-held without adoption or provider dispatch', async () => {
  const f = fixture();
  f.persistLegacyHold();
  const original = structuredClone(f.candidate.state.hold);
  expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
  expect(f.candidate.state.hold).toEqual(original);
  expect(f.acquisitions).toBe(0);
  expect(f.restores).toBe(0);
});
it('unrelated provider updatedAt advance while held still permits v3 semantic activation and restore', async () => {
  const f = fixture();
  await f.advance();
  await f.advance();
  f.advanceDiagnostic();
  expect((await f.advance()).kind).toBe('ACTIVE');
  expect(f.restores).toBe(1);
});

it('durable restore claim reserves one conditional rehold before dispatch', async () => {
  const f = fixture();
  await f.advance();
  await f.advance();
  await f.advance();
  expect(f.stateAtRestore?.hold).toMatchObject({
    version: 'm5-availability-hold-v3',
    restorationClaim: {
      version: 'm5-availability-restoration-claim-v3',
      operationId: 'operation',
      productId: 'gid://shopify/Product/42',
      restoreReserved: true,
      compensationReserved: true,
    },
  });
});

it('a bound settled no-dispatch receipt can authorize one fresh restoration without changing the publication', async () => {
  const f = fixture();
  await f.advance();
  await f.advance();
  f.unresolvedRestore = 'not-dispatched';
  expect((await f.advance()).kind).toBe('ACTIVATED_RESTORATION_PENDING');
  const original = f.candidate.operationId;
  f.unresolvedRestore = null;
  expect((await f.advance()).kind).toBe('ACTIVE');
  expect(f.candidate.operationId).toBe(original);
  expect(f.restores).toBe(2);
});

it('concurrent continuations consume one settled receipt and dispatch only one restoration', async () => {
  const f = fixture();
  await f.advance();
  await f.advance();
  f.unresolvedRestore = 'not-dispatched';
  await f.advance();
  f.unresolvedRestore = null;
  const results = await Promise.all([f.advance(), f.advance()]);
  expect(results.map((r) => r.kind)).toEqual(['ACTIVE', 'ACTIVE']);
  expect(f.restores).toBe(2);
});

it('settled no-dispatch recovery still requires fresh independent release evidence', async () => {
  const f = fixture();
  await f.advance();
  await f.advance();
  f.unresolvedRestore = 'not-dispatched';
  await f.advance();
  f.unresolvedRestore = null;
  f.mismatchArtifact('wasmSha256');
  expect((await f.advance()).kind).toBe('ACTIVATED_RESTORATION_PENDING');
  expect(f.restores).toBe(1);
});

it('the same settled receipt cannot authorize another restore after consumption or a claim-owning crash', async () => {
  for (const crash of [false, true]) {
    const f = fixture();
    await f.advance();
    await f.advance();
    f.unresolvedRestore = 'not-dispatched';
    await f.advance();
    f.crashAfterNoDispatchClaim = crash;
    if (crash) await expect(f.advance()).rejects.toThrow('crash after consuming');
    else await f.advance();
    const calls = f.restores;
    f.unresolvedRestore = null;
    expect((await f.advance()).kind).toBe('ACTIVATED_RESTORATION_PENDING');
    expect(f.restores).toBe(calls);
  }
});

it.each(['acknowledgement', 'compensation', 'scope', 'product', 'version', 'unsettled', 'operation'] as const)(
  'unqualified %s receipt cannot rearm a claimed restoration',
  async (field) => {
    const f = fixture();
    await f.advance();
    await f.advance();
    f.unresolvedRestore = 'not-dispatched';
    await f.advance();
    const hold = f.candidate.state.hold;
    if (hold?.version !== 'm5-availability-hold-v3' || !hold.restorationReceipt || !hold.restorationReceipt.current)
      throw new Error('Expected settled receipt');
    const receipt = hold.restorationReceipt;
    const current = receipt.current;
    if (!current) throw new Error('Expected held receipt snapshot');
    if (field === 'acknowledgement') Reflect.set(receipt, field, hold.acquisitionAcknowledgement);
    if (field === 'compensation') Reflect.set(receipt, field, {});
    if (field === 'version') Reflect.set(receipt, field, 'unsupported');
    if (field === 'unsettled') Reflect.set(receipt, 'kind', 'RESTORATION_PENDING');
    if (field === 'operation') Reflect.set(hold, 'operationId', 'different-operation');
    if (field === 'product') Reflect.set(current, 'productId', 'gid://shopify/Product/999');
    if (field === 'scope') Reflect.set(current.scope, 'shopId', 'foreign');
    f.unresolvedRestore = null;
    await f.advance();
    expect(f.restores).toBe(1);
  },
);

it('unresolved historical v2 remains byte-equivalent and operator-held without any provider dispatch', async () => {
  const f = fixture();
  f.persistV2Hold();
  const original = JSON.stringify(f.candidate.state.hold);
  expect((await f.advance()).kind).toBe('OPERATOR_HOLD');
  expect(JSON.stringify(f.candidate.state.hold)).toBe(original);
  expect(f.acquisitions).toBe(0);
  expect(f.restores).toBe(0);
});

describe('#656 O4: an advance that commits the hold intent can go on to acquire the hold', () => {
  const through = { acquireAfterHoldIntent: true } as const;
  it('commits the intent, then ACQUISITION_PENDING in its own transaction, before the acquisition', async () => {
    const f = fixture();
    f.phase = 'prepared';
    expect((await f.advance(through)).kind).toBe('HELD');
    expect(f.commits).toEqual(['HOLD_INTENT', 'ACQUISITION_PENDING', 'HELD']);
    expect(f.stateAtAcquisition).toMatchObject({ kind: 'ACQUISITION_PENDING', hold: { held: null } });
    expect(f.providerCalls).toEqual(['snapshot', 'acquire']);
    expect(f.acquisitions).toBe(1);
  });
  it('without the option the advance stops at the committed intent, as before', async () => {
    const f = fixture();
    f.phase = 'prepared';
    expect((await f.advance()).kind).toBe('WAITING_HOLD');
    expect(f.commits).toEqual(['HOLD_INTENT']);
    expect(f.acquisitions).toBe(0);
  });
  it('a decision step goes from the intent through the acquisition to activation', async () => {
    const f = fixture();
    expect((await f.advance(through)).kind).toBe('ACTIVATED_RESTORATION_PENDING');
    expect(f.commits.slice(0, 2)).toEqual(['HOLD_INTENT', 'ACQUISITION_PENDING']);
    expect(f.evidence).toMatchObject({ admissionClass: 'FIRST_PUBLICATION', hold: { held: { state: 'unavailable' } } });
    expect(f.restores).toBe(0);
  });
  it('a release failure commits no intent and acquires nothing', async () => {
    const f = fixture();
    f.phase = 'prepared';
    f.attestation = null;
    expect((await f.advance(through)).kind).toBe('WAITING_RELEASE');
    expect(f.commits).toEqual(['WAITING_RELEASE']);
    expect(f.candidate.state.hold).toBeNull();
    expect(f.acquisitions).toBe(0);
  });
  it('an advance already past the intent is not continued twice', async () => {
    const f = fixture();
    f.phase = 'prepared';
    expect((await f.advance()).kind).toBe('WAITING_HOLD');
    // A later advance with the option finds the intent committed: it acquires once, exactly as without it.
    expect((await f.advance(through)).kind).toBe('HELD');
    expect(f.commits).toEqual(['HOLD_INTENT', 'ACQUISITION_PENDING', 'HELD']);
    expect(f.acquisitions).toBe(1);
  });
  it('a crash before dispatch keeps both commits; the unknown acquisition is never blindly resent', async () => {
    const f = fixture();
    f.phase = 'prepared';
    f.crashBeforeAcquire = true;
    await expect(f.advance(through)).rejects.toThrow('crash before provider dispatch');
    expect(f.commits).toEqual(['HOLD_INTENT', 'ACQUISITION_PENDING']);
    expect(f.candidate.state.kind).toBe('ACQUISITION_PENDING');
    expect((await f.advance(through)).kind).toBe('OPERATOR_HOLD');
    expect(f.acquisitions).toBe(0);
  });
});

describe('#656 S2: the pre-hold snapshot read ahead by the publish request', () => {
  const through = { acquireAfterHoldIntent: true } as const;
  // Marked so the test can tell the read-ahead snapshot from the advance's own read.
  const ahead = (f: ReturnType<typeof fixture>, change: Record<string, unknown> = {}) =>
    ({ ...structuredClone(f.current), providerUpdatedAt: '2026-10-01T10:59:00.000Z', ...change }) as never;
  it('stands in for the snapshot read when it is this product and scope, within the freshness bound', async () => {
    const f = fixture();
    f.phase = 'prepared';
    const snapshot = ahead(f, { observedAt: new Date(now.getTime() - 1000).toISOString() });
    expect((await f.advance({ ...through, snapshotAhead: () => snapshot })).kind).toBe('HELD');
    expect(f.providerCalls).toEqual(['acquire']);
    expect(f.commits).toEqual(['HOLD_INTENT', 'ACQUISITION_PENDING', 'HELD']);
    const hold = f.candidate.state.hold;
    expect(hold?.version === 'm5-availability-hold-v3' && hold.before).toEqual(snapshot);
  });
  const other = (f: ReturnType<typeof fixture>) => f.current.scope;
  // A well-formed V3 snapshot (it passes the snapshot's own validation) whose sales channel has a publication not
  // yet in effect: a future intent the hold refuses to own.
  const scheduled = (f: ReturnType<typeof fixture>) => {
    const pending = {
      publicationId: 'gid://shopify/Publication/9',
      isPublished: false,
      publishDate: now.toISOString(),
    };
    const snapshot = ahead(f, {
      effectiveVisibility: { ...f.current.effectiveVisibility, publicationEvidence: [pending] },
      visibleScheduledOrStaged: [pending],
    });
    expect(validAvailabilityV3(snapshot)).toBe(true);
    return snapshot;
  };
  const unusable: [string, (f: ReturnType<typeof fixture>) => () => unknown][] = [
    [
      'older than the freshness bound',
      (f) => () => ahead(f, { observedAt: new Date(now.getTime() - 1001).toISOString() }),
    ],
    ['observed in the future', (f) => () => ahead(f, { observedAt: new Date(now.getTime() + 1).toISOString() })],
    ['of another product', (f) => () => ahead(f, { productId: 'gid://shopify/Product/43' })],
    [
      'of another installation generation',
      (f) => () => ahead(f, { scope: { ...other(f), installationGeneration: '2' } }),
    ],
    ['of another shop', (f) => () => ahead(f, { scope: { ...other(f), shopId: 'synthetic-other-shop' } })],
    [
      'of another Shopify shop',
      (f) => () => ahead(f, { scope: { ...other(f), shopifyShopId: 'gid://shopify/Shop/2' } }),
    ],
    ['of another app', (f) => () => ahead(f, { scope: { ...other(f), appClientId: 'b'.repeat(32) } })],
    ['not a v3 snapshot', (f) => () => ahead(f, { version: undefined })],
    [
      'malformed (its digest does not match its visibility)',
      (f) => () => ahead(f, { effectiveDigest: 'c'.repeat(64) }),
    ],
    [
      'a snapshot with a visible scheduled publication',
      (f) => {
        const snapshot = scheduled(f);
        return () => snapshot;
      },
    ],
    ['absent (unsettled, failed or skipped)', () => () => null],
    [
      'unreadable',
      () => () => {
        throw new Error('synthetic read-ahead failure');
      },
    ],
  ];
  for (const [name, read] of unusable)
    it(`is not used, and the advance reads the snapshot itself, when it is ${name}`, async () => {
      const f = fixture();
      f.phase = 'prepared';
      const snapshotAhead = read(f) as () => never;
      expect((await f.advance({ ...through, snapshotAhead })).kind).toBe('HELD');
      expect(f.providerCalls).toEqual(['snapshot', 'acquire']);
      const hold = f.candidate.state.hold;
      expect(hold?.version === 'm5-availability-hold-v3' && hold.before.providerUpdatedAt).toBe(
        '2026-10-01T11:00:00.000Z',
      );
    });
  it('is not used once the hold intent is committed: a later advance acquires on the persisted before', async () => {
    const f = fixture();
    f.phase = 'prepared';
    expect((await f.advance()).kind).toBe('WAITING_HOLD');
    const snapshot = ahead(f);
    expect((await f.advance({ ...through, snapshotAhead: () => snapshot })).kind).toBe('HELD');
    expect(f.providerCalls).toEqual(['snapshot', 'acquire']);
  });
});
