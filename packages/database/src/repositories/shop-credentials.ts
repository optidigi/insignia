import { randomUUID } from 'node:crypto';
import { type Kysely, sql, type Transaction } from 'kysely';
import type { Database } from '../client/database.js';
import { type CredentialKeyRing, openCredential, sealCredential } from '../credentials/envelope.js';

export type ExpiringOfflinePair = {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
  scopes: string | null;
};

export type CredentialIdentity = { shopId: string; installationGeneration: string };
export type AcquisitionIdentity = CredentialIdentity & {
  authorizationGeneration: string;
  authorizationEpoch: number;
  externalInstallationId: string;
};
export type AcquisitionAttempt = CredentialIdentity & { attemptId: string };
export type AcquisitionReservation =
  | { kind: 'reserved'; attemptId: string; shopDomain: string }
  | { kind: 'existing' | 'busy' | 'unresolved' | 'inactive' };

export type ClaimIdentity = CredentialIdentity & { claimId: string; credentialVersion: string };

/**
 * A dispatched exchange whose lease lapsed this long ago has certainly ended: the exchange and its installation
 * read are bounded by their own request deadlines, far below this. Until then it stays unresolved; afterwards
 * the next admin session may reserve a new exchange (#790).
 */
export const ACQUISITION_UNRESOLVED_GRACE_MS = 300_000;

type OpenAcquisition = { state: string; reserved_until: Date };
/**
 * When an open acquisition attempt has certainly ended (#790): a reservation when its lease lapses (it can no
 * longer dispatch), a dispatched exchange ACQUISITION_UNRESOLVED_GRACE_MS after that. Until then it blocks the
 * credential; afterwards it blocks nothing. `reserveAcquisition` closes it then; `acquire` and `readUsable`
 * pass over it (the worker role may only read attempts), so a credential refreshes again by itself after a
 * failed or abandoned exchange. `LIVE_ACQUISITION_SQL` is the same predicate over an attempt aliased `a`.
 */
function acquisitionEndsAt(row: OpenAcquisition): Date {
  return new Date(row.reserved_until.getTime() + (row.state === 'dispatched' ? ACQUISITION_UNRESOLVED_GRACE_MS : 0));
}
const LIVE_ACQUISITION_SQL = sql<boolean>`(a.state IN ('reserved','dispatched')
  AND a.reserved_until+CASE WHEN a.state='dispatched' THEN ${ACQUISITION_UNRESOLVED_GRACE_MS} ELSE 0 END
    *interval '1 millisecond'>clock_timestamp())`;

/**
 * Fleet guard for terminal refresh refusals (#790), documented or not. When this many refusals of distinct shops
 * (this one included) fall within the window, the cause is app-wide (a wrong client secret, an
 * egress IP outside the Admin API allowlist, an edge answer), so the credential is held instead of cleared.
 */
export const REFUSAL_FLEET_THRESHOLD = 3;
export const REFUSAL_FLEET_WINDOW_MS = 15 * 60_000;
/**
 * A held credential keeps its refresh claim this long, so it is `busy` and refreshes again after. It must exceed
 * the longest ordinary claim lease: a claim lease longer than that marks a held row (see `isHeld`), which the
 * guard counts and an admin session exchanges without any other durable record.
 */
export const REFUSAL_HOLD_MS = 15 * 60_000;
/** The longest ordinary refresh claim (`acquire`, `releaseClaim` backoff). A longer claim marks a held row. */
export const MAXIMUM_CLAIM_LEASE_MS = 300_000;
/**
 * The longest a shop stays held, from its first held refusal (`updated_at` of a held row): a refusal after
 * this marks it `reauth-required` whatever the fleet count, so dead shops cannot hold each other forever.
 */
export const MAXIMUM_REFUSAL_HOLD_MS = 6 * 60 * 60_000;
/** Serializes fleet-guard decisions across workers, so concurrent refusals never all count zero others. */
const REFUSAL_FLEET_LOCK = 790_000_790;
/**
 * #912: an Admin 401 on a version that a forced refresh stored less than this long ago does not force another
 * refresh. Shopify accepted the refresh token but rejects the access tokens it issues, so refreshing again
 * cannot help; the credential becomes `reauth-required` (fleet-guarded) and the merchant's next admin session
 * exchanges a new one. So a shop gets at most two forced refreshes in about an hour, not one per pass.
 */
export const FORCED_REFRESH_BOUND_MS = 60 * 60_000;
/**
 * #936: a 401 in the last this-much of a bounded version's hour is forced like any other, not bounded: its access
 * token has at most this long left and was stored at least FORCED_REFRESH_BOUND_MS minus this long ago. Near the
 * end of the token's hour the app's clock and the database's may disagree on whether it has expired, so the 401
 * may be an ordinary expiry rather than Shopify rejecting a pair it just issued. Requiring the age too keeps a pair
 * Shopify issues with a lifetime this short (no lifetime is enforced) bounded, so it cannot force a refresh on
 * every 401; each version gets the exception at most once, and the version its refresh stores is bounded anew.
 */
const FORCED_REFRESH_BOUND_MINIMUM_REMAINING_MS = 5 * 60_000;

/**
 * A held credential (#790): the fleet guard kept a refused claim instead of clearing it. Its marker is a claim
 * lease longer than any ordinary one, measured from `updated_at`, whether or not the hold has lapsed. A held
 * row's `updated_at` is when its first hold began: a re-hold, `acquire` claiming a lapsed hold and a backoff
 * all keep it, so the marker survives them (every later lease ends after that start plus a hold).
 * A held credential is exchangeable exactly like a `reauth-required` one (`reserveAcquisition`), and the
 * guard counts it. `HELD_SQL` is the same predicate over the `shop_credentials` columns.
 */
type ClaimMarker = { state: string; refresh_claim_until: Date | null; updated_at: Date };
export function isHeld(row: ClaimMarker): boolean {
  return (
    row.state === 'refresh-in-progress' &&
    row.refresh_claim_until !== null &&
    row.refresh_claim_until.getTime() > row.updated_at.getTime() + MAXIMUM_CLAIM_LEASE_MS
  );
}
const HELD_SQL = sql<boolean>`(state='refresh-in-progress'
  AND refresh_claim_until>updated_at+${MAXIMUM_CLAIM_LEASE_MS}*interval '1 millisecond')`;

