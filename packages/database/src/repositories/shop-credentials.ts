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

/** A dispatched exchange this long past its lease has certainly ended (its requests have far shorter deadlines);
 * the next admin session may then reserve a new one. */
export const ACQUISITION_UNRESOLVED_GRACE_MS = 300_000;

type OpenAcquisition = { state: string; reserved_until: Date };
/** A reservation ends when its lease lapses, a dispatched exchange a grace later; `reserveAcquisition` closes it
 * (the worker only reads attempts). Same predicate as `LIVE_ACQUISITION_SQL`. */
function acquisitionEndsAt(row: OpenAcquisition): Date {
  return new Date(row.reserved_until.getTime() + (row.state === 'dispatched' ? ACQUISITION_UNRESOLVED_GRACE_MS : 0));
}
const LIVE_ACQUISITION_SQL = sql<boolean>`(a.state IN ('reserved','dispatched')
  AND a.reserved_until+CASE WHEN a.state='dispatched' THEN ${ACQUISITION_UNRESOLVED_GRACE_MS} ELSE 0 END
    *interval '1 millisecond'>clock_timestamp())`;

/** This many refusals of distinct shops within the window mean an app-wide cause (client secret, IP allowlist,
 * an edge answer), so the credential is held instead of cleared. */
export const REFUSAL_FLEET_THRESHOLD = 3;
export const REFUSAL_FLEET_WINDOW_MS = 15 * 60_000;
/** Must exceed the longest ordinary claim lease: a longer lease is what marks a held row (see `isHeld`). */
export const REFUSAL_HOLD_MS = 15 * 60_000;
/** A claim longer than this marks a held row. */
export const MAXIMUM_CLAIM_LEASE_MS = 300_000;
/** Counted from the first hold (`updated_at`); after it a refusal marks the shop, so dead shops can't hold
 * each other forever. */
export const MAXIMUM_REFUSAL_HOLD_MS = 6 * 60 * 60_000;
/** Serializes fleet-guard decisions, so concurrent refusals never all count zero others. */
const REFUSAL_FLEET_LOCK = 790_000_790;
/** A 401 on a version a forced refresh stored less than this long ago forces nothing: Shopify rejects the
 * access tokens it issues, so refreshing again can't help. */
export const FORCED_REFRESH_BOUND_MS = 60 * 60_000;
/** A 401 this close to the bounded hour's end is forced anyway: app and database clocks may disagree on expiry.
 * Age counts too, so a pair issued this short-lived can't force a refresh on every 401. */
const FORCED_REFRESH_BOUND_MINIMUM_REMAINING_MS = 5 * 60_000;

/** A held row has a claim lease longer than any ordinary one, measured from `updated_at` (the first hold), and
 * is exchangeable like `reauth-required`. Same predicate as `HELD_SQL`. */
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

/** Start of a forced-refresh hold chain. Only its replacement leaves `updated_at` before `forced_refresh_at`;
 * every other write ends the chain. Same predicate as `FORCED_CHAIN_SQL`. */
function forcedRefreshHoldStart(row: { updated_at: Date; forced_refresh_at: Date | null }): Date | null {
  return row.forced_refresh_at !== null && row.updated_at < row.forced_refresh_at ? row.updated_at : null;
}
const FORCED_CHAIN_SQL = sql<boolean>`(state='active'
  AND forced_refresh_at IS NOT NULL AND updated_at<forced_refresh_at)`;

/** No live credential: an admin session may exchange a new one. */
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
  // Same lock order as the installation lifecycle: shop, then generation. The shop lock also serializes issuance
  // when no credential row exists yet.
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

/** Other shops refused within the window: marked `reauth-required` with an unexpired refresh token, or held (or
 * in a forced-refresh chain) with the first hold live in it. Call under REFUSAL_FLEET_LOCK. */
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

/** The scope `storefrontAccessTokenCreate` needs to delegate product reads. */
const STOREFRONT_GRANT = 'unauthenticated_read_product_listings';
const STOREFRONT_CREATION_LEASE = '10 minutes';
const STOREFRONT_CREATIONS_PER_DAY = 5;
/** The Storefront token is not versioned with the Admin pair. */
const STOREFRONT_ENVELOPE_VERSION = '0';
export type StorefrontTokenRecord = {
  granted: boolean;
  /** Null when none is stored or its envelope cannot be opened with the current key ring. */
  token: string | null;
  /** Pass it back to `replaceStorefrontToken` as its compare-and-set value. */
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
    // A read, not a refresh claim: quote acceptance already holds the installation fence on another connection.
    // Eligibility comes from one snapshot; the write paths below take exclusive locks.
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
  /** null for an inactive generation, no credential row or a revoked one. */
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
        // Inside its lease a dispatched exchange is in flight (`busy`). Past lease and grace it is closed: it can no
        // longer complete, and Shopify retires other refresh tokens when it issues a new one.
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
        // A held credential may have a refresh in flight: re-key its claim so it can no longer store, release or
        // mark. Lease and `updated_at` stay, so the row stays held until the exchange ends.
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
        // An exchange that has certainly ended no longer blocks the refresh. It stays open for the next reservation to
        // close: this path may run as the worker, which only reads attempts.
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
        // Claiming a lapsed hold keeps `updated_at`, so the row stays held: an admin session can still exchange, and
        // the guard counts this shop's earlier hold if Shopify refuses again.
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
        // The claim id and version fence the store, not the lease: Shopify has retired the old refresh token, so a
        // late pair is the only one left. Every takeover re-keys or clears the claim, or moves the state.
        if (
          row?.state !== 'refresh-in-progress' ||
          row.credential_version !== input.credentialVersion ||
          row.refresh_claim_id !== input.claimId
        )
          return 'stale';
        validatePair(input.pair, now);
        const version = (BigInt(row.credential_version) + 1n).toString();
        // A forced refresh (both timestamps equal) stamps its replacement. After a forced-refresh hold it also keeps
        // `updated_at`, so a later 401 continues the chain (see `forcedRefreshHoldStart`).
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

    /** With `retryAfterMs` the claim is kept that long as backoff, so every acquire is `busy` instead of calling
     * Shopify. A held row keeps its marker (`updated_at`). */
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

    /** Holds instead of clearing when REFUSAL_FLEET_THRESHOLD refusals count: this one, the shop's own earlier
     * hold and `otherRecentRefusals`. The advisory lock serializes the decision with its write. */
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
          // A re-hold keeps `updated_at`: the cap runs from it, and other shops count this hold only once.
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

    /** Marks only an unexpired token, so each version forces at most once; within FORCED_REFRESH_BOUND_MS the fleet
     * guard decides. Lock order: installation and row, then the guard's lock (no deadlock with a refresh). */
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

    /** Stores (null clears) the token if the envelope still equals `expected`. Changes no other column: the refresh
     * claim and hold markers read `updated_at`, and `credential_version` must not move. */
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

    /** Refused within 10 minutes of the last lease or after 5 in its UTC day, so a failing shop can't approach
     * Shopify's 100-token limit. `changed`: a token was stored since `expected` was read. */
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
