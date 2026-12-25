import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { ActivationReadinessPort, ExpectedFunctionBuild } from '@insignia/application';
import { type Kysely, sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectDatabaseSnapshot } from '../../../scripts/operations/heartbeat-snapshot.mts';
import type { Database } from '../src/client/database.js';
import type { DurableCore } from '../src/durable-core.js';
import { createDurableCore } from '../src/index.js';
import { CONFIG_DRAFT_STORAGE_VERSION } from '../src/repositories/config.js';
import type { ProductionPublicationRemote } from '../src/repositories/production-publication.js';
import { createPublicationRepository } from '../src/repositories/publication.js';
import { openTestDatabase } from './support/postgres.js';

// No persisted production release record: these are injected synthetic premises only.
const now = new Date('2026-10-01T12:00:00.000Z');
const fieldKeys = {
  public_config: 'insignia_public_config_v2',
  registration: 'insignia_registration_v2',
  policy: 'insignia_policy_v2',
};
type Mode = 'required' | 'optional';
type Identity = { shopId: string; configId: string; operationId: string };

describe.runIf(Boolean(process.env.DATABASE_URL))('PG18 production activation', () => {
  let database: Kysely<Database>;
  let core: DurableCore;
  // When set, every UPDATE of publication progress or operation rows first records whether its transaction holds a row
  // lock on `shops`.
  let shopLockAudit: { text: string; locked: boolean }[] | undefined;
  const publicationWrite = /^\s*update\s+"?(m4_publication_progress|publication_operations)"?\s/i;
  beforeAll(async () => {
    database = await openTestDatabase();
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
    pool.on('connect', (client) => {
      const original = client.query.bind(client);
      client.query = ((...args: unknown[]) => {
        const input = args[0] as string | { text?: string };
        const text = typeof input === 'string' ? input : (input?.text ?? '');
        const audit = shopLockAudit;
        if (!audit || !publicationWrite.test(text)) return Reflect.apply(original, client, args);
        return (
          Reflect.apply(original, client, [
            `SELECT EXISTS(SELECT FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='relation'
              AND relation='public.shops'::regclass AND mode='RowShareLock' AND granted) AS locked`,
          ]) as Promise<{ rows: { locked: boolean }[] }>
        ).then((check) => {
          audit.push({ text: text.trim().slice(0, 60), locked: check.rows[0]?.locked === true });
          return Reflect.apply(original, client, args);
        });
      }) as typeof client.query;
    });
    core = createDurableCore(pool);
  });
  afterAll(async () => {
    await core?.close();
    await database?.destroy();
  });

  async function fixture() {
    const shopId = randomUUID();
    const providerShop = BigInt(`0x${shopId.replaceAll('-', '').slice(0, 12)}`).toString();
    const configId = randomUUID();
    await core.transactions.run(async (tx) => {
      await core.tenants.createShop(tx, { shopId, shopDomain: `${shopId}.test.example`, shopifyShopId: providerShop });
      await core.configs.createConfig(tx, {
        shopId,
        configId,
        externalProductId: '42',
        draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
        draftValue: {},
      });
    });
    let generation = '1';
    const scope = async () => {
      const found = await core.tenants.getActiveAuthorizationScope({ shopId, installationGeneration: generation });
      if (!found) throw new Error('Synthetic shop missing');
      return found;
    };
    const addKey = async () => {
      const publicKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
      await sql`INSERT INTO signing_keys (shop_id, installation_generation, authorization_generation, key_id,
        public_key, public_key_fingerprint, private_envelope, wrapping_key_id, state, first_valid_day, last_valid_day)
        VALUES (${shopId}, ${generation}::bigint, ${(await scope()).authorizationGeneration}::uuid, 7, ${publicKey},
          ${createHash('sha256').update(publicKey).digest('hex')}, '{"v":1}'::jsonb, 'synthetic', 'active', 20000, 30000)`.execute(
        database,
      );
    };
    await addKey();

    type Cell = NonNullable<Awaited<ReturnType<ProductionPublicationRemote['read']>>>;
    const cells = new Map<string, Cell>();
    const writes: string[] = [];
    let crash: { write: number; when: 'before' | 'after' } | undefined;
    let beforeRead: (() => Promise<void>) | undefined;
    const remote: ProductionPublicationRemote = {
      read: async (target) => {
        await beforeRead?.();
        return cells.get(target.field) ?? null;
      },
      set: async (target) => {
        const crashed = crash?.write === writes.length + 1 ? crash.when : undefined;
        if (crashed) crash = undefined;
        if (crashed === 'before') throw new Error('process ended');
        if ((cells.get(target.field)?.compareDigest ?? null) !== target.compareDigest) throw { kind: 'cas_conflict' };
        const observed = {
          ownerId: target.productId ?? target.shopifyShopId,
          namespace: `app--${target.appId}`,
          key: fieldKeys[target.field],
          type: target.field === 'public_config' ? 'json' : 'single_line_text_field',
          value: target.value,
          compareDigest: createHash('sha256').update(target.value).digest('hex'),
        };
        cells.set(target.field, observed);
        writes.push(`${target.field}${/:pending$|:ready$/.exec(target.value)?.[0] ?? ''}`);
        if (crashed) throw new Error('process ended');
        return { observed };
      },
    };
    let releaseMissing = false;
    let expired = false;
    const readiness = (): Omit<ActivationReadinessPort, 'observeProjection'> => {
      const artifactScope = { shopId, installationGeneration: generation, appClientId: 'a'.repeat(32) };
      const object = { apiVersion: '2026-07', inputQuerySha256: 'a'.repeat(64) };
      const transform = { ...object, functionId: 't', handle: 't', apiType: 'cart_transform' as const };
      const validation = { ...object, functionId: 'v', handle: 'v', apiType: 'cart_checkout_validation' as const };
      const build: ExpectedFunctionBuild = {
        ...artifactScope,
        schemaVersion: 1,
        sourceCommit: 'c'.repeat(40),
        appVersionRef: 'synthetic-release',
        devPreviewRef: null,
        transform: { ...transform, wasmSha256: 'b'.repeat(64) },
        validation: { ...validation, wasmSha256: 'b'.repeat(64) },
      };
      return {
        expectedBuild: { read: async () => build },
        trustedEvidence: {
          read: async () =>
            releaseMissing
              ? null
              : {
                  ...build,
                  evidenceKind: 'RELEASE_BOUND',
                  observedAt: now.toISOString(),
                  expiresAt: '2026-10-02T12:00:00.000Z',
                },
        },
        observeFunctions: async () => ({
          transform: 'present',
          validation: 'present',
          observation: { ...artifactScope, observedAt: now.toISOString(), transform, validation },
        }),
        currentDay: () => 20727,
      };
    };
    /** Another staff tab, or the server after a restart: nothing but the database and Shopify is shared. */
    const tab = () =>
      core.productionActivations.create({
        appId: '101',
        appClientId: 'a'.repeat(32),
        remote,
        readiness: readiness(),
        now: () => now,
        maxObservationAgeMs: 1000,
        beforeWrite: () => !expired,
      });
    const prepare = async (mode: Mode): Promise<Identity> => {
      const revisionId = randomUUID();
      await core.transactions.run((tx) =>
        core.configs.createValidatedRevision(tx, {
          shopId,
          configId,
          revisionId,
          mode,
          sourceDraftVersion: '1',
          sourceInstallationGeneration: generation,
          createdByRef: 'synthetic',
          publishedValue: {
            version: 'm2-published-config-v1',
            shopId,
            productId: '42',
            revisionId,
            shopCurrency: 'USD',
            methods: [],
            placements: [],
            productionOptions: [],
            pricingRules: [],
          },
          geometry: {
            version: 'm5-geometry-v1',
            value: {
              version: 'm5-geometry-v1',
              views: [{ id: 'front', variantImages: [], placements: [] }],
              steps: [],
            },
          },
          presentation: { version: 'm5-presentation-v1', labels: {} },
        }),
      );
      const identity = { shopId, configId, operationId: randomUUID() };
      await tab().publications.prepare({ ...identity, revisionId, mode });
      return identity;
    };
    /** Steps like a publish request does, until it is live, waits or has ended. */
    const run = async (id: Identity, steps = 20): Promise<string> => {
      const { publications, advance } = tab();
      let last = 'PENDING';
      for (let i = 0; i < steps && last === 'PENDING'; i++) {
        const step = await publications.advance(id.shopId, id.configId, id.operationId);
        last = step.kind === 'REMOTE_READY_ACTIVATION_PENDING' ? (await advance(id)).kind : step.kind;
      }
      return last;
    };
    /** Every field is written and read back; only going live is left. */
    const toLastStep = async (id: Identity) => {
      await run(id, 4);
      const { kind } = await tab().publications.advance(id.shopId, id.configId, id.operationId);
      expect(kind).toBe('REMOTE_READY_ACTIVATION_PENDING');
    };
    return {
      toLastStep,
      shopId,
      configId,
      scope,
      cells,
      writes,
      tab,
      prepare,
      run,
      publish: async (mode: Mode) => {
        const identity = await prepare(mode);
        expect(await run(identity)).toBe('ACTIVE');
        return identity;
      },
      reinstall: async () => {
        generation = await core.transactions.run((tx) => core.tenants.startInstallation(tx, shopId));
        await addKey();
      },
      set crash(value: typeof crash) {
        crash = value;
      },
      set releaseMissing(value: boolean) {
        releaseMissing = value;
      },
      set expired(value: boolean) {
        expired = value;
      },
      set beforeRead(value: typeof beforeRead) {
        beforeRead = value;
      },
    };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  const record = async (id: Identity) =>
    (
      await sql<{ status: string; phase: string; live: boolean; evidence: string }>`SELECT o.status, p.phase,
        c.effective_operation_id IS NOT DISTINCT FROM o.operation_id
          AND publication_is_live(c.shop_id, c.config_id, o.operation_sequence, c.publication_sequence) AS live,
        (SELECT count(*)::text FROM m5_activation_evidence e WHERE e.operation_id=o.operation_id) AS evidence
        FROM publication_operations o JOIN m4_publication_progress p USING (shop_id, config_id, operation_id)
        JOIN product_configs c USING (shop_id, config_id)
        WHERE o.shop_id=${id.shopId} AND o.operation_id=${id.operationId}`.execute(database)
    ).rows[0];
  const live = { status: 'activated', phase: 'active', live: true, evidence: '1' };
  const four = ['public_config', 'registration:pending', 'policy', 'registration:ready'];

  it.each([1, 2, 3, 4].flatMap((write) => (['before', 'after'] as const).map((when) => ({ write, when }))))(
    'a first publish whose process ends $when write $write is finished by another tab, without a second write',
    async (crash) => {
      const f = await fixture();
      const identity = await f.prepare('required');
      f.crash = crash;
      await expect(f.run(identity)).rejects.toThrow('process ended');
      expect(await record(identity)).toMatchObject({ status: 'requested', live: false, evidence: '0' });
      expect(await f.run(identity)).toBe('ACTIVE');
      expect(f.writes).toEqual(four);
      expect(await record(identity)).toEqual(live);
      expect(await f.run(identity), 'repeated').toBe('ACTIVE');
      expect(f.writes).toHaveLength(4);
    },
  );

  it('a publish that stops between two steps is finished by another tab, after any number of steps', async () => {
    for (let steps = 0; steps <= 5; steps++) {
      const f = await fixture();
      const identity = await f.prepare('required');
      await f.run(identity, steps);
      expect(await f.run(identity)).toBe('ACTIVE');
      expect(f.writes).toEqual(four);
      expect(await record(identity)).toEqual(live);
    }
  });

  it('two tabs that continue one publish write each field once and record it live once', async () => {
    const f = await fixture();
    const identity = await f.prepare('required');
    expect(await Promise.all([f.run(identity), f.run(identity), f.run(identity)])).toEqual([
      'ACTIVE',
      'ACTIVE',
      'ACTIVE',
    ]);
    expect(f.writes).toEqual(four);
    expect(await record(identity)).toEqual(live);
  });

  it('publish, take off and publish again: only a finished take-off counts as off', async () => {
    const f = await fixture();
    const off = () => core.configs.certainlyOff(f.shopId, ['42', '43']);
    await f.publish('required');
    expect(await off()).toEqual([]);
    const takeOff = await f.prepare('optional');
    for (let steps = 0; steps < 5; steps++) {
      expect(await off(), `after ${steps} steps`).toEqual([]);
      await f.run(takeOff, 1);
    }
    expect(await f.run(takeOff)).toBe('ACTIVE');
    expect(await off()).toEqual(['42']);
    expect(await core.configs.certainlyOff(randomUUID(), ['42']), 'another shop').toEqual([]);
    expect(f.cells.get('policy')?.value).toMatch(/:2:optional$/);
    const again = await f.prepare('required');
    expect(await off()).toEqual([]);
    expect(await f.run(again)).toBe('ACTIVE');
    expect(f.cells.get('policy')?.value).toMatch(/:3:required$/);
    expect(await record(takeOff)).toMatchObject({ status: 'activated', live: false });
  });

  it('publishes again after a reinstall, also when the earlier installation stopped halfway', async () => {
    for (const steps of [2, 3, 20]) {
      const f = await fixture();
      await f.publish('required');
      const stopped = await f.prepare('optional');
      await f.run(stopped, steps);
      await f.reinstall();
      expect(await f.run(stopped, 1), 'the old publish writes nothing').toBe(steps === 20 ? 'ACTIVE' : 'FAILED');
      const writes = f.writes.length;
      expect(await record(await f.publish('required'))).toEqual(live);
      expect(f.writes.slice(writes)).toEqual(four);
    }
  });

  it('without a release record it writes nothing, and a started publish waits at its last step', async () => {
    const f = await fixture();
    const identity = await f.prepare('required');
    f.releaseMissing = true;
    expect(await f.run(identity)).toBe('WAITING_RELEASE');
    expect(f.writes).toEqual([]);
    expect(await record(identity)).toEqual({ status: 'requested', phase: 'prepared', live: false, evidence: '0' });
    f.releaseMissing = false;
    await f.run(identity, 1);
    f.releaseMissing = true;
    expect(await f.run(identity)).toBe('WAITING_RELEASE');
    expect(f.writes).toEqual(four);
    expect(await record(identity)).toMatchObject({ phase: 'activation-pending', live: false, evidence: '0' });
    f.releaseMissing = false;
    expect(await f.run(identity)).toBe('ACTIVE');
    expect(f.writes).toEqual(four);
  });

  it('a field changed just before it goes live ends the publish, and nothing is written over it', async () => {
    const f = await fixture();
    const identity = await f.prepare('required');
    await f.toLastStep(identity);
    const policy = f.cells.get('policy');
    if (!policy) throw new Error('policy missing');
    f.cells.set('policy', { ...policy, value: 'changed', compareDigest: 'a'.repeat(64) });
    expect((await f.tab().advance(identity)).kind).toBe('PENDING');
    expect(await f.run(identity)).toBe('CONFLICT');
    expect(f.cells.get('policy')?.value).toBe('changed');
    expect(f.writes).toEqual(four);
    expect(await record(identity)).toEqual({ status: 'failed', phase: 'conflict', live: false, evidence: '0' });
  });

  const change = {
    epoch: async (f: Fixture) =>
      core.signingKeys.incrementEpoch({
        scope: await f.scope(),
        commandKey: 'synthetic-epoch',
        requestDigest: 'e'.repeat(64),
      }),
    'key revocation': async (f: Fixture) =>
      core.signingKeys.revoke(await f.scope(), 7, 'synthetic-revocation', 'Synthetic emergency'),
    reinstall: async (f: Fixture) =>
      core.transactions.run((tx) => core.tenants.startInstallation(tx, f.shopId)) as Promise<unknown>,
    'newer publish': async (f: Fixture) =>
      database.transaction().execute(async (tx) => {
        const revision = await sql<{ revision_id: string }>`SELECT revision_id FROM config_revisions
          WHERE shop_id=${f.shopId} LIMIT 1`.execute(tx);
        return createPublicationRepository(tx).request({
          shopId: f.shopId,
          configId: f.configId,
          operationId: randomUUID(),
          revisionId: revision.rows[0]?.revision_id ?? '',
          installationGeneration: '1',
          expectedProjection: { synthetic: 'superseding' },
        });
      }),
  };
  it.each(Object.keys(change) as (keyof typeof change)[])(
    'a %s before the last step ends the publish',
    async (kind) => {
      const f = await fixture();
      const identity = await f.prepare('required');
      await f.toLastStep(identity);
      await change[kind](f);
      expect((await f.tab().advance(identity)).kind).toBe('PENDING');
      expect(await f.run(identity)).toBe('FAILED');
      expect(await record(identity)).toMatchObject({ live: false, evidence: '0' });
      expect(f.writes).toHaveLength(4);
    },
  );
  it.each(['epoch', 'reinstall', 'newer publish'] as const)('a concurrent %s waits for the last step', async (kind) => {
    const f = await fixture();
    const identity = await f.prepare('required');
    await f.toLastStep(identity);
    let entered!: () => void;
    let release!: () => void;
    const atRead = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const continueRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.beforeRead = async () => {
      entered();
      await continueRead;
    };
    const activating = f.tab().advance(identity);
    await atRead;
    let changed = false;
    const changing = change[kind](f).then(() => {
      changed = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(changed).toBe(false);
    } finally {
      release();
    }
    expect((await activating).kind).toBe('ACTIVE');
    await changing;
    expect(await record(identity)).toMatchObject({ status: 'activated', evidence: '1' });
  });

  it('a failure or an expired request at the last step leaves nothing live, and the next tab finishes it', async () => {
    const f = await fixture();
    const identity = await f.prepare('required');
    await f.toLastStep(identity);
    f.expired = true;
    await expect(f.run(identity)).rejects.toThrow('Activation authority expired');
    f.expired = false;
    // Scoped by shop: other fixtures cannot hit it.
    await sql`CREATE FUNCTION m5_test_activation_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.shop_id = ${sql.lit(f.shopId)} AND NEW.status='activated' THEN
        RAISE EXCEPTION 'synthetic activation crash'; END IF; RETURN NEW; END $$`.execute(database);
    await sql`CREATE TRIGGER m5_test_activation_fail BEFORE UPDATE ON publication_operations FOR EACH ROW EXECUTE FUNCTION m5_test_activation_fail()`.execute(
      database,
    );
    try {
      await expect(f.run(identity)).rejects.toThrow('synthetic activation crash');
    } finally {
      await sql`DROP TRIGGER m5_test_activation_fail ON publication_operations`.execute(database);
      await sql`DROP FUNCTION m5_test_activation_fail()`.execute(database);
    }
    expect(await record(identity)).toMatchObject({ status: 'observed', live: false, evidence: '0' });
    expect(await f.run(identity)).toBe('ACTIVE');
  });

  it('SQL refuses an active publish without its evidence, and any change to evidence', async () => {
    const f = await fixture();
    const identity = await f.prepare('required');
    await f.toLastStep(identity);
    await expect(
      sql`UPDATE m4_publication_progress SET phase='active', activation_evidence='none', version=version+1
        WHERE shop_id=${f.shopId}`.execute(database),
    ).rejects.toThrow('activation evidence binding missing');
    await f.run(identity);
    for (const statement of [
      sql`UPDATE m5_activation_evidence SET evidence='{}'::jsonb WHERE shop_id=${f.shopId}`,
      sql`DELETE FROM m5_activation_evidence WHERE shop_id=${f.shopId}`,
    ])
      await expect(statement.execute(database)).rejects.toThrow('activation evidence is immutable');
  });

  it('every writer of publication progress and operation rows holds the shop lock', async () => {
    shopLockAudit = [];
    try {
      const f = await fixture();
      await f.publish('required');
      const second = await f.prepare('optional');
      f.cells.delete('registration');
      expect(await f.run(second)).toBe('CONFLICT');
      expect(shopLockAudit.length).toBeGreaterThan(8);
      expect(shopLockAudit.filter((entry) => !entry.locked)).toEqual([]);
    } finally {
      shopLockAudit = undefined;
    }
  });

  it('the production monitor counts a publish that is unfinished for 10 minutes, until one is live', async () => {
    const role = `publish_monitor_${randomUUID().replaceAll('-', '')}`;
    const owner = new Pool({ connectionString: process.env.DATABASE_URL });
    let monitor: Pool | undefined;
    try {
      await owner.query(
        `CREATE ROLE ${role} LOGIN PASSWORD 'synthetic' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
      );
      const template = await readFile(
        new URL('../../../deployment/alerts/monitor-grants.sql', import.meta.url),
        'utf8',
      );
      await owner.query(template.replaceAll(':"monitor_role"', role));
      const address = new URL(process.env.DATABASE_URL ?? '');
      address.username = role;
      address.password = 'synthetic';
      monitor = new Pool({ connectionString: address.href, max: 1 });
      const stalled = async () => (await collectDatabaseSnapshot(monitor!)).processing.stalledCount;
      const age = (id: Identity, minutes: number) =>
        database.transaction().execute(async (tx) => {
          await sql`SET LOCAL session_replication_role = replica`.execute(tx);
          await sql`UPDATE m4_publication_progress SET updated_at=clock_timestamp()-make_interval(mins => ${minutes})
            WHERE operation_id=${id.operationId}`.execute(tx);
        });
      const before = await stalled();
      const f = await fixture();
      await age(await f.publish('required'), 60);
      const takeOff = await f.prepare('optional');
      await f.run(takeOff, 2);
      await age(takeOff, 9);
      expect(await stalled()).toBe(before);
      await age(takeOff, 11);
      expect(await stalled()).toBe(before + 1);
      const listed = await monitor.query('SELECT operation_id FROM unfinished_publications WHERE shop_id=$1', [
        f.shopId,
      ]);
      expect(listed.rows).toEqual([{ operation_id: takeOff.operationId }]);
      expect(await f.run(takeOff)).toBe('ACTIVE');
      expect(await stalled()).toBe(before);

      // One that ended counts too, until the merchant's next publish is live or the app is gone.
      const ended = await f.prepare('required');
      await f.run(ended, 2);
      await change.epoch(f);
      expect(await f.run(ended)).toBe('FAILED');
      await age(ended, 11);
      expect(await stalled()).toBe(before + 1);
      await core.transactions.run((tx) => core.tenants.startInstallation(tx, f.shopId));
      expect(await stalled()).toBe(before);
      await expect(monitor.query('SELECT phase FROM m4_publication_progress')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await monitor?.end();
      await owner.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
      await owner.end();
    }
  });

  it('migrating down gives the previous image its records back, and up again keeps every publish', async () => {
    const f = await fixture();
    const finished = await f.publish('required');
    const stopped = await f.prepare('optional');
    await f.run(stopped, 2);
    const file = await readFile(new URL('../migrations/20261225000300_drop_publish_hold.sql', import.meta.url), 'utf8');
    const [up, down] = file.split('-- migrate:down') as [string, string];
    const rollback = new Error('rollback');
    await expect(
      database.transaction().execute(async (tx) => {
        await sql.raw(down).execute(tx);
        const states = await sql`SELECT s.operation_id, s.kind, s.hold, s.evidence_digest=p.activation_evidence AS bound
          FROM m5_activation_state s JOIN m4_publication_progress p USING (shop_id, config_id, operation_id)
          WHERE s.shop_id=${f.shopId}`.execute(tx);
        expect(states.rows).toEqual([
          { operation_id: finished.operationId, kind: 'RESTORED', hold: null, bound: true },
        ]);
        await sql.raw(up).execute(tx);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await f.run(stopped)).toBe('ACTIVE');
  });
});
