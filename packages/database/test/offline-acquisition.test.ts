import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { createDurableCore, MissingCredentialKeyError } from '../src/index.js';
import {
  ACQUISITION_UNRESOLVED_GRACE_MS,
  FORCED_REFRESH_BOUND_MS,
  isHeld,
  MAXIMUM_CLAIM_LEASE_MS,
  MAXIMUM_REFUSAL_HOLD_MS,
  REFUSAL_FLEET_THRESHOLD,
  REFUSAL_FLEET_WINDOW_MS,
  REFUSAL_HOLD_MS,
} from '../src/repositories/shop-credentials.js';
import { openTestDatabase } from './support/postgres.js';

const keys = { currentKeyId: 'acquisition-test', keys: { 'acquisition-test': Buffer.alloc(32, 51) } };
const connectionString = process.env.DATABASE_URL;
function core() {
  return createDurableCore(new Pool({ connectionString }), { credentialKeys: keys });
}
async function fixture(c: ReturnType<typeof core>) {
  const shopId = randomUUID();
  const externalInstallationId = `gid://shopify/AppInstallation/${Date.now()}`;
  await c.transactions.run((tx) =>
    c.tenants.createShop(tx, {
      shopId,
      shopifyShopId: `${Date.now()}${Math.floor(Math.random() * 100000)}`,
      shopDomain: `m${randomUUID().replaceAll('-', '')}.myshopify.com`,
      externalInstallationId,
    }),
  );
  const scope = await c.tenants.getActiveAuthorizationScope({ shopId, installationGeneration: '1' });
  if (!scope) throw new Error('Missing fixture authority');
  return {
    shopId,
    installationGeneration: '1',
    authorizationGeneration: scope.authorizationGeneration,
    authorizationEpoch: scope.authorizationEpoch,
    externalInstallationId,
    claimLeaseMs: 10_000,
  };
}

