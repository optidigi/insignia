import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { createDurableCore } from '../src/index.js';
import { openTestDatabase } from './support/postgres.js';

const connectionString = process.env.DATABASE_URL;
const keys = { currentKeyId: 'synthetic-k1', keys: { 'synthetic-k1': Buffer.alloc(32, 43) } };
const GRANTED = 'read_products,write_products,unauthenticated_read_product_listings';

function pair(scopes: string | null) {
  return {
    accessToken: 'synthetic-access',
    refreshToken: 'synthetic-refresh',
    accessExpiresAt: new Date(Date.now() + 60_000),
    refreshExpiresAt: new Date(Date.now() + 86_400_000),
    scopes,
  };
}

async function installed(core: ReturnType<typeof createDurableCore>, scopes: string | null) {
  const shopId = randomUUID();
  const domain = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  await core.transactions.run((tx) => core.tenants.createShop(tx, { shopId, shopDomain: domain }));
  await core.credentials.install({ shopId, installationGeneration: '1', pair: pair(scopes) });
  return { shopId, installationGeneration: '1' };
}

describe('#962 Storefront access token storage', () => {
  it('reports the grant from the stored scopes and keeps the token encrypted on the credential row', async () => {
    const database = await openTestDatabase();
    const core = createDurableCore(new Pool({ connectionString }), { credentialKeys: keys });
    try {
      expect(await core.credentials.readStorefrontToken({ shopId: randomUUID(), installationGeneration: '1' })).toBe(
        null,
      );
      const without = await installed(core, 'read_products,write_products');
      expect(await core.credentials.readStorefrontToken(without)).toEqual({
        granted: false,
        token: null,
        expected: null,
      });
      const legacy = await installed(core, null);
      expect(await core.credentials.readStorefrontToken(legacy)).toMatchObject({ granted: false, token: null });

      const scope = await installed(core, GRANTED);
      const empty = await core.credentials.readStorefrontToken(scope);
      expect(empty).toEqual({ granted: true, token: null, expected: null });
      const before = await database
        .selectFrom('shop_credentials')
        .select(['updated_at', 'credential_version'])
        .where('shop_id', '=', scope.shopId)
        .executeTakeFirstOrThrow();
      expect(
        await core.credentials.replaceStorefrontToken({ ...scope, token: 'synthetic-storefront-1', expected: null }),
      ).toBe('stored');
      const first = await core.credentials.readStorefrontToken(scope);
      expect(first).toMatchObject({ granted: true, token: 'synthetic-storefront-1' });
      const row = await database
        .selectFrom('shop_credentials')
        .select(['storefront_envelope', 'updated_at', 'credential_version'])
        .where('shop_id', '=', scope.shopId)
        .executeTakeFirstOrThrow();
      expect(JSON.stringify(row.storefront_envelope)).not.toContain('synthetic-storefront-1');
      expect(row.storefront_envelope).toMatchObject({ v: 1, kid: 'synthetic-k1' });
      // Storing the token is not a credential write: refresh claims and the #790/#912 markers read updated_at.
      expect(row.updated_at).toEqual(before.updated_at);
      expect(row.credential_version).toBe(before.credential_version);

      // Compare-and-set: a writer that saw no token cannot overwrite one stored since.
      expect(
        await core.credentials.replaceStorefrontToken({ ...scope, token: 'synthetic-storefront-2', expected: null }),
      ).toBe('changed');
      expect(
        await core.credentials.replaceStorefrontToken({
          ...scope,
          token: 'synthetic-storefront-2',
          expected: first?.expected ?? null,
        }),
      ).toBe('stored');
      expect((await core.credentials.readStorefrontToken(scope))?.token).toBe('synthetic-storefront-2');
    } finally {
      await Promise.all([core.close(), database.destroy()]);
    }
  });

  it('reads a token sealed under an unavailable key as absent, so it can be replaced', async () => {
    const database = await openTestDatabase();
    const core = createDurableCore(new Pool({ connectionString }), { credentialKeys: keys });
    const rotated = createDurableCore(new Pool({ connectionString }), {
      credentialKeys: { currentKeyId: 'synthetic-k2', keys: { 'synthetic-k2': Buffer.alloc(32, 44) } },
    });
    try {
      const scope = await installed(core, GRANTED);
      await core.credentials.replaceStorefrontToken({ ...scope, token: 'synthetic-old-key', expected: null });
      const unreadable = await rotated.credentials.readStorefrontToken(scope);
      expect(unreadable).toMatchObject({ granted: true, token: null });
      expect(unreadable?.expected).not.toBeNull();
      expect(
        await rotated.credentials.replaceStorefrontToken({
          ...scope,
          token: 'synthetic-new-key',
          expected: unreadable?.expected ?? null,
        }),
      ).toBe('stored');
      expect((await rotated.credentials.readStorefrontToken(scope))?.token).toBe('synthetic-new-key');
    } finally {
      await Promise.all([core.close(), rotated.close(), database.destroy()]);
    }
  });

  it('erases the token on uninstall and on a new installation generation, and stores none for an inactive one', async () => {
    const database = await openTestDatabase();
    const core = createDurableCore(new Pool({ connectionString }), { credentialKeys: keys });
    try {
      const uninstalled = await installed(core, GRANTED);
      await core.credentials.replaceStorefrontToken({ ...uninstalled, token: 'synthetic-uninstalled', expected: null });
      expect(await core.transactions.run((tx) => core.tenants.deactivateCurrent(tx, uninstalled.shopId, '1'))).toBe(
        'deactivated',
      );
      const revoked = await database
        .selectFrom('shop_credentials')
        .select(['state', 'storefront_envelope'])
        .where('shop_id', '=', uninstalled.shopId)
        .executeTakeFirstOrThrow();
      expect(revoked).toEqual({ state: 'revoked', storefront_envelope: null });
      expect(await core.credentials.readStorefrontToken(uninstalled)).toBe(null);
      expect(
        await core.credentials.replaceStorefrontToken({ ...uninstalled, token: 'synthetic-late', expected: null }),
      ).toBe('inactive');
      expect(
        (
          await database
            .selectFrom('shop_credentials')
            .select('storefront_envelope')
            .where('shop_id', '=', uninstalled.shopId)
            .executeTakeFirstOrThrow()
        ).storefront_envelope,
      ).toBeNull();

      const reinstalled = await installed(core, GRANTED);
      await core.credentials.replaceStorefrontToken({
        ...reinstalled,
        token: 'synthetic-generation-1',
        expected: null,
      });
      await core.transactions.run((tx) => core.tenants.startInstallation(tx, reinstalled.shopId));
      const previous = await database
        .selectFrom('shop_credentials')
        .select(['state', 'storefront_envelope'])
        .where('shop_id', '=', reinstalled.shopId)
        .where('installation_generation', '=', '1')
        .executeTakeFirstOrThrow();
      expect(previous).toEqual({ state: 'revoked', storefront_envelope: null });
    } finally {
      await Promise.all([core.close(), database.destroy()]);
    }
  });

  it('leases token creation across processes: 10 minutes apart and at most 5 a UTC day', async () => {
    const database = await openTestDatabase();
    const core = createDurableCore(new Pool({ connectionString }), { credentialKeys: keys });
    try {
      const scope = await installed(core, GRANTED);
      const at = (iso: string) => new Date(iso);
      const claim = (now: Date, expected: unknown = null) =>
        core.credentials.claimStorefrontCreation({ ...scope, expected, now });
      const before = await database
        .selectFrom('shop_credentials')
        .select(['updated_at', 'credential_version'])
        .where('shop_id', '=', scope.shopId)
        .executeTakeFirstOrThrow();
      expect(await claim(at('2026-12-15T08:00:00Z'))).toBe('claimed');
      // Another process within the lease waits: it keeps the Admin check meanwhile.
      expect(await claim(at('2026-12-15T08:09:59Z'))).toBe('blocked');
      for (const time of ['08:10:00', '08:20:00', '08:30:00', '08:40:00'])
        expect(await claim(at(`2026-12-15T${time}Z`))).toBe('claimed');
      // The sixth attempt of the UTC day is refused, however long after the last.
      expect(await claim(at('2026-12-15T23:59:00Z'))).toBe('blocked');
      expect(await claim(at('2026-12-16T00:00:00Z'))).toBe('claimed');
      const row = await database
        .selectFrom('shop_credentials')
        .select(['storefront_attempted_at', 'storefront_attempts', 'updated_at', 'credential_version'])
        .where('shop_id', '=', scope.shopId)
        .executeTakeFirstOrThrow();
      expect(row).toMatchObject({ storefront_attempts: 1, ...before });
      expect(row.storefront_attempted_at).toEqual(at('2026-12-16T00:00:00Z'));

      // A token stored since the caller read the row: use that one instead of creating another.
      await core.credentials.replaceStorefrontToken({ ...scope, token: 'synthetic-stored', expected: null });
      expect(await claim(at('2026-12-16T01:00:00Z'))).toBe('changed');
      const stored = await core.credentials.readStorefrontToken(scope);
      expect(await claim(at('2026-12-16T01:00:00Z'), stored?.expected)).toBe('claimed');

      await core.transactions.run((tx) => core.tenants.deactivateCurrent(tx, scope.shopId, '1'));
      expect(await claim(at('2026-12-17T01:00:00Z'))).toBe('inactive');
    } finally {
      await Promise.all([core.close(), database.destroy()]);
    }
  });
});
