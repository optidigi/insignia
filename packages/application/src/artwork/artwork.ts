import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ARTWORK_UPLOAD_LINK_MS } from '@insignia/contracts';
import { localDay, type QuoteArtworkPort } from '../quote/accept-quote.js';

export const ARTWORK_POLICY = {
  maxBytes: 20 * 1024 * 1024,
  /**
   * Admission counts per owner (one buyer session or one merchant upload capability), with
   * shop-wide safety ceilings far above legitimate traffic. An upload is unfinished while its
   * upload link is valid or its completed bytes await inspection.
   */
  owner: { unfinished: 5, dailyUploads: 30, dailyBytes: 300 * 1024 * 1024 },
  shop: {
    unfinished: 200,
    dailyUploads: 5_000,
    dailyBytes: 5 * 1024 * 1024 * 1024,
    /** Artwork of designs in a cart counts for 90 days (§10.4), also when they are never ordered. */
    retainedBytes: 200 * 1024 * 1024 * 1024,
  },
  uploadMs: ARTWORK_UPLOAD_LINK_MS,
  /** How long a link to a stored file works; the privacy policy names it. */
  readMs: 300_000,
  incompleteMs: 86_400_000,
  retainedMs: 7 * 86_400_000,
  leaseMs: 360_000,
  previewMaxBytes: 2 * 1024 * 1024,
  /**
   * Cleanup retries (spec §11): after a failed attempt, wait 5 s doubling to a 15-minute cap; the 12th
   * consecutive failure flags the row for review. A deletion keeps retrying at the cap after that (§10.4,
   * §11 delete-expired-data: retry until completed); a USABLE row's quarantine cleanup stops, because
   * retention deletion removes that key with the rest of the asset. Without a failure, an attempted row is
   * re-swept at most once a minute (#465).
   */
  cleanup: { retryBaseMs: 5_000, retryCapMs: 900_000, reviewAfterAttempts: 12, resweepMs: 60_000 },
} as const;
/** Bounded last-failure vocabulary stored per cleanup kind; never keys, provider text or personal data. */
export type ArtworkCleanupFailure = 'STORAGE_UNAVAILABLE' | 'STATE_UNAVAILABLE';
/** Deletion (and tombstone re-sweep) of an asset's keys, or a USABLE asset's quarantine key. */
export type ArtworkCleanupKind = 'deletion' | 'quarantine';
/** Delay before the next cleanup attempt after `attempts` consecutive unsuccessful attempts. */
export function artworkCleanupDelayMs(attempts: number): number {
  const { retryBaseMs, retryCapMs, resweepMs } = ARTWORK_POLICY.cleanup;
  if (attempts <= 0) return resweepMs;
  return Math.min(retryBaseMs * 2 ** (Math.min(attempts, 20) - 1), retryCapMs);
}
export const ARTWORK_MIME_TYPES: readonly string[] = ['image/svg+xml', 'image/png', 'image/jpeg'];
export type ArtworkMime = 'image/svg+xml' | 'image/png' | 'image/jpeg';
export type ArtworkState =
  'UPLOADING' | 'QUEUED' | 'INSPECTING' | 'PROMOTING' | 'USABLE' | 'REJECTED' | 'DELETING' | 'DELETED';