describe('durable offline credential acquisition', () => {
  it('allows only one process to reserve a missing credential and preserves dispatched uncertainty across restart', async () => {
    const first = core(),
      peer = core();
    let restarted: ReturnType<typeof core> | undefined;
    let firstClosed = false;
    try {
      const input = await fixture(first);
      const results = await Promise.all([
        first.credentials.reserveAcquisition(input),
        peer.credentials.reserveAcquisition(input),
      ]);
      expect(results.map((r) => r.kind).sort()).toEqual(['busy', 'reserved']);
      const winner = results.find((r) => r.kind === 'reserved');
      if (winner?.kind !== 'reserved') throw new Error('No winner');
      const attempt = { ...input, attemptId: winner.attemptId };
      expect(await first.credentials.dispatchAcquisition(attempt)).toBe(true);
      await first.close();
      firstClosed = true;
      restarted = core();
      // Within its lease the dispatched exchange may still answer: busy, never a second reservation.
      expect(await restarted.credentials.reserveAcquisition(input)).toEqual({ kind: 'busy' });
      expect(await peer.credentials.dispatchAcquisition(attempt)).toBe(false);
      const db = await openTestDatabase();
      try {
        await db
          .updateTable('shop_credential_acquisitions')
          .set({ reserved_until: new Date(Date.now() - 1000) })
          .where('attempt_id', '=', winner.attemptId)
          .execute();
      } finally {
        await db.destroy();
      }
      // Once the lease lapses without completion the outcome is unknown and stays unresolved (for its grace).
      expect(await restarted.credentials.reserveAcquisition(input)).toEqual({ kind: 'unresolved' });
    } finally {
      await Promise.all([firstClosed ? undefined : first.close(), peer.close(), restarted?.close()]);
    }
  });
  it('reports an exchange still running as busy and a settled unknown outcome as unresolved at once', async () => {
    const c = core();
    try {
      const input = await fixture(c);
      const reserved = await c.credentials.reserveAcquisition(input);
      if (reserved.kind !== 'reserved') throw new Error('No reservation');
      const attempt = { ...input, attemptId: reserved.attemptId };
      expect(await c.credentials.dispatchAcquisition(attempt)).toBe(true);
      // Concurrent first requests after an install: the exchange is still in flight.
      expect(await c.credentials.reserveAcquisition(input)).toEqual({ kind: 'busy' });
      await c.credentials.settleUnresolved(attempt);
      expect(await c.credentials.reserveAcquisition(input)).toEqual({ kind: 'unresolved' });
      expect(await c.credentials.dispatchAcquisition(attempt)).toBe(false);
    } finally {
      await c.close();
    }
  });
  it('installs both encrypted values atomically and excludes direct install and refresh while dispatched', async () => {
    const c = core(),
      db = await openTestDatabase();
    try {
      const input = await fixture(c);
      const reservation = await c.credentials.reserveAcquisition(input);
      if (reservation.kind !== 'reserved') throw new Error('No reservation');
      const attempt = { ...input, attemptId: reservation.attemptId };
      expect(await c.credentials.dispatchAcquisition(attempt)).toBe(true);
      const pair = {
        accessToken: 'synthetic-access',
        refreshToken: 'synthetic-refresh',
        accessExpiresAt: new Date(Date.now() + 60_000),
        refreshExpiresAt: new Date(Date.now() + 86_400_000),
        scopes: 'read_products',
      };
      await expect(c.credentials.install({ ...input, pair })).rejects.toThrow('acquisition pending');
      expect(await c.credentials.acquire({ ...input, minimumRemainingMs: 0 })).toMatchObject({ kind: 'busy' });
      await expect(
        c.credentials.completeAcquisition({ ...attempt, pair: { ...pair, refreshToken: '' } }),
      ).rejects.toThrow('Invalid expiring');
      expect(await c.credentials.metadata(input)).toBeUndefined();
      expect(await c.credentials.completeAcquisition({ ...attempt, pair })).toBe('installed');
      expect(await c.credentials.completeAcquisition({ ...attempt, pair })).toBe('stale');
      expect(await c.credentials.acquire({ ...input, minimumRemainingMs: 0 })).toMatchObject({
        kind: 'usable',
        accessToken: 'synthetic-access',
      });
      const stored = await db
        .selectFrom('shop_credentials')
        .selectAll()
        .where('shop_id', '=', input.shopId)
        .executeTakeFirstOrThrow();
      expect(JSON.stringify(stored)).not.toContain('synthetic-access');
      expect(JSON.stringify(stored)).not.toContain('synthetic-refresh');
      expect(await c.credentials.reserveAcquisition(input)).toEqual({ kind: 'existing' });
      await expect(c.credentials.install({ ...input, pair })).rejects.toThrow('already active');
    } finally {
      await Promise.all([c.close(), db.destroy()]);
    }
  });
  it('only reclaims an expired undispatched reservation; a dispatched attempt is not expired into retry', async () => {
    const c = core(),
      db = await openTestDatabase();
    try {
      const input = await fixture(c);
      const first = await c.credentials.reserveAcquisition(input);
      if (first.kind !== 'reserved') throw new Error('No reservation');
      await db
        .updateTable('shop_credential_acquisitions')
        .set({ reserved_until: new Date(0) })
        .where('attempt_id', '=', first.attemptId)
        .execute();
      expect(await c.credentials.dispatchAcquisition({ ...input, attemptId: first.attemptId })).toBe(false);
      const second = await c.credentials.reserveAcquisition(input);
      if (second.kind !== 'reserved') throw new Error('No second reservation');
      expect(second.attemptId).not.toBe(first.attemptId);
      expect(await c.credentials.dispatchAcquisition({ ...input, attemptId: second.attemptId })).toBe(true);
      await db
        .updateTable('shop_credential_acquisitions')
        .set({ reserved_until: new Date(Date.now() - 1000) })
        .where('attempt_id', '=', second.attemptId)
        .execute();
      expect(await c.credentials.reserveAcquisition(input)).toEqual({ kind: 'unresolved' });
      expect(await c.credentials.dispatchAcquisition({ ...input, attemptId: second.attemptId })).toBe(false);
      expect(await c.credentials.rejectAcquisition({ ...input, attemptId: second.attemptId })).toBe(true);
      expect(await c.credentials.reserveAcquisition(input)).toMatchObject({ kind: 'reserved' });
    } finally {
      await Promise.all([c.close(), db.destroy()]);
    }
  });
  it('blocks stale authorization dispatch, completion and rejection without exposing tokens', async () => {
    const c = core(),
      db = await openTestDatabase();
    try {
      const input = await fixture(c);
      expect(await c.credentials.reserveAcquisition({ ...input, authorizationEpoch: 1 })).toEqual({ kind: 'inactive' });
      const reserved = await c.credentials.reserveAcquisition(input);
      if (reserved.kind !== 'reserved') throw new Error('No reservation');
      const attempt = { ...input, attemptId: reserved.attemptId };
      expect(await c.credentials.dispatchAcquisition(attempt)).toBe(true);
      await db
        .updateTable('installation_generations')
        .set({ authorization_epoch: '1' })
        .where('shop_id', '=', input.shopId)
        .execute();
      const pair = {
        accessToken: 'stale-access',
        refreshToken: 'stale-refresh',
        accessExpiresAt: new Date(Date.now() + 60_000),
        refreshExpiresAt: new Date(Date.now() + 86_400_000),
        scopes: null,
      };
      expect(await c.credentials.completeAcquisition({ ...attempt, pair })).toBe('stale');
      expect(await c.credentials.rejectAcquisition(attempt)).toBe(false);
      expect(await c.credentials.metadata(input)).toBeUndefined();
      expect(await c.credentials.reserveAcquisition({ ...input, authorizationEpoch: 1 })).toEqual({
        kind: 'unresolved',
      });
      await c.transactions.run((tx) =>
        c.tenants.startInstallation(tx, input.shopId, 'gid://shopify/AppInstallation/999'),
      );
      expect(await c.credentials.completeAcquisition({ ...attempt, pair })).toBe('inactive');
    } finally {
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('does not acquire a new pair while a refresh is in progress and only bootstraps terminal reauthorization', async () => {
    const c = core(),
      peer = core();
    try {
      const input = await fixture(c);
      const pair = {
        accessToken: 'refresh-access',
        refreshToken: 'refresh-token',
        accessExpiresAt: new Date(Date.now() + 60_000),
        refreshExpiresAt: new Date(Date.now() + 86_400_000),
        scopes: null,
      };
      await c.credentials.install({ ...input, pair });
      const refresh = await c.credentials.acquire({ ...input, minimumRemainingMs: 300_000 });
      if (refresh.kind !== 'claimed') throw new Error('No refresh claim');
      expect(await peer.credentials.reserveAcquisition(input)).toEqual({ kind: 'existing' });
      await expect(peer.credentials.install({ ...input, pair })).rejects.toThrow('already active');
      expect(
        await c.credentials.markReauthRequired({
          ...input,
          claimId: refresh.claimId,
          credentialVersion: refresh.credentialVersion,
        }),
      ).toBe(true);
      const reserve = await peer.credentials.reserveAcquisition(input);
      if (reserve.kind !== 'reserved') throw new Error('No reauthorization reservation');
      const attempt = { ...input, attemptId: reserve.attemptId };
      expect(await peer.credentials.dispatchAcquisition(attempt)).toBe(true);
      expect(
        await c.credentials.replaceClaim({
          ...input,
          claimId: refresh.claimId,
          credentialVersion: refresh.credentialVersion,
          pair,
        }),
      ).toBe('stale');
      expect(await peer.credentials.completeAcquisition({ ...attempt, pair })).toBe('installed');
      expect(await peer.credentials.metadata(input)).toMatchObject({ credential_version: '2', state: 'active' });
    } finally {
      await Promise.all([c.close(), peer.close()]);
    }
  });
  it('rejects missing wrapping keys before a reservation or dispatch can reach the provider', async () => {
    const c = core(),
      missing = createDurableCore(new Pool({ connectionString }));
    try {
      const input = await fixture(c);
      await expect(missing.credentials.reserveAcquisition(input)).rejects.toBeInstanceOf(MissingCredentialKeyError);
      const reserved = await c.credentials.reserveAcquisition(input);
      if (reserved.kind !== 'reserved') throw new Error('No reservation');
      await expect(
        missing.credentials.dispatchAcquisition({ ...input, attemptId: reserved.attemptId }),
      ).rejects.toBeInstanceOf(MissingCredentialKeyError);
      expect(await c.credentials.dispatchAcquisition({ ...input, attemptId: reserved.attemptId })).toBe(true);
    } finally {
      await Promise.all([c.close(), missing.close()]);
    }
  });
  it('rechecks the captured external installation and authorization epoch before dispatch', async () => {
    const c = core(),
      db = await openTestDatabase();
    try {
      const input = await fixture(c);
      expect(
        await c.credentials.reserveAcquisition({
          ...input,
          externalInstallationId: 'gid://shopify/AppInstallation/wrong',
        }),
      ).toEqual({ kind: 'inactive' });
      const reserved = await c.credentials.reserveAcquisition(input);
      if (reserved.kind !== 'reserved') throw new Error('No reservation');
      await db
        .updateTable('installation_generations')
        .set({ authorization_epoch: '1' })
        .where('shop_id', '=', input.shopId)
        .execute();
      expect(await c.credentials.dispatchAcquisition({ ...input, attemptId: reserved.attemptId })).toBe(false);
      const row = await db
        .selectFrom('shop_credential_acquisitions')
        .select(['state', 'dispatched_at'])
        .where('attempt_id', '=', reserved.attemptId)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ state: 'reserved', dispatched_at: null });
    } finally {
      await Promise.all([c.close(), db.destroy()]);
    }
  });
  it('keeps expired active pairs on the refresh lane and refuses revoked pairs', async () => {
    const c = core(),
      db = await openTestDatabase();
    try {
      const input = await fixture(c);
      const pair = {
        accessToken: 'expired-test-access',
        refreshToken: 'expired-test-refresh',
        accessExpiresAt: new Date(Date.now() + 60_000),
        refreshExpiresAt: new Date(Date.now() + 86_400_000),
        scopes: null,
      };
      await c.credentials.install({ ...input, pair });
      await db
        .updateTable('shop_credentials')
        .set({ access_expires_at: new Date(0) })
        .where('shop_id', '=', input.shopId)
        .execute();
      expect(await c.credentials.reserveAcquisition(input)).toEqual({ kind: 'existing' });
      const refresh = await c.credentials.acquire({ ...input, minimumRemainingMs: 0 });
      if (refresh.kind !== 'claimed') throw new Error('No refresh claim');
      expect(
        await c.credentials.releaseClaim({
          ...input,
          claimId: refresh.claimId,
          credentialVersion: refresh.credentialVersion,
        }),
      ).toBe(true);
      await db
        .updateTable('shop_credentials')
        .set({ refresh_expires_at: new Date(0) })
        .where('shop_id', '=', input.shopId)
        .execute();
      expect(await c.credentials.reserveAcquisition(input)).toEqual({ kind: 'existing' });
      // The call that found the refresh token expired says so; later calls only report the state.
      expect(await c.credentials.acquire({ ...input, minimumRemainingMs: 0 })).toEqual({
        kind: 'reauth_required',
        expired: true,
      });
      expect(await c.credentials.acquire({ ...input, minimumRemainingMs: 0 })).toEqual({ kind: 'reauth_required' });
      await db
        .updateTable('shop_credentials')
        .set({ state: 'revoked', access_envelope: null, refresh_envelope: null })
        .where('shop_id', '=', input.shopId)
        .execute();
      expect(await c.credentials.reserveAcquisition(input)).toEqual({ kind: 'existing' });
    } finally {
      await Promise.all([c.close(), db.destroy()]);
    }
  });
  it('lets the existing worker refresh path inspect a pending issuance with SELECT-only acquisition access', async () => {
    const c = core(),
      owner = new Pool({ connectionString });
    const suffix = randomUUID().replaceAll('-', '');
    const runtime = `acq_web_${suffix}`,
      worker = `acq_worker_${suffix}`;
    let workerCore: ReturnType<typeof core> | undefined;
    let created = false;
    try {
      const input = await fixture(c);
      await owner.query(`CREATE ROLE ${runtime} NOLOGIN; CREATE ROLE ${worker} NOLOGIN`);
      created = true;
      const migration = await readFile(
        new URL('../migrations/20261014000100_offline_credential_acquisition.sql', import.meta.url),
        'utf8',
      );
      const grants = migration.split('-- Existing scoped roles only:')[1]?.split('-- migrate:down')[0];
      if (!grants) throw new Error('Missing scoped grant block');
      await owner.query(
        grants
          .slice(grants.indexOf('REVOKE ALL'))
          .replaceAll('insignia_runtime', runtime)
          .replaceAll('insignia_queue_consume', worker),
      );
      const permissions = await owner.query(
        `SELECT has_table_privilege($1,'shop_credential_acquisitions','SELECT') AS read,
        has_table_privilege($1,'shop_credential_acquisitions','UPDATE') AS update,
        has_table_privilege($1,'shop_credential_acquisitions','INSERT') AS insert`,
        [worker],
      );
      expect(permissions.rows[0]).toEqual({ read: true, update: false, insert: false });
      // Existing queue-role application grants, confined to this synthetic role/database.
      await owner.query(`GRANT USAGE ON SCHEMA public TO ${worker};
        GRANT SELECT ON shops,installation_generations,shop_credentials TO ${worker};
        GRANT UPDATE(updated_at) ON shops TO ${worker};
        GRANT UPDATE(deactivated_at) ON installation_generations TO ${worker};
        GRANT UPDATE ON shop_credentials TO ${worker}`);
      const reserved = await c.credentials.reserveAcquisition(input);
      if (reserved.kind !== 'reserved') throw new Error('No reservation');
      workerCore = createDurableCore(new Pool({ connectionString, options: `-c role=${worker}` }), {
        credentialKeys: keys,
      });
      expect(await workerCore.credentials.acquire({ ...input, minimumRemainingMs: 0 })).toMatchObject({ kind: 'busy' });
      expect(await c.credentials.dispatchAcquisition({ ...input, attemptId: reserved.attemptId })).toBe(true);
      expect(await workerCore.credentials.acquire({ ...input, minimumRemainingMs: 0 })).toMatchObject({ kind: 'busy' });
    } finally {
      await workerCore?.close();
      if (created) await owner.query(`DROP OWNED BY ${runtime},${worker}; DROP ROLE ${runtime},${worker}`);
      await Promise.all([c.close(), owner.end()]);
    }
  });

  it('#790: closes a dispatched exchange only after its lease and grace, then reserves a new one', async () => {
    const c = core(),
      peer = core(),
      db = await openTestDatabase();
    try {
      const input = await fixture(c);
      const lapse = (attemptId: string, ms: number) =>
        db
          .updateTable('shop_credential_acquisitions')
          .set({ reserved_until: new Date(Date.now() - ms) })
          .where('attempt_id', '=', attemptId)
          .execute();
      const pair = (label: string) => ({
        accessToken: `synthetic-access-${label}`,
        refreshToken: `synthetic-refresh-${label}`,
        accessExpiresAt: new Date(Date.now() + 60_000),
        refreshExpiresAt: new Date(Date.now() + 86_400_000),
        scopes: null,
      });
      const first = await c.credentials.reserveAcquisition(input);
      if (first.kind !== 'reserved') throw new Error('No reservation');
      const lost = { ...input, attemptId: first.attemptId };
      expect(await c.credentials.dispatchAcquisition(lost)).toBe(true);
      await c.credentials.settleUnresolved(lost);
      // Inside the grace the outcome is still unknown: no second exchange.
      await lapse(first.attemptId, ACQUISITION_UNRESOLVED_GRACE_MS - 5_000);
      expect(await peer.credentials.reserveAcquisition(input)).toEqual({ kind: 'unresolved' });
      // After it the lost exchange has certainly ended: concurrent sessions reserve exactly one new one.
      await lapse(first.attemptId, ACQUISITION_UNRESOLVED_GRACE_MS + 1_000);
      const raced = await Promise.all([
        c.credentials.reserveAcquisition(input),
        peer.credentials.reserveAcquisition(input),
      ]);
      expect(raced.map((r) => r.kind).sort()).toEqual(['busy', 'reserved']);
      const second = raced.find((r) => r.kind === 'reserved');
      if (second?.kind !== 'reserved') throw new Error('No second reservation');
      expect(second.attemptId).not.toBe(first.attemptId);
      const closed = await db
        .selectFrom('shop_credential_acquisitions')
        .select(['state', 'completed_at'])
        .where('attempt_id', '=', first.attemptId)
        .executeTakeFirstOrThrow();
      expect(closed.state).toBe('rejected');
      expect(closed.completed_at).not.toBeNull();
      // The closed attempt can never install, even if its answer arrives now.
      const next = { ...input, attemptId: second.attemptId };
      expect(await c.credentials.dispatchAcquisition(next)).toBe(true);
      expect(await c.credentials.completeAcquisition({ ...lost, pair: pair('lost') })).toBe('stale');
      expect(await c.credentials.rejectAcquisition(lost)).toBe(false);
      expect(await c.credentials.completeAcquisition({ ...next, pair: pair('new') })).toBe('installed');
      expect(await c.credentials.completeAcquisition({ ...lost, pair: pair('lost') })).toBe('stale');
      expect(await c.credentials.acquire({ ...input, minimumRemainingMs: 0, claimLeaseMs: 10_000 })).toMatchObject({
        kind: 'usable',
        accessToken: 'synthetic-access-new',
        credentialVersion: '1',
      });
    } finally {
      await Promise.all([c.close(), peer.close(), db.destroy()]);
    }
  });
  it('#790: a lapsed exchange over a reauth-required credential reinstalls it at a higher version', async () => {
    const c = core(),
      db = await openTestDatabase();
    try {
      const input = await fixture(c);
      const pair = (label: string) => ({
        accessToken: `synthetic-access-${label}`,
        refreshToken: `synthetic-refresh-${label}`,
        accessExpiresAt: new Date(Date.now() + 60_000),
        refreshExpiresAt: new Date(Date.now() + 86_400_000),
        scopes: null,
      });
      await c.credentials.install({ ...input, pair: pair('v1') });
      const claim = await c.credentials.acquire({ ...input, minimumRemainingMs: 300_000, claimLeaseMs: 10_000 });
      if (claim.kind !== 'claimed') throw new Error('No refresh claim');
      expect(await c.credentials.markReauthRequired({ ...input, ...claim })).toBe(true);
      const lostReservation = await c.credentials.reserveAcquisition(input);
      if (lostReservation.kind !== 'reserved') throw new Error('No reservation');
      expect(await c.credentials.dispatchAcquisition({ ...input, attemptId: lostReservation.attemptId })).toBe(true);
      await db
        .updateTable('shop_credential_acquisitions')
        .set({ reserved_until: new Date(Date.now() - ACQUISITION_UNRESOLVED_GRACE_MS - 1_000) })
        .where('attempt_id', '=', lostReservation.attemptId)
        .execute();
      const retry = await c.credentials.reserveAcquisition(input);
      if (retry.kind !== 'reserved') throw new Error(`Expected a new reservation, got ${retry.kind}`);
      expect(await c.credentials.dispatchAcquisition({ ...input, attemptId: retry.attemptId })).toBe(true);
      expect(await c.credentials.completeAcquisition({ ...input, attemptId: retry.attemptId, pair: pair('v2') })).toBe(
        'installed',
      );
      expect(await c.credentials.metadata(input)).toMatchObject({ state: 'active', credential_version: '2' });
    } finally {
      await Promise.all([c.close(), db.destroy()]);
    }
  });
  it('#790: an Admin 401 expires exactly one unexpired active version, once', async () => {
    const c = core(),
      peer = core(),
      db = await openTestDatabase();
    try {
      const input = await fixture(c);
      const lease = { minimumRemainingMs: 30_000, claimLeaseMs: 10_000 };
      const pair = {
        accessToken: 'synthetic-access-v1',
        refreshToken: 'synthetic-refresh-v1',
        accessExpiresAt: new Date(Date.now() + 3_600_000),
        refreshExpiresAt: new Date(Date.now() + 86_400_000),
        scopes: null,
      };
      expect(await c.credentials.markAccessRejected({ ...input, credentialVersion: '1' })).toBe('stale');
      await c.credentials.install({ ...input, pair });
      expect(await c.credentials.acquire({ ...input, ...lease })).toMatchObject({
        kind: 'usable',
        credentialVersion: '1',
      });
      // Another version (an older report) changes nothing.
      expect(await c.credentials.markAccessRejected({ ...input, credentialVersion: '2' })).toBe('stale');
      // Two workers report the same 401: exactly one marks it.
      const reports = await Promise.all([
        c.credentials.markAccessRejected({ ...input, credentialVersion: '1' }),
        peer.credentials.markAccessRejected({ ...input, credentialVersion: '1' }),
      ]);
      expect(reports.sort()).toEqual(['marked', 'stale']);
      expect(await c.credentials.markAccessRejected({ ...input, credentialVersion: '1' })).toBe('stale');
      const stored = await db
        .selectFrom('shop_credentials')
        .select(['state', 'credential_version', 'access_expires_at', 'refresh_envelope'])
        .where('shop_id', '=', input.shopId)
        .executeTakeFirstOrThrow();
      expect(stored.state).toBe('active');
      expect(stored.credential_version).toBe('1');
      expect(stored.access_expires_at.getTime()).toBeLessThanOrEqual(Date.now());
      expect(stored.refresh_envelope).not.toBeNull();
      // The stale token is never handed out again; the next acquire claims the refresh.
      expect(await c.credentials.readUsable({ ...input, minimumRemainingMs: 0 })).toBeNull();
      const claim = await c.credentials.acquire({ ...input, ...lease });
      expect(claim).toMatchObject({ kind: 'claimed', credentialVersion: '1', refreshToken: 'synthetic-refresh-v1' });
      expect(await peer.credentials.acquire({ ...input, ...lease })).toMatchObject({ kind: 'busy' });
      // A version mid-refresh cannot be marked either.
      expect(await c.credentials.markAccessRejected({ ...input, credentialVersion: '1' })).toBe('stale');
      // Nor one whose access token is still unexpired while its refresh runs: only `active` is ever forced.
      const early = await fixture(c);
      await c.credentials.install({
        ...early,
        pair: { ...pair, accessExpiresAt: new Date(Date.now() + 120_000) },
      });
      const running = await c.credentials.acquire({ ...early, minimumRemainingMs: 300_000, claimLeaseMs: 10_000 });
      expect(running).toMatchObject({ kind: 'claimed', credentialVersion: '1' });
      const before = await c.credentials.metadata(early);
      expect(before?.state).toBe('refresh-in-progress');
      expect(before && before.access_expires_at.getTime()).toBeGreaterThan(Date.now());
      expect(await c.credentials.markAccessRejected({ ...early, credentialVersion: '1' })).toBe('stale');
      expect((await c.credentials.metadata(early))?.access_expires_at).toEqual(before?.access_expires_at);
      await c.transactions.run((tx) => c.tenants.deactivateCurrent(tx, input.shopId, '1'));
      expect(await c.credentials.markAccessRejected({ ...input, credentialVersion: '1' })).toBe('inactive');
    } finally {
      await Promise.all([c.close(), peer.close(), db.destroy()]);
    }
  });
});

/**
 * Moves rows back in time by `ms` (state change and claim lease together, so a held row stays held, and an active
 * forced-refresh chain stays one), as if that much time had passed for them.
 */
async function age(db: Awaited<ReturnType<typeof openTestDatabase>>, ms: number, shopIds?: string[]) {
  await sql`
    UPDATE shop_credentials SET updated_at=updated_at-${ms}*interval '1 millisecond',
      refresh_claim_until=refresh_claim_until-${ms}*interval '1 millisecond'
    WHERE (updated_at>clock_timestamp()-${2 * REFUSAL_FLEET_WINDOW_MS}*interval '1 millisecond'
        OR refresh_claim_until>clock_timestamp()-${2 * REFUSAL_FLEET_WINDOW_MS}*interval '1 millisecond')
      AND (state IN ('reauth-required','refresh-in-progress')
        OR (state='active' AND forced_refresh_at IS NOT NULL AND updated_at<forced_refresh_at))
      AND (${shopIds ?? null}::text[] IS NULL OR shop_id=ANY(${shopIds ?? null}::text[]))`.execute(db);
}
/** Ages every row the fleet guard would count out of its window, so each case starts from zero others. */
async function quietFleet(db: Awaited<ReturnType<typeof openTestDatabase>>, shopIds?: string[]) {
  await age(db, 2 * REFUSAL_FLEET_WINDOW_MS + REFUSAL_HOLD_MS, shopIds);
}

describe('#790 fleet guard for terminal refresh refusals', () => {
  const pair = (label: string) => ({
    accessToken: `synthetic-access-${label}`,
    refreshToken: `synthetic-refresh-${label}`,
    accessExpiresAt: new Date(Date.now() + 60_000),
    refreshExpiresAt: new Date(Date.now() + 86_400_000),
    scopes: null,
  });
  /** A shop whose credential is claimed for refresh, as the workflow holds it when Shopify refuses. */
  async function claimedShop(c: ReturnType<typeof core>) {
    const input = await fixture(c);
    await c.credentials.install({ ...input, pair: pair(input.shopId) });
    const claim = await c.credentials.acquire({ ...input, minimumRemainingMs: 300_000, claimLeaseMs: 10_000 });
    if (claim.kind !== 'claimed') throw new Error(`Expected a claim, got ${claim.kind}`);
    return { ...input, claimId: claim.claimId, credentialVersion: claim.credentialVersion };
  }

  it('marks the first shops, then holds the third and later ones within the window', async () => {
    expect(REFUSAL_FLEET_THRESHOLD).toBe(3);
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      const outcomes: string[] = [];
      for (let index = 0; index < 4; index++) {
        const claim = await claimedShop(c);
        shops.push(claim.shopId);
        outcomes.push(await c.credentials.markRefusedReauthRequired(claim));
      }
      expect(outcomes).toEqual(['marked', 'marked', 'held', 'held']);
      const rows = await db
        .selectFrom('shop_credentials')
        .select(['shop_id', 'state', 'access_envelope', 'refresh_envelope', 'refresh_claim_until', 'updated_at'])
        .where('shop_id', 'in', shops)
        .execute();
      const byShop = (shopId: string | undefined) => rows.find((row) => row.shop_id === shopId);
      for (const shopId of shops.slice(0, 2)) {
        expect(byShop(shopId)).toMatchObject({
          state: 'reauth-required',
          access_envelope: null,
          refresh_envelope: null,
        });
      }
      for (const shopId of shops.slice(2)) {
        const held = byShop(shopId);
        // Held: still claimed, both envelopes kept, the claim lasting the hold rather than an ordinary lease.
        expect(held).toMatchObject({ state: 'refresh-in-progress' });
        expect(held?.access_envelope).not.toBeNull();
        expect(held?.refresh_envelope).not.toBeNull();
        expect((held?.refresh_claim_until?.getTime() ?? 0) - (held?.updated_at.getTime() ?? 0)).toBe(REFUSAL_HOLD_MS);
      }
      // A held credential is busy until the hold ends, then refreshes again with its kept refresh token.
      const heldShop = { shopId: shops[3] ?? '', installationGeneration: '1' };
      expect(await c.credentials.acquire({ ...heldShop, minimumRemainingMs: 0, claimLeaseMs: 10_000 })).toMatchObject({
        kind: 'busy',
      });
      await db
        .updateTable('shop_credentials')
        .set({ refresh_claim_until: new Date(Date.now() - 1000) })
        .where('shop_id', '=', heldShop.shopId)
        .execute();
      expect(await c.credentials.acquire({ ...heldShop, minimumRemainingMs: 0, claimLeaseMs: 10_000 })).toMatchObject({
        kind: 'claimed',
        credentialVersion: '1',
        refreshToken: `synthetic-refresh-${heldShop.shopId}`,
      });
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('still marks a single shop, and stops counting refusals once they leave the window', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      const first = await claimedShop(c);
      shops.push(first.shopId);
      expect(await c.credentials.markRefusedReauthRequired(first)).toBe('marked');
      const second = await claimedShop(c);
      shops.push(second.shopId);
      expect(await c.credentials.markRefusedReauthRequired(second)).toBe('marked');
      // Both earlier refusals are older than the window: a third shop is one shop again.
      await quietFleet(db, shops);
      const third = await claimedShop(c);
      shops.push(third.shopId);
      expect(await c.credentials.markRefusedReauthRequired(third)).toBe('marked');
      // A lost claim changes nothing.
      const fourth = await claimedShop(c);
      shops.push(fourth.shopId);
      expect(await c.credentials.markRefusedReauthRequired({ ...fourth, claimId: randomUUID() })).toBe('stale');
      expect((await c.credentials.metadata(fourth))?.state).toBe('refresh-in-progress');
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('counts held claims, but neither expired refresh tokens nor ordinary claims', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    const claimed = async () => {
      const claim = await claimedShop(c);
      shops.push(claim.shopId);
      return claim;
    };
    try {
      await quietFleet(db);
      // Two held shops (marked ones aged out of the window) keep the fleet count up by themselves.
      const first = [];
      for (let index = 0; index < 4; index++)
        first.push(await c.credentials.markRefusedReauthRequired(await claimed()));
      expect(first).toEqual(['marked', 'marked', 'held', 'held']);
      await quietFleet(
        db,
        await db
          .selectFrom('shop_credentials')
          .select('shop_id')
          .where('shop_id', 'in', shops)
          .where('state', '=', 'reauth-required')
          .execute()
          .then((rows) => rows.map((row) => row.shop_id)),
      );
      expect(await c.credentials.markRefusedReauthRequired(await claimed())).toBe('held');
      // Without them, ordinary in-flight claims and refresh tokens found expired are not refusals.
      await quietFleet(db, shops);
      for (let index = 0; index < 3; index++) await claimed();
      for (let index = 0; index < 2; index++) {
        const expired = await fixture(c);
        shops.push(expired.shopId);
        await c.credentials.install({ ...expired, pair: pair('expired') });
        await db
          .updateTable('shop_credentials')
          .set({ refresh_expires_at: new Date(Date.now() - 1000) })
          .where('shop_id', '=', expired.shopId)
          .execute();
        expect(await c.credentials.acquire({ ...expired, minimumRemainingMs: 0, claimLeaseMs: 10_000 })).toEqual({
          kind: 'reauth_required',
          expired: true,
        });
      }
      expect(await c.credentials.markRefusedReauthRequired(await claimed())).toBe('marked');
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('counts a re-held shop for others only through its first hold (small fleet)', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      const outcomes = [];
      for (let index = 0; index < 4; index++) {
        const claim = await claimedShop(c);
        shops.push(claim.shopId);
        outcomes.push(await c.credentials.markRefusedReauthRequired(claim));
      }
      expect(outcomes).toEqual(['marked', 'marked', 'held', 'held']);
      // One hold later: both holds lapsed and the two marks left the window.
      await age(db, REFUSAL_HOLD_MS + 60_000, shops);
      const reclaim = async (shopId: string) => {
        const target = { shopId, installationGeneration: '1' };
        const claim = await c.credentials.acquire({ ...target, minimumRemainingMs: 0, claimLeaseMs: 10_000 });
        if (claim.kind !== 'claimed') throw new Error(`Expected a claim, got ${claim.kind}`);
        // Claiming a lapsed hold keeps it held, so the merchant can still exchange it mid-refresh.
        const row = await db
          .selectFrom('shop_credentials')
          .select(['state', 'refresh_claim_until', 'updated_at'])
          .where('shop_id', '=', shopId)
          .executeTakeFirstOrThrow();
        expect(isHeld(row)).toBe(true);
        return { ...target, claimId: claim.claimId, credentialVersion: claim.credentialVersion };
      };
      const firstHold = async (shopId: string) =>
        (
          await db
            .selectFrom('shop_credentials')
            .select('updated_at')
            .where('shop_id', '=', shopId)
            .executeTakeFirstOrThrow()
        ).updated_at.getTime();
      const [, , third = '', fourth = ''] = shops;
      const started = await firstHold(third);
      // Each counts the other's first hold (ended a minute ago) and its own earlier one: both are held again.
      expect(await c.credentials.markRefusedReauthRequired(await reclaim(third))).toBe('held');
      expect(await c.credentials.markRefusedReauthRequired(await reclaim(fourth))).toBe('held');
      // A re-hold keeps when the first hold began.
      expect(await firstHold(third)).toBe(started);
      // Another hold later, each first hold ended long before the window: re-holds are not fresh refusals, so
      // the third is alone with its own two refusals and is marked. That mark is a fresh refusal for the fourth.
      await age(db, REFUSAL_HOLD_MS + 60_000, [third, fourth]);
      expect(await c.credentials.markRefusedReauthRequired(await reclaim(third))).toBe('marked');
      expect(await c.credentials.markRefusedReauthRequired(await reclaim(fourth))).toBe('held');
      // Once that mark leaves the window, the fourth is alone too.
      await age(db, REFUSAL_HOLD_MS + 60_000, [third, fourth]);
      expect(await c.credentials.markRefusedReauthRequired(await reclaim(fourth))).toBe('marked');
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('marks held shops once MAXIMUM_REFUSAL_HOLD_MS passed since their first hold, and stale holds hold no one', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    const refuse = async () => {
      const claim = await claimedShop(c);
      shops.push(claim.shopId);
      return c.credentials.markRefusedReauthRequired(claim);
    };
    /** Moves only when the first hold began, as if these shops had been re-held ever since. */
    const heldSince = (shopIds: string[], ms: number) =>
      sql`UPDATE shop_credentials SET updated_at=clock_timestamp()-${ms}*interval '1 millisecond'
        WHERE shop_id=ANY(${shopIds}::text[])`.execute(db);
    /** Lets a hold lapse without touching when it began, then claims it again and reports Shopify's refusal. */
    const refuseAgain = async (shopId: string) => {
      await db
        .updateTable('shop_credentials')
        .set({ refresh_claim_until: new Date(Date.now() - 1000) })
        .where('shop_id', '=', shopId)
        .execute();
      const target = { shopId, installationGeneration: '1' };
      const claim = await c.credentials.acquire({ ...target, minimumRemainingMs: 0, claimLeaseMs: 10_000 });
      if (claim.kind !== 'claimed') throw new Error(`Expected a claim, got ${claim.kind}`);
      return c.credentials.markRefusedReauthRequired({
        ...target,
        claimId: claim.claimId,
        credentialVersion: claim.credentialVersion,
      });
    };
    try {
      await quietFleet(db);
      const first = [await refuse(), await refuse(), await refuse(), await refuse()];
      expect(first).toEqual(['marked', 'marked', 'held', 'held']);
      const [markedA = '', markedB = '', a = '', b = ''] = shops;
      await quietFleet(db, [markedA, markedB]);
      // A mutual pair, live holds, whose first holds ended before the window: being re-held is not a fresh
      // refusal, so a lone refusal elsewhere is marked rather than held by the pair.
      await heldSince([a, b], REFUSAL_HOLD_MS + REFUSAL_FLEET_WINDOW_MS + 10 * 60_000);
      for (const shopId of [a, b]) {
        const row = await db
          .selectFrom('shop_credentials')
          .select(['state', 'refresh_claim_until', 'updated_at'])
          .where('shop_id', '=', shopId)
          .executeTakeFirstOrThrow();
        expect(isHeld(row)).toBe(true);
        expect(row.refresh_claim_until?.getTime() ?? 0).toBeGreaterThan(Date.now());
      }
      expect(await refuse()).toBe('marked');
      expect(await refuse()).toBe('marked');
      // Past the cap the pair is marked at its next refusals, though the two fresh refusals above and each
      // shop's own earlier hold would otherwise hold both.
      await heldSince([a, b], MAXIMUM_REFUSAL_HOLD_MS + 60_000);
      expect(await refuseAgain(a)).toBe('marked');
      expect(await refuseAgain(b)).toBe('marked');
      for (const shopId of [a, b])
        expect(await c.credentials.metadata({ shopId, installationGeneration: '1' })).toMatchObject({
          state: 'reauth-required',
          refresh_claim_until: null,
        });
      // Just under the cap, with the same fresh refusals around, a held shop is held again.
      expect(await refuse()).toBe('held');
      const underCap = shops.at(-1) ?? '';
      await heldSince([underCap], MAXIMUM_REFUSAL_HOLD_MS - 60_000);
      expect(await refuseAgain(underCap)).toBe('held');
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('an ordinary 300 s lease is not held; a backoff keeps the claim busy without holding it', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      const input = await fixture(c);
      shops.push(input.shopId);
      await c.credentials.install({ ...input, pair: pair(input.shopId) });
      const claim = await c.credentials.acquire({
        ...input,
        minimumRemainingMs: 300_000,
        claimLeaseMs: MAXIMUM_CLAIM_LEASE_MS,
      });
      expect(claim).toMatchObject({ kind: 'claimed' });
      const row = await db
        .selectFrom('shop_credentials')
        .select(['state', 'refresh_claim_until', 'updated_at'])
        .where('shop_id', '=', input.shopId)
        .executeTakeFirstOrThrow();
      expect((row.refresh_claim_until?.getTime() ?? 0) - row.updated_at.getTime()).toBe(MAXIMUM_CLAIM_LEASE_MS);
      expect(isHeld(row)).toBe(false);
      expect(isHeld({ ...row, refresh_claim_until: new Date((row.refresh_claim_until?.getTime() ?? 0) + 1) })).toBe(
        true,
      );
      // Exactly the longest ordinary lease: a live refresh, not exchangeable, and not counted by the guard.
      expect(await c.credentials.reserveAcquisition(input)).toEqual({ kind: 'existing' });
      for (let index = 0; index < 2; index++) {
        const other = await claimedShop(c);
        shops.push(other.shopId);
        expect(await c.credentials.markRefusedReauthRequired(other)).toBe('marked');
      }
      await quietFleet(db, shops.slice(1));
      if (claim.kind !== 'claimed') throw new Error('No claim');
      const identity = { ...input, claimId: claim.claimId, credentialVersion: claim.credentialVersion };
      await expect(
        c.credentials.releaseClaim({ ...identity, retryAfterMs: MAXIMUM_CLAIM_LEASE_MS + 1 }),
      ).rejects.toThrow('Invalid refresh backoff');
      expect(await c.credentials.releaseClaim({ ...identity, retryAfterMs: 60_000 })).toBe(true);
      const backoff = await db
        .selectFrom('shop_credentials')
        .select(['state', 'refresh_claim_until', 'updated_at'])
        .where('shop_id', '=', input.shopId)
        .executeTakeFirstOrThrow();
      expect(backoff.state).toBe('refresh-in-progress');
      expect((backoff.refresh_claim_until?.getTime() ?? 0) - backoff.updated_at.getTime()).toBe(60_000);
      expect(isHeld(backoff)).toBe(false);
      // Every acquire is busy until the backoff ends, then claims again with the kept refresh token.
      expect(await c.credentials.acquire({ ...input, minimumRemainingMs: 0, claimLeaseMs: 10_000 })).toEqual({
        kind: 'busy',
        retryAt: backoff.refresh_claim_until,
      });
      expect(await c.credentials.reserveAcquisition(input)).toEqual({ kind: 'existing' });
      await age(db, 61_000, [input.shopId]);
      expect(await c.credentials.acquire({ ...input, minimumRemainingMs: 0, claimLeaseMs: 10_000 })).toMatchObject({
        kind: 'claimed',
        refreshToken: `synthetic-refresh-${input.shopId}`,
      });
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('never lets concurrent refusals on separate workers all count zero others', async () => {
    const workers = Array.from({ length: 5 }, () => core()),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      const claims = [];
      for (const worker of workers) {
        const claim = await claimedShop(worker);
        shops.push(claim.shopId);
        claims.push({ worker, claim });
      }
      const outcomes = await Promise.all(
        claims.map(({ worker, claim }) => worker.credentials.markRefusedReauthRequired(claim)),
      );
      expect(outcomes.sort()).toEqual(['held', 'held', 'held', 'marked', 'marked']);
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([...workers.map((worker) => worker.close()), db.destroy()]);
    }
  });
});

describe('#790 B2: a held credential is exchangeable like a reauth-required one', () => {
  const pair = (label: string) => ({
    accessToken: `synthetic-access-${label}`,
    refreshToken: `synthetic-refresh-${label}`,
    accessExpiresAt: new Date(Date.now() + 60_000),
    refreshExpiresAt: new Date(Date.now() + 86_400_000),
    scopes: null,
  });
  /** Three shops refused just before: the next refusals are held. */
  async function heldFleet(c: ReturnType<typeof core>, shops: string[], count: number) {
    const held = [];
    for (let index = 0; index < count + 2; index++) {
      const input = await fixture(c);
      shops.push(input.shopId);
      await c.credentials.install({ ...input, pair: pair(input.shopId) });
      const claim = await c.credentials.acquire({ ...input, minimumRemainingMs: 300_000, claimLeaseMs: 10_000 });
      if (claim.kind !== 'claimed') throw new Error(`Expected a claim, got ${claim.kind}`);
      const identity = { ...input, claimId: claim.claimId, credentialVersion: claim.credentialVersion };
      const outcome = await c.credentials.markRefusedReauthRequired(identity);
      if (index >= 2) {
        expect(outcome).toBe('held');
        held.push(identity);
      }
    }
    return held;
  }
  async function exchange(c: ReturnType<typeof core>, input: Awaited<ReturnType<typeof fixture>>, label: string) {
    const reserved = await c.credentials.reserveAcquisition(input);
    expect(reserved).toMatchObject({ kind: 'reserved' });
    if (reserved.kind !== 'reserved') throw new Error('No reservation');
    const attempt = { ...input, attemptId: reserved.attemptId };
    expect(await c.credentials.dispatchAcquisition(attempt)).toBe(true);
    expect(await c.credentials.completeAcquisition({ ...attempt, pair: pair(label) })).toBe('installed');
  }

  it('probe: staggered dead holds re-hold each other, and the merchant exchange still recovers each', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      const [a, b, d] = await heldFleet(c, shops, 3);
      if (!a || !b || !d) throw new Error('Missing held shops');
      // Stagger: A's hold lapses first; B and D are still held. A's dead refresh token is refused again and,
      // counting B's and D's live holds, A is held again. Round and round, never marked.
      await age(db, REFUSAL_HOLD_MS + 1000, [a.shopId]);
      await age(db, 5 * 60_000, [b.shopId]);
      for (let cycle = 0; cycle < 2; cycle++) {
        const again = await c.credentials.acquire({ ...a, minimumRemainingMs: 0, claimLeaseMs: 10_000 });
        if (again.kind !== 'claimed') throw new Error(`Expected a claim, got ${again.kind}`);
        expect(
          await c.credentials.markRefusedReauthRequired({
            ...a,
            claimId: again.claimId,
            credentialVersion: again.credentialVersion,
          }),
        ).toBe('held');
        await age(db, REFUSAL_HOLD_MS + 1000, [a.shopId]);
      }
      // Between holds (lapsed, not yet claimed again): the merchant opening the app exchanges a new credential.
      await exchange(c, a, 'a-v2');
      // During a live hold, too.
      await exchange(c, b, 'b-v2');
      for (const shop of [a, b]) {
        expect(await c.credentials.metadata(shop)).toMatchObject({
          state: 'active',
          credential_version: '2',
          refresh_claim_until: null,
        });
        expect(await c.credentials.acquire({ ...shop, minimumRemainingMs: 0, claimLeaseMs: 10_000 })).toMatchObject({
          kind: 'usable',
          credentialVersion: '2',
        });
      }
      // While a lapsed hold's refresh is in flight, the exchange re-keys the claim: that refresh can no longer
      // store, release or mark anything, and the exchange installs v2.
      await age(db, REFUSAL_HOLD_MS + 1000, [d.shopId]);
      const inFlight = await c.credentials.acquire({ ...d, minimumRemainingMs: 0, claimLeaseMs: 10_000 });
      if (inFlight.kind !== 'claimed') throw new Error(`Expected a claim, got ${inFlight.kind}`);
      const late = { ...d, claimId: inFlight.claimId, credentialVersion: inFlight.credentialVersion };
      const reserved = await c.credentials.reserveAcquisition(d);
      if (reserved.kind !== 'reserved') throw new Error(`Expected a reservation, got ${reserved.kind}`);
      expect(await c.credentials.acquire({ ...d, minimumRemainingMs: 0, claimLeaseMs: 10_000 })).toMatchObject({
        kind: 'busy',
      });
      expect(await c.credentials.replaceClaim({ ...late, pair: pair('d-refreshed') })).toBe('stale');
      expect(await c.credentials.markRefusedReauthRequired(late)).toBe('stale');
      expect(await c.credentials.releaseClaim(late)).toBe(false);
      const attempt = { ...d, attemptId: reserved.attemptId };
      expect(await c.credentials.dispatchAcquisition(attempt)).toBe(true);
      expect(await c.credentials.completeAcquisition({ ...attempt, pair: pair('d-v2') })).toBe('installed');
      expect(await c.credentials.metadata(d)).toMatchObject({ state: 'active', credential_version: '2' });
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('held → reserved → exchange → installed v2, and a direct install replaces a held credential', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      const [held, other, backedOff] = await heldFleet(c, shops, 3);
      if (!held || !other || !backedOff) throw new Error('Missing held shops');
      await exchange(c, held, 'held-v2');
      expect(await c.credentials.metadata(held)).toMatchObject({ state: 'active', credential_version: '2' });
      // The hold's own claim is gone with it.
      expect(await c.credentials.markRefusedReauthRequired(held)).toBe('stale');
      expect(await c.credentials.install({ ...other, pair: pair('other-v2') })).toBe('2');
      // A lapsed hold whose new refresh got an answer naming no cause backs off, and stays held through it.
      await age(db, REFUSAL_HOLD_MS + 1000, [backedOff.shopId]);
      const again = await c.credentials.acquire({ ...backedOff, minimumRemainingMs: 0, claimLeaseMs: 10_000 });
      if (again.kind !== 'claimed') throw new Error(`Expected a claim, got ${again.kind}`);
      expect(
        await c.credentials.releaseClaim({
          ...backedOff,
          claimId: again.claimId,
          credentialVersion: again.credentialVersion,
          retryAfterMs: 60_000,
        }),
      ).toBe(true);
      const row = await db
        .selectFrom('shop_credentials')
        .select(['state', 'refresh_claim_until', 'updated_at'])
        .where('shop_id', '=', backedOff.shopId)
        .executeTakeFirstOrThrow();
      expect(isHeld(row)).toBe(true);
      expect(await c.credentials.acquire({ ...backedOff, minimumRemainingMs: 0, claimLeaseMs: 10_000 })).toMatchObject({
        kind: 'busy',
      });
      await exchange(c, backedOff, 'backed-off-v2');
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  describe('B3: an exchange that has certainly ended no longer blocks a held credential', () => {
    /** Lets the hold lapse (both columns, so the row stays held) and moves the attempt's lease back `ms`. */
    const lapse = async (
      db: Awaited<ReturnType<typeof openTestDatabase>>,
      shopId: string,
      attemptId: string,
      ms: number,
    ) => {
      await age(db, REFUSAL_HOLD_MS + 1000, [shopId]);
      await db
        .updateTable('shop_credential_acquisitions')
        .set({ reserved_until: new Date(Date.now() - ms) })
        .where('attempt_id', '=', attemptId)
        .execute();
    };
    const attemptState = async (db: Awaited<ReturnType<typeof openTestDatabase>>, attemptId: string) =>
      (
        await db
          .selectFrom('shop_credential_acquisitions')
          .select('state')
          .where('attempt_id', '=', attemptId)
          .executeTakeFirstOrThrow()
      ).state;

    it('a failed exchange: busy until its grace ends, then the held credential refreshes again by itself', async () => {
      const c = core(),
        db = await openTestDatabase();
      const shops: string[] = [];
      try {
        await quietFleet(db);
        const [held] = await heldFleet(c, shops, 1);
        if (!held) throw new Error('Missing held shop');
        // The merchant opens the app during the fault: reserve (re-keying the claim) and dispatch, then the
        // exchange fails and the attempt is left unresolved.
        const reserved = await c.credentials.reserveAcquisition(held);
        if (reserved.kind !== 'reserved') throw new Error(`Expected a reservation, got ${reserved.kind}`);
        const attempt = { ...held, attemptId: reserved.attemptId };
        expect(await c.credentials.dispatchAcquisition(attempt)).toBe(true);
        await c.credentials.settleUnresolved(attempt);
        const refresh = { ...held, minimumRemainingMs: 0, claimLeaseMs: 10_000 };
        // The hold lapsed but the exchange may still be finishing: still busy, until the end of its grace.
        await lapse(db, held.shopId, attempt.attemptId, ACQUISITION_UNRESOLVED_GRACE_MS - 5_000);
        const busy = await c.credentials.acquire(refresh);
        expect(busy).toMatchObject({ kind: 'busy' });
        if (busy.kind !== 'busy') throw new Error('Expected busy');
        expect(busy.retryAt.getTime()).toBeGreaterThan(Date.now());
        // Once it has certainly ended, the refresh resumes with the kept refresh token, no merchant visit needed.
        await lapse(db, held.shopId, attempt.attemptId, ACQUISITION_UNRESOLVED_GRACE_MS + 1_000);
        const claim = await c.credentials.acquire(refresh);
        expect(claim).toMatchObject({ kind: 'claimed', refreshToken: `synthetic-refresh-${held.shopId}` });
        if (claim.kind !== 'claimed') throw new Error('Expected a claim');
        expect(
          await c.credentials.replaceClaim({
            ...held,
            claimId: claim.claimId,
            credentialVersion: claim.credentialVersion,
            pair: pair('refreshed'),
          }),
        ).toBe('replaced');
        // The ended attempt hides the refreshed pair from no reader, buyers' snapshot read included.
        expect(await c.credentials.readUsable({ ...held, minimumRemainingMs: 0 })).toMatchObject({
          kind: 'usable',
          accessToken: 'synthetic-access-refreshed',
          credentialVersion: '2',
        });
        expect(await c.credentials.acquire(refresh)).toMatchObject({ kind: 'usable', credentialVersion: '2' });
        // Both readers apply the same end: inside the grace the attempt would still hide the pair.
        await db
          .updateTable('shop_credential_acquisitions')
          .set({ reserved_until: new Date(Date.now() - ACQUISITION_UNRESOLVED_GRACE_MS + 5_000) })
          .where('attempt_id', '=', attempt.attemptId)
          .execute();
        expect(await c.credentials.readUsable({ ...held, minimumRemainingMs: 0 })).toBeNull();
        expect(await c.credentials.acquire(refresh)).toMatchObject({ kind: 'busy' });
        await db
          .updateTable('shop_credential_acquisitions')
          .set({ reserved_until: new Date(Date.now() - ACQUISITION_UNRESOLVED_GRACE_MS - 1_000) })
          .where('attempt_id', '=', attempt.attemptId)
          .execute();
        // It stays open until the next admin session closes it; its answer can no longer install.
        expect(await attemptState(db, attempt.attemptId)).toBe('dispatched');
        expect(await c.credentials.reserveAcquisition(held)).toEqual({ kind: 'existing' });
        expect(await attemptState(db, attempt.attemptId)).toBe('rejected');
        expect(await c.credentials.completeAcquisition({ ...attempt, pair: pair('late') })).toBe('stale');
      } finally {
        await quietFleet(db, shops).catch(() => {});
        await Promise.all([c.close(), db.destroy()]);
      }
    });

    it('a reservation never dispatched: busy while its lease lasts, then the held credential refreshes', async () => {
      const c = core(),
        db = await openTestDatabase();
      const shops: string[] = [];
      try {
        await quietFleet(db);
        const [held] = await heldFleet(c, shops, 1);
        if (!held) throw new Error('Missing held shop');
        const reserved = await c.credentials.reserveAcquisition(held);
        if (reserved.kind !== 'reserved') throw new Error(`Expected a reservation, got ${reserved.kind}`);
        const refresh = { ...held, minimumRemainingMs: 0, claimLeaseMs: 10_000 };
        // The hold lapsed, but the reservation may still dispatch: busy until its lease ends.
        await lapse(db, held.shopId, reserved.attemptId, -5_000);
        expect(await c.credentials.acquire(refresh)).toMatchObject({ kind: 'busy' });
        await lapse(db, held.shopId, reserved.attemptId, 1_000);
        const claim = await c.credentials.acquire(refresh);
        expect(claim).toMatchObject({ kind: 'claimed', refreshToken: `synthetic-refresh-${held.shopId}` });
        if (claim.kind !== 'claimed') throw new Error('Expected a claim');
        // The lapsed reservation can no longer dispatch.
        expect(await c.credentials.dispatchAcquisition({ ...held, attemptId: reserved.attemptId })).toBe(false);
        expect(
          await c.credentials.replaceClaim({
            ...held,
            claimId: claim.claimId,
            credentialVersion: claim.credentialVersion,
            pair: pair('refreshed'),
          }),
        ).toBe('replaced');
        // A never-dispatched reservation gets no grace: buyers read the pair as soon as its lease has ended.
        expect(await c.credentials.readUsable({ ...held, minimumRemainingMs: 0 })).toMatchObject({
          kind: 'usable',
          accessToken: 'synthetic-access-refreshed',
        });
      } finally {
        await quietFleet(db, shops).catch(() => {});
        await Promise.all([c.close(), db.destroy()]);
      }
    });

    it('an exchange still open keeps a lapsed hold busy: reserved, dispatched in its lease, or in its grace', async () => {
      const c = core(),
        db = await openTestDatabase();
      const shops: string[] = [];
      try {
        await quietFleet(db);
        const [held] = await heldFleet(c, shops, 1);
        if (!held) throw new Error('Missing held shop');
        const refresh = { ...held, minimumRemainingMs: 0, claimLeaseMs: 10_000 };
        const reserved = await c.credentials.reserveAcquisition(held);
        if (reserved.kind !== 'reserved') throw new Error(`Expected a reservation, got ${reserved.kind}`);
        await age(db, REFUSAL_HOLD_MS + 1000, [held.shopId]);
        const live = await c.credentials.acquire(refresh);
        expect(live).toMatchObject({ kind: 'busy' });
        const attempt = { ...held, attemptId: reserved.attemptId };
        expect(await c.credentials.dispatchAcquisition(attempt)).toBe(true);
        expect(await c.credentials.acquire(refresh)).toMatchObject({ kind: 'busy' });
        await lapse(db, held.shopId, attempt.attemptId, 1_000);
        expect(await c.credentials.acquire(refresh)).toMatchObject({ kind: 'busy' });
        // The exchange completes after all: installed, and usable.
        expect(await c.credentials.completeAcquisition({ ...attempt, pair: pair('exchanged') })).toBe('installed');
        expect(await c.credentials.acquire(refresh)).toMatchObject({ kind: 'usable', credentialVersion: '2' });
      } finally {
        await quietFleet(db, shops).catch(() => {});
        await Promise.all([c.close(), db.destroy()]);
      }
    });
  });
});

describe('#912 bound on forced refreshes after Admin 401s', () => {
  const pair = (label: string, accessMs = 3_600_000) => ({
    accessToken: `synthetic-access-${label}`,
    refreshToken: `synthetic-refresh-${label}`,
    accessExpiresAt: new Date(Date.now() + accessMs),
    refreshExpiresAt: new Date(Date.now() + 86_400_000),
    scopes: null,
  });
  const lease = { minimumRemainingMs: 30_000, claimLeaseMs: 10_000 };
  async function installed(c: ReturnType<typeof core>, accessMs?: number) {
    const input = await fixture(c);
    await c.credentials.install({ ...input, pair: pair(`${input.shopId}-v1`, accessMs) });
    return input;
  }
  /** One refresh through the claim, as the workflow runs it after `acquire` claims. */
  async function refresh(
    c: ReturnType<typeof core>,
    input: Awaited<ReturnType<typeof fixture>>,
    label: string,
    accessMs?: number,
  ) {
    const claim = await c.credentials.acquire({ ...input, ...lease });
    if (claim.kind !== 'claimed') throw new Error(`Expected a claim, got ${claim.kind}`);
    const identity = { ...input, claimId: claim.claimId, credentialVersion: claim.credentialVersion };
    expect(await c.credentials.replaceClaim({ ...identity, pair: pair(label, accessMs) })).toBe('replaced');
  }
  /** An Admin 401 on `version` and the one refresh it forces. */
  async function forced(c: ReturnType<typeof core>, input: Awaited<ReturnType<typeof fixture>>, version: string) {
    expect(await c.credentials.markAccessRejected({ ...input, credentialVersion: version })).toBe('marked');
    await refresh(c, input, `forced-${version}`);
  }
  async function exchange(c: ReturnType<typeof core>, input: Awaited<ReturnType<typeof fixture>>, label: string) {
    const reserved = await c.credentials.reserveAcquisition(input);
    if (reserved.kind !== 'reserved') throw new Error(`Expected a reservation, got ${reserved.kind}`);
    const attempt = { ...input, attemptId: reserved.attemptId };
    expect(await c.credentials.dispatchAcquisition(attempt)).toBe(true);
    expect(await c.credentials.completeAcquisition({ ...attempt, pair: pair(label) })).toBe('installed');
  }
  /** Moves every timestamp of these shops' rows back by `ms` together, as if that much time had passed. */
  async function travel(db: Awaited<ReturnType<typeof openTestDatabase>>, shopIds: string[], ms: number) {
    await sql`UPDATE shop_credentials SET updated_at=updated_at-${ms}*interval '1 millisecond',
        refresh_claim_until=refresh_claim_until-${ms}*interval '1 millisecond',
        forced_refresh_at=forced_refresh_at-${ms}*interval '1 millisecond',
        access_expires_at=access_expires_at-${ms}*interval '1 millisecond',
        refresh_expires_at=refresh_expires_at-${ms}*interval '1 millisecond'
      WHERE shop_id=ANY(${shopIds}::text[])`.execute(db);
  }
  /** Whether both stored tokens are gone, read as one boolean (never the token columns themselves). */
  async function tokensCleared(db: Awaited<ReturnType<typeof openTestDatabase>>, shopId: string) {
    const result = await sql<{ cleared: boolean }>`
      SELECT (access_envelope IS NULL AND refresh_envelope IS NULL) AS cleared FROM shop_credentials
      WHERE shop_id=${shopId}`.execute(db);
    return result.rows[0]?.cleared;
  }
  async function updatedAt(db: Awaited<ReturnType<typeof openTestDatabase>>, shopId: string) {
    const row = await db
      .selectFrom('shop_credentials')
      .select('updated_at')
      .where('shop_id', '=', shopId)
      .executeTakeFirstOrThrow();
    return row.updated_at.getTime();
  }
  /** A shop whose refresh token Shopify refused just now, reported through the fleet guard. */
  async function refusedShop(c: ReturnType<typeof core>, shops: string[]) {
    const input = await installed(c, 60_000);
    shops.push(input.shopId);
    const claim = await c.credentials.acquire({ ...input, minimumRemainingMs: 300_000, claimLeaseMs: 10_000 });
    if (claim.kind !== 'claimed') throw new Error(`Expected a claim, got ${claim.kind}`);
    return c.credentials.markRefusedReauthRequired({
      ...input,
      claimId: claim.claimId,
      credentialVersion: claim.credentialVersion,
    });
  }
  /** Moves only the forced-refresh stamp back, as if the version had been stored `ms` earlier. */
  async function ageStamp(db: Awaited<ReturnType<typeof openTestDatabase>>, shopId: string, ms: number) {
    await sql`UPDATE shop_credentials SET forced_refresh_at=forced_refresh_at-${ms}*interval '1 millisecond'
      WHERE shop_id=${shopId}`.execute(db);
  }

  it('records a forced refresh: marked on the rejected version, kept only by its replacement, cleared by install', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      const input = await installed(c);
      shops.push(input.shopId);
      expect(await c.credentials.metadata(input)).toMatchObject({ credential_version: '1', forced_refresh_at: null });
      expect(await c.credentials.markAccessRejected({ ...input, credentialVersion: '1' })).toBe('marked');
      const marked = await c.credentials.metadata(input);
      expect(marked?.forced_refresh_at).toBeInstanceOf(Date);
      // A refresh that cannot finish now leaves the mark for the next claim on the same version.
      const claim = await c.credentials.acquire({ ...input, ...lease });
      if (claim.kind !== 'claimed') throw new Error(`Expected a claim, got ${claim.kind}`);
      expect(await c.credentials.releaseClaim({ ...input, claimId: claim.claimId, credentialVersion: '1' })).toBe(true);
      expect((await c.credentials.metadata(input))?.forced_refresh_at).toEqual(marked?.forced_refresh_at);
      await refresh(c, input, 'forced-v2');
      const stamped = await c.credentials.metadata(input);
      expect(stamped?.credential_version).toBe('2');
      expect(stamped?.forced_refresh_at?.getTime()).toBeGreaterThanOrEqual(marked?.forced_refresh_at?.getTime() ?? 0);
      // An ordinary refresh of that version (its token running out, no 401) stores a version without the stamp.
      await sql`UPDATE shop_credentials SET access_expires_at=clock_timestamp()+interval '10 seconds'
        WHERE shop_id=${input.shopId}`.execute(db);
      await refresh(c, input, 'ordinary-v3');
      expect(await c.credentials.metadata(input)).toMatchObject({ credential_version: '3', forced_refresh_at: null });
      // Forced again, then cut off by the bound; the merchant's exchange installs a version without the stamp.
      await forced(c, input, '3');
      expect(await c.credentials.markAccessRejected({ ...input, credentialVersion: '4' })).toBe('reauth_required');
      await exchange(c, input, 'exchanged-v5');
      expect(await c.credentials.metadata(input)).toMatchObject({
        state: 'active',
        credential_version: '5',
        forced_refresh_at: null,
      });
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('a version a forced refresh stored under an hour ago is reauth-required at its own 401; otherwise it is forced', async () => {
    expect(FORCED_REFRESH_BOUND_MS).toBe(3_600_000);
    const c = core(),
      peer = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      const recent = await installed(c);
      const older = await installed(c);
      const ordinary = await installed(c, 10_000);
      shops.push(recent.shopId, older.shopId, ordinary.shopId);
      await forced(c, recent, '1');
      await forced(c, older, '1');
      await ageStamp(db, recent.shopId, FORCED_REFRESH_BOUND_MS - 60_000);
      await ageStamp(db, older.shopId, FORCED_REFRESH_BOUND_MS + 1000);
      // Two workers report the second 401 at once: one moves it, the other finds nothing to do.
      const reports = await Promise.all([
        c.credentials.markAccessRejected({ ...recent, credentialVersion: '2' }),
        peer.credentials.markAccessRejected({ ...recent, credentialVersion: '2' }),
      ]);
      expect(reports.sort()).toEqual(['reauth_required', 'stale']);
      expect(await c.credentials.metadata(recent)).toMatchObject({
        state: 'reauth-required',
        credential_version: '2',
        refresh_claim_until: null,
      });
      expect(await c.credentials.acquire({ ...recent, ...lease })).toEqual({ kind: 'reauth_required' });
      // Both stored tokens are gone, like after a refused refresh.
      expect(await tokensCleared(db, recent.shopId)).toBe(true);
      // Stored by a forced refresh over an hour ago: forced once more, as any other version.
      expect(await c.credentials.markAccessRejected({ ...older, credentialVersion: '2' })).toBe('marked');
      expect(await c.credentials.metadata(older)).toMatchObject({ state: 'active', credential_version: '2' });
      // Stored by an ordinary refresh: forced, and only its forced replacement is bounded.
      await refresh(c, ordinary, 'ordinary-v2');
      await forced(c, ordinary, '2');
      expect(await c.credentials.markAccessRejected({ ...ordinary, credentialVersion: '3' })).toBe('reauth_required');
      // After the merchant's exchange the new version is forced normally, once.
      await exchange(c, recent, 'exchanged-v3');
      await forced(c, recent, '3');
      expect(await c.credentials.metadata(recent)).toMatchObject({ state: 'active', credential_version: '4' });
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), peer.close(), db.destroy()]);
    }
  });

  it('goes through the fleet guard: with two other shops refused it holds, and the hold stays bounded and exchangeable', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      // Two shops whose refresh tokens Shopify refused moments ago.
      for (let index = 0; index < 2; index++) {
        const input = await installed(c, 60_000);
        shops.push(input.shopId);
        const claim = await c.credentials.acquire({ ...input, minimumRemainingMs: 300_000, claimLeaseMs: 10_000 });
        if (claim.kind !== 'claimed') throw new Error(`Expected a claim, got ${claim.kind}`);
        expect(
          await c.credentials.markRefusedReauthRequired({ ...input, claimId: claim.claimId, credentialVersion: '1' }),
        ).toBe('marked');
      }
      const held = await installed(c);
      const later = await installed(c);
      shops.push(held.shopId, later.shopId);
      await forced(c, held, '1');
      expect(await c.credentials.markAccessRejected({ ...held, credentialVersion: '2' })).toBe('held');
      const row = await db
        .selectFrom('shop_credentials')
        .select(['state', 'refresh_claim_until', 'updated_at'])
        .where('shop_id', '=', held.shopId)
        .executeTakeFirstOrThrow();
      expect(isHeld(row)).toBe(true);
      expect(await c.credentials.acquire({ ...held, ...lease })).toMatchObject({ kind: 'busy' });
      // The held shop counts for the next one too.
      await forced(c, later, '1');
      expect(await c.credentials.markAccessRejected({ ...later, credentialVersion: '2' })).toBe('held');
      // After the hold the refresh runs again, and its version continues the hold: held again, counting the two
      // refused shops, the other live hold and its own earlier hold.
      await age(db, REFUSAL_HOLD_MS + 1000, [held.shopId]);
      await refresh(c, held, 'after-hold-v3');
      expect(await c.credentials.markAccessRejected({ ...held, credentialVersion: '3' })).toBe('held');
      // The merchant opening the app exchanges a held one like a reauth-required one.
      await exchange(c, later, 'later-v3');
      expect(await c.credentials.metadata(later)).toMatchObject({
        state: 'active',
        credential_version: '3',
        forced_refresh_at: null,
      });
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });
  it('a fleet whose access tokens Shopify keeps rejecting ends reauth-required within a few holds, not held forever', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    const calls = { refreshes: 0, admin: 0 };
    /** One discovery pass for a shop: Shopify issues every refreshed pair but answers 401 to each access token. */
    const pass = async (input: Awaited<ReturnType<typeof fixture>>) => {
      for (let step = 0; step < 6; step++) {
        const acquired = await c.credentials.acquire({ ...input, ...lease });
        if (acquired.kind === 'claimed') {
          calls.refreshes++;
          const identity = { ...input, claimId: acquired.claimId, credentialVersion: acquired.credentialVersion };
          expect(await c.credentials.replaceClaim({ ...identity, pair: pair(`${input.shopId}-${step}`) })).toBe(
            'replaced',
          );
          continue;
        }
        if (acquired.kind !== 'usable') return acquired.kind;
        calls.admin++;
        const rejected = await c.credentials.markAccessRejected({
          ...input,
          credentialVersion: acquired.credentialVersion,
        });
        if (rejected !== 'marked') return rejected;
      }
      throw new Error('A pass did not settle');
    };
    try {
      await quietFleet(db);
      const fleet: Awaited<ReturnType<typeof fixture>>[] = [];
      for (let index = 0; index < 5; index++) {
        const input = await installed(c);
        fleet.push(input);
        shops.push(input.shopId);
      }
      const cycles: string[][] = [];
      const cycle = async () => {
        const outcomes = [];
        for (const input of fleet) outcomes.push(await pass(input));
        cycles.push(outcomes);
      };
      await cycle();
      let elapsed = 0;
      // Each later pass comes after the holds lapsed (a hold and a minute), until every shop is reauth-required.
      while (cycles.length < 30 && cycles.at(-1)?.some((outcome) => outcome !== 'reauth_required')) {
        await travel(db, shops, REFUSAL_HOLD_MS + 60_000);
        elapsed += REFUSAL_HOLD_MS + 60_000;
        await cycle();
      }
      // The first two are marked and the rest held. A held shop's refresh stores a version that keeps when its
      // hold began, so re-holds are not fresh refusals: once the first holds leave the window each shop counts
      // only its own earlier hold and the mark just before it, and is marked in turn.
      expect(cycles).toEqual([
        ['reauth_required', 'reauth_required', 'held', 'held', 'held'],
        ['reauth_required', 'reauth_required', 'held', 'held', 'held'],
        ['reauth_required', 'reauth_required', 'reauth_required', 'held', 'held'],
        ['reauth_required', 'reauth_required', 'reauth_required', 'reauth_required', 'held'],
        ['reauth_required', 'reauth_required', 'reauth_required', 'reauth_required', 'reauth_required'],
      ]);
      expect(elapsed).toBeLessThan(MAXIMUM_REFUSAL_HOLD_MS);
      for (const shopId of shops) expect(await tokensCleared(db, shopId)).toBe(true);
      // Settled: further passes neither refresh nor call the Admin API.
      const settled = { ...calls };
      for (let index = 0; index < 3; index++) {
        await travel(db, shops, REFUSAL_HOLD_MS + 60_000);
        await cycle();
      }
      expect(calls).toEqual(settled);
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('a forced-refresh hold keeps when it began: re-holds hold no lone refusal, and six hours end it', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    /** Lets this shop's hold lapse without moving when it began (`heldMs` before now, when given). */
    const lapse = async (shopId: string, heldMs?: number) => {
      await sql`UPDATE shop_credentials SET refresh_claim_until=clock_timestamp()-interval '1 second',
          updated_at=CASE WHEN ${heldMs ?? null}::integer IS NULL THEN updated_at
            ELSE clock_timestamp()-${heldMs ?? 0}*interval '1 millisecond' END
        WHERE shop_id=${shopId}`.execute(db);
    };
    try {
      await quietFleet(db);
      expect([await refusedShop(c, shops), await refusedShop(c, shops)]).toEqual(['marked', 'marked']);
      const chain = await installed(c);
      shops.push(chain.shopId);
      await forced(c, chain, '1');
      expect(await c.credentials.markAccessRejected({ ...chain, credentialVersion: '2' })).toBe('held');
      // Past the first hold and the window, nothing counts any more: a lone refusal is marked.
      await travel(db, shops, REFUSAL_HOLD_MS + REFUSAL_FLEET_WINDOW_MS + 60_000);
      const began = await updatedAt(db, chain.shopId);
      expect(await refusedShop(c, shops)).toBe('marked');
      // The refresh after the hold stores version 3, still recording when the hold began. Its 401 counts that
      // fresh mark and the shop's own earlier hold, so it is held again, and the re-hold keeps that start.
      await refresh(c, chain, 'after-hold-v3');
      expect(await updatedAt(db, chain.shopId)).toBe(began);
      expect(await c.credentials.markAccessRejected({ ...chain, credentialVersion: '3' })).toBe('held');
      expect(await updatedAt(db, chain.shopId)).toBe(began);
      // A re-hold is not a fresh refusal: a lone refusal elsewhere counts only the mark above and is marked.
      expect(await refusedShop(c, shops)).toBe('marked');
      // Just under six hours from its first hold, with those two marks fresh, it is held again.
      await lapse(chain.shopId, MAXIMUM_REFUSAL_HOLD_MS - 60_000);
      await refresh(c, chain, 'under-cap-v4');
      expect(await c.credentials.markAccessRejected({ ...chain, credentialVersion: '4' })).toBe('held');
      // Past six hours its next 401 marks it whatever the count, and clears both tokens.
      await lapse(chain.shopId, MAXIMUM_REFUSAL_HOLD_MS + 60_000);
      await refresh(c, chain, 'capped-v5');
      expect(await c.credentials.markAccessRejected({ ...chain, credentialVersion: '5' })).toBe('reauth_required');
      expect(await c.credentials.metadata(chain)).toMatchObject({ state: 'reauth-required', credential_version: '5' });
      expect(await tokensCleared(db, chain.shopId)).toBe(true);
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('#936: only a forced-refresh hold starts a chain; a refused refresh of a force-expired version does not', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    /** Lets this shop's hold lapse without moving when it began. */
    const lapse = async (shopId: string) => {
      await sql`UPDATE shop_credentials SET refresh_claim_until=clock_timestamp()-interval '1 second'
        WHERE shop_id=${shopId}`.execute(db);
    };
    try {
      await quietFleet(db);
      expect([await refusedShop(c, shops), await refusedShop(c, shops)]).toEqual(['marked', 'marked']);
      // X: a 401 expires version 1, then Shopify refuses the refresh it forces, and the guard holds that refusal.
      const refused = await installed(c);
      shops.push(refused.shopId);
      expect(await c.credentials.markAccessRejected({ ...refused, credentialVersion: '1' })).toBe('marked');
      const claim = await c.credentials.acquire({ ...refused, ...lease });
      if (claim.kind !== 'claimed') throw new Error(`Expected a claim, got ${claim.kind}`);
      expect(
        await c.credentials.markRefusedReauthRequired({ ...refused, claimId: claim.claimId, credentialVersion: '1' }),
      ).toBe('held');
      // Y: a 401 on a version a forced refresh stored, which the guard holds (the #912 bound).
      const chain = await installed(c);
      shops.push(chain.shopId);
      await forced(c, chain, '1');
      expect(await c.credentials.markAccessRejected({ ...chain, credentialVersion: '2' })).toBe('held');
      // Both holds lapse and leave the window with the two marks; one shop is refused afresh.
      await travel(db, shops, REFUSAL_HOLD_MS + REFUSAL_FLEET_WINDOW_MS + 60_000);
      const began = await updatedAt(db, chain.shopId);
      expect(await refusedShop(c, shops)).toBe('marked');
      // Y's refresh after the hold is refused too: the re-hold keeps when the chain began.
      const retry = await c.credentials.acquire({ ...chain, ...lease });
      if (retry.kind !== 'claimed') throw new Error(`Expected a claim, got ${retry.kind}`);
      expect(
        await c.credentials.markRefusedReauthRequired({ ...chain, claimId: retry.claimId, credentialVersion: '2' }),
      ).toBe('held');
      expect(await updatedAt(db, chain.shopId)).toBe(began);
      await lapse(chain.shopId);
      await refresh(c, chain, 'chain-v3');
      expect(await updatedAt(db, chain.shopId)).toBe(began);
      await refresh(c, refused, 'refused-v2');
      // Y's 401 counts the fresh mark and its own earlier hold: held. X's counts only the mark, as a first trip.
      expect(await c.credentials.markAccessRejected({ ...chain, credentialVersion: '3' })).toBe('held');
      expect(await c.credentials.markAccessRejected({ ...refused, credentialVersion: '2' })).toBe('reauth_required');
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('#936: a chain between holds counts for other shops while its first hold is in the window', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      const marks: string[] = [];
      expect([await refusedShop(c, marks), await refusedShop(c, marks)]).toEqual(['marked', 'marked']);
      shops.push(...marks);
      const chain = await installed(c);
      shops.push(chain.shopId);
      await forced(c, chain, '1');
      expect(await c.credentials.markAccessRejected({ ...chain, credentialVersion: '2' })).toBe('held');
      // The hold lapses and the refresh after it stores version 3: the chain is active between holds.
      await travel(db, [chain.shopId], REFUSAL_HOLD_MS + 1000);
      await refresh(c, chain, 'chain-v3');
      expect(await c.credentials.metadata(chain)).toMatchObject({ state: 'active', credential_version: '3' });
      // Only the chain is left in the window: with one fresh refusal elsewhere, a third shop is held.
      await quietFleet(db, marks);
      expect(await refusedShop(c, shops)).toBe('marked');
      expect(await refusedShop(c, shops)).toBe('held');
      // Once its first hold is outside the window it no longer counts: two fresh refusals are both marked.
      await quietFleet(db, shops);
      await sql`UPDATE shop_credentials
        SET updated_at=clock_timestamp()-${REFUSAL_HOLD_MS + REFUSAL_FLEET_WINDOW_MS + 60_000}*interval '1 millisecond'
        WHERE shop_id=${chain.shopId}`.execute(db);
      expect([await refusedShop(c, shops), await refusedShop(c, shops)]).toEqual(['marked', 'marked']);
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('a re-held forced-refresh chain is exchangeable, and the exchange ends the chain', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      expect([await refusedShop(c, shops), await refusedShop(c, shops)]).toEqual(['marked', 'marked']);
      const chain = await installed(c);
      shops.push(chain.shopId);
      await forced(c, chain, '1');
      expect(await c.credentials.markAccessRejected({ ...chain, credentialVersion: '2' })).toBe('held');
      // The hold ends (its claim moves into the past with the rest of the row), the refresh after it stores
      // version 3, and its 401 re-holds the chain.
      await travel(db, [chain.shopId], REFUSAL_HOLD_MS + 1000);
      const began = await updatedAt(db, chain.shopId);
      await refresh(c, chain, 'chain-v3');
      expect(await c.credentials.markAccessRejected({ ...chain, credentialVersion: '3' })).toBe('held');
      expect(await updatedAt(db, chain.shopId)).toBe(began);
      // The merchant opening the app exchanges it like a reauth-required one.
      await exchange(c, chain, 'exchanged-v4');
      expect(await c.credentials.metadata(chain)).toMatchObject({
        state: 'active',
        credential_version: '4',
        forced_refresh_at: null,
      });
      // The chain ended: its next 401 is forced like any other version's.
      expect(await c.credentials.markAccessRejected({ ...chain, credentialVersion: '4' })).toBe('marked');
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('#936: a refresh stores after its claim lease lapsed, unless another holder took the claim over', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    const expire = (shopId: string) =>
      sql`UPDATE shop_credentials SET refresh_claim_until=clock_timestamp()-interval '1 second'
        WHERE shop_id=${shopId}`.execute(db);
    try {
      const slow = await installed(c, 10_000);
      shops.push(slow.shopId);
      const claim = await c.credentials.acquire({ ...slow, ...lease });
      if (claim.kind !== 'claimed') throw new Error(`Expected a claim, got ${claim.kind}`);
      // Shopify accepted the refresh (retiring the old refresh token) but answered after the lease ended.
      await expire(slow.shopId);
      expect(
        await c.credentials.replaceClaim({
          ...slow,
          claimId: claim.claimId,
          credentialVersion: '1',
          pair: pair('slow-v2'),
        }),
      ).toBe('replaced');
      expect(await c.credentials.metadata(slow)).toMatchObject({ state: 'active', credential_version: '2' });

      // Once another acquire claimed the lapsed lease, the first claim stores nothing; the new holder does.
      const raced = await installed(c, 10_000);
      shops.push(raced.shopId);
      const first = await c.credentials.acquire({ ...raced, ...lease });
      if (first.kind !== 'claimed') throw new Error(`Expected a claim, got ${first.kind}`);
      await expire(raced.shopId);
      const second = await c.credentials.acquire({ ...raced, ...lease });
      if (second.kind !== 'claimed') throw new Error(`Expected a claim, got ${second.kind}`);
      const store = (claimId: string, label: string) =>
        c.credentials.replaceClaim({ ...raced, claimId, credentialVersion: '1', pair: pair(label) });
      expect(await store(first.claimId, 'first-v2')).toBe('stale');
      expect(await store(second.claimId, 'second-v2')).toBe('replaced');
      expect(await store(second.claimId, 'again-v2')).toBe('stale');
      expect(await c.credentials.metadata(raced)).toMatchObject({ state: 'active', credential_version: '2' });
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('#936: a late store from one process after another stored, or after an exchange re-keyed, keeps their pair', async () => {
    const a = core(),
      b = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    const access = async (input: Awaited<ReturnType<typeof fixture>>) => {
      const usable = await b.credentials.readUsable({ ...input, minimumRemainingMs: 0 });
      return usable?.accessToken;
    };
    try {
      await quietFleet(db);
      // Process A claims and calls Shopify; its lease lapses, process B claims and stores first.
      const raced = await installed(a, 10_000);
      shops.push(raced.shopId);
      const first = await a.credentials.acquire({ ...raced, ...lease });
      if (first.kind !== 'claimed') throw new Error(`Expected a claim, got ${first.kind}`);
      await travel(db, [raced.shopId], lease.claimLeaseMs + 1000);
      const second = await b.credentials.acquire({ ...raced, ...lease });
      if (second.kind !== 'claimed') throw new Error(`Expected a claim, got ${second.kind}`);
      expect(
        await b.credentials.replaceClaim({
          ...raced,
          claimId: second.claimId,
          credentialVersion: '1',
          pair: pair('b'),
        }),
      ).toBe('replaced');
      expect(
        await a.credentials.replaceClaim({ ...raced, claimId: first.claimId, credentialVersion: '1', pair: pair('a') }),
      ).toBe('stale');
      expect(await a.credentials.metadata(raced)).toMatchObject({ state: 'active', credential_version: '2' });
      expect(await access(raced)).toBe('synthetic-access-b');

      // A held shop: process A claims its lapsed hold, then the merchant's exchange (process B) re-keys and installs.
      expect([await refusedShop(a, shops), await refusedShop(a, shops)]).toEqual(['marked', 'marked']);
      const heldInput = await installed(a, 60_000);
      shops.push(heldInput.shopId);
      const refused = await a.credentials.acquire({ ...heldInput, minimumRemainingMs: 300_000, claimLeaseMs: 10_000 });
      if (refused.kind !== 'claimed') throw new Error(`Expected a claim, got ${refused.kind}`);
      expect(
        await a.credentials.markRefusedReauthRequired({
          ...heldInput,
          claimId: refused.claimId,
          credentialVersion: '1',
        }),
      ).toBe('held');
      await travel(db, [heldInput.shopId], REFUSAL_HOLD_MS + 1000);
      const late = await a.credentials.acquire({ ...heldInput, ...lease });
      if (late.kind !== 'claimed') throw new Error(`Expected a claim, got ${late.kind}`);
      await exchange(b, heldInput, 'exchanged');
      expect(
        await a.credentials.replaceClaim({
          ...heldInput,
          claimId: late.claimId,
          credentialVersion: late.credentialVersion,
          pair: pair('late'),
        }),
      ).toBe('stale');
      expect(await a.credentials.metadata(heldInput)).toMatchObject({ state: 'active', credential_version: '2' });
      expect(await access(heldInput)).toBe('synthetic-access-exchanged');
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([a.close(), b.close(), db.destroy()]);
    }
  });

  it('a 401 in the last five minutes of a forced-refresh version forces one refresh; short-lived tokens never loop', async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      const input = await installed(c);
      shops.push(input.shopId);
      await forced(c, input, '1');
      // Version 2 was stored 56 minutes ago, within the bound, and its access token has 4 minutes left: app and
      // DB clocks may disagree near the end of its hour, so its 401 is an ordinary expiry, not Shopify rejecting
      // the pair.
      await ageStamp(db, input.shopId, FORCED_REFRESH_BOUND_MS - 4 * 60_000);
      await sql`UPDATE shop_credentials SET access_expires_at=clock_timestamp()+interval '4 minutes'
        WHERE shop_id=${input.shopId}`.execute(db);
      expect(await c.credentials.markAccessRejected({ ...input, credentialVersion: '2' })).toBe('marked');
      expect(await c.credentials.metadata(input)).toMatchObject({ state: 'active', credential_version: '2' });
      // The version that forced refresh stores is bounded as usual: its 401 trips the bound.
      await refresh(c, input, 'skew-v3');
      expect(await c.credentials.markAccessRejected({ ...input, credentialVersion: '3' })).toBe('reauth_required');
      // A pair Shopify issues with five minutes of life or less is not near the end of an hour: its 401 trips the
      // bound at once, so short-lived tokens cannot force a refresh on every 401.
      const short = await installed(c);
      shops.push(short.shopId);
      expect(await c.credentials.markAccessRejected({ ...short, credentialVersion: '1' })).toBe('marked');
      await refresh(c, short, 'short-v2', 4 * 60_000);
      expect(await c.credentials.markAccessRejected({ ...short, credentialVersion: '2' })).toBe('reauth_required');
      // With more than five minutes left it trips the bound as before (the two trips above aged out of the guard's
      // window, so it is not held).
      await quietFleet(db, shops);
      const other = await installed(c);
      shops.push(other.shopId);
      await forced(c, other, '1');
      await sql`UPDATE shop_credentials SET access_expires_at=clock_timestamp()+interval '6 minutes'
        WHERE shop_id=${other.shopId}`.execute(db);
      expect(await c.credentials.markAccessRejected({ ...other, credentialVersion: '2' })).toBe('reauth_required');
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it("a trip counts for other shops' guard decisions from when it was decided, however old its version", async () => {
    const c = core(),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      const tripped = await installed(c);
      shops.push(tripped.shopId);
      await forced(c, tripped, '1');
      // Version 2 was stored 50 minutes ago: still within the bound, but long before the guard's window.
      await travel(db, [tripped.shopId], 50 * 60_000);
      expect(await c.credentials.markAccessRejected({ ...tripped, credentialVersion: '2' })).toBe('reauth_required');
      // That mark is a fresh refusal: with it and one more, a third shop is held.
      expect(await refusedShop(c, shops)).toBe('marked');
      expect(await refusedShop(c, shops)).toBe('held');
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), db.destroy()]);
    }
  });

  it('serializes concurrent trips on different shops, so they never both count zero others', async () => {
    const worker = (name: string) =>
      createDurableCore(new Pool({ connectionString, application_name: name }), { credentialKeys: keys });
    const c = core(),
      first = worker('insignia-912-trip-a'),
      second = worker('insignia-912-trip-b'),
      blocker = new Pool({ connectionString, max: 1 }),
      db = await openTestDatabase();
    const shops: string[] = [];
    try {
      await quietFleet(db);
      expect(await refusedShop(c, shops)).toBe('marked');
      const a = await installed(c);
      const b = await installed(c);
      shops.push(a.shopId, b.shopId);
      await forced(c, a, '1');
      await forced(c, b, '1');
      // Holding SHARE on the table lets both trips lock their rows but stops each at its write. A trip that
      // holds the guard's lock exclusively makes the other wait for its decision; a shared one would let both
      // count only the refused shop.
      const client = await blocker.connect();
      let trips: Promise<string[]> | undefined;
      try {
        await client.query('BEGIN');
        await client.query('LOCK TABLE shop_credentials IN SHARE MODE');
        trips = Promise.all([
          first.credentials.markAccessRejected({ ...a, credentialVersion: '2' }),
          second.credentials.markAccessRejected({ ...b, credentialVersion: '2' }),
        ]);
        trips.catch(() => {});
        for (let waited = 0; ; waited += 50) {
          const waiting = await sql<{ count: string }>`SELECT count(*)::text AS count FROM pg_stat_activity
            WHERE application_name LIKE 'insignia-912-trip-%' AND wait_event_type='Lock'`.execute(db);
          if (waiting.rows[0]?.count === '2') break;
          if (waited > 10_000) throw new Error('The trips never both waited');
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await client.query('COMMIT');
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
      expect((await trips).sort()).toEqual(['held', 'reauth_required']);
    } finally {
      await quietFleet(db, shops).catch(() => {});
      await Promise.all([c.close(), first.close(), second.close(), blocker.end(), db.destroy()]);
    }
  });
});
