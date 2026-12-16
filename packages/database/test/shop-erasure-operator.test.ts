import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportErasureExclusions, importErasureExclusions } from '../../../scripts/privacy/restore-exclusions.mts';
import { createCustomerPrivacyRepository } from '../src/repositories/customer-privacy.js';
import { createShopifyWebhookRepository } from '../src/repositories/shopify-webhooks.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import { createUninstallPrivacyRepository } from '../src/repositories/uninstall-privacy.js';
import { openTestDatabase } from './support/postgres.js';

const fixtureUrl = new URL(process.env.DATABASE_URL ?? 'postgres://invalid');
const isolated =
  process.env.SHOP_ERASURE_REHEARSAL === '1' &&
  fixtureUrl.searchParams.get('host')?.includes('/insignia-isolated-pg-') &&
  fixtureUrl.pathname === '/insignia_local';

type Evidence = { counts: Record<string, number>; digest: string };
const operator = 'insignia_fixture_erasure_operator';
const member = 'insignia_fixture_erasure_member';
const webhookQueue = 'insignia.shopify-webhook.v1';
const defaultTimeouts = '-c lock_timeout=100ms -c statement_timeout=3s -c transaction_timeout=5s';

describe.runIf(Boolean(isolated))('operator shop erasure admission', { timeout: 60_000 }, () => {
  let db: Awaited<ReturnType<typeof openTestDatabase>>;
  let ownerPool: Pool;

  function connect(user = fixtureUrl.username, options = defaultTimeouts) {
    const url = new URL(fixtureUrl);
    url.username = user;
    return new Pool({ connectionString: url.href, max: 1, options });
  }

  beforeAll(async () => {
    db = await openTestDatabase();
    ownerPool = connect();
    await ownerPool.query(`
      CREATE ROLE ${operator} LOGIN;
      CREATE ROLE ${member} LOGIN;
      CREATE ROLE insignia_fixture_web LOGIN IN ROLE insignia_runtime;
      CREATE ROLE insignia_fixture_worker LOGIN IN ROLE insignia_queue_consume;
      CREATE ROLE insignia_fixture_public LOGIN;
      GRANT USAGE ON SCHEMA shop_erasure_operator TO ${operator};
      GRANT EXECUTE ON FUNCTION shop_erasure_operator.admit(uuid) TO ${operator};
      GRANT ${operator} TO ${member};
    `);
  });
  afterAll(async () => {
    await db?.destroy();
    await ownerPool?.end();
  });

  async function fixture(
    order: 'early' | 'callback-first' = 'early',
    graceHours = 49,
    options: { missingScope?: boolean; leavePredecessorUnqualified?: boolean } = {},
  ) {
    const shopId = randomUUID();
    const shopDomain = `synthetic-${shopId}.myshopify.com`;
    const shopifyShopId = BigInt(`0x${randomBytes(6).toString('hex')}`).toString();
    const tenant = createTenantRepository(db);
    const webhooks = createShopifyWebhookRepository(db);
    const privacy = createCustomerPrivacyRepository(db);
    const external = (n: number) => `gid://shopify/AppInstallation/${n}`;
    const receive = (
      topic: 'app/uninstalled' | 'shop/redact' | 'customers/data_request',
      uninstallCapabilityDigest?: string,
      routedDomain = shopDomain,
    ) =>
      webhooks.receive({
        topic,
        shopDomain: routedDomain,
        apiVersion: '2026-10',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        uninstallCapabilityDigest,
        rawBody: Buffer.from(
          JSON.stringify(
            {
              'app/uninstalled': { id: shopifyShopId, myshopify_domain: shopDomain },
              'shop/redact': { shop_id: shopifyShopId, shop_domain: shopDomain },
              'customers/data_request': {
                shop_id: shopifyShopId,
                customer: { id: 1 },
                data_request: { id: 42 },
                orders_requested: [],
              },
            }[topic],
          ),
        ),
      });
    const uninstall = async (generation: number) => {
      const digest = randomBytes(32).toString('hex');
      await sql`INSERT INTO uninstall_destinations(capability_digest,shop_id,installation_generation,external_installation_id,state)
          VALUES(${digest},${shopId},${generation}::bigint,${external(generation)},'prepared')`.execute(db);
      await sql`UPDATE uninstall_destinations SET state='dispatched',dispatched_at=clock_timestamp()
          WHERE capability_digest=${digest}`.execute(db);
      const event = await receive('app/uninstalled', digest);
      expect(await webhooks.processUninstall(event.id)).toBe('deactivated');
      return event.id;
    };
    const reinstall = (generation: number) =>
      db.transaction().execute((tx) => tenant.startInstallation(tx, shopId, external(generation)));
    const request = async () => {
      const inbox = await receive('shop/redact');
      if (options.missingScope) {
        await sql`SELECT public.stage_shop_privacy_inbox(${inbox.id}::uuid)`.execute(db);
      }
      expect(await privacy.processInbox(inbox.id)).toMatchObject({ kind: 'SHOP_ERASURE_BLOCKED' });
      return inbox.id;
    };
    await db
      .transaction()
      .execute((tx) =>
        tenant.createShop(tx, { shopId, shopDomain, shopifyShopId, externalInstallationId: external(1) }),
      );
    if (options.leavePredecessorUnqualified) {
      await db.transaction().execute((tx) => tenant.deactivateCurrent(tx, shopId, '1'));
    } else {
      await uninstall(1);
    }
    await reinstall(2);
    const priorProof = order === 'callback-first' ? await uninstall(2) : undefined;
    const earlyRequest = await request();
    const proof = priorProof ?? (await uninstall(2));
    // Age only the synthetic installation window and leave actual collection/provenance unchanged.
    await sql`UPDATE installation_generations SET activated_at=activated_at-interval '49 hours',
      deactivated_at=deactivated_at-make_interval(hours=>${graceHours})
      WHERE shop_id=${shopId} AND generation=2`.execute(db);
    if (!options.missingScope) await createUninstallPrivacyRepository(db).recoverPending(1000);
    await sql`INSERT INTO method_catalog(shop_id,method_id,name) VALUES(${shopId},gen_random_uuid(),'Synthetic method')`.execute(
      db,
    );
    await sql`INSERT INTO product_configs(shop_id,config_id,external_product_id,draft_schema_version,draft_value)
      VALUES(${shopId},'shared','shared','test','{}')`.execute(db);
    return { shopId, request: earlyRequest, proof, receive, reinstall, stage: privacy.processInbox };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  async function preflight(f: Fixture, proof = f.proof) {
    const result = await ownerPool.query<{ evidence: Evidence }>(
      'SELECT shop_erasure_operator.preflight($1,$2) AS evidence',
      [f.request, proof],
    );
    const evidence = result.rows[0]?.evidence;
    if (!evidence) throw new Error('Missing fixture preflight evidence');
    return evidence;
  }
  async function approve(
    f: Fixture,
    settings: { evidence?: Evidence; ttl?: number; statementMs?: number; restorePreflight?: string } = {},
  ) {
    const approvalId = randomUUID();
    const evidence = settings.evidence ?? (await preflight(f));
    await ownerPool.query(
      `SELECT shop_erasure_operator.approve($1,$2,$3,$4,$5,$6,$7,$8,$9,
          clock_timestamp()+$10::int*interval '1 ms',100,$11,5000)`,
      [
        approvalId,
        randomUUID(),
        operator,
        f.request,
        f.proof,
        evidence.digest,
        randomBytes(32).toString('hex'),
        {
          backupDisposition: 'DISPOSABLE',
          objectCustody: 'DISPOSABLE',
          legalHold: 'CLEAR',
          restorePreflight: settings.restorePreflight ?? 'ISOLATED_PASSED',
        },
        evidence.counts,
        settings.ttl ?? 60_000,
        settings.statementMs ?? 3000,
      ],
    );
    return approvalId;
  }
  async function admit(approval: string, user = operator, options = defaultTimeouts) {
    const pool = connect(user, options);
    try {
      return (await pool.query('SELECT shop_erasure_operator.admit($1) AS result', [approval])).rows[0]?.result;
    } finally {
      await pool.end();
    }
  }
  async function snapshot(f: Fixture) {
    return (
      await ownerPool.query(
        `SELECT (SELECT operation FROM customer_privacy_receipts WHERE inbox_id=$1) AS receipt,
        ARRAY(SELECT installation_generation::text FROM shop_privacy_finalization_targets WHERE shop_id=$2 ORDER BY installation_generation) AS targets,
        (SELECT count(*)::int FROM method_catalog WHERE shop_id=$2) AS methods,
        (SELECT count(*)::int FROM product_configs WHERE shop_id=$2) AS configs,
        (SELECT count(*)::int FROM shop_erasure_operator.decisions WHERE shop_id=$2) AS decisions`,
        [f.request, f.shopId],
      )
    ).rows[0];
  }
  const finalize = async (shopId: string, generation: number) =>
    (
      await ownerPool.query<{ outcome: string }>(
        'SELECT public.finalize_shop_privacy_generation($1,$2,10) AS outcome',
        [shopId, generation],
      )
    ).rows[0]?.outcome;

  it('admits one exact successor and returns the committed result after response loss', async () => {
    const f = await fixture();
    const other = await fixture();
    const before = await snapshot(f);
    expect(before).toEqual({ receipt: 'SHOP_ERASURE_BLOCKED', targets: ['1'], methods: 1, configs: 1, decisions: 0 });
    expect(await finalize(f.shopId, 2)).toBe('no_authority');
    const beforeOther = await snapshot(other);
    const originalReceipt = await ownerPool.query('SELECT * FROM customer_privacy_receipts WHERE inbox_id=$1', [
      f.request,
    ]);
    await ownerPool.query("INSERT INTO pgboss.job(id,name,data) VALUES($1,$2,jsonb_build_object('inboxId',$1::uuid))", [
      f.proof,
      webhookQueue,
    ]);
    const evidence = await preflight(f);
    expect(evidence.counts).toMatchObject({ method_catalog: 1, queue_jobs: 1 });
    const approval = await approve(f, { evidence });
    const competingApproval = await approve(f, { evidence });
    const result = await admit(approval);
    expect(result).toMatchObject({ kind: 'GENERATION_ERASURE_STAGED', approvalId: approval });
    expect(await admit(approval)).toEqual(result);
    await expect(admit(competingApproval)).rejects.toThrow('existing successor fence');
    expect(await snapshot(f)).toEqual({ ...before, targets: ['1', '2'], methods: 0, decisions: 1 });
    expect(await snapshot(other)).toEqual(beforeOther);
    expect(
      (await ownerPool.query('SELECT * FROM customer_privacy_receipts WHERE inbox_id=$1', [f.request])).rows,
    ).toEqual(originalReceipt.rows);
    expect(
      (await ownerPool.query('SELECT 1 FROM pgboss.job WHERE id=$1 AND name=$2', [f.proof, webhookQueue])).rowCount,
    ).toBe(1);

    // Advance one bounded slice and then let a new generation take ownership.
    expect(await finalize(f.shopId, 2)).toBe('progress');
    await f.reinstall(3);
    await ownerPool.query(
      "INSERT INTO method_catalog(shop_id,method_id,name) VALUES($1,gen_random_uuid(),'New method')",
      [f.shopId],
    );
    for (let i = 0; i < 10; i++) await finalize(f.shopId, 2);
    expect(await snapshot(f)).toMatchObject({ targets: ['1', '2'], methods: 1, configs: 1, decisions: 1 });
    expect(await finalize(f.shopId, 3)).toBe('no_authority');
  });

  it('leaves normal authority alone when the callback qualifies or a newer receipt arrives', async () => {
    const normal = await fixture('callback-first');
    await expect(preflight(normal)).rejects.toThrow('normal successor collection order qualifies');
    expect(await snapshot(normal)).toMatchObject({ targets: ['1', '2'], decisions: 0 });

    const f = await fixture();
    const approval = await approve(f);
    const later = await f.receive('shop/redact');
    await expect(admit(approval)).rejects.toThrow('unresolved verified transport');
    await f.stage(later.id);
    await expect(admit(approval)).rejects.toThrow('another potentially qualifying shop receipt');
    await createUninstallPrivacyRepository(db).recoverPending(1000);
    expect(await snapshot(f)).toMatchObject({ targets: ['1', '2'], decisions: 0 });
  });

  it('refuses candidates before grace, missing or generic authority, and mismatched private proof', async () => {
    const fresh = await fixture('early', 47);
    await expect(preflight(fresh)).rejects.toThrow('grace period');
    const f = await fixture();
    const other = await fixture();
    await expect(preflight(f, other.proof)).rejects.toThrow('exact private uninstall proof required');
    const generic = await f.receive('app/uninstalled');
    await expect(preflight(f, generic.id)).rejects.toThrow('exact private uninstall proof required');
    await expect(preflight(f, randomUUID())).rejects.toThrow('exact private uninstall proof required');
    await expect(preflight(f)).rejects.toThrow('unresolved verified transport');
    expect(await snapshot(f)).toMatchObject({ targets: ['1'], methods: 1, decisions: 0 });
  });

  it('requires original scope and independent predecessor authority', async () => {
    const noScope = await fixture('early', 49, { missingScope: true });
    await expect(preflight(noScope)).rejects.toThrow('original exact frozen scope required');
    const noPredecessor = await fixture('early', 49, { leavePredecessorUnqualified: true });
    await expect(preflight(noPredecessor)).rejects.toThrow('predecessor erasure authority required');
    expect(await snapshot(noPredecessor)).toMatchObject({ targets: [], methods: 1, decisions: 0 });
  });

  it('leaves equal collection timestamps to normal recovery', async () => {
    const f = await fixture('callback-first', 47);
    const client = await ownerPool.connect();
    try {
      await client.query('BEGIN');
      // Model equal timestamps only inside a rolled-back synthetic transaction.
      await client.query('ALTER TABLE inbox_messages DISABLE TRIGGER inbox_collection_guard');
      await client.query(
        'UPDATE inbox_messages u SET collected_at=r.collected_at FROM inbox_messages r WHERE u.id=$1 AND r.id=$2',
        [f.proof, f.request],
      );
      await client.query('ALTER TABLE inbox_messages ENABLE TRIGGER inbox_collection_guard');
      await client.query(
        "UPDATE installation_generations SET deactivated_at=clock_timestamp()-interval '48 hours' WHERE shop_id=$1 AND generation=2",
        [f.shopId],
      );
      await client.query('SAVEPOINT before_preflight');
      await expect(client.query('SELECT shop_erasure_operator.preflight($1,$2)', [f.request, f.proof])).rejects.toThrow(
        'normal successor collection order qualifies',
      );
      await client.query('ROLLBACK TO before_preflight');
      await expect(
        client.query('SELECT public.recover_successor_shop_privacy($1,$2)', [f.request, f.proof]),
      ).resolves.toMatchObject({ rowCount: 1 });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('rechecks open customer requests, even when the pending header names a different shop', async () => {
    const f = await fixture();
    const approval = await approve(f);
    const pending = await f.receive('customers/data_request', undefined, 'unrelated-synthetic.myshopify.com');
    await expect(admit(approval)).rejects.toThrow('unresolved verified transport');
    expect(await f.stage(pending.id)).toMatchObject({ kind: 'DATA_REQUEST_PENDING_EXPORT' });
    await expect(admit(approval)).rejects.toThrow('customer privacy obligation requires resolution');
    expect(await snapshot(f)).toMatchObject({ targets: ['1'], methods: 1, decisions: 0 });
  });

  it('refuses reinstall and collection races at the final locks', async () => {
    const f = await fixture();
    const approval = await approve(f);
    const hold = await ownerPool.connect();
    try {
      await hold.query('BEGIN');
      await hold.query('SELECT 1 FROM shops WHERE shop_id=$1 FOR UPDATE', [f.shopId]);
      await expect(admit(approval)).rejects.toMatchObject({ code: '55P03' });
      await hold.query('ROLLBACK');

      // Real ingress keeps this lock from collection until COMMIT.
      await hold.query('BEGIN');
      await hold.query('LOCK TABLE inbox_messages IN ROW EXCLUSIVE MODE');
      await expect(admit(approval)).rejects.toMatchObject({ code: '55P03' });
      await hold.query('ROLLBACK');
    } finally {
      await hold.query('ROLLBACK');
      hold.release();
    }
    await f.reinstall(3);
    await expect(admit(approval)).rejects.toThrow('exact inactive current successor required');
    expect(await snapshot(f)).toMatchObject({ targets: ['1'], methods: 1, decisions: 0 });
  });

  it('refuses changed evidence, excess counts and expired approvals', async () => {
    const f = await fixture();
    const approval = await approve(f);
    await ownerPool.query('UPDATE shops SET updated_at=clock_timestamp() WHERE shop_id=$1', [f.shopId]);
    await expect(admit(approval)).rejects.toThrow('preflight evidence changed');

    const limited = await approve(f);
    await ownerPool.query(
      "INSERT INTO method_catalog(shop_id,method_id,name) VALUES($1,gen_random_uuid(),'Another method')",
      [f.shopId],
    );
    await expect(admit(limited)).rejects.toThrow('reviewed row budget exceeded');

    const expired = await approve(f, { ttl: 30 });
    await ownerPool.query('SELECT pg_sleep(0.05)');
    await expect(admit(expired)).rejects.toThrow('operator approval expired');
    expect(await snapshot(f)).toMatchObject({ targets: ['1'], methods: 2, decisions: 0 });
  });

  it('rolls back a failure or statement timeout after the fence triggers run', async () => {
    const f = await fixture();
    const approval = await approve(f, { statementMs: 200 });
    const before = await snapshot(f);
    const options = '-c lock_timeout=100ms -c statement_timeout=200ms -c transaction_timeout=5s';
    await expect(admit(approval)).rejects.toThrow('approved timeouts required');
    await ownerPool.query(`
      CREATE FUNCTION public.synthetic_operator_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected staging failure'; END $$;
      CREATE TRIGGER zzz_synthetic_operator_failure AFTER INSERT ON public.shop_privacy_fences
      FOR EACH ROW EXECUTE FUNCTION public.synthetic_operator_failure();
    `);
    try {
      await expect(admit(approval, operator, options)).rejects.toThrow('injected staging failure');
      expect(await snapshot(f)).toEqual(before);
      await ownerPool.query(`
        CREATE OR REPLACE FUNCTION public.synthetic_operator_failure() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $$;
      `);
      await expect(admit(approval, operator, options)).rejects.toMatchObject({ code: '57014' });
      expect(await snapshot(f)).toEqual(before);
    } finally {
      await ownerPool.query('DROP TRIGGER zzz_synthetic_operator_failure ON public.shop_privacy_fences');
      await ownerPool.query('DROP FUNCTION public.synthetic_operator_failure()');
    }
    expect(await admit(approval, operator, options)).toMatchObject({ approvalId: approval });
  });

  it('refuses to commit effects after the approval expires during a transaction', async () => {
    const f = await fixture();
    const approval = await approve(f, { ttl: 500 });
    const before = await snapshot(f);
    const pool = connect(operator);
    const session = await pool.connect();
    try {
      await session.query('BEGIN');
      expect((await session.query('SELECT shop_erasure_operator.admit($1)', [approval])).rowCount).toBe(1);
      await session.query('SELECT pg_sleep(0.55)');
      await expect(session.query('COMMIT')).rejects.toThrow('operator transaction deadline exceeded');
    } finally {
      session.release();
      await pool.end();
    }
    expect(await snapshot(f)).toEqual(before);
  });

  it('keeps restore on HOLD and refuses an approval whose external preflight failed', async () => {
    const f = await fixture();
    await expect(approve(f, { restorePreflight: 'FAILED' })).rejects.toThrow(
      'isolated restore and hold clearance required',
    );
    await expect(exportErasureExclusions(ownerPool)).rejects.toThrow(
      'operator shop erasure requires a compatible exclusions format',
    );
    const data = {
      assetFences: [],
      exportedAt: '2026-12-16T00:00:00Z',
      generations: [],
      inboxes: [],
      links: [],
      orderFences: [],
      quoteFences: [],
      receipts: [],
      schemaIdentity: 'a'.repeat(64),
      shopFences: [],
      shops: [],
      uninstallRecoveries: [],
      uninstallScopes: [],
    };
    await expect(
      importErasureExclusions(ownerPool, {
        format: 'insignia-privacy-erasure-exclusions-v2',
        data,
        sha256: createHash('sha256').update(JSON.stringify(data)).digest('hex'),
      }),
    ).rejects.toThrow('operator shop erasure requires a compatible exclusions format');
    expect(await snapshot(f)).toMatchObject({ targets: ['1'], methods: 1, decisions: 0 });
  });

  it('keeps backing its own generation after the finalizer tokenises the installation', async () => {
    const f = await fixture();
    const approval = await approve(f);
    await admit(approval);
    for (let step = 0; step < 100; step++) {
      // The queue is empty for this fixture. Acknowledge only its actual erased transport.
      await ownerPool.query(
        `
        UPDATE shopify_webhook_deliveries d SET queue_cleanup_pending=false
         FROM shop_privacy_transport_scope t JOIN inbox_messages e ON e.id=t.inbox_id
        WHERE d.inbox_id=t.inbox_id AND t.shop_id=$1 AND e.erasure_state='erased'
          AND NOT EXISTS (SELECT 1 FROM pgboss.job WHERE name=$2 AND id=d.inbox_id)`,
        [f.shopId, webhookQueue],
      );
      const successor = await finalize(f.shopId, 2);
      const predecessor = await finalize(f.shopId, 1);
      if (successor === 'drained' && predecessor === 'drained') break;
      if (step === 99) throw new Error(`Fixture drain failed after tokenisation: ${successor}, ${predecessor}`);
    }
    const proof = await ownerPool.query(
      `SELECT d.installation_token=i.external_installation_id AS token_matches, s.shopify_shop_id IS NULL AS detached
        FROM shop_erasure_operator.decisions d JOIN installation_generations i
          ON i.shop_id=d.shop_id AND i.generation=d.installation_generation
        JOIN shops s ON s.shop_id=d.shop_id WHERE d.approval_id=$1`,
      [approval],
    );
    expect(proof.rows).toEqual([{ token_matches: true, detached: true }]);
    expect(await snapshot(f)).toMatchObject({ receipt: 'SHOP_ERASURE_BLOCKED', targets: ['1', '2'], configs: 0 });
  });

  it('denies public, web, worker and operator-member access to approval and writes', async () => {
    const f = await fixture();
    const approval = await approve(f);
    for (const role of ['insignia_fixture_web', 'insignia_fixture_worker', 'insignia_fixture_public']) {
      await expect(admit(approval, role)).rejects.toMatchObject({ code: '42501' });
      const permissions = await ownerPool.query(
        `SELECT has_table_privilege($1,'shop_erasure_operator.decisions','INSERT,UPDATE,DELETE,TRUNCATE') AS writes,
           has_function_privilege($1,'shop_erasure_operator.admit(uuid)','EXECUTE') AS invokes`,
        [role],
      );
      expect(permissions.rows).toEqual([{ writes: false, invokes: false }]);
    }
    await expect(admit(approval, member)).rejects.toThrow('named operator approval required');
    const pool = connect(operator);
    try {
      await expect(
        pool.query('SELECT shop_erasure_operator.preflight($1,$2)', [f.request, f.proof]),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        pool.query('UPDATE shop_erasure_operator.approvals SET expires_at=clock_timestamp()'),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(pool.query('INSERT INTO shop_erasure_operator.decisions DEFAULT VALUES')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await pool.end();
    }
    expect(await snapshot(f)).toMatchObject({ targets: ['1'], methods: 1, decisions: 0 });
  });
});