export type ArtworkScope = {
  shopId: string;
  installationGeneration: string;
  kind: 'merchant' | 'guest';
  ownerHash?: string;
  /** Server-verified resource authority; never accepted from a declaration body. */
  authorityExpiresAt?: Date;
};
export type ArtworkManifest = {
  version: 'm6-inspection-v1';
  mimeType: ArtworkMime;
  byteLength: number;
  sha256: string;
  width: number;
  height: number;
  previewSha256: string;
  previewByteLength: number;
};
export type ArtworkRecord = {
  assetId: string;
  shopId: string;
  installationGeneration: string;
  ownerHash: string;
  /** Absent historical provenance is unknown, never inferred from ownerHash. */
  ownerKind?: 'merchant' | 'guest' | 'legacy_unknown';
  declaredMime: ArtworkMime;
  declaredBytes: number;
  state: ArtworkState;
  quarantineKey: string;
  originalKey: string;
  previewKey: string;
  collectedAt: Date;
  uploadUntil: Date;
  expiresAt: Date;
  claimId: string | null;
  manifest: ArtworkManifest | null;
  rejection: string | null;
};
type ArtworkAdmissionOptions = { boundLockWait: true };
export interface ArtworkStore {
  create(input: ArtworkRecord, options?: ArtworkAdmissionOptions): Promise<ArtworkRecord>;
  get(scope: ArtworkScope, assetId: string): Promise<ArtworkRecord | null>;
  complete(scope: ArtworkScope, assetId: string, now: Date): Promise<ArtworkRecord>;
  claim(assetId: string, claimId: string, now: Date, until: Date): Promise<ArtworkRecord | null>;
  prepare(assetId: string, claimId: string, manifest: ArtworkManifest, now: Date): Promise<ArtworkRecord>;
  settle(assetId: string, claimId: string, now: Date): Promise<boolean>;
  reject(assetId: string, claimId: string, reason: string, now: Date): Promise<void>;
  release(assetId: string, claimId: string, retryAt?: Date): Promise<void>;
  selectPending(limit: number, now: Date): Promise<string[]>;
  selectExpired(limit: number, now: Date): Promise<ArtworkRecord[]>;
  markDeleting(assetId: string, now: Date): Promise<ArtworkRecord | null>;
  finishDeleting(assetId: string, now: Date): Promise<void>;
  selectQuarantineCleanup(limit: number, now: Date): Promise<ArtworkRecord[]>;
  markQuarantineCleanupAttempt(assetId: string, now: Date): Promise<boolean>;
  markQuarantineCleaned(assetId: string, now: Date): Promise<void>;
  /** Records a failed attempt's code; flags review at the attempt limit. Null when the row is gone. */
  recordCleanupFailure(
    assetId: string,
    kind: ArtworkCleanupKind,
    failure: ArtworkCleanupFailure,
    now: Date,
  ): Promise<{ attempts: number; review: boolean } | null>;
  /** Rows of either cleanup kind currently flagged for review. */
  countCleanupReview(): Promise<number>;
  readUsability(scope: ArtworkScope, assetIds: readonly string[], now: Date): Promise<ArtworkRecord[]>;
}
export interface ArtworkStorage {
  presignUpload(input: {
    key: string;
    contentType: string;
    byteLength: number;
    expiresAt: Date;
  }): Promise<{ url: string; headers: Record<string, string> }>;
  read(input: { key: string; maxBytes: number; signal?: AbortSignal }): Promise<Uint8Array>;
  putImmutable(input: { key: string; bytes: Uint8Array; contentType: string }): Promise<void>;
  remove(input: { key: string }): Promise<void>;
  presignRead(input: { key: string; expiresAt: Date; downloadFilename?: string }): Promise<string>;
}
export type ArtworkInspection = {
  version: 'm6-inspection-v1';
  mimeType: ArtworkMime;
  width: number;
  height: number;
  originalSha256: string;
  preview: Uint8Array;
  previewMimeType: 'image/png';
};
export class ArtworkError extends Error {
  constructor(
    readonly code:
      | 'INVALID_INPUT'
      | 'NOT_FOUND'
      | 'EXPIRED'
      | 'NOT_USABLE'
      | 'UNAVAILABLE'
      | 'CONFLICT'
      | 'BUSY'
      | 'RATE_LIMITED',
    /** Seconds to wait before retrying lock contention or an upload quota refusal. */
    readonly retryAfterSeconds?: number,
  ) {
    super(`Artwork: ${code}`);
  }
}
/** Inspector reasons the buyer can act on: over the pixel limits (#445), or too heavy to decode within them. */
const BUYER_REJECTION_REASONS = ['DIMENSIONS_TOO_LARGE', 'TOO_LARGE_TO_PROCESS'] as const;
/** The stored reason for a terminal inspection failure: a buyer-actionable one when the inspector named it. */
const rejectionReason = (error: unknown) =>
  (error && typeof error === 'object' && 'reason' in error
    ? BUYER_REJECTION_REASONS.find((reason) => reason === error.reason)
    : undefined) ?? 'INSPECTION_REJECTED';
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const datePlus = (now: Date, ms: number) => new Date(now.getTime() + ms);
const missing = (error: unknown) =>
  !!error && typeof error === 'object' && 'code' in error && error.code === 'NOT_FOUND';