/**
 * #912: when the first hold of a forced-refresh hold chain began, for an active version that the forced refresh
 * of a forced-refresh hold stored (`replaceClaim` keeps the hold's `updated_at` and stamps the storage time), or
 * null. A chain starts only where the #912 bound held a 401 (`markAccessRejected`), or continues where a refused
 * refresh re-held such a hold: both leave `updated_at` no later than `forced_refresh_at`. A refused refresh held
 * after an ordinary forced expiry sets `updated_at` after it, so its replacement starts none (#936).
 * On an active row only that write leaves `updated_at` before `forced_refresh_at`: every other write sets both to
 * the same time or moves `updated_at` later, which ends the chain (an ordinary refresh, a released claim, a forced
 * expiry). `FORCED_CHAIN_SQL` is the same predicate over the `shop_credentials` columns, for the fleet count.
 */
function forcedRefreshHoldStart(row: { updated_at: Date; forced_refresh_at: Date | null }): Date | null {
  return row.forced_refresh_at !== null && row.updated_at < row.forced_refresh_at ? row.updated_at : null;
}
const FORCED_CHAIN_SQL = sql<boolean>`(state='active'
  AND forced_refresh_at IS NOT NULL AND updated_at<forced_refresh_at)`;

/** No live credential: an admin session may exchange (and install) a new one. */
function exchangeable(row: ClaimMarker | undefined): boolean {
  return !row || row.state === 'reauth-required' || isHeld(row);
}

export type CredentialAcquire =
  | { kind: 'usable'; accessToken: string; accessExpiresAt: Date; credentialVersion: string }
  | {
      kind: 'claimed';
      shopDomain: string;
      claimId: string;
      credentialVersion: string;
      refreshToken: string;
      refreshExpiresAt: Date;
    }
  | { kind: 'busy'; retryAt: Date }
  /** `expired`: this call found the refresh token expired and moved the credential to `reauth-required`. */
  | { kind: 'reauth_required'; expired?: true }
  | { kind: 'inactive' | 'missing' };

function validatePair(pair: ExpiringOfflinePair, now: Date): void {
  if (
    !pair ||
    typeof pair.accessToken !== 'string' ||
    pair.accessToken.length < 1 ||
    pair.accessToken.length > 8192 ||
    typeof pair.refreshToken !== 'string' ||
    pair.refreshToken.length < 1 ||
    pair.refreshToken.length > 8192 ||
    !(pair.accessExpiresAt instanceof Date) ||
    !(pair.refreshExpiresAt instanceof Date) ||
    !Number.isFinite(pair.accessExpiresAt.getTime()) ||
    !Number.isFinite(pair.refreshExpiresAt.getTime()) ||
    pair.accessExpiresAt <= now ||
    pair.refreshExpiresAt <= now ||
    (pair.scopes !== null && (typeof pair.scopes !== 'string' || pair.scopes.length > 4096))
  ) {
    throw new TypeError('Invalid expiring offline credential pair');
  }
}

async function databaseNow(tx: Transaction<Database>): Promise<Date> {
  const result = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(tx);
  const value = result.rows[0]?.now;
  if (!(value instanceof Date)) throw new Error('Database clock unavailable');
  return value;
}

async function activeInstallation(
  tx: Transaction<Database>,
  input: CredentialIdentity,
): Promise<{ shopDomain: string } | null> {
  // Match installation lifecycle lock order: shop first, then its generation.
  // The shop lock also serializes issuance when no credential row exists yet.
  const shop = await tx
    .selectFrom('shops')
    .select(['shop_domain', 'current_generation'])
    .where('shop_id', '=', input.shopId)
    .forUpdate()
    .executeTakeFirst();
  if (!shop || shop.current_generation !== input.installationGeneration) return null;
  const installation = await tx
    .selectFrom('installation_generations')
    .select('deactivated_at')
    .where('shop_id', '=', input.shopId)
    .where('generation', '=', input.installationGeneration)
    .forUpdate()
    .executeTakeFirst();
  if (!installation || installation.deactivated_at !== null) return null;
  return { shopDomain: shop.shop_domain };
}

async function currentAcquisition(tx: Transaction<Database>, input: CredentialIdentity) {
  return tx
    .selectFrom('shop_credential_acquisitions')
    .selectAll()
    .where('shop_id', '=', input.shopId)
    .where('installation_generation', '=', input.installationGeneration)
    .where('state', 'in', ['reserved', 'dispatched'])
    .executeTakeFirst();
}

async function acquisitionAuthority(tx: Transaction<Database>, input: AcquisitionIdentity): Promise<boolean> {
  const row = await tx
    .selectFrom('installation_generations')
    .selectAll()
    .where('shop_id', '=', input.shopId)
    .where('generation', '=', input.installationGeneration)
    .executeTakeFirst();
  return (
    !!row &&
    row.deactivated_at === null &&
    row.authorization_generation === input.authorizationGeneration &&
    row.authorization_epoch === String(input.authorizationEpoch) &&
    row.external_installation_id === input.externalInstallationId
  );
}

async function writePair(
  tx: Transaction<Database>,
  keys: CredentialKeyRing | undefined,
  input: CredentialIdentity & { pair: ExpiringOfflinePair },
  now: Date,
): Promise<string> {
  validatePair(input.pair, now);
  const existing = await tx
    .selectFrom('shop_credentials')
    .selectAll()
    .where('shop_id', '=', input.shopId)
    .where('installation_generation', '=', input.installationGeneration)
    .forUpdate()
    .executeTakeFirst();
  if (!exchangeable(existing)) throw new Error('Credential already active or refreshing');
  const version = existing ? (BigInt(existing.credential_version) + 1n).toString() : '1';
  const access = sealCredential(
    keys,
    input.shopId,
    input.installationGeneration,
    version,
    'access',
    input.pair.accessToken,
  );
  const refresh = sealCredential(
    keys,
    input.shopId,
    input.installationGeneration,
    version,
    'refresh',
    input.pair.refreshToken,
  );
  const values = {
    state: 'active' as const,
    access_expires_at: input.pair.accessExpiresAt,
    refresh_expires_at: input.pair.refreshExpiresAt,
    scopes: input.pair.scopes,
    wrapping_key_id: access.kid,
    access_envelope: access,
    refresh_envelope: refresh,
    refresh_claim_id: null,
    refresh_claim_until: null,
    forced_refresh_at: null,
    credential_version: version,
    updated_at: now,
  };
  if (existing)
    await tx
      .updateTable('shop_credentials')
      .set(values)
      .where('shop_id', '=', input.shopId)
      .where('installation_generation', '=', input.installationGeneration)
      .execute();
  else
    await tx
      .insertInto('shop_credentials')
      .values({
        ...values,
        shop_id: input.shopId,
        installation_generation: input.installationGeneration,
        schema_version: 1,
        created_at: now,
      })
      .execute();
  return version;
}

