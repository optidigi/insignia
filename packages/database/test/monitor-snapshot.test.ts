import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectDatabaseSnapshot } from '../../../scripts/operations/heartbeat-snapshot.mts';
import { migrate } from './support/migrated-database.js';

/** A database of its own: the counts cover every shop. */
describe.runIf(Boolean(process.env.DATABASE_URL))('production monitor counts', () => {
  const name = `monitor_counts_${randomUUID().replaceAll('-', '')}`;
  const role = `${name}_role`;
  let admin: Pool;
  let pool: Pool;
  let client: PoolClient;
  const counts = async () => {
    const { processing, deletion } = await collectDatabaseSnapshot(client);
    return { stalled: processing.stalledCount, overdue: deletion.overdueCount };
  };

  beforeAll(async () => {
    const address = new URL(process.env.DATABASE_URL!);
    address.pathname = `/${name}`;
    admin = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    await admin.query(`CREATE DATABASE ${name}`);
    pool = new Pool({ connectionString: address.href, max: 2 });
    await migrate(pool, address.href);
    client = await pool.connect();
  }, 120_000);
  afterAll(async () => {
    client?.release();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
  });

  it('counts failed work and everything past its deletion date, also as the read-only role', async () => {
    expect(await counts()).toEqual({ stalled: 0, overdue: 0 });
    const receipt = (source: string, state: string, purgeAfter: string, erasure = 'retained') =>
      client
        .query<{ id: string }>(
          `INSERT INTO inbox_messages(id,source,payload,payload_sha256,received_at,state,retention_class,purge_after,erasure_state)
           VALUES(gen_random_uuid(),$1,''::bytea,encode(sha256(''::bytea),'hex'),clock_timestamp()-interval '1 hour',
             $2,$1,clock_timestamp()+$3::interval,$4) RETURNING id::text`,
          [source, state, purgeAfter, erasure],
        )
        .then(({ rows }) => rows[0]!.id);

    await receipt('synthetic', 'failed', '0.1 seconds');
    await expect.poll(counts).toEqual({ stalled: 1, overdue: 1 });

    await client.query(
      `INSERT INTO shops(shop_id,shop_domain,current_generation)
       VALUES('artwork','artwork.myshopify.com',1),('inactive','inactive.myshopify.com',1);
       INSERT INTO installation_generations(shop_id,generation) VALUES('artwork',1),('inactive',1);
       INSERT INTO artwork_assets(asset_id,shop_id,installation_generation,owner_hash,declared_mime,declared_bytes,state,
         quarantine_key,original_key,preview_key,collected_at,upload_until,expires_at,manifest)
       SELECT gen_random_uuid(),'artwork',1,repeat('a',64),'image/png',1,state,'q/'||state,'o/'||state,'p/'||state,
         clock_timestamp()-interval '2 days',clock_timestamp()-interval '2 days'+interval '1 minute',
         clock_timestamp()+interval '4 days',CASE WHEN state='USABLE' THEN '{}'::jsonb END
       FROM unnest(ARRAY['UPLOADING','REJECTED','USABLE']) state`,
    );
    expect(await counts()).toEqual({ stalled: 1, overdue: 4 });

    await client.query(
      `INSERT INTO webhook_obligation_facts(inbox_id,raw_body_sha256,collected_at,fulfill_by,forget_after,captured_fields)
       VALUES($1,encode(sha256(''::bytea),'hex'),transaction_timestamp()-interval '2 days',
         transaction_timestamp()+interval '28 days',transaction_timestamp()-interval '1 day','{"customer_id":"synthetic"}')`,
      [await receipt('synthetic-facts', 'processed', '1 hour')],
    );
    expect(await counts()).toEqual({ stalled: 1, overdue: 5 });

    await client.query(
      `INSERT INTO buyer_sessions(session_id,shop_id,installation_generation,owner_hash,created_at,expires_at,write_window)
       VALUES(gen_random_uuid(),'inactive',1,repeat('b',64),clock_timestamp(),clock_timestamp()+interval '1 day',clock_timestamp());
       UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id='inactive'`,
    );
    expect(await counts()).toEqual({ stalled: 1, overdue: 6 });

    await client.query(
      `INSERT INTO customer_privacy_receipts(inbox_id,shop_id,raw_body_sha256,operation,requested_order_count,matched_purchase_count)
       VALUES($1,'artwork',encode(sha256(''::bytea),'hex'),'SHOP_ERASURE_BLOCKED',0,0)`,
      [await receipt('shopify', 'processed', '1 day', 'erased')],
    );
    expect(await counts()).toEqual({ stalled: 2, overdue: 6 });

    await client.query(
      `INSERT INTO analytics_deletions(analytics_id,requested_at)
       VALUES(gen_random_uuid(),clock_timestamp()-interval '13 days'),(gen_random_uuid(),clock_timestamp()-interval '15 days')`,
    );
    expect(await counts()).toEqual({ stalled: 2, overdue: 7 });

    const grants = await readFile(new URL('../../../deployment/alerts/monitor-grants.sql', import.meta.url), 'utf8');
    await client.query(`CREATE ROLE ${role} NOLOGIN`);
    await client.query(grants.replaceAll(':"monitor_role"', role));
    await client.query(`SET ROLE ${role}`);
    try {
      expect(await counts()).toEqual({ stalled: 2, overdue: 7 });
      for (const query of [
        'SELECT payload FROM inbox_messages LIMIT 0',
        'UPDATE inbox_messages SET state=state WHERE false',
      ])
        await expect(client.query(query)).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('RESET ROLE');
    }
  });
});
