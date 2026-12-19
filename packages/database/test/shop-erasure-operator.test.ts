import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportErasureExclusions, importErasureExclusions } from '../../../scripts/privacy/restore-exclusions.mts';
import { runShopErasureRehearsal } from '../../../test-fixtures/shop-erasure-operator/admit.mts';
import { fixtureOwnerConnection } from '../../../test-fixtures/shop-erasure-operator/connection.mts';
import { createDatabase } from '../src/client/database.js';
import { createCustomerPrivacyRepository } from '../src/repositories/customer-privacy.js';
import { createShopifyWebhookRepository } from '../src/repositories/shopify-webhooks.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import { createUninstallPrivacyRepository } from '../src/repositories/uninstall-privacy.js';

const fixtureAddress = process.env.DATABASE_URL ?? '';
const rehearse = process.env.SHOP_ERASURE_REHEARSAL === '1';

type Evidence = { counts: Record<string, number>; digest: string };
const operator = 'insignia_fixture_erasure_operator';
const member = 'insignia_fixture_erasure_member';
const webhookQueue = 'insignia.shopify-webhook.v1';
const fixturePasswords = Object.fromEntries(
  [operator, member, 'insignia_fixture_web', 'insignia_fixture_worker', 'insignia_fixture_public'].map((role) => [
    role,
    randomBytes(32).toString('hex'),
  ]),
);
const defaultTimeouts = '-c lock_timeout=100ms -c statement_timeout=3s -c transaction_timeout=5s';