/**
 * The fleet guard's count of other shops refused recently (#790): each other shop whose credential moved to
 * `reauth-required` within REFUSAL_FLEET_WINDOW_MS with an unexpired refresh token (a refusal, never an
 * expiry), or is held with its first hold live within the window, or is an active forced-refresh chain between
 * holds (#912) whose first hold was live within the window (#936). Call it under REFUSAL_FLEET_LOCK.
 */
async function otherRecentRefusals(tx: Transaction<Database>, shopId: string, now: Date): Promise<number> {
  const since = sql`${now}::timestamptz-${REFUSAL_FLEET_WINDOW_MS}*interval '1 millisecond'`;
  const others = await sql<{ shops: string }>`
    SELECT count(DISTINCT shop_id)::text AS shops FROM shop_credentials
    WHERE shop_id<>${shopId}
      AND ((state='reauth-required' AND refresh_expires_at>updated_at AND updated_at>${since})
        OR (${HELD_SQL} AND LEAST(refresh_claim_until,
          updated_at+${REFUSAL_HOLD_MS}*interval '1 millisecond')>${since})
        OR (${FORCED_CHAIN_SQL} AND updated_at+${REFUSAL_HOLD_MS}*interval '1 millisecond'>${since}))`.execute(tx);
  return Number(others.rows[0]?.shops ?? 0);
}

/** The grant `storefrontAccessTokenCreate` needs to delegate product reads to a Storefront token (#962). */
const STOREFRONT_GRANT = 'unauthenticated_read_product_listings';
/** One Storefront token creation per installation at most this often, and at most this many a UTC day. */
const STOREFRONT_CREATION_LEASE = '10 minutes';
const STOREFRONT_CREATIONS_PER_DAY = 5;
/** The Storefront token is not versioned with the Admin pair; its envelope binds this fixed version. */
const STOREFRONT_ENVELOPE_VERSION = '0';
export type StorefrontTokenRecord = {
  /** The stored scopes (from the last exchange or refresh) include STOREFRONT_GRANT. */
  granted: boolean;
  /** Null when none is stored or its envelope cannot be opened with the current key ring. */
  token: string | null;
  /** The stored envelope as read: pass it back to `replaceStorefrontToken` as its compare-and-set value. */
  expected: unknown;
};

