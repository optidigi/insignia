import {
  ARTWORK_MIME_TYPES,
  ARTWORK_POLICY,
  ArtworkError,
  type ArtworkManifest,
  type ArtworkRecord,
  type ArtworkScope,
  type ArtworkStore,
  artworkCleanupDelayMs,
} from '@insignia/application';
import { type Kysely, sql } from 'kysely';
import type { Pool, PoolClient } from 'pg';
import { createDatabase, type Database } from '../client/database.js';
import { fenceReader } from '../client/fence-reads.js';

type Row = {
  asset_id: string;
  shop_id: string;
  installation_generation: string;
  owner_hash: string | null;
  owner_kind: 'merchant' | 'guest' | 'legacy_unknown';
  declared_mime: ArtworkRecord['declaredMime'];
  declared_bytes: number;
  state: ArtworkRecord['state'];
  quarantine_key: string;
  original_key: string;
  preview_key: string;
  collected_at: Date;
  upload_until: Date;
  expires_at: Date;
  claim_id: string | null;
  claim_until: Date | null;
  manifest: ArtworkManifest | null;
  rejection: string | null;
  updated_at: Date;
  retry_at: Date | null;
  cleanup_attempt_at: Date | null;
  quarantine_cleaned_at: Date | null;
  quarantine_cleanup_attempt_at: Date | null;
  cleanup_attempts: number;
  quarantine_cleanup_attempts: number;
  quarantine_cleanup_review_at: Date | null;
};
const active = `EXISTS (SELECT 1 FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation WHERE s.shop_id=a.shop_id AND s.current_generation=a.installation_generation AND i.deactivated_at IS NULL)`;
/**
 * Late writes are bounded: a presigned PUT accepted before its upload link expired, or an inspection
 * lease that lapsed before deletion. Cleanup keeps reconciling keys until one successful sweep was
 * *issued* after that window, then settles (#465). Elapsed time alone never settles a row: a sweep
 * backlog or a storage outage covering the window leaves it eligible.
 *
 * quarantine_cleaned_at records the start of the last successful sweep: of a USABLE row's quarantine
 * key, or of a tombstone's keys. The DELETING->DELETED transition clears it.
 */
const lateWriteMs = ARTWORK_POLICY.leaseMs + 30000;
const unsettled = (windowStart: string) =>
  `(a.quarantine_cleaned_at IS NULL OR a.quarantine_cleaned_at < ${windowStart} + ${lateWriteMs} * interval '1 millisecond')`;
const settled = (cleanedAt: Date | null, windowStart: number) =>
  cleanedAt !== null && +cleanedAt >= windowStart + lateWriteMs;
// A quarantine key can be rewritten until its upload link expires.
const quarantinePending = unsettled('a.upload_until');
// A tombstone's window starts at its own deletion (the DELETED transition's updated_at, which re-sweeps
// leave untouched) or its upload deadline, whichever is later; not at the original retention expiry.
const tombstonePending = unsettled('greatest(a.updated_at,a.upload_until)');
/**
 * Backoff (#474): an attempted row is due again once its delay has passed since the attempt. The delay
 * follows the consecutive unsuccessful attempts (artworkCleanupDelayMs); a success resets them to 0.
 * Backoff only defers a sweep: settlement still needs a successful sweep past the window above.
 */
const { retryBaseMs, retryCapMs, resweepMs, reviewAfterAttempts } = ARTWORK_POLICY.cleanup;
const cleanupDue = (attemptAt: string, attempts: string) =>
  `(${attemptAt} IS NULL OR ${attemptAt} <= $1::timestamptz - (CASE WHEN ${attempts}=0 THEN ${resweepMs} ELSE least(${retryBaseMs}*power(2,least(${attempts},20)-1),${retryCapMs}) END) * interval '1 millisecond')`;
const due = (attemptAt: Date | null, attempts: number, now: Date) =>
  attemptAt === null || +attemptAt <= +now - artworkCleanupDelayMs(attempts);
const resetDeletion = 'cleanup_attempts=0,cleanup_failure=NULL,cleanup_review_at=NULL';
const resetQuarantine =
  'quarantine_cleanup_attempts=0,quarantine_cleanup_failure=NULL,quarantine_cleanup_review_at=NULL';