describe.runIf(rehearse)('operator shop erasure admission', { timeout: 60_000 }, () => {
  let endpoint: Awaited<ReturnType<typeof fixtureOwnerConnection>>;
  let db: ReturnType<typeof createDatabase>;
  let ownerPool: Pool;

  function connect(user = endpoint.user, options = defaultTimeouts) {
    const password = user === endpoint.user ? endpoint.password : fixturePasswords[user];
    if (!password) throw new Error('Named fixture role required');
    return new Pool({ ...endpoint, user, password, max: 1, options });
  }

  beforeAll(async () => {
    endpoint = await fixtureOwnerConnection(fixtureAddress);
    db = createDatabase(new Pool({ ...endpoint, max: 8 }));
    ownerPool = connect();
    await ownerPool.query('SELECT shop_erasure_operator.require_fixture()');
    await ownerPool.query(`
      CREATE ROLE ${operator} LOGIN PASSWORD '${fixturePasswords[operator]}';
      CREATE ROLE ${member} LOGIN PASSWORD '${fixturePasswords[member]}';
      CREATE ROLE insignia_fixture_web LOGIN PASSWORD '${fixturePasswords.insignia_fixture_web}' IN ROLE insignia_runtime;
      CREATE ROLE insignia_fixture_worker LOGIN PASSWORD '${fixturePasswords.insignia_fixture_worker}' IN ROLE insignia_queue_consume;
      CREATE ROLE insignia_fixture_public LOGIN PASSWORD '${fixturePasswords.insignia_fixture_public}';
      GRANT USAGE ON SCHEMA shop_erasure_operator TO ${operator};
      GRANT EXECUTE ON FUNCTION shop_erasure_operator.request(uuid) TO ${operator};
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
    options: { missingScope?: boolean; leavePredecessorUnqualified?: boolean; genericUninstalls?: boolean } = {},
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
    const reinstall = (generation: number, beforeCommit?: () => Promise<void>) =>
      db.transaction().execute(async (tx) => {
        const started = await tenant.startInstallation(tx, shopId, external(generation));
        await beforeCommit?.();
        return started;
      });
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
    if (options.genericUninstalls) await receive('app/uninstalled');
    if (options.leavePredecessorUnqualified) {
      await db.transaction().execute((tx) => tenant.deactivateCurrent(tx, shopId, '1'));
    } else {
      await uninstall(1);
    }
    await reinstall(2);
    const priorProof = order === 'callback-first' ? await uninstall(2) : undefined;
    if (options.genericUninstalls) await receive('app/uninstalled');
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
    settings: {
      evidence?: Evidence;
      ttl?: number;
      statementMs?: number;
      restorePreflight?: string;
      submit?: boolean;
    } = {},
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
    if (settings.submit !== false) await request(approvalId);
    return approvalId;
  }
  async function request(approval: string, user = operator) {
    const pool = connect(user);
    try {
      return (await pool.query('SELECT shop_erasure_operator.request($1) AS result', [approval])).rows[0]?.result;
    } finally {
      await pool.end();
    }
  }
  const admit = (approval: string) => runShopErasureRehearsal(fixtureAddress, approval);

  async function waitForLock(predicate: string) {
    const deadline = Date.now() + 1500;
    do {
      const result = await sql<{ waiting: boolean }>`SELECT EXISTS (
        SELECT 1 FROM pg_locks WHERE NOT granted AND ${sql.raw(predicate)}
      ) AS waiting`.execute(db);
      if (result.rows[0]?.waiting) return;
      await delay(10);
    } while (Date.now() < deadline);
    throw new Error('Expected fixture transaction to reach the lock');
  }

  async function withWriteGate(
    table: 'public.shopify_webhook_deliveries' | 'public.shop_privacy_fences',
    exercise: (release: () => Promise<void>) => Promise<void>,
  ) {
    const client = await ownerPool.connect();
    const release = async () => {
      await client.query('SELECT pg_advisory_unlock(1032,88)');
    };
    try {
      await client.query(`
        CREATE FUNCTION public.synthetic_erasure_gate() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(1032,88); RETURN NEW; END $$;
        CREATE TRIGGER zzz_synthetic_erasure_gate AFTER INSERT ON ${table}
          FOR EACH ROW EXECUTE FUNCTION public.synthetic_erasure_gate();
        SELECT pg_advisory_lock(1032,88);
      `);
      await exercise(release);
    } finally {
      await release();
      await client.query(`
        DROP TRIGGER IF EXISTS zzz_synthetic_erasure_gate ON ${table};
        DROP FUNCTION IF EXISTS public.synthetic_erasure_gate();
      `);
      client.release();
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
  async function deliveryEvidence(shopId: string, inboxId: string) {
    return (
      await sql`SELECT e.collected_at>f.created_at AS collected_after_fence,e.state,
       EXISTS (SELECT 1 FROM shop_privacy_transport_scope WHERE shop_id=f.shop_id AND inbox_id=e.id) AS scoped
       FROM inbox_messages e CROSS JOIN shop_privacy_fences f
       WHERE f.shop_id=${shopId} AND f.installation_generation=2 AND e.id=${inboxId}::uuid`.execute(db)
    ).rows[0];
  }
  const finalize = async (shopId: string, generation: number) =>
    (
      await ownerPool.query<{ outcome: string }>(
        'SELECT public.finalize_shop_privacy_generation($1,$2,10) AS outcome',
        [shopId, generation],
      )
    ).rows[0]?.outcome;

  it('pins the request and fixture checks to the catalog first for the named login', async () => {
    const pool = connect(operator);
    try {
      const result = await pool.query(`
        SELECT p.proname, p.proconfig FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'shop_erasure_operator' AND p.proname IN ('request', 'require_fixture')
        ORDER BY p.proname`);
      expect(result.rows.map((row) => row.proname)).toEqual(['request', 'require_fixture']);
      for (const row of result.rows) expect(row.proconfig).toContain('search_path=pg_catalog, pg_temp');
    } finally {
      await pool.end();
    }
  });

  it('ordinary v2 accepts the predecessor baseline and holds on an operator-only successor fence', async () => {
    const f = await fixture();
    const legacy = await exportErasureExclusions(ownerPool);
    expect(legacy.format).toBe('insignia-privacy-erasure-exclusions-v2');
    await admit(await approve(f));

    await expect(exportErasureExclusions(ownerPool)).rejects.toThrow('foreign erasure fence');
    const extraFence = await ownerPool.query(
      `SELECT shop_id,installation_generation::text,source_inbox_id,created_at::text FROM shop_privacy_fences
        WHERE shop_id=$1 AND installation_generation=2`,
      [f.shopId],
    );
    const data = { ...legacy.data, shopFences: [...legacy.data.shopFences, ...extraFence.rows] };
    const canonical = JSON.stringify(data, (_key, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value,
    );
    await expect(
      importErasureExclusions(ownerPool, {
        format: legacy.format,
        data,
        sha256: createHash('sha256').update(canonical).digest('hex'),
      }),
    ).rejects.toThrow('foreign erasure fence');
  });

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
    const approval = await approve(f, { evidence, ttl: 1400 });
    const competingApproval = await approve(f, { evidence });
    // The real owner process commits, but the client discards its reply.
    const runner = fileURLToPath(new URL('../../../test-fixtures/shop-erasure-operator/admit.mts', import.meta.url));
    execFileSync(process.execPath, [runner, approval], {
      env: { ...process.env, DATABASE_URL: fixtureAddress },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    await ownerPool.query(
      'SELECT pg_sleep_until(expires_at) FROM shop_erasure_operator.approvals WHERE approval_id=$1',
      [approval],
    );
    const result = await request(approval);
    expect(result).toMatchObject({ kind: 'GENERATION_ERASURE_STAGED', approvalId: approval });
    expect(await admit(approval)).toEqual(result);
    expect(await request(approval)).toEqual(result);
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

  it('leaves a request inside the five-minute uninstall window to normal recovery', async () => {
    const f = await fixture('early', 47, { genericUninstalls: true });
    await ownerPool.query(
      "UPDATE installation_generations SET deactivated_at=clock_timestamp()-interval '49 hours' WHERE shop_id=$1 AND generation=2",
      [f.shopId],
    );
    await expect(preflight(f)).rejects.toThrow('normal successor collection order qualifies');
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

  it('refuses while a real reinstall is uncommitted and then observes the active generation', async () => {
    const f = await fixture();
    const approval = await approve(f);
    let markPaused = () => {};
    const paused = new Promise<void>((resolve) => {
      markPaused = resolve;
    });
    let resume = () => {};
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const reinstall = f.reinstall(3, async () => {
      markPaused();
      await gate;
    });
    try {
      await Promise.race([paused, reinstall]);
      await expect(admit(approval)).rejects.toMatchObject({ code: '55P03' });
    } finally {
      resume();
      await reinstall;
    }
    await expect(admit(approval)).rejects.toThrow('exact inactive current successor required');
    expect(await snapshot(f)).toMatchObject({ targets: ['1'], methods: 1, decisions: 0 });
  });

  it('refuses while a real ingress transaction has inserted routing and then observes its committed delivery', async () => {
    const f = await fixture();
    const approval = await approve(f);
    await withWriteGate('public.shopify_webhook_deliveries', async (release) => {
      const delivery = f.receive('shop/redact');
      try {
        await waitForLock("locktype='advisory' AND classid=1032 AND objid=88");
        await expect(admit(approval)).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await release();
        await delivery;
      }
    });
    await expect(admit(approval)).rejects.toThrow('unresolved verified transport');
    expect(await snapshot(f)).toMatchObject({ targets: ['1'], methods: 1, decisions: 0 });
  });

  it('serializes a real customer delivery behind admission without including it in the fence', async () => {
    const f = await fixture();
    const approval = await approve(f);
    await withWriteGate('public.shop_privacy_fences', async (release) => {
      const admitted = admit(approval);
      let delivery: ReturnType<Fixture['receive']> | undefined;
      try {
        await waitForLock("locktype='advisory' AND classid=1032 AND objid=88");
        delivery = f.receive('customers/data_request');
        await waitForLock("relation='public.inbox_messages'::regclass AND mode='RowExclusiveLock'");
      } finally {
        await release();
        await admitted;
      }
      const event = await delivery;
      const afterFence = await deliveryEvidence(f.shopId, event.id);
      expect(afterFence).toEqual({ collected_after_fence: true, state: 'pending', scoped: false });
      expect(await f.stage(event.id)).toMatchObject({ kind: 'DATA_REQUEST_PENDING_EXPORT' });
    });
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

    const expired = await approve(f, { ttl: 250 });
    await ownerPool.query('SELECT pg_sleep(0.3)');
    await expect(admit(expired)).rejects.toThrow('operator approval expired');
    expect(await snapshot(f)).toMatchObject({ targets: ['1'], methods: 2, decisions: 0 });
  });

  it('rolls back a failure or statement timeout after the fence triggers run', async () => {
    const f = await fixture();
    const approval = await approve(f, { statementMs: 200 });
    const before = await snapshot(f);
    await ownerPool.query(`
      CREATE FUNCTION public.synthetic_operator_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected staging failure'; END $$;
      CREATE TRIGGER zzz_synthetic_operator_failure AFTER INSERT ON public.shop_privacy_fences
      FOR EACH ROW EXECUTE FUNCTION public.synthetic_operator_failure();
    `);
    try {
      await expect(admit(approval)).rejects.toThrow('injected staging failure');
      expect(await snapshot(f)).toEqual(before);
      await ownerPool.query(`
        CREATE OR REPLACE FUNCTION public.synthetic_operator_failure() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $$;
      `);
      await expect(admit(approval)).rejects.toMatchObject({ code: '57014' });
      expect(await snapshot(f)).toEqual(before);
    } finally {
      await ownerPool.query('DROP TRIGGER zzz_synthetic_operator_failure ON public.shop_privacy_fences');
      await ownerPool.query('DROP FUNCTION public.synthetic_operator_failure()');
    }
    expect(await admit(approval)).toMatchObject({ approvalId: approval });
  });

  it('denies the named login the mutation even with caller-owned transaction and timer settings', async () => {
    const f = await fixture();
    const approval = await approve(f);
    const before = await snapshot(f);
    const impersonation = new URL(fixtureAddress);
    impersonation.password = fixturePasswords[operator] ?? '';
    await expect(runShopErasureRehearsal(impersonation.href, approval)).rejects.toMatchObject({ code: '28P01' });
    const pool = connect(operator);
    const session = await pool.connect();
    try {
      await session.query('BEGIN');
      await session.query('SET CONSTRAINTS ALL IMMEDIATE');
      await expect(session.query('SELECT shop_erasure_operator.admit($1)', [approval])).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await session.query('ROLLBACK');
      session.release();
      await pool.end();
    }
    expect(await snapshot(f)).toEqual(before);
  });

  it('keeps an uncommitted named request outside the owner transaction', async () => {
    const f = await fixture();
    const approval = await approve(f, { submit: false });
    const pool = connect(operator);
    const session = await pool.connect();
    try {
      await session.query('BEGIN');
      const submitted = await session.query('SELECT shop_erasure_operator.request($1) AS result', [approval]);
      expect(submitted.rows[0]?.result).toEqual({ kind: 'APPROVAL_REQUESTED', approvalId: approval });
      await expect(admit(approval)).rejects.toThrow('committed named operator request required');
      expect(await snapshot(f)).toMatchObject({ targets: ['1'], methods: 1, decisions: 0 });
      await session.query('COMMIT');
    } finally {
      await session.query('ROLLBACK');
      session.release();
      await pool.end();
    }
    expect(await admit(approval)).toMatchObject({ approvalId: approval });
  });

  it('rolls back the immediate fence effects when the approval expires during staging', async () => {
    const f = await fixture();
    const before = await snapshot(f);
    await ownerPool.query(`
      CREATE FUNCTION public.synthetic_erasure_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE expires timestamptz;
      BEGIN
        IF EXISTS (SELECT 1 FROM method_catalog WHERE shop_id=NEW.shop_id) THEN
          RAISE EXCEPTION 'fixture expected the catalog to be deleted by the earlier trigger';
        END IF;
        SELECT expires_at INTO STRICT expires FROM shop_erasure_operator.decisions
          WHERE shop_id=NEW.shop_id AND installation_generation=NEW.installation_generation;
        PERFORM pg_sleep_until(expires + interval '10 ms');
        RETURN NEW;
      END $$;
      CREATE TRIGGER zzz_synthetic_erasure_expiry AFTER INSERT ON public.shop_privacy_fences
        FOR EACH ROW EXECUTE FUNCTION public.synthetic_erasure_expiry();
    `);
    try {
      const approval = await approve(f, { ttl: 850 });
      await expect(admit(approval)).rejects.toThrow('operator transaction deadline exceeded');
      expect(await snapshot(f)).toEqual(before);
      await expect(request(approval)).rejects.toThrow('operator approval expired');
    } finally {
      await ownerPool.query('DROP TRIGGER zzz_synthetic_erasure_expiry ON public.shop_privacy_fences');
      await ownerPool.query('DROP FUNCTION public.synthetic_erasure_expiry()');
    }
  });

  it('refuses an approval whose external preflight failed', async () => {
    const f = await fixture();
    await expect(approve(f, { restorePreflight: 'FAILED' })).rejects.toThrow(
      'isolated restore and hold clearance required',
    );
    expect(await snapshot(f)).toMatchObject({ targets: ['1'], methods: 1, decisions: 0 });
  });

  it('keeps backing its own generation after the finalizer tokenises the installation', async () => {
    const f = await fixture();
    const approval = await approve(f);
    await admit(approval);
    const bound = await ownerPool.query(
      `SELECT d.destination_proof,
        d.destination_proof=public.shop_privacy_digest(jsonb_build_array('operator-restore-callback',a.capability_digest))
          AS original_matches
        FROM shop_erasure_operator.decisions d JOIN uninstall_delivery_authority a ON a.inbox_id=d.uninstall_inbox_id
        WHERE d.approval_id=$1`,
      [approval],
    );
    expect(bound.rows).toEqual([
      { destination_proof: expect.stringMatching(/^[0-9a-f]{64}$/), original_matches: true },
    ]);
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
      `SELECT d.installation_token=i.external_installation_id AS token_matches, s.shopify_shop_id IS NULL AS detached,
        d.destination_proof, NOT EXISTS (SELECT 1 FROM uninstall_delivery_authority a WHERE a.inbox_id=d.uninstall_inbox_id)
          AS authority_compacted
        FROM shop_erasure_operator.decisions d JOIN installation_generations i
          ON i.shop_id=d.shop_id AND i.generation=d.installation_generation
        JOIN shops s ON s.shop_id=d.shop_id WHERE d.approval_id=$1`,
      [approval],
    );
    expect(proof.rows).toEqual([
      {
        token_matches: true,
        detached: true,
        destination_proof: bound.rows[0]?.destination_proof,
        authority_compacted: true,
      },
    ]);
    expect(await snapshot(f)).toMatchObject({ receipt: 'SHOP_ERASURE_BLOCKED', targets: ['1', '2'], configs: 0 });
  });

  it('denies public, web, worker and operator-member access to approval and writes', async () => {
    const f = await fixture();
    const approval = await approve(f);
    for (const role of ['insignia_fixture_web', 'insignia_fixture_worker', 'insignia_fixture_public']) {
      await expect(request(approval, role)).rejects.toMatchObject({ code: '42501' });
      const permissions = await ownerPool.query(
        `SELECT has_table_privilege($1,'shop_erasure_operator.decisions','INSERT,UPDATE,DELETE,TRUNCATE') AS writes,
           has_function_privilege($1,'shop_erasure_operator.admit(uuid)','EXECUTE') AS admits,
           has_function_privilege($1,'shop_erasure_operator.request(uuid)','EXECUTE') AS requests`,
        [role],
      );
      expect(permissions.rows).toEqual([{ writes: false, admits: false, requests: false }]);
    }
    await expect(request(approval, member)).rejects.toThrow('named operator approval required');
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
