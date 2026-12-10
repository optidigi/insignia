import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { acceptQuote, type QuoteAuthorityPorts } from '@insignia/application';
import {
  admitCandidate,
  currencyExponent,
  issueLineSetV3,
  linearLineRecordsV3,
  verifyLineSetV3,
} from '@insignia/cart-authorization';
import { type Kysely, sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../src/client/database.js';
import { withTransaction } from '../src/client/database.js';
import { createDurableCore } from '../src/durable-core.js';
import { PgAcceptedQuoteRepository } from '../src/repositories/accepted-quote.js';
import { CONFIG_DRAFT_STORAGE_VERSION, createConfigRepositoryInternal } from '../src/repositories/config.js';
import { createPublicationRepository } from '../src/repositories/publication.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import { signLinesV3 } from './support/line-v3.js';
import { createTestShop, openTestDatabase } from './support/postgres.js';

describe.runIf(Boolean(process.env.DATABASE_URL))('accepted quote PostgreSQL authority', () => {
  let database: Kysely<Database>;
  beforeAll(async () => {
    database = await openTestDatabase();
  });
  afterAll(async () => {
    await database?.destroy();
  });

  async function effectiveFixture() {
    const { shopId, generation } = await createTestShop(database);
    const shopifyShopId = (BigInt(`0x${shopId.replaceAll('-', '').slice(0, 15)}`) + 1n).toString();
    await sql`UPDATE shops SET shopify_shop_id = ${shopifyShopId} WHERE shop_id = ${shopId}`.execute(database);
    const configId = randomUUID();
    const productId = randomUUID();
    const revisionId = randomUUID();
    const repository = createConfigRepositoryInternal(database);
    await repository.createConfig({
      shopId,
      configId,
      externalProductId: productId,
      draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
      draftValue: {},
    });
    const revision = await repository.createRevision({
      shopId,
      configId,
      revisionId,
      schemaVersion: 'm2-published-config-v1',
      publishedValue: {
        version: 'm2-published-config-v1',
        shopId,
        productId,
        revisionId,
        shopCurrency: 'USD',
        methods: [{ id: 'method' }],
        placements: [{ id: 'front', allowedMethodIds: ['method'], allowedStepIds: ['step'], logoLaterAllowed: false }],
        productionOptions: [],
        pricingRules: [
          {
            id: 'final-unit',
            scope: { kind: 'step', placementId: 'front', methodId: 'method', stepId: 'step' },
            role: 'unit',
            rate: { kind: 'fixed', amount: { shopDecimal: '0.01', presentmentOverrides: [] } },
          },
        ],
      },
    });
    const operationId = randomUUID();
    await withTransaction(database, async (transaction) => {
      await createPublicationRepository(transaction).request({
        shopId,
        configId,
        operationId,
        revisionId,
        installationGeneration: generation,
        expectedProjection: { synthetic: true },
      });
    });
    await withTransaction(database, async (transaction) => {
      expect(await createPublicationRepository(transaction).acknowledge(shopId, configId, operationId)).toBe(
        'acknowledged',
      );
    });
    await withTransaction(database, async (transaction) => {
      expect(
        await createPublicationRepository(transaction).observe({
          shopId,
          configId,
          operationId,
          projection: { synthetic: true },
        }),
      ).toBe('observed');
    });
    await withTransaction(database, async (transaction) => {
      expect(await createPublicationRepository(transaction).activate(shopId, configId, operationId)).toBe('activated');
    });
    const identity = await sql<{ authorization_generation: string; authorization_epoch: string }>`
      SELECT authorization_generation::text, authorization_epoch::text FROM installation_generations
      WHERE shop_id = ${shopId} AND generation = ${generation}::bigint`.execute(database);
    const authorizationGeneration = identity.rows[0]?.authorization_generation;
    const authorizationEpoch = Number(identity.rows[0]?.authorization_epoch);
    if (!authorizationGeneration || !Number.isInteger(authorizationEpoch)) throw new Error('missing 000300 identity');
    const keys = generateKeyPairSync('ed25519');
    const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const publicKeyFingerprint = createHash('sha256').update(publicKey).digest('hex');
    await sql`INSERT INTO signing_keys (shop_id, installation_generation, authorization_generation, key_id,
      public_key, public_key_fingerprint, private_envelope, wrapping_key_id, state, first_valid_day, last_valid_day)
      VALUES (${shopId}, ${generation}::bigint, ${authorizationGeneration}::uuid, 7,
        ${publicKey}, ${publicKeyFingerprint}, '{"v":1}'::jsonb, 'synthetic', 'active', 20000, 21000)`.execute(
      database,
    );
    return {
      shopId,
      shopifyShopId,
      generation,
      configId,
      productId,
      revisionId,
      operationId,
      contentHash: revision.contentHash,
      authorizationGeneration,
      authorizationEpoch,
      keys,
      publicKeyFingerprint,
    };
  }

  it('reads and validates the effective revision in one database statement', async () => {
    const value = await effectiveFixture();
    let statements = 0;
    const observed = database.withPlugin({
      transformQuery({ node }) {
        statements++;
        return node;
      },
      async transformResult({ result }) {
        return result;
      },
    });
    const repo = new PgAcceptedQuoteRepository(observed);
    expect(await repo.getEffective(value.shopId, value.productId)).toMatchObject({
      configId: value.configId,
      operationId: value.operationId,
      config: { revisionId: value.revisionId, revisionContentHash: value.contentHash },
    });
    expect(statements).toBe(1);
    expect(await repo.getEffective(value.shopId, randomUUID())).toBeNull();
    expect(await repo.getEffective(randomUUID(), value.productId)).toBeNull();
  });

  it('stores a non-metered quote, replays the same key, and forbids mutation', async () => {
    const value = await effectiveFixture();
    const quoteId = randomUUID();
    const setId = randomUUID();
    const acceptedDay = Math.floor(Date.UTC(2026, 8, 29) / 86400000);
    const effectiveRevisions = [
      {
        configId: value.configId,
        operationId: value.operationId,
        productId: value.productId,
        revisionId: value.revisionId,
        contentHash: value.contentHash,
      },
    ];
    const quote = {
      quoteId,
      schemaVersion: 'm4-accepted-quote-v1',
      shopId: value.shopId,
      installationGeneration: value.generation,
      authorizationGeneration: value.authorizationGeneration,
      authorizationEpoch: value.authorizationEpoch,
      acceptedAt: '2026-09-29T12:00:00.000Z',
      acceptedDate: '2026-09-29',
      acceptedDay,
      validThroughDay: acceptedDay + 2,
      country: 'US',
      marketId: '42',
      shopCurrency: 'USD',
      shopTimezone: 'America/New_York',
      presentmentCurrency: 'USD',
      presentmentExponent: 2,
      policyVersion: 'test',
      recognizedPolicyId: 'synthetic',
      trial: false,
      qualifyingUsageDisposition: 'NOT_METERED',
      effectiveRevisions,
      economics: {
        customizedQuantity: 2,
        totalMinor: '2001',
        lines: [
          { lineIndex: 0, variantId: '1', quantity: 1, unitPriceMinor: '1001', lineTotalMinor: '1001' },
          { lineIndex: 1, variantId: '2', quantity: 1, unitPriceMinor: '1000', lineTotalMinor: '1000' },
        ],
      },
    };
    const signedHeader = {
      keyId: 7,
      generationHex: value.authorizationGeneration.replaceAll('-', ''),
      epoch: value.authorizationEpoch,
      quoteHex: quoteId.replaceAll('-', ''),
      setHex: setId.replaceAll('-', ''),
      currency: 'USD',
      exponent: 2,
      country: 'US',
      marketId: '42',
      validThroughDay: acceptedDay + 2,
    };
    const signedMembers = [
      { index: 0, variantId: '1', unitMinor: '1001' },
      { index: 1, variantId: '2', unitMinor: '1000' },
    ];
    const authorization = {
      setId,
      keyId: 7,
      publicKeyFingerprint: value.publicKeyFingerprint,
      firstValidDay: 20000,
      lastValidDay: 21000,
      validThroughDay: acceptedDay + 2,
      ...signLinesV3(signedHeader, signedMembers, value.keys.privateKey),
    };
    const input = {
      shopId: value.shopId,
      installationGeneration: value.generation,
      authorizationGeneration: value.authorizationGeneration,
      authorizationEpoch: value.authorizationEpoch,
      idempotencyKey: 'same-command',
      requestDigest: 'a'.repeat(64),
      effectiveRevisions,
    };
    const repo = new PgAcceptedQuoteRepository(database);
    expect(await repo.getActive(value.shopId, value.generation)).toMatchObject({
      shopifyShopGid: `gid://shopify/Shop/${value.shopifyShopId}`,
      authorizationGeneration: value.authorizationGeneration,
      authorizationEpoch: value.authorizationEpoch,
    });
    expect(await repo.getEffective(value.shopId, value.productId)).toMatchObject({
      configId: value.configId,
      operationId: value.operationId,
      config: { revisionId: value.revisionId, revisionContentHash: value.contentHash },
    });
    let signed = 0;
    const results = await Promise.all([
      repo.accept(input, async () => {
        signed++;
        await expect(
          database.transaction().execute(async (other) => {
            await sql`SET LOCAL lock_timeout = '200ms'`.execute(other);
            await sql`UPDATE installation_generations SET authorization_epoch = ${value.authorizationEpoch + 1}
              WHERE shop_id = ${value.shopId} AND generation = ${value.generation}::bigint`.execute(other);
          }),
        ).rejects.toThrow(/lock timeout/);
        return { quote, authorization };
      }),
      repo.accept(input, async () => {
        signed++;
        return { quote, authorization };
      }),
    ]);
    expect(signed).toBe(1);
    expect(results[0]).toEqual(results[1]);
    expect(await repo.findCompleted(input)).toEqual(results[0]);
    const wrongKey = generateKeyPairSync('ed25519');
    await expect(
      repo.accept({ ...input, idempotencyKey: 'wrong-signer' }, async () => ({
        quote,
        authorization: { ...authorization, ...signLinesV3(signedHeader, signedMembers, wrongKey.privateKey) },
      })),
    ).rejects.toThrow(/signature does not match active durable key/);
    await expect(
      repo.accept({ ...input, idempotencyKey: 'wrong-fingerprint' }, async () => ({
        quote,
        authorization: { ...authorization, publicKeyFingerprint: 'a'.repeat(64) },
      })),
    ).rejects.toThrow(/signer does not match active durable key/);
    await sql`UPDATE signing_keys SET state='retiring', retired_at=clock_timestamp(), private_envelope=NULL, wrapping_key_id=NULL
      WHERE shop_id=${value.shopId} AND key_id=7`.execute(database);
    expect(await repo.findCompleted(input)).toEqual(results[0]);
    await sql`UPDATE signing_keys SET state='revoked', revoked_at=clock_timestamp(),
      revocation_command_key='emergency-test', revocation_reason='test'
      WHERE shop_id=${value.shopId} AND key_id=7`.execute(database);
    await expect(repo.findCompleted(input)).rejects.toThrow(/revoked signing key/);
    await expect(repo.accept(input, async () => ({ quote, authorization }))).rejects.toThrow(/revoked signing key/);
    // Restore only this isolated fixture to exercise the separate epoch race below.
    // Revocation is final in production (identity trigger); the fixture bypasses it as schema owner.
    await sql`ALTER TABLE signing_keys DISABLE TRIGGER signing_key_identity_guard`.execute(database);
    await sql`UPDATE signing_keys SET state='retiring', revoked_at=NULL,
      revocation_command_key=NULL, revocation_reason=NULL
      WHERE shop_id=${value.shopId} AND key_id=7`.execute(database);
    await sql`ALTER TABLE signing_keys ENABLE TRIGGER signing_key_identity_guard`.execute(database);
    await expect(
      repo.accept({ ...input, idempotencyKey: 'wrong-set-metadata' }, async () => ({
        quote: { ...quote, quoteId: randomUUID() },
        authorization,
      })),
    ).rejects.toThrow(/header does not match immutable quote/);
    const otherQuoteId = randomUUID();
    await expect(
      repo.accept({ ...input, idempotencyKey: 'wrong-member-metadata' }, async () => ({
        quote: { ...quote, quoteId: otherQuoteId },
        authorization: {
          ...authorization,
          ...signLinesV3(
            { ...signedHeader, quoteHex: otherQuoteId.replaceAll('-', '') },
            [
              { index: 0, variantId: '1', unitMinor: '1001' },
              { index: 1, variantId: '2', unitMinor: '999' },
            ],
            value.keys.privateKey,
          ),
        },
      })),
    ).rejects.toThrow(/member does not match/);
    await expect(
      repo.accept({ ...input, requestDigest: 'b'.repeat(64) }, async () => ({ quote, authorization })),
    ).rejects.toThrow(/idempotency digest conflict/);
    await expect(
      sql`UPDATE accepted_quotes SET total_minor = 1 WHERE quote_id = ${quoteId}::uuid`.execute(database),
    ).rejects.toThrow();
    await expect(
      sql`DELETE FROM accepted_quotes WHERE quote_id = ${quoteId}::uuid`.execute(database),
    ).rejects.toThrow();
    await expect(
      sql`UPDATE quote_authorization_sets SET key_id = 'other' WHERE set_id = ${setId}::uuid`.execute(database),
    ).rejects.toThrow();
    await expect(
      sql`DELETE FROM quote_authorization_sets WHERE set_id = ${setId}::uuid`.execute(database),
    ).rejects.toThrow();
    const blockerPool = new Pool({ connectionString: process.env.DATABASE_URL });
    const blocker = await blockerPool.connect();
    const directQuote = { ...quote, quoteId: randomUUID() };
    let replay: Promise<unknown> | undefined;
    let directInsert: Promise<unknown> | undefined;
    let directSetInsert: Promise<unknown> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        'SELECT authorization_epoch FROM installation_generations WHERE shop_id = $1 AND generation = $2::bigint FOR UPDATE',
        [value.shopId, value.generation],
      );
      const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
      if (blockerPid === undefined || !Number.isInteger(blockerPid)) throw new Error('missing blocker backend PID');
      replay = repo.findCompleted(input);
      void replay.catch(() => {});
      directInsert = sql`
        /* m4_002_direct_guard_race */
        INSERT INTO accepted_quotes (quote_id, shop_id, installation_generation, authorization_generation,
          authorization_epoch, idempotency_key, request_digest, schema_version, accepted_at, accepted_date,
          accepted_day, valid_through_day, country, market_id, shop_currency, shop_timezone,
          presentment_currency, presentment_exponent, policy_version, recognized_policy_id,
          trial, qualifying_usage_disposition, customized_quantity, total_minor, quote_value)
        VALUES (${directQuote.quoteId}::uuid, ${directQuote.shopId}, ${directQuote.installationGeneration}::bigint,
          ${directQuote.authorizationGeneration}::uuid, ${directQuote.authorizationEpoch}::bigint,
          'direct-race', ${'d'.repeat(64)}, ${directQuote.schemaVersion}, ${directQuote.acceptedAt}::timestamptz,
          ${directQuote.acceptedDate}::date, ${directQuote.acceptedDay}, ${directQuote.validThroughDay},
          ${directQuote.country}, ${directQuote.marketId}::numeric, ${directQuote.shopCurrency},
          ${directQuote.shopTimezone}, ${directQuote.presentmentCurrency}, ${directQuote.presentmentExponent},
          ${directQuote.policyVersion}, ${directQuote.recognizedPolicyId}, ${directQuote.trial},
          ${directQuote.qualifyingUsageDisposition}, ${directQuote.economics.customizedQuantity},
          ${directQuote.economics.totalMinor}::numeric, ${JSON.stringify(directQuote)}::jsonb)`.execute(database);
      void directInsert.catch(() => {});
      directSetInsert = sql`
        /* m4_002_set_guard_race */
        INSERT INTO quote_authorization_sets (set_id, quote_id, shop_id, installation_generation,
          authorization_generation, authorization_epoch, key_id, public_key_fingerprint,
          first_valid_day, last_valid_day, valid_through_day, envelope_carrier, member_carriers)
        VALUES (${randomUUID()}::uuid, ${quoteId}::uuid, ${value.shopId}, ${value.generation}::bigint,
          ${value.authorizationGeneration}::uuid, ${value.authorizationEpoch}::bigint,
          ${authorization.keyId}, ${authorization.publicKeyFingerprint}, ${authorization.firstValidDay},
          ${authorization.lastValidDay}, ${authorization.validThroughDay}, ${authorization.envelopeCarrier},
          ${JSON.stringify(authorization.members)}::jsonb)`.execute(database);
      void directSetInsert.catch(() => {});
      // Observe each query waiting in the blocker chain ending at our row holder.
      // The epoch update then wins before replay or either insert reads that row.
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const activity = await sql<{
          pid: number;
          blockers: number[];
          replay: boolean;
          quote: boolean;
          authorization_set: boolean;
        }>`
          SELECT pid, pg_blocking_pids(pid) AS blockers,
            query LIKE '%SELECT q.request_digest, q.authorization_generation%' AS replay,
            query LIKE '%m4_002_direct_guard_race%' AS quote,
            query LIKE '%m4_002_set_guard_race%' AS authorization_set
          FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`.execute(database);
        const rows = activity.rows;
        const byPid = new Map(rows.map((row) => [row.pid, row]));
        const reachesHolder = (pid: number, seen = new Set<number>()): boolean => {
          if (pid === blockerPid) return true;
          if (seen.has(pid)) return false;
          seen.add(pid);
          return byPid.get(pid)?.blockers.some((next) => reachesHolder(next, seen)) ?? false;
        };
        const replayWaiters = rows.filter((row) => row.replay);
        const quoteWaiters = rows.filter((row) => row.quote);
        const setWaiters = rows.filter((row) => row.authorization_set);
        if (
          replayWaiters.length === 1 &&
          quoteWaiters.length === 1 &&
          setWaiters.length === 1 &&
          [replayWaiters[0], quoteWaiters[0], setWaiters[0]].every((row) => row !== undefined && reachesHolder(row.pid))
        ) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      await blocker.query(
        'UPDATE installation_generations SET authorization_epoch = $1 WHERE shop_id = $2 AND generation = $3::bigint',
        [value.authorizationEpoch + 1, value.shopId, value.generation],
      );
      await blocker.query('COMMIT');
      await expect(replay).rejects.toThrow(/revoked authorization identity/);
      await expect(directInsert).rejects.toThrow(/installation fence/);
      await expect(directSetInsert).rejects.toThrow(/installation fence/);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      await blockerPool.end();
    }
    // A caller may have read the old tenant epoch before a revocation. The replay query
    // must compare with the current installation row, not just that stale caller value.
    await expect(repo.findCompleted(input)).rejects.toThrow(/revoked authorization identity/);
    await expect(
      sql`INSERT INTO quote_authorization_sets (set_id, quote_id, shop_id, installation_generation,
        authorization_generation, authorization_epoch, key_id, public_key_fingerprint,
        first_valid_day, last_valid_day, valid_through_day, envelope_carrier, member_carriers)
      VALUES (${randomUUID()}::uuid, ${quoteId}::uuid, ${value.shopId}, ${value.generation}::bigint,
        ${value.authorizationGeneration}::uuid, ${value.authorizationEpoch}::bigint,
        ${authorization.keyId}, ${authorization.publicKeyFingerprint}, ${authorization.firstValidDay},
        ${authorization.lastValidDay}, ${authorization.validThroughDay}, ${authorization.envelopeCarrier},
        ${JSON.stringify(authorization.members)}::jsonb)`.execute(database),
    ).rejects.toThrow(/installation fence/);
    await expect(repo.accept(input, async () => ({ quote, authorization }))).rejects.toThrow(
      /installation authorization fence/,
    );
    const advanced = { ...input, authorizationEpoch: value.authorizationEpoch + 1 };
    await expect(repo.findCompleted(advanced)).rejects.toThrow(/revoked authorization identity/);
    await expect(
      repo.accept(advanced, async () => {
        signed++;
        return { quote, authorization };
      }),
    ).rejects.toThrow(/revoked authorization identity/);
    expect(signed).toBe(1);
    await withTransaction(database, async (transaction) => {
      await createTenantRepository(transaction).startInstallation(transaction, value.shopId);
    });
    await expect(
      repo.accept({ ...input, idempotencyKey: 'after-reinstall' }, async () => ({ quote, authorization })),
    ).rejects.toThrow(/inactive tenant/);
  });

  it('acquires catalog credentials during acceptance and persists the exact signed Lean unit price', async () => {
    const value = await effectiveFixture();
    const credentialKeys = { currentKeyId: 'accept-test', keys: { 'accept-test': Buffer.alloc(32, 29) } };
    const core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL }), { credentialKeys });
    // A separate real connection models the production catalog credential boundary.
    // Bound lock waits so a cross-transaction lock cycle fails instead of hanging CI.
    const catalogCore = createDurableCore(
      new Pool({
        connectionString: process.env.DATABASE_URL,
        options: '-c lock_timeout=500ms -c statement_timeout=2000ms',
      }),
      { credentialKeys },
    );
    await catalogCore.credentials.install({
      shopId: value.shopId,
      installationGeneration: value.generation,
      pair: {
        accessToken: 'synthetic-catalog-access',
        refreshToken: 'synthetic-catalog-refresh',
        accessExpiresAt: new Date(Date.now() + 3600000),
        refreshExpiresAt: new Date(Date.now() + 86400000),
        scopes: 'read_products',
      },
    });
    let credentialReads = 0;
    const now = new Date('2026-11-01T05:30:00.000Z');
    const keys = value.keys;
    const group = {
      version: 'm2-customization-group-v1' as const,
      shopId: value.shopId,
      productId: value.productId,
      configRevisionId: value.revisionId,
      revisionContentHash: value.contentHash,
      design: {
        placements: [
          {
            placementId: 'front',
            methodId: 'method',
            stepId: 'step',
            artwork: { kind: 'revision' as const, revisionId: 'art' },
          },
        ],
        options: [],
      },
      variants: [{ variantId: '700', quantity: 2 }],
    };
    const request = {
      shopId: value.shopId,
      installationGeneration: value.generation,
      idempotencyKey: randomUUID(),
      country: 'US',
      marketId: '42',
      groups: [{ group }],
      capacity: { ordinaryLineCount: 0, inputBytes: 1000 },
    };
    let signatures = 0;
    const ports = {
      clock: () => now,
      ids: { quoteId: randomUUID },
      tenant: {
        getActive: async (shopId: string, installationGeneration: string) => {
          const scope = await core.tenants.getActiveAuthorizationScope({ shopId, installationGeneration });
          return (
            scope && {
              shopId: scope.shopId,
              installationGeneration: scope.installationGeneration,
              shopifyShopGid: `gid://shopify/Shop/${scope.shopifyShopId}`,
              authorizationGeneration: scope.authorizationGeneration,
              authorizationEpoch: scope.authorizationEpoch,
            }
          );
        },
      },
      shop: {
        getContext: async () => ({
          shopId: value.shopId,
          installationGeneration: value.generation,
          shopifyShopGid: `gid://shopify/Shop/${value.shopifyShopId}`,
          currency: 'USD',
          timezone: 'America/New_York',
        }),
      },
      entitlement: {
        getFresh: async () => ({
          active: true,
          freshness: 'fresh' as const,
          recognizedPolicyId: 'synthetic',
          policyVersion: 'synthetic-v1',
          trial: true,
          qualifyingUsageDisposition: 'NOT_METERED' as const,
        }),
      },
      publication: { getEffective: core.acceptedQuotes.getEffective },
      artwork: {
        readUsability: async (input: {
          shopId: string;
          installationGeneration: string;
          shopTimezone: string;
          choices: readonly { kind: 'revision' | 'deferred'; id: string }[];
        }) => {
          expect(input.shopId).toBe(value.shopId);
          expect(input.installationGeneration).toBe(value.generation);
          expect(input.shopTimezone).toBe('America/New_York');
          expect(input.choices).toEqual([{ kind: 'revision', id: 'art' }]);
          return input.choices.map((choice) => ({
            ...choice,
            shopId: input.shopId,
            installationGeneration: input.installationGeneration,
            status: 'usable' as const,
            lastFullyUsableLocalDay: 20760,
            observedAt: now.toISOString(),
          }));
        },
      },
      catalog: {
        resolveVariantContext: async () => {
          return [
            {
              shopId: value.shopId,
              installationGeneration: value.generation,
              productId: value.productId,
              variantId: '700',
              productIdVerified: true as const,
              context: { country: 'US' },
              amount: '0.00',
              currencyCode: 'USD',
              sourceApiVersion: '2026-07',
              observedAt: now.toISOString(),
              freshUntil: new Date(now.getTime() + 300000).toISOString(),
              correlation: { requestId: null },
            },
          ];
        },
      },
      currency: { exponent: (code: string) => currencyExponent(code) ?? null },
      leanContext: {
        assertSupported: async (target: {
          country: string;
          marketId: string;
          currency: string;
          shopCurrency: string;
        }) => {
          expect(target).toMatchObject({ country: 'US', marketId: '42', currency: 'USD', shopCurrency: 'USD' });
        },
      },
      // Release evidence remains synthetic in this persistence fixture, but readiness
      // crosses the real catalog credential boundary used during production acceptance.
      readiness: {
        assertReady: async () => {
          const credential = await catalogCore.credentials.acquire({
            shopId: value.shopId,
            installationGeneration: value.generation,
            minimumRemainingMs: 0,
            claimLeaseMs: 10000,
          });
          expect(credential).toMatchObject({ kind: 'usable', accessToken: 'synthetic-catalog-access' });
          credentialReads++;
        },
      },
      authorization: {
        admit: ({ economics, capacity }: Parameters<QuoteAuthorityPorts['authorization']['admit']>[0]) => {
          const lines = economics.lines.map((line) => ({ index: line.lineIndex, quantity: line.quantity }));
          const decision = admitCandidate(lines, { ordinaryLineHint: capacity.ordinaryLineCount });
          if (decision.status !== 'ADMIT') throw new Error(`candidate rejected: ${decision.reason}`);
        },
        issue: async ({ quote }: Parameters<QuoteAuthorityPorts['authorization']['issue']>[0]) => {
          const setId = randomUUID();
          const records = linearLineRecordsV3(quote.economics);
          const issued = await issueLineSetV3(
            {
              keyId: 7,
              generationHex: quote.authorizationGeneration.replaceAll('-', ''),
              epoch: quote.authorizationEpoch,
              quoteHex: quote.quoteId.replaceAll('-', ''),
              setHex: setId.replaceAll('-', ''),
              currency: quote.presentmentCurrency,
              exponent: quote.presentmentExponent,
              country: quote.country,
              marketId: quote.marketId,
              validThroughDay: quote.validThroughDay,
            },
            records,
            quote.acceptedDay,
            {
              signWholeQuote: async (input) => {
                signatures++;
                return {
                  keyId: input.keyId,
                  publicKeyFingerprint: value.publicKeyFingerprint,
                  firstValidDay: 20000,
                  lastValidDay: 21000,
                  signature: sign(null, input.message, keys.privateKey),
                };
              },
            },
          );
          return {
            setId,
            keyId: issued.keyId,
            publicKeyFingerprint: issued.publicKeyFingerprint,
            firstValidDay: 20000,
            lastValidDay: 21000,
            validThroughDay: quote.validThroughDay,
            envelopeCarrier: issued.prefix,
            members: issued.carriers.map((carrier, lineIndex) => ({ lineIndex, carrier })),
          };
        },
      },
      store: core.acceptedQuotes,
    };
    try {
      const accepted = await acceptQuote(request, ports);
      expect(accepted.quote.economics.groups[0]?.customizationUnitMinor).toBe('1');
      expect(accepted.quote.economics.totalMinor).toBe('2');
      expect(accepted.quote.economics.lines.map((line) => line.unitPriceMinor)).toEqual(['1']);
      const verified = verifyLineSetV3(
        accepted.authorization.members.map((item) => item.carrier),
        keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32),
      );
      expect(verified.records).toEqual([
        { index: 0, variantId: accepted.quote.economics.lines[0]?.variantId, unitMinor: '1' },
      ]);
      const persisted = await sql<{ quote_value: unknown; envelope_carrier: string; member_carriers: unknown }>`
        SELECT q.quote_value, a.envelope_carrier, a.member_carriers FROM accepted_quotes q
        JOIN quote_authorization_sets a ON a.quote_id = q.quote_id
        WHERE q.quote_id = ${accepted.quote.quoteId}::uuid`.execute(database);
      expect(persisted.rows).toHaveLength(1);
      expect(persisted.rows[0]?.quote_value).toEqual(accepted.quote);
      expect(accepted.quote.economics.version).toBe('m4-quote-economics-v1');
      expect(JSON.stringify(persisted.rows[0]?.quote_value)).not.toContain('"art"');
      expect(persisted.rows[0]?.envelope_carrier).toBe(accepted.authorization.envelopeCarrier);
      expect(persisted.rows[0]?.member_carriers).toEqual(accepted.authorization.members);
      expect(await acceptQuote(request, ports)).toEqual(accepted);
      expect(signatures).toBe(1);
      expect(credentialReads).toBeGreaterThan(0);
      if (process.env.M4_PERSISTED_VECTOR_OUTPUT) {
        const vector = {
          schemaVersion: 'm4-002-pg-persisted-vector-v1',
          provenance:
            'synthetic PostgreSQL 18 accepted-quote test; exact persisted carriers and signed allocation verified',
          quoteId: accepted.quote.quoteId,
          setId: accepted.authorization.setId,
          quoteSha256: createHash('sha256').update(JSON.stringify(accepted.quote)).digest('hex'),
          quote: accepted.quote,
          quoteEconomicsVersion: accepted.quote.economics.version,
          totalMinor: accepted.quote.economics.totalMinor,
          lineUnitMinor: accepted.quote.economics.lines.map((line) => line.unitPriceMinor),
          functionVector: {
            name: 'pg_persisted_lean_unit_price',
            header: verified.header,
            records: verified.records,
            prefix: accepted.authorization.envelopeCarrier,
            carriers: accepted.authorization.members.map((member) => member.carrier),
            publicHex: keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'),
            ordinaryLines: 0,
            acceptedDate: accepted.quote.acceptedDate,
            firstValidDay: accepted.authorization.firstValidDay,
            lastValidDay: accepted.authorization.lastValidDay,
          },
        };
        writeFileSync(process.env.M4_PERSISTED_VECTOR_OUTPUT, `${JSON.stringify(vector, null, 2)}\n`);
      }
    } finally {
      await Promise.all([core.close(), catalogCore.close()]);
    }
  });
});