// Files of an ended installation that nothing needs any more are marked DELETING by release_ended_installation_files, so an
// uninstall by itself is no reason to delete here: orders keep their artwork (20261222000400).
const expired = `(a.expires_at <= $1 OR (a.state='UPLOADING' AND a.collected_at <= $1::timestamptz - interval '24 hours') OR a.state IN ('REJECTED','DELETING'))`;
const map = (r: Row): ArtworkRecord => ({
  assetId: r.asset_id,
  shopId: r.shop_id,
  installationGeneration: r.installation_generation,
  ownerHash: r.owner_hash ?? '',
  ownerKind: r.owner_kind,
  declaredMime: r.declared_mime,
  declaredBytes: r.declared_bytes,
  state: r.state,
  quarantineKey: r.quarantine_key,
  originalKey: r.original_key,
  previewKey: r.preview_key,
  collectedAt: r.collected_at,
  uploadUntil: r.upload_until,
  expiresAt: r.expires_at,
  claimId: r.claim_id,
  manifest: r.manifest,
  rejection: r.rejection,
});
const fail = (code: ConstructorParameters<typeof ArtworkError>[0], retryAfterSeconds?: number): never => {
  throw new ArtworkError(code, retryAfterSeconds);
};
function validManifest(m: ArtworkManifest, row: Row) {
  return (
    m.version === 'm6-inspection-v1' &&
    ARTWORK_MIME_TYPES.includes(m.mimeType) &&
    m.byteLength === row.declared_bytes &&
    /^[a-f0-9]{64}$/.test(m.sha256) &&
    /^[a-f0-9]{64}$/.test(m.previewSha256) &&
    Number.isSafeInteger(m.previewByteLength) &&
    m.previewByteLength > 0 &&
    m.previewByteLength <= ARTWORK_POLICY.previewMaxBytes &&
    Number.isSafeInteger(m.width) &&
    Number.isSafeInteger(m.height) &&
    m.width > 0 &&
    m.height > 0 &&
    m.width <= 12000 &&
    m.height <= 12000 &&
    m.width * m.height <= 50000000
  );
}
function sameManifest(a: ArtworkManifest, b: ArtworkManifest) {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([key, value]) => b[key as keyof ArtworkManifest] === value)
  );
}

/** The pool remains private; callers receive only the scoped artwork port. `database` is the durable
 * core's Kysely instance on the same pool, so a usability read inside a signing fence uses its connection. */
