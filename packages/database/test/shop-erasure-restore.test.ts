import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ARTWORK_POLICY } from '@insignia/application';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HOLD, removeStagedExclusions, type SnapshotObject } from '../../../scripts/operations/backup.mts';
import { replayExpiry } from '../../../scripts/operations/backup-expiry.mts';
import { clearRestoredWebhookJobs } from '../../../scripts/privacy/restore-webhook-queue.mts';
import { runShopErasureRehearsal } from '../../../test-fixtures/shop-erasure-operator/admit.mts';
import {
  exportFixtureExclusions,
  importFixtureExclusions,
  writeFixtureExclusions,
} from '../../../test-fixtures/shop-erasure-operator/restore-exclusions.mts';
import { validateRestoreScratch } from '../../../test-fixtures/shop-erasure-operator/restore-scratch.mts';
import { createDatabase } from '../src/client/database.js';
import { createArtworkRepository } from '../src/repositories/artwork.js';
import { createCustomerPrivacyRepository } from '../src/repositories/customer-privacy.js';
import { createShopifyWebhookRepository } from '../src/repositories/shopify-webhooks.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import { createUninstallPrivacyRepository } from '../src/repositories/uninstall-privacy.js';
import { openTestDatabase } from './support/postgres.js';

const fixtureUrl = new URL(process.env.DATABASE_URL ?? 'postgres://invalid');
const isolated =
  process.env.SHOP_ERASURE_RESTORE_REHEARSAL === '1' &&
  fixtureUrl.searchParams.get('host')?.includes('/insignia-isolated-pg-') &&
  /^[0-9a-f]{64}$/.test(fixtureUrl.password) &&
  fixtureUrl.pathname === '/insignia_local';
const operator = 'insignia_fixture_restore_operator';
const webhookQueue = 'insignia.shopify-webhook.v1';