function usable(row: ArtworkRecord, now: Date): row is ArtworkRecord & { manifest: ArtworkManifest } {
  return row.state === 'USABLE' && row.manifest !== null && row.expiresAt > now;
}
function view(row: ArtworkRecord) {
  return {
    assetId: row.assetId,
    state: row.state,
    mimeType: row.manifest?.mimeType ?? row.declaredMime,
    width: row.manifest?.width ?? null,
    height: row.manifest?.height ?? null,
    expiresAt: row.expiresAt.toISOString(),
    rejection: row.rejection,
  };
}

/** Trusted scope comes from HTTP authentication/capability verification, never upload body tenant fields. */
export function createArtworkService(input: {
  store: ArtworkStore;
  storage: ArtworkStorage;
  inspect: (bytes: Uint8Array, options?: { signal?: AbortSignal }) => Promise<ArtworkInspection>;
  clock?: () => Date;
  /** One asset's failed cleanup: codes and its consecutive attempt count only (unknown if unrecorded). */
  onCleanupError?: (code: 'ARTWORK_CLEANUP_UNAVAILABLE' | 'ARTWORK_CLEANUP_NEEDS_REVIEW', attempts?: number) => void;
  /** After each sweep: the number of rows flagged for review, for a gauge. */
  onCleanupReview?: (count: number) => void;
}) {
  const clock = input.clock ?? (() => new Date());
  /** Records an accepted attempt's failure, then reports it; neither stops the sweep. Without an
   * accepted attempt (`failure` undefined) there is nothing to back off, only the report. */
  const cleanupFailed = async (assetId: string, kind: ArtworkCleanupKind, failure?: ArtworkCleanupFailure) => {
    let recorded: { attempts: number; review: boolean } | null = null;
    if (failure)
      try {
        recorded = await input.store.recordCleanupFailure(assetId, kind, failure, clock());
      } catch {}
    try {
      input.onCleanupError?.(
        recorded?.review ? 'ARTWORK_CLEANUP_NEEDS_REVIEW' : 'ARTWORK_CLEANUP_UNAVAILABLE',
        recorded?.attempts,
      );
    } catch {}
  };
  function bound(scope: ArtworkScope, normal: Date): Date {
    if (scope.authorityExpiresAt === undefined) return normal;
    if (!Number.isFinite(+scope.authorityExpiresAt) || scope.authorityExpiresAt <= clock())
      throw new ArtworkError('EXPIRED');
    return new Date(Math.min(+normal, +scope.authorityExpiresAt));
  }
  async function readOwned(scope: ArtworkScope, id: string) {
    bound(scope, datePlus(clock(), ARTWORK_POLICY.readMs));
    const row = await input.store.get(scope, id);
    if (!row) throw new ArtworkError('NOT_FOUND');
    if (row.expiresAt <= clock() || row.state === 'DELETED' || row.state === 'DELETING')
      throw new ArtworkError('EXPIRED');
    return row;
  }
  async function signPreview(scope: ArtworkScope, row: ArtworkRecord) {
    if (!usable(row, clock())) throw new ArtworkError('NOT_USABLE');
    const expiresAt = bound(
      scope,
      new Date(Math.min(row.expiresAt.getTime(), clock().getTime() + ARTWORK_POLICY.readMs)),
    );
    return {
      url: await input.storage.presignRead({ key: row.previewKey, expiresAt }),
      expiresAt: expiresAt.toISOString(),
      // A vector file has no pixel size of its own: the browser needs the type to tell.
      mimeType: row.manifest.mimeType,
      width: row.manifest.width,
      height: row.manifest.height,
    };
  }
  return {
    async begin(
      scope: ArtworkScope,
      declaration: { contentType: string; byteLength: number },
      options?: ArtworkAdmissionOptions,
    ) {
      if (
        !ARTWORK_MIME_TYPES.includes(declaration.contentType) ||
        !Number.isSafeInteger(declaration.byteLength) ||
        declaration.byteLength < 1 ||
        declaration.byteLength > ARTWORK_POLICY.maxBytes
      )
        throw new ArtworkError('INVALID_INPUT');
      if (
        !/^[1-9][0-9]*$/.test(scope.installationGeneration) ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(scope.shopId) ||
        (scope.kind === 'guest' && !/^[a-f0-9]{64}$/.test(scope.ownerHash ?? ''))
      )
        throw new ArtworkError('INVALID_INPUT');
      const now = clock(),
        assetId = randomUUID(),
        capability = randomBytes(32).toString('base64url');
      const ownerHash = scope.kind === 'guest' ? scope.ownerHash! : hash(capability);
      const namespace = `${scope.shopId}/${scope.installationGeneration}/${assetId}`;
      const record: ArtworkRecord = {
        assetId,
        shopId: scope.shopId,
        installationGeneration: scope.installationGeneration,
        ownerHash,
        ownerKind: scope.kind,
        declaredMime: declaration.contentType as ArtworkMime,
        declaredBytes: declaration.byteLength,
        state: 'UPLOADING',
        quarantineKey: `quarantine/${namespace}`,
        originalKey: `originals/${namespace}/v1`,
        previewKey: `previews/${namespace}/v1.png`,
        collectedAt: now,
        uploadUntil: bound(scope, datePlus(now, ARTWORK_POLICY.uploadMs)),
        expiresAt: bound(scope, datePlus(now, ARTWORK_POLICY.retainedMs)),
        claimId: null,
        manifest: null,
        rejection: null,
      };
      const admitted = await input.store.create(record, options);
      const upload = await input.storage.presignUpload({
        key: admitted.quarantineKey,
        contentType: admitted.declaredMime,
        byteLength: admitted.declaredBytes,
        expiresAt: admitted.uploadUntil,
      });
      return { ...view(admitted), upload, uploadUntil: admitted.uploadUntil.toISOString() };
    },
    async complete(scope: ArtworkScope, id: string) {
      return view(await input.store.complete(scope, id, clock()));
    },
    async status(scope: ArtworkScope, id: string, options?: { includePreview: true }) {
      const row = await readOwned(scope, id);
      const status = view(row);
      if (scope.kind !== 'guest' || !options?.includePreview || row.state !== 'USABLE') return status;
      try {
        return { ...status, preview: await signPreview(scope, row) };
      } catch {
        // The client can retry signing through the preview route using the same asset ID.
        return status;
      }
    },
    async preview(scope: ArtworkScope, id: string) {
      return signPreview(scope, await readOwned(scope, id));
    },
    async download(scope: ArtworkScope, id: string) {
      if (scope.kind !== 'merchant') throw new ArtworkError('NOT_FOUND');
      const row = await readOwned(scope, id);
      if (!usable(row, clock())) throw new ArtworkError('NOT_USABLE');
      const ext =
        row.manifest!.mimeType === 'image/svg+xml' ? 'svg' : row.manifest!.mimeType === 'image/png' ? 'png' : 'jpg';
      const expiresAt = bound(
        scope,
        new Date(Math.min(row.expiresAt.getTime(), clock().getTime() + ARTWORK_POLICY.readMs)),
      );
      return {
        url: await input.storage.presignRead({
          key: row.originalKey,
          expiresAt,
          downloadFilename: `artwork-${row.assetId}.${ext}`,
        }),
        expiresAt: expiresAt.toISOString(),
        sha256: row.manifest!.sha256,
        byteLength: row.manifest!.byteLength,
      };
    },
    async process(assetId: string, signal?: AbortSignal) {
      signal = signal ? AbortSignal.any([signal, AbortSignal.timeout(240_000)]) : AbortSignal.timeout(240_000);
      const claimId = randomUUID();
      const row = await input.store.claim(assetId, claimId, clock(), datePlus(clock(), ARTWORK_POLICY.leaseMs));
      if (!row) return 'not_claimed' as const;
      try {
        let bytes: Uint8Array;
        if (row.manifest) {
          try {
            bytes = await input.storage.read({ key: row.originalKey, maxBytes: ARTWORK_POLICY.maxBytes, signal });
          } catch (error) {
            if (!missing(error)) throw error;
            bytes = await input.storage.read({ key: row.quarantineKey, maxBytes: ARTWORK_POLICY.maxBytes, signal });
          }
          if (hash(bytes) !== row.manifest.sha256) throw new ArtworkError('CONFLICT');
        } else bytes = await input.storage.read({ key: row.quarantineKey, maxBytes: ARTWORK_POLICY.maxBytes, signal });
        // Make a private snapshot before crossing the inspection and storage boundaries.
        const original = new Uint8Array(bytes);
        if (original.byteLength !== row.declaredBytes) throw new ArtworkError('INVALID_INPUT');
        const inspected = await input.inspect(new Uint8Array(original), { signal });
        const originalHash = hash(original);
        if (
          inspected.originalSha256 !== originalHash ||
          !ARTWORK_MIME_TYPES.includes(inspected.mimeType) ||
          inspected.previewMimeType !== 'image/png' ||
          inspected.preview.byteLength < 1 ||
          inspected.preview.byteLength > ARTWORK_POLICY.previewMaxBytes
        )
          throw new ArtworkError('INVALID_INPUT');
        const manifest: ArtworkManifest = {
          version: inspected.version,
          mimeType: inspected.mimeType,
          byteLength: original.byteLength,
          sha256: originalHash,
          width: inspected.width,
          height: inspected.height,
          previewSha256: hash(inspected.preview),
          previewByteLength: inspected.preview.byteLength,
        };
        const prepared = await input.store.prepare(assetId, claimId, manifest, clock());
        if (signal?.aborted) throw new ArtworkError('UNAVAILABLE');
        // Keep each independent pair concurrent, but drain every started effect
        // before releasing its claim or handling an ambiguous storage failure.
        const [originalWrite, previewWrite] = await Promise.allSettled([
          input.storage.putImmutable({
            key: prepared.originalKey,
            bytes: original,
            contentType: 'application/octet-stream',
          }),
          input.storage.putImmutable({
            key: prepared.previewKey,
            bytes: new Uint8Array(inspected.preview),
            contentType: 'image/png',
          }),
        ]);
        if (originalWrite.status === 'rejected') throw originalWrite.reason;
        if (previewWrite.status === 'rejected') throw previewWrite.reason;
        if (signal.aborted) throw new ArtworkError('UNAVAILABLE');
        // Verify both stored byte identities before exposing usability.
        const [originalRead, previewRead] = await Promise.allSettled([
          input.storage.read({
            key: prepared.originalKey,
            maxBytes: ARTWORK_POLICY.maxBytes,
            signal,
          }),
          input.storage.read({
            key: prepared.previewKey,
            maxBytes: ARTWORK_POLICY.previewMaxBytes,
            signal,
          }),
        ]);
        if (originalRead.status === 'rejected') throw originalRead.reason;
        if (previewRead.status === 'rejected') throw previewRead.reason;
        const readOriginal = originalRead.value,
          readPreview = previewRead.value;
        if (hash(readOriginal) !== manifest.sha256 || hash(readPreview) !== manifest.previewSha256)
          throw new ArtworkError('CONFLICT');
        if (signal.aborted) throw new ArtworkError('UNAVAILABLE');
        if (!(await input.store.settle(assetId, claimId, clock()))) throw new ArtworkError('CONFLICT');
        // Durable reconciliation retries cleanup without undoing verified usability.
        await input.storage.remove({ key: prepared.quarantineKey }).catch(() => {});
        return 'usable' as const;
      } catch (error) {
        const absent = missing(error);
        const now = clock();
        const terminal = absent
          ? now >= row.uploadUntil
          : (error instanceof ArtworkError && error.code !== 'UNAVAILABLE') ||
            (!!error &&
              typeof error === 'object' &&
              'code' in error &&
              ['REJECTED', 'TOO_LARGE', 'INVALID_INPUT', 'CONFLICT'].includes(String(error.code)));
        if (terminal) {
          await input.store.reject(assetId, claimId, absent ? 'UPLOAD_MISSING' : rejectionReason(error), now);
          await input.storage.remove({ key: row.quarantineKey }).catch(() => {});
          return 'rejected' as const;
        }
        // A missing PUT may still arrive during its grant; do not hot-loop it or
        // retain it as queued for seven days. Infrastructure failures keep their
        // retryable classification and durable schedule without changing expiry.
        await input.store.release(
          assetId,
          claimId,
          new Date(absent ? Math.min(+now + 30000, +row.uploadUntil) : +now + 30000),
        );
        if (absent) return 'retry_scheduled' as const;
        throw new ArtworkError('UNAVAILABLE');
      }
    },
    async cleanup(limit = 100) {
      for (const row of await input.store.selectQuarantineCleanup(Math.min(Math.max(limit, 1), 100), clock())) {
        let failure: ArtworkCleanupFailure | undefined;
        try {
          if (!(await input.store.markQuarantineCleanupAttempt(row.assetId, clock()))) continue;
          failure = 'STORAGE_UNAVAILABLE';
          await input.storage.remove({ key: row.quarantineKey });
          failure = 'STATE_UNAVAILABLE';
          await input.store.markQuarantineCleaned(row.assetId, clock());
        } catch {
          // The attempt is durable, the failed obligation backs off, and unrelated
          // retention deletions still progress.
          await cleanupFailed(row.assetId, 'quarantine', failure);
        }
      }
      const rows = await input.store.selectExpired(Math.min(Math.max(limit, 1), 100), clock());
      let completed = 0;
      for (const selected of rows) {
        let failure: ArtworkCleanupFailure | undefined;
        try {
          const row = await input.store.markDeleting(selected.assetId, clock());
          if (!row) continue;
          failure = 'STORAGE_UNAVAILABLE';
          for (const key of [row.quarantineKey, row.originalKey, row.previewKey]) await input.storage.remove({ key });
          failure = 'STATE_UNAVAILABLE';
          await input.store.finishDeleting(row.assetId, clock());
          completed++;
        } catch {
          // Never acknowledge partial deletion; leave DELETING durable and move
          // to the next independent asset instead of blocking the entire sweep.
          await cleanupFailed(selected.assetId, 'deletion', failure);
        }
      }
      if (input.onCleanupReview) {
        // The gauge is advisory: a failed count never fails a sweep whose deletions completed.
        let count: number | undefined;
        try {
          count = await input.store.countCleanupReview();
        } catch {
          try {
            input.onCleanupError?.('ARTWORK_CLEANUP_UNAVAILABLE');
          } catch {}
        }
        if (count !== undefined)
          try {
            input.onCleanupReview(count);
          } catch {}
      }
      return completed;
    },
    /** Caller binds current server-verified resource authority, never browser body fields. */
    quoteArtworkFor: (scope: ArtworkScope) => createArtworkUsabilityPort(input.store, clock, scope),
  };
}