export function createArtworkRepository(pool: Pool, database: Kysely<Database> = createDatabase(pool)): ArtworkStore {
  async function transaction<T>(run: (client: PoolClient) => Promise<T>) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const result = await run(c);
      await c.query('COMMIT');
      return result;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }
  async function lockTenant(c: PoolClient, shopId: string, generation: string) {
    const r = await c.query(
      `SELECT s.shop_id FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation WHERE s.shop_id=$1 AND s.current_generation=$2 AND i.deactivated_at IS NULL FOR UPDATE OF s,i`,
      [shopId, generation],
    );
    return r.rowCount === 1;
  }
  async function locked<T>(
    id: string,
    run: (c: PoolClient, row: Row, live: boolean) => Promise<T>,
    missing: T,
  ): Promise<T> {
    return transaction(async (c) => {
      const identity = await c.query<Row>('SELECT * FROM artwork_assets WHERE asset_id=$1', [id]);
      if (!identity.rows[0]) return missing;
      const r = identity.rows[0];
      const live = await lockTenant(c, r.shop_id, r.installation_generation);
      const row = (await c.query<Row>('SELECT * FROM artwork_assets WHERE asset_id=$1 FOR UPDATE', [id])).rows[0];
      return row ? run(c, row, live) : missing;
    });
  }
  const owned = (r: Row, s: ArtworkScope) =>
    r.shop_id === s.shopId &&
    r.installation_generation === s.installationGeneration &&
    (s.kind === 'merchant' || s.ownerHash === r.owner_hash);
  const claimed = (r: Row, id: string, now: Date) => r.claim_id === id && r.claim_until !== null && r.claim_until > now;
  async function change(c: PoolClient, id: string, set: string, values: unknown[]) {
    return (
      (
        await c.query<Row>(
          `UPDATE artwork_assets SET ${set},updated_at=clock_timestamp() WHERE asset_id=$1 RETURNING *`,
          [id, ...values],
        )
      ).rows[0] ?? fail('CONFLICT')
    );
  }
  return {
    async create(input, options) {
      if (
        ![input.collectedAt, input.uploadUntil, input.expiresAt].every(
          (date) => date instanceof Date && Number.isFinite(+date),
        ) ||
        input.state !== 'UPLOADING' ||
        input.manifest !== null ||
        input.claimId !== null ||
        input.rejection !== null ||
        !['image/png', 'image/jpeg', 'image/svg+xml'].includes(input.declaredMime) ||
        !Number.isSafeInteger(input.declaredBytes) ||
        input.declaredBytes < 1 ||
        input.declaredBytes > ARTWORK_POLICY.maxBytes ||
        !/^[a-f0-9]{64}$/.test(input.ownerHash) ||
        input.uploadUntil <= input.collectedAt ||
        +input.uploadUntil > +input.collectedAt + ARTWORK_POLICY.uploadMs ||
        input.expiresAt <= input.collectedAt ||
        +input.expiresAt > +input.collectedAt + ARTWORK_POLICY.retainedMs
      )
        fail('INVALID_INPUT');
      return transaction(async (c) => {
        if (options?.boundLockWait) await c.query("SET LOCAL lock_timeout = '2s'");
        if (!(await lockTenant(c, input.shopId, input.installationGeneration))) fail('NOT_FOUND');
        // An abandoned upload stops counting when its upload link expires; completion is refused after it.
        // Every unfinished upload was collected in the last 24 hours (an upload link lasts at most 10 minutes,
        // a table check), so the window below holds all counted rows except retained bytes. Those are summed
        // apart from DELETED tombstones, which are never purged. Both reads stay bounded under the shop lock.
        const unfinished = `((state='UPLOADING' AND upload_until>$2) OR (state IN ('QUEUED','INSPECTING','PROMOTING') AND expires_at>$2))`;
        const today = `collected_at>$2::timestamptz-interval '24 hours'`;
        const totals =
          (
            await c.query<{
              unfinished: string;
              admissions: string;
              daily: string;
              retained: string;
              owner_unfinished: string;
              owner_admissions: string;
              owner_daily: string;
              owner_unfinished_free_at: Date | null;
              owner_daily_free_at: Date | null;
            }>(
              `SELECT count(*) FILTER(WHERE ${unfinished}) AS unfinished,count(*) AS admissions,coalesce(sum(declared_bytes),0) AS daily,
                (SELECT coalesce(sum(r.declared_bytes),0) FROM artwork_assets r WHERE r.shop_id=$1 AND r.state<>'DELETED') AS retained,
                count(*) FILTER(WHERE owner_hash=$3 AND ${unfinished}) AS owner_unfinished,count(*) FILTER(WHERE owner_hash=$3) AS owner_admissions,coalesce(sum(declared_bytes) FILTER(WHERE owner_hash=$3),0) AS owner_daily,
                min(CASE WHEN state='UPLOADING' THEN upload_until ELSE $2::timestamptz+interval '1 minute' END) FILTER(WHERE owner_hash=$3 AND ${unfinished}) AS owner_unfinished_free_at,
                min(collected_at) FILTER(WHERE owner_hash=$3)+interval '24 hours' AS owner_daily_free_at
              FROM artwork_assets WHERE shop_id=$1 AND ${today}`,
              [input.shopId, input.collectedAt, input.ownerHash],
            )
          ).rows[0] ?? fail('CONFLICT');
        const { owner, shop } = ARTWORK_POLICY;
        // The owner's own quota is a buyer-visible rate limit, retryable once an upload frees up
        // (an inspection usually finishes within a minute; an upload link within its window).
        const unfinishedLimit = Number(totals.owner_unfinished) >= owner.unfinished;
        const dailyLimit =
          Number(totals.owner_admissions) >= owner.dailyUploads ||
          Number(totals.owner_daily) + input.declaredBytes > owner.dailyBytes;
        if (unfinishedLimit || dailyLimit) {
          const freeAt = Math.max(
            unfinishedLimit ? +(totals.owner_unfinished_free_at ?? 0) : 0,
            dailyLimit ? +(totals.owner_daily_free_at ?? 0) : 0,
          );
          fail('RATE_LIMITED', Math.max(1, Math.ceil((freeAt - +input.collectedAt) / 1000)));
        }
        // Shop-wide ceilings sit far above legitimate traffic: reaching one is an outage, not a buyer limit.
        if (
          Number(totals.unfinished) >= shop.unfinished ||
          Number(totals.admissions) >= shop.dailyUploads ||
          Number(totals.daily) + input.declaredBytes > shop.dailyBytes ||
          Number(totals.retained) + input.declaredBytes > shop.retainedBytes
        )
          fail('UNAVAILABLE');
        const r = await c.query<Row>(
          `INSERT INTO artwork_assets(asset_id,shop_id,installation_generation,owner_hash,declared_mime,declared_bytes,state,quarantine_key,original_key,preview_key,collected_at,upload_until,expires_at,owner_kind) VALUES($1,$2,$3,$4,$5,$6,'UPLOADING',$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
          [
            input.assetId,
            input.shopId,
            input.installationGeneration,
            input.ownerHash,
            input.declaredMime,
            input.declaredBytes,
            input.quarantineKey,
            input.originalKey,
            input.previewKey,
            input.collectedAt,
            input.uploadUntil,
            input.expiresAt,
            input.ownerKind ?? 'legacy_unknown',
          ],
        );
        return map(r.rows[0] ?? fail('CONFLICT'));
      }).catch((error: unknown) => {
        if (options?.boundLockWait && error && typeof error === 'object' && 'code' in error && error.code === '55P03')
          fail('BUSY', 1);
        throw error;
      });
    },
    async get(scope, id) {
      const r = await pool.query<Row>(
        `SELECT a.* FROM artwork_assets a WHERE asset_id=$1 AND shop_id=$2 AND installation_generation=$3 AND ($4='merchant' OR owner_hash=$5) AND ${active}`,
        [id, scope.shopId, scope.installationGeneration, scope.kind, scope.ownerHash ?? null],
      );
      return r.rows[0] ? map(r.rows[0]) : null;
    },
    async complete(scope, id, now) {
      const result = await locked(
        id,
        async (c, r, live) => {
          if (!live || !owned(r, scope)) fail('NOT_FOUND');
          if (r.expires_at <= now || ['REJECTED', 'DELETING', 'DELETED'].includes(r.state)) fail('EXPIRED');
          if (r.state !== 'UPLOADING') return map(r);
          if (r.upload_until <= now) fail('EXPIRED');
          return map(await change(c, id, "state='QUEUED'", []));
        },
        null,
      );
      return result ?? fail('NOT_FOUND');
    },
    async claim(id, claimId, now, until) {
      if (until <= now || +until > +now + ARTWORK_POLICY.leaseMs) fail('INVALID_INPUT');
      return locked(
        id,
        async (c, r, live) => {
          if (
            !live ||
            r.expires_at <= now ||
            !['QUEUED', 'INSPECTING', 'PROMOTING'].includes(r.state) ||
            (r.retry_at && r.retry_at > now) ||
            (r.claim_until && r.claim_until > now)
          )
            return null;
          return map(
            await change(
              c,
              id,
              "state=CASE WHEN manifest IS NULL THEN 'INSPECTING' ELSE 'PROMOTING' END,claim_id=$2,claim_until=$3",
              [claimId, until],
            ),
          );
        },
        null,
      );
    },
    async prepare(id, claimId, manifest, now) {
      const result = await locked(
        id,
        async (c, r, live) => {
          if (
            !live ||
            !claimed(r, claimId, now) ||
            r.expires_at <= now ||
            !['INSPECTING', 'PROMOTING'].includes(r.state)
          )
            fail('CONFLICT');
          if (!validManifest(manifest, r)) fail('INVALID_INPUT');
          if (r.manifest && !sameManifest(r.manifest, manifest)) fail('CONFLICT');
          return map(await change(c, id, "state='PROMOTING',manifest=$2", [JSON.stringify(manifest)]));
        },
        null,
      );
      return result ?? fail('NOT_FOUND');
    },
    async settle(id, claimId, now) {
      return locked(
        id,
        async (c, r, live) => {
          if (!live || !claimed(r, claimId, now) || r.state !== 'PROMOTING' || !r.manifest || r.expires_at <= now)
            return false;
          await change(c, id, "state='USABLE',claim_id=NULL,claim_until=NULL", []);
          return true;
        },
        false,
      );
    },
    async reject(id, claimId, reason, now) {
      await locked(
        id,
        async (c, r, live) => {
          if (live && claimed(r, claimId, now) && ['INSPECTING', 'PROMOTING'].includes(r.state))
            await change(c, id, "state='REJECTED',rejection=$2,claim_id=NULL,claim_until=NULL", [
              /^[A-Z_]{1,64}$/.test(reason) ? reason : 'INSPECTION_REJECTED',
            ]);
        },
        undefined,
      );
    },
    async release(id, claimId, retryAt) {
      await locked(
        id,
        async (c, r) => {
          if (r.claim_id === claimId && ['INSPECTING', 'PROMOTING'].includes(r.state))
            await change(
              c,
              id,
              "state=CASE WHEN manifest IS NULL THEN 'QUEUED' ELSE 'PROMOTING' END,claim_id=NULL,claim_until=NULL,retry_at=$2",
              [retryAt ?? null],
            );
        },
        undefined,
      );
    },
    async selectPending(limit, now) {
      const r = await pool.query<{ asset_id: string }>(
        `SELECT a.asset_id FROM artwork_assets a WHERE state IN ('QUEUED','INSPECTING','PROMOTING') AND expires_at>$1 AND (retry_at IS NULL OR retry_at<=$1) AND (claim_until IS NULL OR claim_until<=$1) AND ${active} ORDER BY coalesce(retry_at,collected_at),collected_at,asset_id LIMIT $2`,
        [now, Math.max(1, Math.min(100, Math.trunc(limit)))],
      );
      return r.rows.map((r) => r.asset_id);
    },
    async selectExpired(limit, now) {
      const r = await pool.query<Row>(
        `SELECT a.* FROM artwork_assets a WHERE ((state!='DELETED' AND ${expired}) OR (state='DELETED' AND ${tombstonePending})) AND (claim_until IS NULL OR claim_until<=$1) AND ${cleanupDue('cleanup_attempt_at', 'cleanup_attempts')} ORDER BY cleanup_attempt_at NULLS FIRST,collected_at,asset_id LIMIT $2`,
        [now, Math.max(1, Math.min(100, Math.trunc(limit)))],
      );
      return r.rows.map(map);
    },
    async markDeleting(id, now) {
      return locked(
        id,
        async (c, r) => {
          if (r.claim_until && r.claim_until > now) return null;
          if (!due(r.cleanup_attempt_at, r.cleanup_attempts, now)) return null;
          if (r.state === 'DELETED') {
            if (settled(r.quarantine_cleaned_at, Math.max(+r.updated_at, +r.upload_until))) return null;
            // A re-sweep records only its attempt; updated_at stays the deletion time that bounds the window.
            await c.query(
              'UPDATE artwork_assets SET cleanup_attempt_at=$2,cleanup_attempts=cleanup_attempts+1 WHERE asset_id=$1',
              [id, now],
            );
            return map(r);
          }
          if (
            r.expires_at > now &&
            !['REJECTED', 'DELETING'].includes(r.state) &&
            !(r.state === 'UPLOADING' && +r.collected_at <= +now - ARTWORK_POLICY.incompleteMs)
          )
            return null;
          return map(
            await change(
              c,
              id,
              "state='DELETING',claim_id=NULL,claim_until=NULL,cleanup_attempt_at=$2,cleanup_attempts=cleanup_attempts+1",
              [now],
            ),
          );
        },
        null,
      );
    },
    async finishDeleting(id, now) {
      await locked(
        id,
        async (c, r) => {
          if (r.state === 'DELETING')
            await c.query(
              // Every key is gone, the quarantine key included: both kinds' failures are resolved.
              `UPDATE artwork_assets SET state='DELETED',manifest=NULL,owner_hash=NULL,rejection=NULL,claim_id=NULL,claim_until=NULL,quarantine_cleaned_at=NULL,updated_at=$2,${resetDeletion},${resetQuarantine} WHERE asset_id=$1`,
              [id, now],
            );
          // A re-swept tombstone is already scrubbed: record only when its successful sweep was issued.
          // The inspector's sweep is serialized, so the current attempt is the one that just completed.
          else if (r.state === 'DELETED')
            await c.query(
              `UPDATE artwork_assets SET quarantine_cleaned_at=cleanup_attempt_at,${resetDeletion},${resetQuarantine} WHERE asset_id=$1`,
              [id],
            );
        },
        undefined,
      );
    },
    async selectQuarantineCleanup(limit, now) {
      const rows = await pool.query<Row>(
        `SELECT a.* FROM artwork_assets a WHERE state='USABLE' AND ${quarantinePending} AND quarantine_cleanup_review_at IS NULL AND ${cleanupDue('quarantine_cleanup_attempt_at', 'quarantine_cleanup_attempts')} AND upload_until<=$1 AND expires_at>$1 ORDER BY quarantine_cleanup_attempt_at NULLS FIRST,upload_until,asset_id LIMIT $2`,
        [now, Math.max(1, Math.min(100, Math.trunc(limit)))],
      );
      return rows.rows.map(map);
    },
    async markQuarantineCleanupAttempt(id, now) {
      return locked(
        id,
        async (c, r) => {
          if (
            r.state !== 'USABLE' ||
            r.upload_until > now ||
            r.expires_at <= now ||
            settled(r.quarantine_cleaned_at, +r.upload_until) ||
            r.quarantine_cleanup_review_at !== null ||
            !due(r.quarantine_cleanup_attempt_at, r.quarantine_cleanup_attempts, now)
          )
            return false;
          await c.query(
            'UPDATE artwork_assets SET quarantine_cleanup_attempt_at=$2,quarantine_cleanup_attempts=quarantine_cleanup_attempts+1,updated_at=$2 WHERE asset_id=$1',
            [id, now],
          );
          return true;
        },
        false,
      );
    },
    async markQuarantineCleaned(id, now) {
      await locked(
        id,
        async (c, r) => {
          if (r.state === 'USABLE' && r.upload_until <= now)
            await c.query(
              // Record when the successful delete was issued (its attempt), not when it completed.
              `UPDATE artwork_assets SET quarantine_cleaned_at=coalesce(quarantine_cleanup_attempt_at,$2),quarantine_cleanup_attempt_at=coalesce(quarantine_cleanup_attempt_at,$2),updated_at=$2,${resetQuarantine} WHERE asset_id=$1`,
              [id, now],
            );
        },
        undefined,
      );
    },
    async recordCleanupFailure(id, kind, failure, now) {
      if (!['STORAGE_UNAVAILABLE', 'STATE_UNAVAILABLE'].includes(failure)) fail('INVALID_INPUT');
      // The attempt itself was counted when it was marked; this records why it failed. updated_at is left
      // alone: it bounds a tombstone's late-write window (#472).
      const p = kind === 'quarantine' ? 'quarantine_cleanup' : 'cleanup';
      const r = await pool.query<{ attempts: number; review: boolean }>(
        `UPDATE artwork_assets SET ${p}_failure=$2,
          ${p}_review_at=CASE WHEN ${p}_attempts>=${reviewAfterAttempts} THEN coalesce(${p}_review_at,$3) ELSE ${p}_review_at END
         WHERE asset_id=$1 RETURNING ${p}_attempts AS attempts,${p}_review_at IS NOT NULL AS review`,
        [id, failure, now],
      );
      return r.rows[0] ?? null;
    },
    async countCleanupReview() {
      const r = await pool.query<{ n: number }>(
        'SELECT count(*)::integer AS n FROM artwork_assets WHERE cleanup_review_at IS NOT NULL OR quarantine_cleanup_review_at IS NOT NULL',
      );
      return r.rows[0]?.n ?? 0;
    },
    async readUsability(scope, ids, now) {
      if (ids.length === 0) return [];
      if (ids.length > 256) fail('INVALID_INPUT');
      // One primary-key read per quote set. Signing re-reads it inside its fence (#390): there it runs on
      // the fence's own connection, never a second pool connection that lock waiters may hold (#381).
      const r = await sql<Row>`SELECT a.* FROM artwork_assets a WHERE shop_id=${scope.shopId}
        AND installation_generation=${scope.installationGeneration} AND asset_id=ANY(${ids}::uuid[])
        AND state='USABLE' AND manifest IS NOT NULL AND expires_at>${now}
        AND (${scope.kind}::text='merchant' OR (${scope.kind}::text='guest' AND owner_hash=${scope.ownerHash ?? null}))
        AND ${sql.raw(active)}`.execute(fenceReader(database));
      return r.rows.map(map);
    },
  };
}
