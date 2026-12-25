import { createHash } from 'node:crypto';
import type { KeyScope } from '../keys/crypto.js';
import { type PublicConfig, requireIssuanceReady } from '../keys/public-config.js';
import {
  assertFreshObservation,
  assertStoreRelease,
  StaleStoreObservationError,
  type StoreRelease,
} from '../keys/store-release.js';
import type { ProductPolicyMode } from './projection.js';

export type ActivationIdentity = Readonly<{ shopId: string; configId: string; operationId: string }>;
export type ActivationCandidate = ActivationIdentity &
  Readonly<{
    revisionId: string;
    revisionHash: string;
    operationSequence: string;
    scope: KeyScope;
    /** The stored Shopify installation ID. */
    externalInstallationId: string | null;
    shopifyShopId: string;
    productId: string;
    mode: ProductPolicyMode;
    phase: string;
    status: string;
    desiredProjection: unknown;
    desiredProjectionDigest: string;
    observedProjectionDigest: string | null;
    publicConfig: PublicConfig;
    selectedKeyId: number;
  }>;
export type ActivationReadinessPort = Readonly<{
  /** Whether the publishing staff member may still write. */
  beforeWrite?: () => boolean;
  /** This publish's last look at the store's app, scopes and Functions; null when there is none. */
  storeRelease(): StoreRelease | null;
  observeProjection(candidate: ActivationCandidate): Promise<{ projection: unknown; observedAt: string }>;
  /** Synchronous merchant-local day from preloaded trusted context; no awaited IO at the decision boundary. */
  currentDay(candidate: ActivationCandidate, now: Date): number;
}>;
/** Internal persistence seam. The database facade exposes only the coordinator, never these sessions. */
export interface ActivationSession {
  readonly candidate: ActivationCandidate;
  commit(): Promise<void>;
}
export interface ActivationStore {
  /** Locks shop, installation, config, operation and key scope through the last observation and commit. */
  locked<T>(identity: ActivationIdentity, action: (session: ActivationSession) => Promise<T>): Promise<T>;
}
/** `PENDING`: the fields are not all written, or something changed since; the next publication step tells which. */
export type ActivationResult = Readonly<{ kind: 'PENDING' | 'ACTIVE' }>;
export class ActivationFenceError extends Error {}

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
/** Synchronous calendar work at an activation decision must finish within this
 * window. A merchant day is equal at both ends of it, and local days only move
 * forward, so the day also holds at every clock read inside it. Decisions in the
 * window before merchant midnight are refused rather than raced. */
const CALENDAR_DECISION_WINDOW_MS = 1000;
/** Makes a publication live in one transaction, once its fields are written and read back again. */
export function createPublicationActivation(input: {
  store: ActivationStore;
  readiness: ActivationReadinessPort;
  now?: () => Date;
  maxObservationAgeMs: number;
}) {
  if (!Number.isFinite(input.maxObservationAgeMs) || input.maxObservationAgeMs < 0)
    throw new Error('Invalid freshness budget');
  const now = input.now ?? (() => new Date());
  function writeAuthorized() {
    if (input.readiness.beforeWrite && !input.readiness.beforeWrite()) throw new Error('Activation authority expired');
  }
  /** Every fact the decision rests on, at one instant. */
  function assertDecision(c: ActivationCandidate, release: StoreRelease, projectionObservedAt: string) {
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
    // No awaited operation after this complete synchronous revalidation before the commit.
    assertStoreRelease(
      release,
      {
        shopId: c.shopId,
        installationGeneration: c.scope.installationGeneration,
        externalInstallationId: c.externalInstallationId,
      },
      decisionAt,
      input.maxObservationAgeMs,
    );
    assertFreshObservation(Date.parse(projectionObservedAt), decisionAt, input.maxObservationAgeMs);
    writeAuthorized();
  }
  return {
    async advance(identity: ActivationIdentity): Promise<ActivationResult> {
      try {
        return await input.store.locked(identity, async (session): Promise<ActivationResult> => {
          const c = session.candidate;
          if (c.status === 'activated') return { kind: 'ACTIVE' };
          if (c.phase !== 'activation-pending' || c.status !== 'observed') return { kind: 'PENDING' };
          const remote = await input.readiness.observeProjection(c).catch(() => null);
          const release = input.readiness.storeRelease();
          if (!remote || !release) return { kind: 'PENDING' };
          const digest = activationDigest(remote.projection);
          if (
            digest !== c.desiredProjectionDigest ||
            digest !== c.observedProjectionDigest ||
            activationDigest(c.desiredProjection) !== digest
          )
            return { kind: 'PENDING' };
          assertDecision(c, release, remote.observedAt);
          await session.commit();
          return { kind: 'ACTIVE' };
        });
      } catch (error) {
        if (error instanceof ActivationFenceError || error instanceof StaleStoreObservationError)
          return { kind: 'PENDING' };
        throw error;
      }
    },
  };
}