describe.runIf(Boolean(isolated))('operator shop erasure restore', { timeout: 60_000 }, () => {
  let db: Awaited<ReturnType<typeof openTestDatabase>>;
  let ownerPool: Pool;
  const operatorPassword = randomBytes(32).toString('hex');

  beforeAll(async () => {
    db = await openTestDatabase();
    ownerPool = new Pool({ connectionString: fixtureUrl.href, max: 1 });
    await ownerPool.query(`
      CREATE ROLE ${operator} LOGIN PASSWORD '${operatorPassword}';
      GRANT USAGE ON SCHEMA shop_erasure_operator TO ${operator};
      GRANT EXECUTE ON FUNCTION shop_erasure_operator.request(uuid) TO ${operator};
    `);
  });
  afterAll(async () => {
    await db?.destroy();
    await ownerPool?.end();
  });

  async function fixture(beforeCallback: () => void) {
    const shopId = randomUUID();
    const shopDomain = `synthetic-${shopId}.myshopify.com`;
    const shopifyShopId = BigInt(`0x${randomBytes(6).toString('hex')}`).toString();
    const tenant = createTenantRepository(db);
    const webhooks = createShopifyWebhookRepository(db);
    const receive = (topic: 'app/uninstalled' | 'shop/redact', uninstallCapabilityDigest?: string) =>
      webhooks.receive({
        topic,
        shopDomain,
        apiVersion: '2026-10',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        uninstallCapabilityDigest,
        rawBody: Buffer.from(
          JSON.stringify(
            topic === 'app/uninstalled'
              ? { id: shopifyShopId, myshopify_domain: shopDomain }
              : { shop_id: shopifyShopId, shop_domain: shopDomain },
          ),
        ),
      });
    const external = (n: number) => `gid://shopify/AppInstallation/${n}`;
    const uninstall = async (generation: number) => {
      const digest = randomBytes(32).toString('hex');
      await ownerPool.query(
        `INSERT INTO uninstall_destinations(capability_digest,shop_id,installation_generation,external_installation_id,state)
          VALUES($1,$2,$3,$4,'prepared')`,
        [digest, shopId, generation, external(generation)],
      );
      await ownerPool.query(
        "UPDATE uninstall_destinations SET state='dispatched',dispatched_at=clock_timestamp() WHERE capability_digest=$1",
        [digest],
      );
      const inbox = await receive('app/uninstalled', digest);
      expect(await webhooks.processUninstall(inbox.id)).toBe('deactivated');
      return inbox.id;
    };
    await db
      .transaction()
      .execute((tx) =>
        tenant.createShop(tx, { shopId, shopDomain, shopifyShopId, externalInstallationId: external(1) }),
      );
    await uninstall(1);
    await db.transaction().execute((tx) => tenant.startInstallation(tx, shopId, external(2)));
    const inbox = await receive('shop/redact');
    expect(await createCustomerPrivacyRepository(db).processInbox(inbox.id)).toMatchObject({
      kind: 'SHOP_ERASURE_BLOCKED',
    });
    beforeCallback();
    const proof = await uninstall(2);
    await ownerPool.query(
      `UPDATE installation_generations SET activated_at=activated_at-interval '49 hours',
        deactivated_at=deactivated_at-interval '49 hours' WHERE shop_id=$1 AND generation=2`,
      [shopId],
    );
    await createUninstallPrivacyRepository(db).recoverPending(1000);
    await ownerPool.query(
      "INSERT INTO method_catalog(shop_id,method_id,name) VALUES($1,gen_random_uuid(),'Synthetic method')",
      [shopId],
    );
    return { shopId, shopDomain, shopifyShopId, request: inbox.id, proof };
  }

  async function approve(f: Awaited<ReturnType<typeof fixture>>, ttl = 60_000) {
    const approvalId = randomUUID();
    const row = (
      await ownerPool.query('SELECT shop_erasure_operator.preflight($1,$2) AS evidence', [f.request, f.proof])
    ).rows[0];
    await ownerPool.query(
      `SELECT shop_erasure_operator.approve($1,$2,$3,$4,$5,$6,$7,$8,$9,
         clock_timestamp()+$10::int*interval '1 ms',100,3000,5000)`,
      [
        approvalId,
        randomUUID(),
        operator,
        f.request,
        f.proof,
        row.evidence.digest,
        randomBytes(32).toString('hex'),
        {
          backupDisposition: 'DISPOSABLE',
          objectCustody: 'DISPOSABLE',
          legalHold: 'CLEAR',
          restorePreflight: 'ISOLATED_PASSED',
        },
        row.evidence.counts,
        ttl,
      ],
    );
    return approvalId;
  }

  async function requestApproval(approval: string) {
    const url = new URL(fixtureUrl);
    url.username = operator;
    url.password = operatorPassword;
    const pool = new Pool({ connectionString: url.href, max: 1 });
    try {
      expect(
        (await pool.query('SELECT shop_erasure_operator.request($1) AS result', [approval])).rows[0]?.result,
      ).toMatchObject({ kind: 'APPROVAL_REQUESTED', approvalId: approval });
    } finally {
      await pool.end();
    }
  }

  it('replays a committed, expired decision from a real pre-erasure backup under HOLD', async () => {
    const scratch = process.env.INSIGNIA_SHOP_RESTORE_SCRATCH;
    if (!scratch) throw new Error('Restore scratch must be allocated by the fixture launcher');
    await validateRestoreScratch(scratch);
    const root = scratch;
    expect(readdirSync(root)).toEqual([]);
    const checkout = new URL('../../../', import.meta.url);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
      INSIGNIA_PG_BIN: process.env.INSIGNIA_PG_BIN,
      PGHOST: fixtureUrl.searchParams.get('host') ?? '',
      PGUSER: fixtureUrl.username,
      PGPASSWORD: fixtureUrl.password,
      PGDATABASE: 'insignia_local',
    };
    const run = (binary: string, args: string[], database = 'insignia_local') =>
      execFileSync(binary, args, {
        cwd: checkout,
        env: { ...env, PGDATABASE: database },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const pgTool = (binary: string) => join(process.env.INSIGNIA_PG_BIN ?? '', binary);
    const pg = (binary: string, ...args: string[]) => run(pgTool(binary), args);
    const operatorBackup = 'scripts/operations/backup.mts';
    const fixtureTools = new URL('../../../test-fixtures/shop-erasure-operator/', import.meta.url).pathname;
    const targetName = 'insignia_recovery_operator';
    const negativeName = 'insignia_recovery_operator_negative';
    const earlyName = 'insignia_recovery_operator_early';
    const missingDestinationName = 'insignia_recovery_operator_missing_destination';
    const targets: Pool[] = [];
    const targetPool = (database: string) => {
      const url = new URL(fixtureUrl);
      url.pathname = `/${database}`;
      const pool = new Pool({ connectionString: url.href, max: 1 });
      targets.push(pool);
      return pool;
    };
    const dump = (path: string) =>
      pg(
        'pg_dump',
        '-Fc',
        '--exclude-table-data=shop_erasure_operator.approvals',
        '--exclude-table-data=shop_erasure_operator.requests',
        '-f',
        path,
      );
    const load = (database: string, path: string) => {
      pg('createdb', database);
      pg('pg_restore', '--exit-on-error', '--single-transaction', '--dbname', database, path);
      return targetPool(database);
    };
    const jsonFile = (name: string, value: unknown) =>
      writeFileSync(join(root, name), JSON.stringify(value), { mode: 0o600 });
    const future = new Date(Date.now() + 3600000).toISOString();
    const objectManifest: SnapshotObject[] = [];
    async function finalize(pool: Pool, shopId: string, generation: number, expected: string) {
      const client = await pool.connect();
      try {
        for (let slice = 0; slice < 100; slice++) {
          await client.query('BEGIN');
          const pending = await client.query<{ id: string }>(
            `SELECT e.id FROM shop_privacy_transport_scope t JOIN inbox_messages e ON e.id=t.inbox_id
             JOIN shopify_webhook_deliveries d ON d.inbox_id=e.id
             WHERE t.shop_id=$1 AND t.installation_generation=$2 AND e.erasure_state='erased' AND d.queue_cleanup_pending`,
            [shopId, generation],
          );
          await clearRestoredWebhookJobs(
            client,
            pending.rows.map(({ id }) => id),
          );
          const row = (
            await client.query('SELECT public.finalize_shop_privacy_generation($1,$2,10) AS outcome', [
              shopId,
              generation,
            ])
          ).rows[0];
          await client.query('COMMIT');
          if (row?.outcome !== 'progress') {
            expect(row?.outcome).toBe(expected);
            return;
          }
        }
        throw new Error('Synthetic finalizer did not settle within the rehearsal');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
    async function settleArtwork(pool: Pool, asset: string) {
      const custody = createArtworkRepository(pool, createDatabase(pool));
      const firstAttempt = new Date();
      expect(await custody.markDeleting(asset, firstAttempt)).toMatchObject({ state: 'DELETING' });
      await custody.finishDeleting(asset, firstAttempt);
      const settledBase = (
        await pool.query('SELECT greatest(updated_at,upload_until) AS at FROM artwork_assets WHERE asset_id=$1', [
          asset,
        ])
      ).rows[0]?.at;
      const lateAttempt = new Date(
        +settledBase + ARTWORK_POLICY.leaseMs + 30_000 + ARTWORK_POLICY.cleanup.resweepMs + 1,
      );
      expect(await custody.markDeleting(asset, lateAttempt)).toMatchObject({ state: 'DELETED' });
      await custody.finishDeleting(asset, lateAttempt);
    }
    async function seedAsset(shop: string, generation: number, stage: boolean, expired = false) {
      const asset = randomUUID();
      const keys = [`${asset}/q`, `${asset}/o`, `${asset}/p`];
      await ownerPool.query(
        `WITH times AS (SELECT clock_timestamp()-make_interval(hours=>$7::int) AS collected)
         INSERT INTO artwork_assets(asset_id,shop_id,installation_generation,owner_hash,owner_kind,declared_mime,
          declared_bytes,state,quarantine_key,original_key,preview_key,collected_at,upload_until,expires_at)
         SELECT $1,$2,$3,repeat('a',64),'guest','image/png',12,'UPLOADING',$4,$5,$6,
          collected,collected+interval '5 minutes',collected+interval '12 hours' FROM times`,
        [asset, shop, generation, ...keys, expired ? 24 : 0],
      );
      if (stage) {
        mkdirSync(join(root, 'objects', asset), { recursive: true, mode: 0o700 });
        for (const key of keys) {
          const bytes = 'synthetic private object';
          writeFileSync(join(root, 'objects', key), bytes, { mode: 0o600 });
          objectManifest.push({ key, sha256: createHash('sha256').update(bytes).digest('hex'), expiresAt: future });
        }
      }
      return asset;
    }
    try {
      const earlyDump = join(root, 'early.dump');
      const guardedDump = join(root, 'guarded.dump');
      const f = await fixture(() => dump(earlyDump));
      const other = randomUUID();
      await db.transaction().execute((tx) =>
        createTenantRepository(db).createShop(tx, {
          shopId: other,
          shopDomain: `synthetic-${other}.myshopify.com`,
          shopifyShopId: BigInt(`0x${randomBytes(6).toString('hex')}`).toString(),
          externalInstallationId: 'gid://shopify/AppInstallation/19',
        }),
      );
      const privateAsset = await seedAsset(f.shopId, 2, true);
      const otherAsset = await seedAsset(other, 1, true);
      const expiredAsset = await seedAsset(other, 1, false, true);
      const queueOther = 'insignia.token-refresh.v1';
      await ownerPool.query(
        `INSERT INTO pgboss.job(id,name,data) VALUES
          ($1,$2,jsonb_build_object('inboxId',$1::uuid)),($1,$3,'{}')`,
        [f.proof, webhookQueue, queueOther],
      );
      const liveBefore = (
        await ownerPool.query('SELECT row_to_json(i) AS row FROM inbox_messages i WHERE i.id=$1', [f.proof])
      ).rows[0]?.row;

      // Include a pending approval and its committed request at dump time.
      // Together they would be an execution capability if copied.
      await requestApproval(await approve(f));
      dump(guardedDump);
      const certificate = join(root, 'recipient.pem');
      const identity = join(root, 'identity.pem');
      run('openssl', [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=private-synthetic-rehearsal',
        '-keyout',
        identity,
        '-out',
        certificate,
      ]);
      const now = new Date().toISOString();
      jsonFile('manifest.json', {
        format: 'insignia-offline-object-snapshot-v1',
        quiesced: true,
        capturedAt: now,
        databaseExpiresAt: future,
        absoluteExpiresAt: future,
        promisedCleanupAt: null,
        quiescence: { id: randomUUID(), startedAt: now, until: future },
        objects: objectManifest,
      });
      const store = join(root, 'store');
      const backup = JSON.parse(
        run(process.execPath, [
          operatorBackup,
          'create',
          '--store',
          store,
          '--scratch',
          join(root, 'scratch'),
          '--objects',
          join(root, 'objects'),
          '--object-manifest',
          join(root, 'manifest.json'),
          '--recipient',
          certificate,
          '--pg-dump',
          join(fixtureTools, 'pg-dump'),
        ]),
      );
      const backupCompletedAt: string = backup.completedAt;
      env.INSIGNIA_FIXTURE_BACKUP_COMPLETED_AT = backupCompletedAt;
      const approval = await approve(f, 2500);
      await requestApproval(approval);
      expect(await runShopErasureRehearsal(fixtureUrl.href, approval)).toMatchObject({
        kind: 'GENERATION_ERASURE_STAGED',
        approvalId: approval,
      });
      await ownerPool.query(
        `SELECT pg_sleep(greatest(0,extract(epoch FROM expires_at-clock_timestamp())))
         FROM shop_erasure_operator.decisions WHERE approval_id=$1`,
        [approval],
      );
      expect(
        (await ownerPool.query('SELECT public.finalize_shop_privacy_generation($1,2,10) AS outcome', [f.shopId]))
          .rows[0]?.outcome,
      ).toBe('progress');
      const originalFence = (
        await ownerPool.query(
          'SELECT to_jsonb(created_at) AS time FROM shop_privacy_fences WHERE shop_id=$1 AND installation_generation=2',
          [f.shopId],
        )
      ).rows[0]?.time;
      const exclusionFile = join(root, 'exclusions.json');
      const result = await exportFixtureExclusions(ownerPool);
      expect(result.format).toBe('insignia-privacy-erasure-exclusions-v3');
      expect(result.data.operatorDecisions).toMatchObject([
        { approval_id: approval, privacy_inbox_id: f.request, uninstall_inbox_id: f.proof },
      ]);
      expect(result.data.shopFences).toContainEqual({
        shop_id: f.shopId,
        installation_generation: '2',
        source_inbox_id: f.request,
        created_at: originalFence,
      });
      expect(Object.keys(result.data)).not.toContain('approvals');
      expect(result.data.operatorCallbacks).toMatchObject([
        { id: f.proof, destination_proof: expect.stringMatching(/^[0-9a-f]{64}$/) },
      ]);
      await writeFixtureExclusions(exclusionFile, result);

      const negative = load(negativeName, guardedDump);
      const replay = (payload: unknown = result, completed = backupCompletedAt) =>
        importFixtureExclusions(negative, payload, { backupCompletedAt: completed });
      const checksum = (data: unknown) =>
        createHash('sha256')
          .update(
            JSON.stringify(data, (_key, value: unknown) =>
              value && typeof value === 'object' && !Array.isArray(value)
                ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
                : value,
            ),
          )
          .digest('hex');
      const changed = structuredClone(result);
      changed.data.operatorDecisions = [];
      changed.data.operatorCallbacks = [];
      changed.sha256 = checksum(changed.data);
      await expect(replay(changed)).rejects.toThrow('source proof mismatch');
      const stale = structuredClone(result);
      stale.data.exportedAt = new Date(Date.now() - 16 * 60000).toISOString();
      stale.sha256 = checksum(stale.data);
      await expect(replay(stale, new Date(Date.now() - 17 * 60000).toISOString())).rejects.toThrow('fresh post-backup');
      const forged = structuredClone(result);
      const editedFence = forged.data.shopFences.find((row) => row.installation_generation === '2');
      if (!editedFence) throw new Error('Missing fixture fence');
      forged.data.shopFences = forged.data.shopFences.map((row) =>
        row === editedFence ? { ...row, created_at: forged.data.exportedAt } : row,
      );
      forged.sha256 = checksum(forged.data);
      await expect(replay(forged)).rejects.toThrow('source proof mismatch');

      const originalCapability = (
        await negative.query('SELECT capability_digest FROM uninstall_delivery_authority WHERE inbox_id=$1', [f.proof])
      ).rows[0]?.capability_digest;
      expect(originalCapability).toMatch(/^[0-9a-f]{64}$/);
      const alternateCapability = randomBytes(32).toString('hex');
      async function seedAlternateDestination(pool: Pool) {
        await pool.query(
          `INSERT INTO uninstall_destinations(capability_digest,shop_id,installation_generation,external_installation_id,state,dispatched_at)
         SELECT $2,shop_id,installation_generation,external_installation_id,state,dispatched_at
         FROM uninstall_destinations WHERE capability_digest=$1`,
          [originalCapability, alternateCapability],
        );
      }
      async function replaceCallbackDestination(pool: Pool, capability: string) {
        await pool.query('ALTER TABLE uninstall_delivery_authority DISABLE TRIGGER uninstall_authority_immutable');
        await pool.query('UPDATE uninstall_delivery_authority SET capability_digest=$2 WHERE inbox_id=$1', [
          f.proof,
          capability,
        ]);
        await pool.query('ALTER TABLE uninstall_delivery_authority ENABLE TRIGGER uninstall_authority_immutable');
      }
      await seedAlternateDestination(negative);
      await replaceCallbackDestination(negative, alternateCapability);
      await expect(replay()).rejects.toThrow('contradictory committed operator evidence');
      await replaceCallbackDestination(negative, originalCapability);

      await negative.query('ALTER TABLE shop_erasure_operator.decisions ADD COLUMN drift text');
      await expect(replay()).rejects.toThrow('schema mismatch');
      await negative.query('ALTER TABLE shop_erasure_operator.decisions DROP COLUMN drift');
      await negative.query('CREATE TEMP TABLE saved_fixture_key AS TABLE shop_privacy_proof_key');
      await negative.query("UPDATE shop_privacy_proof_key SET secret=decode(repeat('00',32),'hex')");
      await expect(replay()).rejects.toThrow('proof key drift');
      await negative.query('UPDATE shop_privacy_proof_key SET secret=(SELECT secret FROM saved_fixture_key)');
      await negative.query('DROP TABLE saved_fixture_key');
      const installation = await negative.query(
        'SELECT deactivated_at::text AS at FROM installation_generations WHERE shop_id=$1 AND generation=2',
        [f.shopId],
      );
      await negative.query(
        'UPDATE installation_generations SET deactivated_at=NULL WHERE shop_id=$1 AND generation=2',
        [f.shopId],
      );
      await expect(replay()).rejects.toThrow('installation identity drift');
      await negative.query('UPDATE installation_generations SET deactivated_at=$2 WHERE shop_id=$1 AND generation=2', [
        f.shopId,
        installation.rows[0]?.at,
      ]);
      await negative.query("INSERT INTO shopify_expired_transport(inbox_id,topic) VALUES($1,'orders/paid')", [f.proof]);
      await expect(replay()).rejects.toThrow('contradictory committed operator evidence');
      await negative.query('DELETE FROM shopify_expired_transport WHERE inbox_id=$1', [f.proof]);
      await negative.query("UPDATE pgboss.job SET data='{}' WHERE id=$1 AND name=$2", [f.proof, webhookQueue]);
      await expect(replay()).rejects.toThrow('Conflicting restored webhook job identity');
      expect(
        (await negative.query('SELECT row_to_json(i) AS row FROM inbox_messages i WHERE i.id=$1', [f.proof])).rows[0]
          ?.row,
      ).toEqual(liveBefore);
      expect((await negative.query('SELECT 1 FROM shop_erasure_operator.decisions')).rowCount).toBe(0);
      expect((await negative.query('SELECT 1 FROM method_catalog WHERE shop_id=$1', [f.shopId])).rowCount).toBe(1);
      await negative.query("UPDATE pgboss.job SET data=jsonb_build_object('inboxId',id) WHERE id=$1 AND name=$2", [
        f.proof,
        webhookQueue,
      ]);
      const sessionId = randomUUID();
      await negative.query(
        `INSERT INTO buyer_sessions(session_id,shop_id,installation_generation,owner_hash,created_at,expires_at,write_window)
         VALUES($1,$2,2,repeat('b',64),clock_timestamp(),clock_timestamp()+interval '1 day',clock_timestamp())`,
        [sessionId, f.shopId],
      );
      await negative.query("INSERT INTO design_drafts VALUES($1,$2,2,$3,1,$4,clock_timestamp()+interval '1 hour')", [
        randomUUID(),
        f.shopId,
        sessionId,
        { design: { placements: [{ artwork: { kind: 'revision', revisionId: privateAsset } }] } },
      ]);
      await expect(replay()).rejects.toThrow('fan-out requires review');
      await negative.query('DELETE FROM design_drafts WHERE shop_id=$1', [f.shopId]);
      await negative.query('DELETE FROM buyer_sessions WHERE shop_id=$1', [f.shopId]);
      // Model exact-cutoff and one-microsecond-later historical transport in
      // the detached target. Live ingress retains its collection trigger.
      const historical = randomUUID();
      const later = randomUUID();
      await negative.query('ALTER TABLE inbox_messages DISABLE TRIGGER inbox_collection_guard');
      await negative.query(
        `INSERT INTO inbox_messages(id,source,shop_id,payload,payload_sha256,received_at,collected_at,state,retention_class,purge_after)
         SELECT id,'shopify',$1,'fixture'::bytea,encode(sha256('fixture'::bytea),'hex'),collected_at,collected_at,
           'processed','shopify-webhook',collected_at+interval '7 days'
         FROM (VALUES ($2::uuid,$4::timestamptz),($3::uuid,$4::timestamptz+interval '1 microsecond')) fixture(id,collected_at)`,
        [f.shopId, historical, later, originalFence],
      );
      await negative.query('ALTER TABLE inbox_messages ENABLE TRIGGER inbox_collection_guard');
      await expect(replay()).resolves.toMatchObject({ finalization: { storage_pending: 1 } });
      expect(
        (
          await negative.query('SELECT id,erasure_state FROM inbox_messages WHERE id=ANY($1::uuid[])', [
            [historical, later],
          ])
        ).rows,
      ).toEqual(
        expect.arrayContaining([
          { id: historical, erasure_state: 'erased' },
          { id: later, erasure_state: 'retained' },
        ]),
      );

      const early = load(earlyName, earlyDump);
      await expect(importFixtureExclusions(early, result, { backupCompletedAt })).rejects.toThrow(
        'installation identity drift',
      );
      const times = (
        await ownerPool.query(
          'SELECT activated_at::text,deactivated_at::text FROM installation_generations WHERE shop_id=$1 AND generation=2',
          [f.shopId],
        )
      ).rows[0];
      await early.query(
        'UPDATE installation_generations SET activated_at=$2,deactivated_at=$3 WHERE shop_id=$1 AND generation=2',
        [f.shopId, times.activated_at, times.deactivated_at],
      );
      await expect(importFixtureExclusions(early, result, { backupCompletedAt })).rejects.toThrow(
        'missing or contradictory committed operator evidence',
      );
      expect((await early.query('SELECT 1 FROM shop_erasure_operator.decisions')).rowCount).toBe(0);

      const stage = join(root, 'restore');
      const recovery = JSON.parse(
        run(
          process.execPath,
          [
            operatorBackup,
            'restore',
            '--artifact',
            join(store, `${backup.id}.cms`),
            '--receipt',
            join(store, `${backup.id}.json`),
            '--identity',
            identity,
            '--destination',
            stage,
            '--exclusions',
            exclusionFile,
            '--createdb',
            pgTool('createdb'),
            '--pg-restore',
            join(fixtureTools, 'pg-restore'),
            '--exclusion-script',
            join(fixtureTools, 'restore-exclusions.mts'),
            '--psql',
            pgTool('psql'),
          ],
          targetName,
        ),
      );
      expect(recovery).toMatchObject({
        readiness: HOLD,
        databaseExpiryReplayed: true,
        stagedObjectsRemoved: 3,
      });
      expect(existsSync(join(stage, 'HOLD.json'))).toBe(true);
      expect(existsSync(join(stage, 'database.dump'))).toBe(false);
      expect(existsSync(join(stage, 'objects', privateAsset, 'o'))).toBe(false);
      expect(readFileSync(join(stage, 'objects', otherAsset, 'o'), 'utf8')).toBe('synthetic private object');
      const target = targetPool(targetName);
      const observed = (
        await target.query(
          `SELECT
           (SELECT to_jsonb(created_at) FROM shop_privacy_fences WHERE shop_id=$1 AND installation_generation=2) AS fence,
           (SELECT operation FROM customer_privacy_receipts WHERE inbox_id=$2) AS receipt,
           (SELECT count(*)::int FROM shop_erasure_operator.approvals) AS approvals,
           (SELECT count(*)::int FROM shop_erasure_operator.requests) AS requests,
           ARRAY(SELECT name FROM pgboss.job WHERE id=$3 ORDER BY name) AS jobs,
           (SELECT state FROM artwork_assets WHERE asset_id=$4) AS expired`,
          [f.shopId, f.request, f.proof, expiredAsset],
        )
      ).rows[0];
      expect(observed).toMatchObject({
        fence: originalFence,
        receipt: 'SHOP_ERASURE_BLOCKED',
        approvals: 0,
        requests: 0,
        jobs: [queueOther],
        expired: 'DELETING',
      });
      await expect(importFixtureExclusions(target, result, { backupCompletedAt })).resolves.toMatchObject({
        readiness: 'HOLD_STORAGE_AND_AUTHORITY_REQUALIFICATION',
      });
      const client = await target.connect();
      try {
        const late = objectManifest.filter((object) => object.key === `${privateAsset}/o`);
        writeFileSync(join(stage, 'objects', privateAsset, 'o'), 'synthetic late write', { mode: 0o600 });
        const expiry = await replayExpiry(client);
        expect(removeStagedExclusions(stage, { objects: late }, new Set(expiry.keys), Date.now())).toBe(1);
        expect(existsSync(join(stage, 'objects', privateAsset, 'o'))).toBe(false);
        expect(expiry.readiness).toBe('HOLD_STORAGE_AND_AUTHORITY_REQUALIFICATION');
      } finally {
        client.release();
      }

      // The late object has been removed. Settle the fixture's custody through
      // the artwork repository with a synthetic clock beyond the sweep window.
      await settleArtwork(target, privateAsset);
      await finalize(target, f.shopId, 1, 'drained');
      await finalize(target, f.shopId, 2, 'drained');
      const detached = (
        await target.query(
          `SELECT s.shop_domain,s.shopify_shop_id,i.domain_digest,i.provider_digest,
             public.shop_privacy_digest(jsonb_build_array('shop-domain',$2::text)) AS expected_domain,
             public.shop_privacy_digest(jsonb_build_array('shop-provider',$3::text)) AS expected_provider
           FROM shops s JOIN shop_privacy_identity i USING(shop_id) WHERE s.shop_id=$1`,
          [f.shopId, f.shopDomain, f.shopifyShopId],
        )
      ).rows[0];
      expect(detached).toMatchObject({
        shop_domain: `${f.shopId}.erased.invalid`,
        shopify_shop_id: null,
        domain_digest: detached?.expected_domain,
        provider_digest: detached?.expected_provider,
      });
      expect(result.data.shopIdentities).toContainEqual({
        shop_id: f.shopId,
        domain_digest: detached.expected_domain,
        provider_digest: detached.expected_provider,
      });
      const readAuthority = async () =>
        (
          await target.query(
            `SELECT to_jsonb(d) AS decision,to_jsonb(f) AS fence FROM shop_erasure_operator.decisions d
          JOIN shop_privacy_fences f USING(shop_id,installation_generation) WHERE d.approval_id=$1`,
            [approval],
          )
        ).rows[0];
      const saved = await readAuthority();
      const replayDrained = (payload: unknown = result) =>
        importFixtureExclusions(target, payload, { backupCompletedAt });
      await expect(replayDrained()).resolves.toMatchObject({
        readiness: 'HOLD_STORAGE_AND_AUTHORITY_REQUALIFICATION',
        finalization: { drained: 2 },
      });
      expect(await readAuthority()).toEqual(saved);
      for (const [column, original] of [
        ['domain_digest', detached.domain_digest],
        ['provider_digest', detached.provider_digest],
      ]) {
        await target.query(`UPDATE shop_privacy_identity SET ${column}=$2 WHERE shop_id=$1`, [
          f.shopId,
          '0'.repeat(64),
        ]);
        await expect(replayDrained()).rejects.toThrow('compact tenant identity drift');
        await target.query(`UPDATE shop_privacy_identity SET ${column}=$2 WHERE shop_id=$1`, [f.shopId, original]);
      }

      // Give a conflicting decision and a conflicting cutoff a valid source
      // signature. The restored copy must still match its full saved records.
      async function signFixtureBundle(bundle: typeof result) {
        if (bundle.format !== 'insignia-privacy-erasure-exclusions-v3') throw new Error('Expected v3 fixture export');
        bundle.sha256 = checksum(bundle.data);
        const row = (
          await ownerPool.query('SELECT public.shop_privacy_digest(jsonb_build_array($1::text,$2::text)) AS proof', [
            bundle.format,
            bundle.sha256,
          ])
        ).rows[0];
        bundle.sourceProof = row.proof;
        return bundle;
      }
      const conflictingDecision = structuredClone(result);
      const decision = conflictingDecision.data.operatorDecisions?.[0];
      if (!decision) throw new Error('Missing fixture decision');
      conflictingDecision.data.operatorDecisions = conflictingDecision.data.operatorDecisions?.map((row) =>
        row === decision ? { ...row, review_digest: '0'.repeat(64) } : row,
      );
      await expect(replayDrained(await signFixtureBundle(conflictingDecision))).rejects.toThrow(
        'contradictory committed operator evidence',
      );
      await expect(replayDrained(await signFixtureBundle(forged))).rejects.toThrow(
        'contradictory committed operator evidence',
      );
      expect(await readAuthority()).toEqual(saved);

      // Finalization loses the raw callback binding before artwork custody
      // settles. The committed decision keeps the exact destination proof.
      await finalize(ownerPool, f.shopId, 2, 'storage_pending');
      rmSync(join(root, 'objects', privateAsset), { recursive: true });
      await settleArtwork(ownerPool, privateAsset);
      await finalize(ownerPool, f.shopId, 1, 'drained');
      await finalize(ownerPool, f.shopId, 2, 'drained');
      const afterCallbackCompaction = await exportFixtureExclusions(ownerPool);
      expect(afterCallbackCompaction.data.operatorCallbacks).toEqual(result.data.operatorCallbacks);
      expect(afterCallbackCompaction.data.shopIdentities).toEqual(result.data.shopIdentities);
      await expect(importFixtureExclusions(early, afterCallbackCompaction, { backupCompletedAt })).rejects.toThrow(
        'missing or contradictory committed operator evidence',
      );
      expect(
        (await ownerPool.query('SELECT 1 FROM uninstall_delivery_authority WHERE inbox_id=$1', [f.proof])).rowCount,
      ).toBe(0);
      const fresh = load(missingDestinationName, guardedDump);
      const missingProof = structuredClone(afterCallbackCompaction);
      missingProof.data.operatorCallbacks = [];
      await expect(
        importFixtureExclusions(fresh, await signFixtureBundle(missingProof), { backupCompletedAt }),
      ).rejects.toThrow('unbound committed operator evidence');
      await seedAlternateDestination(fresh);
      await replaceCallbackDestination(fresh, alternateCapability);
      await expect(importFixtureExclusions(fresh, afterCallbackCompaction, { backupCompletedAt })).rejects.toThrow(
        'contradictory committed operator evidence',
      );
      expect((await fresh.query('SELECT 1 FROM shop_erasure_operator.decisions')).rowCount).toBe(0);
      await replaceCallbackDestination(fresh, originalCapability);
      await expect(
        importFixtureExclusions(fresh, afterCallbackCompaction, { backupCompletedAt }),
      ).resolves.toMatchObject({ finalization: { storage_pending: 1 } });
      await expect(replayDrained(afterCallbackCompaction)).resolves.toMatchObject({ finalization: { drained: 2 } });
    } finally {
      for (const target of targets) await target.end();
      for (const database of [targetName, negativeName, earlyName, missingDestinationName])
        pg('dropdb', '--if-exists', database);
    }
  });
});