export function createArtworkUsabilityPort(
  store: Pick<ArtworkStore, 'readUsability'>,
  clock: () => Date = () => new Date(),
  verifiedScope?: ArtworkScope,
): QuoteArtworkPort {
  const scope = verifiedScope ? { ...verifiedScope } : undefined;
  return {
    replayBinding(request) {
      if (
        !scope ||
        scope.shopId !== request.shopId ||
        scope.installationGeneration !== request.installationGeneration ||
        !(scope.kind === 'merchant' || (scope.kind === 'guest' && /^[a-f0-9]{64}$/.test(scope.ownerHash ?? '')))
      )
        throw new ArtworkError('UNAVAILABLE');
      return hash(
        JSON.stringify([
          'm6-artwork-authority-v1',
          scope.shopId,
          scope.installationGeneration,
          scope.kind,
          scope.kind === 'guest' ? scope.ownerHash : 'authorized-merchant',
        ]),
      );
    },
    async readUsability(request) {
      const now = clock();
      const authorized =
        scope !== undefined &&
        scope.shopId === request.shopId &&
        scope.installationGeneration === request.installationGeneration &&
        (scope.kind === 'merchant' || (scope.kind === 'guest' && /^[a-f0-9]{64}$/.test(scope.ownerHash ?? '')));
      const rows = authorized
        ? await store.readUsability(
            scope!,
            request.choices.filter((x) => x.kind === 'revision').map((x) => x.id),
            now,
          )
        : [];
      return request.choices.map((choice) => {
        const row = rows.find((x) => x.assetId === choice.id);
        const deferred =
          authorized && choice.kind === 'deferred' && request.permittedDeferredIntentIds?.includes(choice.id) === true;
        const accepted =
          deferred ||
          (authorized &&
            choice.kind === 'revision' &&
            row !== undefined &&
            usable(row, now) &&
            (scope!.kind === 'merchant' || row.ownerHash === scope!.ownerHash));
        return {
          ...choice,
          shopId: request.shopId,
          installationGeneration: request.installationGeneration,
          status: accepted ? 'usable' : 'unavailable',
          lastFullyUsableLocalDay: deferred
            ? localDay(now, request.shopTimezone).ordinal + 2
            : accepted
              ? localDay(row!.expiresAt, request.shopTimezone).ordinal - 1
              : -1,
          observedAt: now.toISOString(),
        };
      });
    },
  };
}