export function createShopCredentialRepository(database: Kysely<Database>, keys?: CredentialKeyRing) {
  async function readUsable(input: CredentialIdentity & { minimumRemainingMs: number }) {
    if (
      !Number.isInteger(input.minimumRemainingMs) ||
      input.minimumRemainingMs < 0 ||
      input.minimumRemainingMs > 300_000
    )
      throw new TypeError('Invalid credential validity window');
    // A usable pair is a read, not a refresh claim. In particular, quote
    // acceptance already owns the installation fence on another connection.
    // Read all eligibility from one snapshot; state-changing paths below
    // retain the exclusive shop/generation locks and atomic pair replacement.
    const usable = await sql<{
      credential_version: string;
      access_envelope: unknown;
      access_expires_at: Date;
    }>`
      SELECT c.credential_version::text, c.access_envelope, c.access_expires_at
      FROM shop_credentials c
      JOIN shops s ON s.shop_id=c.shop_id AND s.current_generation=c.installation_generation
      JOIN installation_generations i ON i.shop_id=c.shop_id AND i.generation=c.installation_generation
      WHERE c.shop_id=${input.shopId} AND c.installation_generation=${input.installationGeneration}::bigint
        AND i.deactivated_at IS NULL AND c.schema_version=1 AND c.state='active'
        AND c.access_expires_at>clock_timestamp()+${input.minimumRemainingMs}*interval '1 millisecond'
        AND c.refresh_expires_at>clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM shop_credential_acquisitions a
          WHERE a.shop_id=c.shop_id AND a.installation_generation=c.installation_generation
            AND ${LIVE_ACQUISITION_SQL})`.execute(database);
    const pair = usable.rows[0];
    if (pair)
      return {
        kind: 'usable' as const,
        accessToken: openCredential(
          keys,
          input.shopId,
          input.installationGeneration,
          pair.credential_version,
          'access',
          pair.access_envelope,
        ),
        accessExpiresAt: pair.access_expires_at,
        credentialVersion: pair.credential_version,
      };
    return null;
  }
  /**
   * #962: the installation's Storefront token and whether the shop has granted its scope, for the exact active
   * installation generation (null otherwise, or when it has no credential row or a revoked one).
   */
  async function readStorefrontToken(input: CredentialIdentity): Promise<StorefrontTokenRecord | null> {
    const result = await sql<{ scopes: string | null; storefront_envelope: unknown }>`
      SELECT c.scopes, c.storefront_envelope
      FROM shop_credentials c
      JOIN shops s ON s.shop_id=c.shop_id AND s.current_generation=c.installation_generation
      JOIN installation_generations i ON i.shop_id=c.shop_id AND i.generation=c.installation_generation
      WHERE c.shop_id=${input.shopId} AND c.installation_generation=${input.installationGeneration}::bigint
        AND i.deactivated_at IS NULL AND c.state<>'revoked'`.execute(database);
    const row = result.rows[0];
    if (!row) return null;
    const expected = row.storefront_envelope ?? null;
    let token: string | null = null;
    if (expected !== null)
      try {
        token = openCredential(
          keys,
          input.shopId,
          input.installationGeneration,
          STOREFRONT_ENVELOPE_VERSION,
          'storefront',
          expected,
        );
      } catch {
        // A retired key or a damaged envelope: the caller creates a new token and replaces this one.
        token = null;
      }
    const granted = (row.scopes ?? '').split(',').some((scope) => scope.trim() === STOREFRONT_GRANT);
    return { granted, token, expected };
  }
  return {
    readUsable,
    async install(input: CredentialIdentity & { pair: ExpiringOfflinePair }): Promise<string> {
      return database.transaction().execute(async (tx) => {
        if (!(await activeInstallation(tx, input))) throw new Error('Inactive installation cannot receive credentials');
        if (await currentAcquisition(tx, input)) throw new Error('Credential acquisition pending');
        return writePair(tx, keys, input, await databaseNow(tx));
      });
    },

    async reserveAcquisition(input: AcquisitionIdentity & { claimLeaseMs: number }): Promise<AcquisitionReservation> {
      if (!Number.isInteger(input.claimLeaseMs) || input.claimLeaseMs < 10_000 || input.claimLeaseMs > 300_000)
        throw new TypeError('Invalid acquisition claim window');
      return database.transaction().execute(async (tx) => {
        const installation = await activeInstallation(tx, input);
        if (!installation || !(await acquisitionAuthority(tx, input))) return { kind: 'inactive' };
        const now = await databaseNow(tx);
        const pending = await currentAcquisition(tx, input);
        // A dispatched exchange of this same authorization still inside its lease is in flight (concurrent first
        // requests after an install): report busy so callers carry on and retry. A lapsed or superseded dispatch
        // is unresolved until ACQUISITION_UNRESOLVED_GRACE_MS after its lease, when it has certainly ended. It
        // is then closed (as `rejected`, the only closed state a dispatched row has) and a new exchange may be
        // reserved (#790). That never leaves two live credentials: the closed attempt can no longer complete,
        // and Shopify retires every other refresh token of the app on the store when it issues a new one.
        // This exit supersedes the header of migration 20261014000100 ("dispatched attempts never become
        // retryable through elapsed time"), which no longer holds; applied migrations stay unedited.
        if (pending) {
          if (
            pending.state === 'dispatched' &&
            pending.reserved_until > now &&
            pending.authorization_generation === input.authorizationGeneration &&
            Number(pending.authorization_epoch) === input.authorizationEpoch
          )
            return { kind: 'busy' };
          if (acquisitionEndsAt(pending) > now) return { kind: pending.state === 'dispatched' ? 'unresolved' : 'busy' };
          await tx
            .updateTable('shop_credential_acquisitions')
            .set({ state: pending.state === 'dispatched' ? 'rejected' : 'abandoned', completed_at: now })
            .where('attempt_id', '=', pending.attempt_id)
            .where('state', '=', pending.state)
            .executeTakeFirstOrThrow();
        }
        const credential = await tx
          .selectFrom('shop_credentials')
          .selectAll()
          .where('shop_id', '=', input.shopId)
          .where('installation_generation', '=', input.installationGeneration)
          .forUpdate()
          .executeTakeFirst();
        if (!exchangeable(credential)) return { kind: 'existing' };
        // Fail before dispatch if the actual current wrapping key is absent or invalid.
        sealCredential(keys, input.shopId, input.installationGeneration, '1', 'access', 'key-check');
        // A held credential may still have a refresh in flight (`acquire` claimed its lapsed hold). Re-key its
        // claim so that refresh can no longer store, release or mark anything: the exchange decides. The claim
        // lease and `updated_at` stay, so the row is still held (and `acquire` busy) until the exchange ends.
        if (credential?.state === 'refresh-in-progress')
          await tx
            .updateTable('shop_credentials')
            .set({ refresh_claim_id: randomUUID() })
            .where('shop_id', '=', input.shopId)
            .where('installation_generation', '=', input.installationGeneration)
            .executeTakeFirstOrThrow();
        const attemptId = randomUUID();
        await tx
          .insertInto('shop_credential_acquisitions')
          .values({
            attempt_id: attemptId,
            shop_id: input.shopId,
            installation_generation: input.installationGeneration,
            authorization_generation: input.authorizationGeneration,
            authorization_epoch: String(input.authorizationEpoch),
            external_installation_id: input.externalInstallationId,
            state: 'reserved',
            reserved_until: new Date(now.getTime() + input.claimLeaseMs),
            dispatched_at: null,
            completed_at: null,
          })
          .execute();
        return { kind: 'reserved', attemptId, shopDomain: installation.shopDomain };
      });
    },

    async dispatchAcquisition(input: AcquisitionAttempt): Promise<boolean> {
      return database.transaction().execute(async (tx) => {
        if (!(await activeInstallation(tx, input))) return false;
        const row = await currentAcquisition(tx, input);
        const now = await databaseNow(tx);
        if (
          !row ||
          row.attempt_id !== input.attemptId ||
          row.state !== 'reserved' ||
          row.reserved_until <= now ||
          !(await acquisitionAuthority(tx, {
            ...input,
            authorizationGeneration: row.authorization_generation,
            authorizationEpoch: Number(row.authorization_epoch),
            externalInstallationId: row.external_installation_id,
          }))
        )
          return false;
        const credential = await tx
          .selectFrom('shop_credentials')
          .select(['state', 'refresh_claim_until', 'updated_at'])
          .where('shop_id', '=', input.shopId)
          .where('installation_generation', '=', input.installationGeneration)
          .executeTakeFirst();
        if (!exchangeable(credential)) return false;
        sealCredential(keys, input.shopId, input.installationGeneration, '1', 'access', 'key-check');
        await tx
          .updateTable('shop_credential_acquisitions')
          .set({ state: 'dispatched', dispatched_at: now })
          .where('attempt_id', '=', row.attempt_id)
          .execute();
        return true;
      });
    },

    async completeAcquisition(
      input: AcquisitionAttempt & { pair: ExpiringOfflinePair },
    ): Promise<'installed' | 'stale' | 'inactive'> {
      return database.transaction().execute(async (tx) => {
        if (!(await activeInstallation(tx, input))) return 'inactive';
        const row = await currentAcquisition(tx, input);
        if (
          !row ||
          row.attempt_id !== input.attemptId ||
          row.state !== 'dispatched' ||
          !(await acquisitionAuthority(tx, {
            ...input,
            authorizationGeneration: row.authorization_generation,
            authorizationEpoch: Number(row.authorization_epoch),
            externalInstallationId: row.external_installation_id,
          }))
        )
          return 'stale';
        const credential = await tx
          .selectFrom('shop_credentials')
          .select(['state', 'refresh_claim_until', 'updated_at'])
          .where('shop_id', '=', input.shopId)
          .where('installation_generation', '=', input.installationGeneration)
          .executeTakeFirst();
        if (!exchangeable(credential)) return 'stale';
        const now = await databaseNow(tx);
        await writePair(tx, keys, input, now);
        await tx
          .updateTable('shop_credential_acquisitions')
          .set({ state: 'installed', completed_at: now })
          .where('attempt_id', '=', row.attempt_id)
          .execute();
        return 'installed';
      });
    },

    async settleUnresolved(input: AcquisitionAttempt): Promise<void> {
      await database.transaction().execute(async (tx) => {
        const now = await databaseNow(tx);
        await tx
          .updateTable('shop_credential_acquisitions')
          .set({ reserved_until: now })
          .where('attempt_id', '=', input.attemptId)
          .where('shop_id', '=', input.shopId)
          .where('installation_generation', '=', input.installationGeneration)
          .where('state', '=', 'dispatched')
          .where('reserved_until', '>', now)
          .execute();
      });
    },

    async rejectAcquisition(input: AcquisitionAttempt): Promise<boolean> {
      return database.transaction().execute(async (tx) => {
        if (!(await activeInstallation(tx, input))) return false;
        const row = await currentAcquisition(tx, input);
        if (
          !row ||
          row.attempt_id !== input.attemptId ||
          row.state !== 'dispatched' ||
          !(await acquisitionAuthority(tx, {
            ...input,
            authorizationGeneration: row.authorization_generation,
            authorizationEpoch: Number(row.authorization_epoch),
            externalInstallationId: row.external_installation_id,
          }))
        )
          return false;
        await tx
          .updateTable('shop_credential_acquisitions')
          .set({ state: 'rejected', completed_at: await databaseNow(tx) })
          .where('attempt_id', '=', row.attempt_id)
          .execute();
        return true;
      });
    },

    async acquire(
      input: CredentialIdentity & { minimumRemainingMs: number; claimLeaseMs: number },
    ): Promise<CredentialAcquire> {
      if (
        !Number.isInteger(input.minimumRemainingMs) ||
        input.minimumRemainingMs < 0 ||
        input.minimumRemainingMs > 300_000 ||
        !Number.isInteger(input.claimLeaseMs) ||
        input.claimLeaseMs < 10_000 ||
        input.claimLeaseMs > 300_000
      )
        throw new TypeError('Invalid credential validity or claim window');
      const usable = await readUsable(input);
      if (usable) return usable;
      return database.transaction().execute(async (tx) => {
        const installation = await activeInstallation(tx, input);
        if (!installation) return { kind: 'inactive' };
        const now = await databaseNow(tx);
        // An exchange still open blocks the refresh; one that has certainly ended no longer does (#790), so a
        // held or lapsed credential refreshes again by itself after a failed exchange. It stays open for the
        // next reservation to close: this path may run as the worker, which only reads attempts.
        const pending = await currentAcquisition(tx, input);
        if (pending && acquisitionEndsAt(pending) > now)
          return {
            kind: 'busy',
            retryAt: pending.reserved_until > now ? pending.reserved_until : acquisitionEndsAt(pending),
          };
        const row = await tx
          .selectFrom('shop_credentials')
          .selectAll()
          .where('shop_id', '=', input.shopId)
          .where('installation_generation', '=', input.installationGeneration)
          .forUpdate()
          .executeTakeFirst();
        if (!row) return { kind: 'missing' };
        if (row.schema_version !== 1) throw new Error('Unsupported credential schema version');
        if (row.state === 'reauth-required' || row.state === 'revoked') return { kind: 'reauth_required' };
        if (row.refresh_expires_at <= now) {
          await tx
            .updateTable('shop_credentials')
            .set({ state: 'reauth-required', refresh_claim_id: null, refresh_claim_until: null, updated_at: now })
            .where('shop_id', '=', input.shopId)
            .where('installation_generation', '=', input.installationGeneration)
            .executeTakeFirstOrThrow();
          return { kind: 'reauth_required', expired: true };
        }
        if (row.state === 'refresh-in-progress' && row.refresh_claim_until && row.refresh_claim_until > now)
          return { kind: 'busy', retryAt: row.refresh_claim_until };
        if (row.state === 'active' && row.access_expires_at.getTime() - now.getTime() > input.minimumRemainingMs) {
          return {
            kind: 'usable',
            accessToken: openCredential(
              keys,
              input.shopId,
              input.installationGeneration,
              row.credential_version,
              'access',
              row.access_envelope,
            ),
            accessExpiresAt: row.access_expires_at,
            credentialVersion: row.credential_version,
          };
        }
        const claimId = randomUUID();
        const claimUntil = new Date(now.getTime() + input.claimLeaseMs);
        // Claiming a lapsed hold keeps its `updated_at`, so the row stays held while this refresh runs: an admin
        // session can still exchange it, and the guard counts this shop's own earlier hold if Shopify refuses
        // again (a hold outlasts any ordinary lease, so the lapsed hold's `updated_at` keeps the marker true).
        const refreshToken = openCredential(
          keys,
          input.shopId,
          input.installationGeneration,
          row.credential_version,
          'refresh',
          row.refresh_envelope,
        );
        await tx
          .updateTable('shop_credentials')
          .set({
            state: 'refresh-in-progress',
            refresh_claim_id: claimId,
            refresh_claim_until: claimUntil,
            updated_at: isHeld(row) ? row.updated_at : now,
          })
          .where('shop_id', '=', input.shopId)
          .where('installation_generation', '=', input.installationGeneration)
          .executeTakeFirstOrThrow();
        return {
          kind: 'claimed',
          shopDomain: installation.shopDomain,
          claimId,
          credentialVersion: row.credential_version,
          refreshToken,
          refreshExpiresAt: row.refresh_expires_at,
        };
      });
    },

    async replaceClaim(
      input: ClaimIdentity & { pair: ExpiringOfflinePair },
    ): Promise<'replaced' | 'stale' | 'inactive'> {
      return database.transaction().execute(async (tx) => {
        if (!(await activeInstallation(tx, input))) return 'inactive';
        const row = await tx
          .selectFrom('shop_credentials')
          .selectAll()
          .where('shop_id', '=', input.shopId)
          .where('installation_generation', '=', input.installationGeneration)
          .forUpdate()
          .executeTakeFirst();
        const now = await databaseNow(tx);
        // The claim id and version fence the store, not the lease (#936): Shopify has already retired the claimed
        // refresh token, so a pair that arrives after the lease lapsed is still the credential's only future.
        // Every takeover re-keys or clears the claim (`acquire` after the lease lapsed, `reserveAcquisition`, the
        // exchange's install, an uninstall) or moves the state, so a lapsed claim nobody took over is still this
        // refresh's. A backoff or a refusal hold keeps the claim id, but only its own holder sets them, after a
        // failed refresh that stores nothing.
        if (
          row?.state !== 'refresh-in-progress' ||
          row.credential_version !== input.credentialVersion ||
          row.refresh_claim_id !== input.claimId
        )
          return 'stale';
        validatePair(input.pair, now);
        const version = (BigInt(row.credential_version) + 1n).toString();
        // #912: a 401 forced this refresh when it expired this version's access token (`markAccessRejected` sets
        // both to the same time). Only then is the replacement stamped, with when it was stored; an ordinary
        // refresh, of a stamped version too, stores none. The forced refresh of a forced-refresh hold (the #912
        // bound held a 401; its hold lapsed and `acquire` claimed it) keeps `updated_at`, when the first hold
        // began, on the version it stores: a 401 on that version continues the hold (see
        // `forcedRefreshHoldStart`). Such a hold set `updated_at` no later than `forced_refresh_at`, and a
        // refusal re-hold of it keeps both. A refused refresh held after an ordinary forced expiry set
        // `updated_at` after it, so it starts no chain (#936): its replacement is a fresh start.
        const forcedRefresh = row.forced_refresh_at !== null && row.access_expires_at <= row.forced_refresh_at;
        const chainStart =
          forcedRefresh && isHeld(row) && row.forced_refresh_at !== null && row.updated_at <= row.forced_refresh_at;
        const access = sealCredential(
          keys,
          input.shopId,
          input.installationGeneration,
          version,
          'access',
          input.pair.accessToken,
        );
        const refresh = sealCredential(
          keys,
          input.shopId,
          input.installationGeneration,
          version,
          'refresh',
          input.pair.refreshToken,
        );
        await tx
          .updateTable('shop_credentials')
          .set({
            credential_version: version,
            state: 'active',
            access_expires_at: input.pair.accessExpiresAt,
            refresh_expires_at: input.pair.refreshExpiresAt,
            scopes: input.pair.scopes,
            wrapping_key_id: access.kid,
            access_envelope: access,
            refresh_envelope: refresh,
            refresh_claim_id: null,
            refresh_claim_until: null,
            forced_refresh_at: forcedRefresh ? now : null,
            updated_at: chainStart ? row.updated_at : now,
          })
          .where('shop_id', '=', input.shopId)
          .where('installation_generation', '=', input.installationGeneration)
          .executeTakeFirstOrThrow();
        return 'replaced';
      });
    },

    /**
     * Ends this claim's refresh without a new pair. With `retryAfterMs` (at most MAXIMUM_CLAIM_LEASE_MS) the claim
     * is kept as an ordinary lease that long instead, as backoff: every acquire, buyer requests included, is
     * `busy` meanwhile rather than calling Shopify again. A held row keeps its marker (`updated_at`) through it.
     */
    async releaseClaim(input: ClaimIdentity & { retryAfterMs?: number }): Promise<boolean> {
      if (
        input.retryAfterMs !== undefined &&
        (!Number.isInteger(input.retryAfterMs) ||
          input.retryAfterMs < 1000 ||
          input.retryAfterMs > MAXIMUM_CLAIM_LEASE_MS)
      )
        throw new TypeError('Invalid refresh backoff');
      return database.transaction().execute(async (tx) => {
        if (!(await activeInstallation(tx, input))) return false;
        const claimed = tx
          .updateTable('shop_credentials')
          .where('shop_id', '=', input.shopId)
          .where('installation_generation', '=', input.installationGeneration)
          .where('credential_version', '=', input.credentialVersion)
          .where('refresh_claim_id', '=', input.claimId)
          .where('state', '=', 'refresh-in-progress');
        if (input.retryAfterMs !== undefined) {
          const now = await databaseNow(tx);
          const backoff = await claimed
            .set({
              refresh_claim_until: new Date(now.getTime() + input.retryAfterMs),
              updated_at: sql<Date>`CASE WHEN ${HELD_SQL} THEN updated_at ELSE ${now}::timestamptz END`,
            })
            .executeTakeFirst();
          return backoff.numUpdatedRows === 1n;
        }
        const result = await claimed
          .set({
            state: 'active',
            refresh_claim_id: null,
            refresh_claim_until: null,
            updated_at: sql<Date>`clock_timestamp()`,
          })
          .executeTakeFirst();
        return result.numUpdatedRows === 1n;
      });
    },

    async markReauthRequired(input: ClaimIdentity): Promise<boolean> {
      return database.transaction().execute(async (tx) => {
        if (!(await activeInstallation(tx, input))) return false;
        const result = await tx
          .updateTable('shop_credentials')
          .set({
            state: 'reauth-required',
            access_envelope: null,
            refresh_envelope: null,
            refresh_claim_id: null,
            refresh_claim_until: null,
            updated_at: sql<Date>`clock_timestamp()`,
          })
          .where('shop_id', '=', input.shopId)
          .where('installation_generation', '=', input.installationGeneration)
          .where('credential_version', '=', input.credentialVersion)
          .where('refresh_claim_id', '=', input.claimId)
          .where('state', '=', 'refresh-in-progress')
          .executeTakeFirst();
        return result.numUpdatedRows === 1n;
      });
    },

    /**
     * Shopify refused this claim's refresh token (#790), with the documented `401 invalid_request` or an
     * undocumented OAuth error. Clears the credential like `markReauthRequired`, unless the fleet guard finds the
     * refusal app-wide: then the claim is held for REFUSAL_HOLD_MS instead (`held`), keeping both envelopes,
     * and refreshes again after. A held credential is exchangeable, so the merchant's next admin session
     * recovers it either way.
     *
     * The guard holds when at least REFUSAL_FLEET_THRESHOLD refusals of distinct shops count within
     * REFUSAL_FLEET_WINDOW_MS. It counts this refusal, this shop's own earlier hold when this claim refreshes a
     * lapsed one, and each other shop whose credential either moved to `reauth-required` within the window with
     * an unexpired refresh token (a refusal; never an expiry) or is held with its first hold live within the
     * window. A held row's `updated_at` is when its first hold began (a re-hold keeps it), so a hold that is
     * only being retried or re-held counts for other shops once, not as a fresh refusal each cycle. So a shop
     * re-refused after its own hold stays held while at least one other shop was newly refused (marked or held
     * for the first time) recently enough; a shop held for MAXIMUM_REFUSAL_HOLD_MS since its first hold is
     * marked at its next refusal whatever the count. A transaction-scoped advisory lock serializes the decision
     * with its own write, so concurrent refusals see each other's outcome.
     */
    async markRefusedReauthRequired(input: ClaimIdentity): Promise<'marked' | 'held' | 'stale' | 'inactive'> {
      return database.transaction().execute(async (tx): Promise<'marked' | 'held' | 'stale' | 'inactive'> => {
        if (!(await activeInstallation(tx, input))) return 'inactive';
        await sql`SELECT pg_advisory_xact_lock(${REFUSAL_FLEET_LOCK}::bigint)`.execute(tx);
        const now = await databaseNow(tx);
        const row = await tx
          .selectFrom('shop_credentials')
          .select(['state', 'refresh_claim_until', 'updated_at'])
          .where('shop_id', '=', input.shopId)
          .where('installation_generation', '=', input.installationGeneration)
          .where('credential_version', '=', input.credentialVersion)
          .where('refresh_claim_id', '=', input.claimId)
          .where('state', '=', 'refresh-in-progress')
          .forUpdate()
          .executeTakeFirst();
        if (!row) return 'stale';
        const held = isHeld(row);
        const refusals = (await otherRecentRefusals(tx, input.shopId, now)) + 1 + (held ? 1 : 0);
        const capped = held && now.getTime() - row.updated_at.getTime() > MAXIMUM_REFUSAL_HOLD_MS;
        const claimed = tx
          .updateTable('shop_credentials')
          .where('shop_id', '=', input.shopId)
          .where('installation_generation', '=', input.installationGeneration)
          .where('refresh_claim_id', '=', input.claimId);
        if (refusals >= REFUSAL_FLEET_THRESHOLD && !capped) {
          // A re-hold keeps `updated_at` (when the first hold began): the cap runs from it, and other shops'
          // refusals count this hold only once.
          await claimed
            .set({
              refresh_claim_until: new Date(now.getTime() + REFUSAL_HOLD_MS),
              updated_at: held ? row.updated_at : now,
            })
            .executeTakeFirstOrThrow();
          return 'held';
        }
        await claimed
          .set({
            state: 'reauth-required',
            access_envelope: null,
            refresh_envelope: null,
            refresh_claim_id: null,
            refresh_claim_until: null,
            updated_at: now,
          })
          .executeTakeFirstOrThrow();
        return 'marked';
      });
    },

    /**
     * Shopify refused this version's unexpired access token (an Admin 401). Sets its expiry to now, so the next
     * acquire claims a refresh through the usual single-flight claim, and records the forced refresh
     * (`forced_refresh_at`, the same time) so `replaceClaim` stamps the version it stores. Only an active pair of
     * exactly this version whose access token is still unexpired is marked: once marked it is expired, so each
     * version is forced at most once, and a concurrent report for the same version is `stale`.
     *
     * #912: a version that a forced refresh stored less than FORCED_REFRESH_BOUND_MS ago is not forced again,
     * unless the 401 falls in the last FORCED_REFRESH_BOUND_MINIMUM_REMAINING_MS of its hour (#936: clock skew).
     * Shopify accepts the refresh token but rejects each new access token, so the credential is cleared like a
     * refused refresh (`reauth_required`), through the same fleet guard: when the refusal looks app-wide it is
     * `held` instead (access token expired, claimed for REFUSAL_HOLD_MS, exchangeable), and the refresh after
     * the hold is a forced one. It follows `markRefusedReauthRequired`'s hold rules: that refresh stores a
     * version that keeps when the first hold began (`forcedRefreshHoldStart`), so a 401 on it counts the shop's
     * own earlier hold, a re-hold keeps that start (other shops count the chain once, through its first hold),
     * and once MAXIMUM_REFUSAL_HOLD_MS passed since it the credential is marked whatever the count. A trip that
     * marks counts for other shops from when it was decided. Lock order: this shop's installation and row, then
     * the guard's lock. A refused refresh takes the guard's lock before its row, but only after its own shop's
     * installation lock, so it never waits on a row this path holds and the two cannot deadlock.
     */
    async markAccessRejected(input: CredentialIdentity & { credentialVersion: string }) {
      return database
        .transaction()
        .execute(async (tx): Promise<'marked' | 'reauth_required' | 'held' | 'stale' | 'inactive'> => {
          if (!(await activeInstallation(tx, input))) return 'inactive';
          const now = await databaseNow(tx);
          const row = await tx
            .selectFrom('shop_credentials')
            .select(['forced_refresh_at', 'updated_at', 'access_expires_at'])
            .where('shop_id', '=', input.shopId)
            .where('installation_generation', '=', input.installationGeneration)
            .where('credential_version', '=', input.credentialVersion)
            .where('state', '=', 'active')
            .where('access_expires_at', '>', now)
            .forUpdate()
            .executeTakeFirst();
          if (!row) return 'stale';
          const credential = tx
            .updateTable('shop_credentials')
            .where('shop_id', '=', input.shopId)
            .where('installation_generation', '=', input.installationGeneration);
          // An unexpired version's stamp is when a forced refresh stored it (a forced-expired one has none left).
          if (
            row.forced_refresh_at === null ||
            now.getTime() - row.forced_refresh_at.getTime() >= FORCED_REFRESH_BOUND_MS ||
            (now.getTime() - row.forced_refresh_at.getTime() >=
              FORCED_REFRESH_BOUND_MS - FORCED_REFRESH_BOUND_MINIMUM_REMAINING_MS &&
              row.access_expires_at.getTime() - now.getTime() <= FORCED_REFRESH_BOUND_MINIMUM_REMAINING_MS)
          ) {
            await credential
              .set({ access_expires_at: now, forced_refresh_at: now, updated_at: now })
              .executeTakeFirstOrThrow();
            return 'marked';
          }
          await sql`SELECT pg_advisory_xact_lock(${REFUSAL_FLEET_LOCK}::bigint)`.execute(tx);
          const decided = await databaseNow(tx);
          const heldSince = forcedRefreshHoldStart(row);
          const refusals = (await otherRecentRefusals(tx, input.shopId, decided)) + 1 + (heldSince ? 1 : 0);
          const capped = heldSince !== null && decided.getTime() - heldSince.getTime() > MAXIMUM_REFUSAL_HOLD_MS;
          if (refusals >= REFUSAL_FLEET_THRESHOLD && !capped) {
            await credential
              .set({
                state: 'refresh-in-progress',
                // Nobody holds this claim; it only keeps the row busy, and marks it held, for the hold.
                refresh_claim_id: randomUUID(),
                refresh_claim_until: new Date(decided.getTime() + REFUSAL_HOLD_MS),
                access_expires_at: decided,
                forced_refresh_at: decided,
                // A re-hold keeps when the first hold began, like `markRefusedReauthRequired`'s.
                updated_at: heldSince ?? decided,
              })
              .executeTakeFirstOrThrow();
            return 'held';
          }
          await credential
            .set({
              state: 'reauth-required',
              access_envelope: null,
              refresh_envelope: null,
              refresh_claim_id: null,
              refresh_claim_until: null,
              updated_at: decided,
            })
            .executeTakeFirstOrThrow();
          return 'reauth_required';
        });
    },

    readStorefrontToken,

    /**
     * #962: stores (or with null clears) the Storefront token if the stored envelope still equals `expected` and
     * the installation is active. It changes no other column: not `updated_at`, which the refresh claim and the
     * #790/#912 markers read, and not `credential_version`.
     */
    async replaceStorefrontToken(
      input: CredentialIdentity & { token: string | null; expected: unknown },
    ): Promise<'stored' | 'changed' | 'inactive'> {
      const envelope =
        input.token === null
          ? null
          : JSON.stringify(
              sealCredential(
                keys,
                input.shopId,
                input.installationGeneration,
                STOREFRONT_ENVELOPE_VERSION,
                'storefront',
                input.token,
              ),
            );
      const expected = input.expected === null || input.expected === undefined ? null : JSON.stringify(input.expected);
      // One statement: a concurrent revocation holds the row lock, and the re-checked row is then `revoked`.
      const updated = await sql<{ shop_id: string }>`
        UPDATE shop_credentials c SET storefront_envelope=${envelope}::jsonb
        FROM shops s, installation_generations i
        WHERE c.shop_id=${input.shopId} AND c.installation_generation=${input.installationGeneration}::bigint
          AND s.shop_id=c.shop_id AND s.current_generation=c.installation_generation
          AND i.shop_id=c.shop_id AND i.generation=c.installation_generation AND i.deactivated_at IS NULL
          AND c.state<>'revoked'
          AND c.storefront_envelope IS NOT DISTINCT FROM ${expected}::jsonb
        RETURNING c.shop_id`.execute(database);
      if (updated.rows.length === 1) return 'stored';
      return (await readStorefrontToken(input)) ? 'changed' : 'inactive';
    },

    /**
     * #962: leases one Storefront token creation (or reuse of a listed token) to the caller, across processes. It
     * is refused within 10 minutes of the last lease and after 5 leases in the UTC day of the last one, so a
     * failing shop cannot approach Shopify's 100-token limit. Like the token write, it changes no other column.
     * `changed`: a token was stored since the caller read `expected`; read it again instead of creating one.
     */
    async claimStorefrontCreation(
      input: CredentialIdentity & { expected: unknown; now: Date },
    ): Promise<'claimed' | 'blocked' | 'changed' | 'inactive'> {
      if (!(input.now instanceof Date) || !Number.isFinite(+input.now)) throw new Error('Invalid clock');
      const expected = input.expected === null || input.expected === undefined ? null : JSON.stringify(input.expected);
      const now = input.now.toISOString();
      const claimed = await sql<{ shop_id: string }>`
        UPDATE shop_credentials c SET
          storefront_attempts=CASE
            WHEN c.storefront_attempted_at >= date_trunc('day', ${now}::timestamptz, 'UTC') THEN c.storefront_attempts+1
            ELSE 1 END,
          storefront_attempted_at=${now}::timestamptz
        FROM shops s, installation_generations i
        WHERE c.shop_id=${input.shopId} AND c.installation_generation=${input.installationGeneration}::bigint
          AND s.shop_id=c.shop_id AND s.current_generation=c.installation_generation
          AND i.shop_id=c.shop_id AND i.generation=c.installation_generation AND i.deactivated_at IS NULL
          AND c.state<>'revoked'
          AND c.storefront_envelope IS NOT DISTINCT FROM ${expected}::jsonb
          AND (c.storefront_attempted_at IS NULL OR (
            c.storefront_attempted_at <= ${now}::timestamptz - ${STOREFRONT_CREATION_LEASE}::interval
            AND (c.storefront_attempted_at < date_trunc('day', ${now}::timestamptz, 'UTC')
              OR c.storefront_attempts < ${STOREFRONT_CREATIONS_PER_DAY})))
        RETURNING c.shop_id`.execute(database);
      if (claimed.rows.length === 1) return 'claimed';
      const current = await readStorefrontToken(input);
      if (!current) return 'inactive';
      return JSON.stringify(current.expected ?? null) === JSON.stringify(input.expected ?? null)
        ? 'blocked'
        : 'changed';
    },

    async metadata(input: CredentialIdentity) {
      return database
        .selectFrom('shop_credentials')
        .select([
          'shop_id',
          'installation_generation',
          'schema_version',
          'credential_version',
          'state',
          'access_expires_at',
          'refresh_expires_at',
          'scopes',
          'wrapping_key_id',
          'refresh_claim_until',
          'forced_refresh_at',
        ])
        .where('shop_id', '=', input.shopId)
        .where('installation_generation', '=', input.installationGeneration)
        .executeTakeFirst();
    },
  };
}
