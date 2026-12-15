import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { collectDatabaseSnapshot } from '../../../scripts/operations/heartbeat-snapshot.mts';
import { createDurableCore, type DurableCore } from '../src/index.js';

const MIGRATION = new URL('../migrations/20261215000100_outbox_payload_expiry.sql', import.meta.url);

/** #963: outbox payloads are erased on the live database once purge_after passes (spec §10.3). */
describe.runIf(Boolean(process.env.DATABASE_URL))('outbox payload expiry', () => {
  let owner: Pool;
  let core: DurableCore;
  beforeAll(() => {
    owner = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
    core = createDurableCore(new Pool({ connectionString: process.env.DATABASE_URL, max: 4 }));
  });
  afterAll(async () => {
    await core?.close();
    await owner?.end();
  });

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
  /** purge_after must follow collection, so a row becomes due by moving its deadline just ahead and waiting. */
  async function makeDue(ids: string[]) {
    await owner.query(
      "UPDATE outbox_events SET purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=ANY($1::uuid[])",
      [ids],
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  async function rows(ids: string[]) {
    return (
      await owner.query<{ id: string; payload: unknown; erasure_state: string; state: string }>(
        'SELECT id,payload,erasure_state,state FROM outbox_events WHERE id=ANY($1::uuid[]) ORDER BY id',
        [ids],
      )
    ).rows;
  }
  /** Erases every row already due, so later counts start from a known baseline. */
  async function drain() {
    while ((await core.outbox.eraseExpiredPayloads(100)) === 100);
  }

  test('erases due payloads only, keeps the row and its state, and a second pass finds nothing', async () => {
    await drain();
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
    await drain();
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
    await drain();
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
    await drain();
    const shopId = await shop();
    const ids = [await event(shopId), await event(shopId)];
    const overdue = async () =>
      Number(
        (
          await owner.query<{ count: string }>(
            "SELECT count(*) FROM outbox_events WHERE id=ANY($1::uuid[]) AND erasure_state<>'erased' AND purge_after<=clock_timestamp()",
            [ids],
          )
        ).rows[0]?.count,
      );
    const client: PoolClient = await owner.connect();
    try {
      await makeDue(ids);
      expect(await overdue()).toBe(2);
      await core.outbox.eraseExpiredPayloads(100);
      expect(await overdue()).toBe(0);
      const erased = (await collectDatabaseSnapshot(client)).deletion.overdueCount;
      // Restoring the two rows' unerased state adds exactly them back. Other tables' overdue rows only
      // grow with time while this file runs, so the whole-database count can rise but never fall.
      await owner.query("UPDATE outbox_events SET erasure_state='retained' WHERE id=ANY($1::uuid[])", [ids]);
      expect(await overdue()).toBe(2);
      expect((await collectDatabaseSnapshot(client)).deletion.overdueCount).toBeGreaterThanOrEqual(erased + 2);
      await core.outbox.eraseExpiredPayloads(100);
    } finally {
      client.release();
    }
  });

  test('a claim never selects an erased row, so a dispatcher cannot send an empty payload', async () => {
    await drain();
    const shopId = await shop();
    const [erased, live] = [await event(shopId), await event(shopId)];
    await makeDue([erased]);
    expect(await core.outbox.eraseExpiredPayloads(100)).toBe(1);
    const claimed = await core.outbox.claim(
      shopId,
      new Date(),
      'synthetic-dispatcher',
      new Date(Date.now() + 60_000),
      10,
    );
    expect(claimed.map((item) => item.id)).toEqual([live]);
    expect(await rows([erased])).toEqual([expect.objectContaining({ state: 'pending', erasure_state: 'erased' })]);
  });

  test('the worker role erases through its execute-only grant and cannot touch outbox rows itself', async () => {
    await drain();
    const shopId = await shop();
    const id = await event(shopId);
    await makeDue([id]);
    const role = `outbox_expiry_worker_${randomUUID().replaceAll('-', '')}`;
    const [, tail = ''] = (
      await readFile(new URL('../../../scripts/worker/queue-roles.sql', import.meta.url), 'utf8')
    ).split('-- Existing M3 uninstall/credential consumers, through the reviewed durable repositories.');
    const grants = tail.replace(/\nCOMMIT;\s*$/, '').replaceAll('insignia_queue_consume', role);
    await owner.query(`CREATE ROLE ${role} NOLOGIN`);
    const workerPool = new Pool({ connectionString: process.env.DATABASE_URL, options: `-c role=${role}` });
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
      const exists = (await client.query("SELECT 1 FROM pg_roles WHERE rolname='insignia_queue_consume'")).rowCount;
      if (!exists) await client.query('CREATE ROLE insignia_queue_consume NOLOGIN');
      await client.query((up ?? '').replace('-- migrate:up', ''));
      expect(
        (
          await client.query(`SELECT
            has_function_privilege('insignia_queue_consume','public.expire_outbox_payloads(integer)','EXECUTE') AS worker,
            has_function_privilege('public','public.expire_outbox_payloads(integer)','EXECUTE') AS everyone,
            has_column_privilege('insignia_queue_consume','public.outbox_events','payload','UPDATE') AS payload`)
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
