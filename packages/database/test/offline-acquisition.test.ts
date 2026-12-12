import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { createDurableCore, MissingCredentialKeyError } from '../src/index.js';
import {
  ACQUISITION_UNRESOLVED_GRACE_MS,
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

/** Ages every row the fleet guard would count out of its window, so each case starts from zero others. */
async function quietFleet(db: Awaited<ReturnType<typeof openTestDatabase>>, shopIds?: string[]) {
  await sql`
    UPDATE shop_credentials SET updated_at=updated_at-${2 * REFUSAL_FLEET_WINDOW_MS}*interval '1 millisecond'
    WHERE updated_at>clock_timestamp()-${2 * REFUSAL_FLEET_WINDOW_MS}*interval '1 millisecond'
      AND state IN ('reauth-required','refresh-in-progress')
      AND (${shopIds ?? null}::text[] IS NULL OR shop_id=ANY(${shopIds ?? null}::text[]))`.execute(db);
}

describe('#790 fleet guard for undocumented refresh refusals', () => {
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
