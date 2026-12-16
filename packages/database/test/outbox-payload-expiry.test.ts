import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveBinary as resolveDbmate } from 'dbmate';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { collectDatabaseSnapshot } from '../../../scripts/operations/heartbeat-snapshot.mts';
import { createDurableCore, type DurableCore } from '../src/index.js';

const MIGRATION = new URL('../migrations/20261215000100_outbox_payload_expiry.sql', import.meta.url);
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** #963: outbox payloads are erased on the live database once purge_after passes (spec §10.3). */
describe.runIf(Boolean(process.env.DATABASE_URL))('outbox payload expiry', () => {
  let admin: Pool | undefined;
  let databaseName: string | undefined;
  let connectionString: string;
  let owner: Pool;
  let core: DurableCore;
  let setup: Promise<void> | undefined;
  async function createFixture() {
    // Both expiry and heartbeat scan across shops. Other suites' rows can become due at any time.
    const url = new URL(process.env.DATABASE_URL ?? '');
    admin = new Pool({ connectionString: url.href, connectionTimeoutMillis: 3000, statement_timeout: 10000 });
    const name = `outbox_expiry_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE DATABASE ${name}`);
    databaseName = name;
    url.pathname = `/${name}`;
    url.searchParams.delete('database');
    url.searchParams.delete('dbname');
    connectionString = url.href;
    await promisify(execFile)(
      resolveDbmate(),
      ['--no-dump-schema', '--migrations-dir', `${ROOT}packages/database/migrations`, 'up'],
      { cwd: ROOT, env: { ...process.env, DATABASE_URL: connectionString }, timeout: 30_000 },
    );
    owner = new Pool({ connectionString, max: 4 });
    core = createDurableCore(new Pool({ connectionString, max: 4 }));
  }
  beforeAll(() => {
    setup = createFixture();
    return setup;
  }, 50_000);
  beforeEach(async () => {
    await owner.query('TRUNCATE outbox_events');
  });
  afterAll(async () => {
    try {
      // A hook timeout does not cancel setup. Wait for its bounded database and dbmate work.
      await setup?.catch(() => undefined);
      await Promise.all([core?.close(), owner?.end()]);
      if (databaseName) await admin?.query(`DROP DATABASE ${databaseName}`);
    } finally {
      await admin?.end();
    }
  }, 65_000);

  async function shop() {
    const shopId = randomUUID();
    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO shops(shop_id,shop_domain,current_generation) VALUES($1,$2,1)', [
        shopId,
        `${shopId}.outbox-expiry.test`,
      ]);
      await client.query('INSERT INTO installation_generations(shop_id,generation) VALUES($1,1)', [shopId]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    return shopId;
  }
  async function event(shopId: string) {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO outbox_events(id,shop_id,installation_generation,event_type,schema_version,aggregate_ref,payload,business_key,occurred_at,available_at,retention_class,purge_after)
       VALUES($1,$2,1,'publication.requested',1,'config',$3,$4,clock_timestamp(),clock_timestamp(),'publication-intent',clock_timestamp()+interval '1 day')`,
      [id, shopId, { operationId: id, digest: 'a'.repeat(64) }, id],
    );
    return id;
  }
  /** Fixture rows have already been collected, so their deadline can be moved to the database's current time. */
  async function makeDue(ids: string[]) {
    await owner.query('UPDATE outbox_events SET purge_after=clock_timestamp() WHERE id=ANY($1::uuid[])', [ids]);
  }
  async function rows(ids: string[]) {
    return (
      await owner.query<{ id: string; payload: unknown; erasure_state: string; state: string }>(
        'SELECT id,payload,erasure_state,state FROM outbox_events WHERE id=ANY($1::uuid[]) ORDER BY id',
        [ids],
      )
    ).rows;
  }
  test('erases due payloads only, keeps the row and its state, and a second pass finds nothing', async () => {
    const shopId = await shop();
    const [due, notDue] = [await event(shopId), await event(shopId)];
    await makeDue([due]);
    expect(await core.outbox.eraseExpiredPayloads(100)).toBe(1);
    const byId = Object.fromEntries((await rows([due, notDue])).map((row) => [row.id, row]));
    expect(byId[due]).toMatchObject({ payload: {}, erasure_state: 'erased', state: 'pending' });
    expect(byId[notDue]).toMatchObject({
      payload: { operationId: notDue, digest: 'a'.repeat(64) },
      erasure_state: 'retained',
      state: 'pending',
    });
    expect(await core.outbox.eraseExpiredPayloads(100)).toBe(0);
  });

  test('erases a due row of an uninstalled installation', async () => {
    const shopId = await shop();
    const id = await event(shopId);
    await owner.query('UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=$1', [
      shopId,
    ]);
    await makeDue([id]);
    expect(await core.outbox.eraseExpiredPayloads(100)).toBe(1);
    expect(await rows([id])).toEqual([expect.objectContaining({ payload: {}, erasure_state: 'erased' })]);
  });

  test('works in bounded batches and refuses a batch outside 1-100', async () => {
    const shopId = await shop();
    const ids = [await event(shopId), await event(shopId), await event(shopId)];
    await makeDue(ids);
    expect(await core.outbox.eraseExpiredPayloads(2)).toBe(2);
    expect((await rows(ids)).filter((row) => row.erasure_state === 'erased')).toHaveLength(2);
    expect(await core.outbox.eraseExpiredPayloads(2)).toBe(1);
    expect((await rows(ids)).every((row) => row.erasure_state === 'erased')).toBe(true);
    for (const limit of [0, 101, 1.5]) await expect(core.outbox.eraseExpiredPayloads(limit)).rejects.toThrow();
    await expect(owner.query('SELECT public.expire_outbox_payloads(101)')).rejects.toThrow(
      /invalid outbox expiry limit/,
    );
  });

  test('the heartbeat stops counting erased outbox rows as overdue deletions', async () => {
    const shopId = await shop();
    const ids = [await event(shopId), await event(shopId)];
    const client: PoolClient = await owner.connect();
    try {
      expect((await collectDatabaseSnapshot(client)).deletion.overdueCount).toBe(0);
      await makeDue(ids);
      expect((await collectDatabaseSnapshot(client)).deletion.overdueCount).toBe(2);
      expect(await core.outbox.eraseExpiredPayloads(100)).toBe(2);
      expect((await collectDatabaseSnapshot(client)).deletion.overdueCount).toBe(0);
    } finally {
      client.release();
    }
  });

  test('a claim never selects an erased row, so a dispatcher cannot send an empty payload', async () => {
    const unrelated = await event(await shop());
    expect(await core.outbox.eraseExpiredPayloads(100)).toBe(0);
    const shopId = await shop();
    const [erased, live] = [await event(shopId), await event(shopId)];
    await makeDue([erased, unrelated]);
    expect(await core.outbox.eraseExpiredPayloads(100)).toBe(2);
    const claimed = await core.outbox.claim(
      shopId,
      new Date(),
      'synthetic-dispatcher',
      new Date(Date.now() + 60_000),
      10,
    );
    expect(claimed.map(({ id, payload }) => ({ id, payload }))).toEqual([
      { id: live, payload: { operationId: live, digest: 'a'.repeat(64) } },
    ]);
    expect(await rows([erased, unrelated])).toEqual(
      [erased, unrelated].sort().map((id) => ({ id, payload: {}, state: 'pending', erasure_state: 'erased' })),
    );
  });

  test('the worker role erases through its execute-only grant and cannot touch outbox rows itself', async () => {
    const shopId = await shop();
    const id = await event(shopId);
    await makeDue([id]);
    const role = `outbox_expiry_worker_${randomUUID().replaceAll('-', '')}`;
    const [, tail = ''] = (
      await readFile(new URL('../../../scripts/worker/queue-roles.sql', import.meta.url), 'utf8')
    ).split('-- Existing M3 uninstall/credential consumers, through the reviewed durable repositories.');
    const grants = tail.replace(/\nCOMMIT;\s*$/, '').replaceAll('insignia_queue_consume', role);
    await owner.query(`CREATE ROLE ${role} NOLOGIN`);
    const workerPool = new Pool({ connectionString, options: `-c role=${role}` });
    const worker = createDurableCore(workerPool);
    try {
      await owner.query(grants);
      for (const query of [
        'SELECT payload FROM outbox_events LIMIT 1',
        "UPDATE outbox_events SET payload='{}'",
        'DELETE FROM outbox_events',
      ])
        await expect(workerPool.query(query)).rejects.toMatchObject({ code: '42501' });
      expect(await worker.outbox.eraseExpiredPayloads(100)).toBe(1);
      expect(await rows([id])).toEqual([expect.objectContaining({ payload: {}, erasure_state: 'erased' })]);
    } finally {
      await worker.close();
      await owner.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
  });

  test('the migration rolls down and up, and up grants the worker role EXECUTE only', async () => {
    const [up, down] = (await readFile(MIGRATION, 'utf8')).split('-- migrate:down');
    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query(down ?? '');
      expect(
        (
          await client.query(
            "SELECT to_regprocedure('public.expire_outbox_payloads(integer)') AS fn,to_regclass('public.outbox_events_erasure_due') AS index",
          )
        ).rows[0],
      ).toEqual({ fn: null, index: null });
      // Roles are cluster-wide, even when the suite has its own database.
      const role = `outbox_migration_${randomUUID().replaceAll('-', '')}`;
      await client.query(`CREATE ROLE ${role} NOLOGIN`);
      await client.query((up ?? '').replace('-- migrate:up', '').replaceAll('insignia_queue_consume', role));
      expect(
        (
          await client.query(`SELECT
            has_function_privilege('${role}','public.expire_outbox_payloads(integer)','EXECUTE') AS worker,
            has_function_privilege('public','public.expire_outbox_payloads(integer)','EXECUTE') AS everyone,
            has_column_privilege('${role}','public.outbox_events','payload','UPDATE') AS payload`)
        ).rows[0],
      ).toEqual({ worker: true, everyone: false, payload: false });
      // The README read-back expects these exact stored values.
      expect(
        (
          await client.query(`SELECT prosecdef,proconfig,pg_get_userbyid(proowner)=current_user AS schema_owner
            FROM pg_proc WHERE oid='public.expire_outbox_payloads(integer)'::regprocedure`)
        ).rows[0],
      ).toEqual({ prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'], schema_owner: true });
      expect(
        (await client.query("SELECT indexdef FROM pg_indexes WHERE indexname='outbox_events_erasure_due'")).rows,
      ).toEqual([
        {
          indexdef:
            "CREATE INDEX outbox_events_erasure_due ON public.outbox_events USING btree (purge_after, id) WHERE (erasure_state <> 'erased'::text)",
        },
      ]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
