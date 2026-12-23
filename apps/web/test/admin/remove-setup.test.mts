import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import { CONFIG_DRAFT_STORAGE_VERSION, createDurableCore } from '@insignia/database';
import { Pool } from 'pg';
import { adminActor, createProductionConfigService, required } from './support/fixtures.mts';

const database = process.env.DATABASE_URL;
const digest = 'a'.repeat(64);

async function shop(t: { after(callback: () => Promise<void>): void }) {
  const pool = new Pool({ connectionString: database });
  const core = createDurableCore(pool);
  t.after(() => core.close());
  const shopId = randomUUID();
  const shopifyShopId = String(randomInt(1, 2 ** 47));
  const actor = adminActor({
    tenantShopId: shopId,
    shop: `remove-${randomUUID().replaceAll('-', '')}.myshopify.com`,
    shopId: `gid://shopify/Shop/${shopifyShopId}`,
    installationGeneration: '1',
  });
  const service = createProductionConfigService({
    core,
    catalog: {
      get: async (_actor: unknown, id: string) => ({
        id,
        title: 'Mistake',
        status: 'ACTIVE',
        imageUrl: null,
        variants: [],
      }),
      shopCurrency: async () => 'USD',
    },
    eligibility: async () => ({ allowed: false, reason: 'Incomplete' }),
    publication: () => {
      throw new Error('Removing publishes nothing');
    },
  });
  await core.transactions.run((tx) =>
    core.tenants.createShop(tx, {
      shopId,
      shopDomain: actor.shop,
      shopifyShopId,
      externalInstallationId: actor.installationId,
    }),
  );
  const config = async (number: string) => required(await core.configs.getByProduct(shopId, number));
  return {
    pool,
    core,
    service,
    actor,
    shopId,
    config,
    /** What the page sends: the draft version it shows, by default the current one. */
    async remove(
      number: string,
      { draftVersion, key = randomUUID(), as = actor }: { draftVersion?: string; key?: string; as?: typeof actor } = {},
    ) {
      const version = draftVersion ?? (await core.configs.getByProduct(shopId, number))?.draftVersion ?? '1';
      return service.remove(as, `gid://shopify/Product/${number}`, { draftVersion: version, idempotencyKey: key });
    },
    listed: () => core.configs.listProducts(shopId, { after: null, limit: 20 }),
    summary: async (number: string) => (await core.configs.summaries(shopId, [number]))[0],
    /** A saved setup with something in it. */
    async setup(number: string) {
      await service.create(actor, `gid://shopify/Product/${number}`, randomUUID());
      const created = await config(number);
      const draftValue = { ...MerchantDraftSchema.parse(created.draftValue), methods: [{ id: 'print' }] };
      await core.transactions.run((tx) =>
        core.configs.updateDraft(tx, {
          shopId,
          configId: created.configId,
          expectedVersion: created.draftVersion,
          schemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
          draftValue,
        }),
      );
      return { created, draftValue };
    },
    /** A publication as the publish flow (`open`, `live`) or support's recovery (`closed`) leaves it. */
    async publication(
      number: string,
      sequence: number,
      state: 'open' | 'live' | 'closed',
      mode: 'required' | 'optional' = 'required',
    ) {
      const { configId } = await config(number);
      const id = randomUUID();
      await pool.query(
        `INSERT INTO config_revisions (shop_id,config_id,revision_id,schema_version,published_value,content_hash)
         VALUES ($1,$2,$3,'m2-published-config-v1','{}',$4)`,
        [shopId, configId, id, digest],
      );
      const activated = state === 'live';
      await pool.query(
        `INSERT INTO publication_operations (shop_id,config_id,operation_id,revision_id,installation_generation,
           operation_sequence,expected_projection,expected_projection_digest,status,acknowledged_at,observed_at,
           observed_projection,observed_projection_digest,activated_at,failed_at,failure_class)
         VALUES ($1,$2,$3,$3,1,$4,$5,$6,$7,$8,$8,$9,$10,$8,$11,$12)`,
        [
          shopId,
          configId,
          id,
          sequence,
          { mode },
          digest,
          { open: 'requested', live: 'activated', closed: 'failed' }[state],
          activated ? new Date() : null,
          activated ? { mode } : null,
          activated ? digest : null,
          state === 'closed' ? new Date() : null,
          state === 'closed' ? 'availability-resolved' : null,
        ],
      );
      // The database takes this mark only with support's full resolution record, which plays no part here.
      if (state === 'closed')
        await pool.query(`BEGIN; SET LOCAL session_replication_role='replica';
          UPDATE publication_operations SET availability_resolved_at=now() WHERE operation_id='${id}'; COMMIT`);
      await pool.query(
        `INSERT INTO m4_publication_progress (shop_id,config_id,operation_id,phase,mode,activation_evidence)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          shopId,
          configId,
          id,
          { open: 'prepared', live: 'active', closed: 'operator-hold' }[state],
          mode,
          activated ? 'test' : null,
        ],
      );
      await pool.query('UPDATE product_configs SET publication_sequence=$3 WHERE shop_id=$1 AND config_id=$2', [
        shopId,
        configId,
        sequence,
      ]);
      if (activated)
        await pool.query(
          'UPDATE product_configs SET effective_revision_id=$3,effective_operation_id=$3 WHERE shop_id=$1 AND config_id=$2',
          [shopId, configId, id],
        );
    },
  };
}

test('removing a setup empties its draft and keeps its record', { skip: !database, timeout: 15000 }, async (t) => {
  const { remove, setup, config, listed } = await shop(t);
  assert.equal(await remove('111'), 'removed', 'nothing to remove');
  const { created } = await setup('111');
  assert.deepEqual(await listed(), ['111']);

  const key = randomUUID();
  assert.equal(await remove('111', { draftVersion: '2', key }), 'removed');
  const removed = await config('111');
  assert.equal(removed.configId, created.configId, 'the record that orders and revisions refer to stays');
  assert.deepEqual(removed.draftValue, created.draftValue, 'the blank draft a new setup starts with');
  assert.equal(removed.draftVersion, '3', 'a page still open on the old draft can’t save over this');
  assert.deepEqual(await listed(), []);
  assert.equal(await remove('111', { draftVersion: '2', key }), 'removed');
  assert.equal((await config('111')).draftVersion, '3', 'a repeat changes nothing');
});

test('a setup that someone saved since the page was opened stays', { skip: !database, timeout: 15000 }, async (t) => {
  const { core, shopId, remove, setup, config, listed, summary } = await shop(t);
  const { created, draftValue } = await setup('111');
  const seen = required(await summary('111')).draftVersion;
  assert.equal(seen, (await config('111')).draftVersion, 'the list names the saved draft');
  const newer = { ...draftValue, methods: [{ id: 'newer' }] };
  const save = (expectedVersion: string) =>
    core.transactions.run((tx) =>
      core.configs.updateDraft(tx, {
        shopId,
        configId: created.configId,
        expectedVersion,
        schemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
        draftValue: newer,
      }),
    );
  await save(seen);
  const key = randomUUID();
  for (const again of [key, key]) assert.equal(await remove('111', { draftVersion: seen, key: again }), 'changed');
  assert.deepEqual((await config('111')).draftValue, newer);
  assert.deepEqual(await listed(), ['111']);

  // A save and a removal of the same version at once: whichever is first, the other one changes nothing.
  const { draftVersion } = await config('111');
  const [saved, removed] = await Promise.all([save(draftVersion), remove('111', { draftVersion })]);
  assert.equal(saved.kind === 'updated', removed === 'changed');
  assert.deepEqual(await listed(), removed === 'changed' ? ['111'] : []);
});

test('a setup stays while its publication is in effect or open, and goes once customization is off', {
  skip: !database,
  timeout: 15000,
}, async (t) => {
  const { service, actor, remove, setup, config, listed, summary, publication } = await shop(t);
  const refused = async (number: string, draftValue: unknown, why: string) => {
    assert.equal(await remove(number), 'live', why);
    assert.deepEqual((await config(number)).draftValue, draftValue, why);
    assert.ok((await listed()).includes(number), why);
  };
  const read = async (number: string) =>
    required((await service.read(actor, `gid://shopify/Product/${number}`)).config).publication;

  const first = await setup('111');
  await publication('111', 1, 'open');
  await refused('111', first.draftValue, 'a first publication still has work');

  const { draftValue } = await setup('222');
  await publication('222', 1, 'live');
  assert.equal((await summary('222'))?.published, true);
  await refused('222', draftValue, 'live');

  // Support closed a later publish: buyers can't order, but the live version's fields are still on the product.
  await publication('222', 2, 'closed');
  const closed = required(await summary('222'));
  assert.deepEqual([closed.published, closed.inEffect], [false, true]);
  assert.equal((await read('222')).inEffect, true, 'the editor says the same as the list');
  await refused('222', draftValue, 'no longer published, still in effect');

  await publication('222', 3, 'live', 'optional');
  assert.equal((await summary('222'))?.inEffect, false);
  assert.equal((await read('222')).inEffect, undefined);
  assert.equal(await remove('222'), 'removed');
  assert.deepEqual(await listed(), ['111']);
});

test('after a reinstall the earlier publication no longer keeps a setup', {
  skip: !database,
  timeout: 15000,
}, async (t) => {
  const { core, service, actor, shopId, remove, setup, listed, summary, publication } = await shop(t);
  await setup('111');
  await publication('111', 1, 'live');
  await core.transactions.run((tx) => core.tenants.startInstallation(tx, shopId, actor.installationId));
  const current = { ...actor, installationGeneration: '2' };
  assert.equal((await summary('111'))?.inEffect, false);
  const seen = required((await service.read(current, 'gid://shopify/Product/111')).config).publication;
  assert.equal(seen.inEffect, undefined);
  assert.equal(await remove('111', { as: current }), 'removed');
  assert.deepEqual(await listed(), []);
});
