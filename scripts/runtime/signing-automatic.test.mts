import assert from 'node:assert/strict';
import test from 'node:test';
import type { AdminActor } from '../../apps/web/src/server/admin/contracts.ts';
import {
  createAutomaticSigningProvision,
  NON_EXPIRING_LAST_DAY,
} from '../../apps/web/src/server/admin/signing-automatic.ts';
import type { SigningProvisionPorts } from '../../apps/web/src/server/admin/signing-provision.ts';
import { fixture } from '../../apps/web/test/admin/support/signing-owner-fixture.mts';
import * as app from '../../packages/application/dist/index.js';
import { PublicationAdminError } from '../../packages/shopify/dist/index.js';

type SigningPorts = Omit<SigningProvisionPorts, 'journal'>;

const shop = 'synthetic-second-store.myshopify.com';
const clockStart = Date.parse('2026-10-11T12:00:00.000Z');
const today = app.localDay(new Date(clockStart), 'Asia/Tokyo').ordinal;
function actor(overrides: Partial<AdminActor> = {}): AdminActor {
  return {
    shop,
    shopId: 'gid://shopify/Shop/123',
    installationId: 'gid://shopify/AppInstallation/321',
    tenantShopId: 'synthetic-shop',
    installationGeneration: '1',
    staffId: '1',
    sessionId: 'synthetic-session',
    canRead: true,
    canEdit: true,
    expiresAtMs: clockStart + 60000,
    ...overrides,
  } as AdminActor;
}
async function setup() {
  const f = await fixture({ shop });
  const { journal: _journal, ...ports } = f.ports;
  return { f, automatic: createAutomaticSigningProvision(ports) };
}

test('a store with no key gets one non-expiring key on its first publish, then needs nothing', async () => {
  const { f, automatic } = await setup();
  try {
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'PROVISIONED');
    assert.equal(f.provisioned.length, 1);
    assert.deepEqual(
      { keyId: f.provisioned[0]?.keyId, firstDay: f.provisioned[0]?.firstDay, lastDay: f.provisioned[0]?.lastDay },
      { keyId: 1, firstDay: today - 1, lastDay: NON_EXPIRING_LAST_DAY },
    );
    assert.deepEqual(
      f.rows.map((row) => [row.id, row.state]),
      [[1, 'active']],
    );
    assert.equal(f.publicValue(), (await f.lifecycle.desiredPublicConfig(f.scope)).value);
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'READY');
    assert.equal(f.provisioned.length, 1, 'An active key is never provisioned again');
  } finally {
    await f.close();
  }
});

test('concurrent publishes on one store share one provisioning run', async () => {
  const { f, automatic } = await setup();
  try {
    const states = await Promise.all([
      automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'),
      automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'),
    ]);
    assert.deepEqual(states, ['PROVISIONED', 'PROVISIONED']);
    assert.equal(f.provisioned.length, 1);
  } finally {
    await f.close();
  }
});

test('another staff session or store cannot provision a key for this publish', async () => {
  for (const other of [{ staffId: '2' }, { sessionId: 'other-session' }, { shop: 'other.myshopify.com' }]) {
    const { f, automatic } = await setup();
    try {
      assert.equal(await automatic.ensure(actor(other), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'STOPPED');
      assert.equal(f.provisioned.length, 0);
      assert.equal(f.rows.length, 0);
      assert.equal(f.publicValue(), null);
    } finally {
      await f.close();
    }
  }
  const { f, automatic: readOnly } = await setup();
  try {
    assert.throws(() => readOnly.ensure(actor({ canEdit: false }), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'));
    assert.throws(() => readOnly.ensure(actor(), 'two words', 'Asia/Tokyo'));
  } finally {
    await f.close();
  }
});

test('an active key that no longer covers today is left to the owner', async () => {
  const { f, automatic } = await setup();
  try {
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'PROVISIONED');
    const key = f.rows[0];
    assert.ok(key);
    key.lastDay = today + 1;
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'OWNER_ACTION_REQUIRED');
    assert.equal(f.provisioned.length, 1);
  } finally {
    await f.close();
  }
});

test('a store without its Functions gets no key', async () => {
  const { f, automatic } = await setup();
  try {
    f.store.transform = 'missing';
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'STOPPED');
    assert.equal(f.provisioned.length, 0);
    assert.equal(f.rows.length, 0);
  } finally {
    await f.close();
  }
});

test('a stopped run is resumed with its pending key, never a second seed', async () => {
  const { f, automatic } = await setup();
  try {
    await f.ports.signer.provision({
      version: 1,
      scope: f.scope,
      keyId: 4,
      firstDay: today - 5,
      lastDay: NON_EXPIRING_LAST_DAY,
    });
    assert.deepEqual(
      f.rows.map((row) => [row.id, row.state]),
      [[4, 'pending']],
    );
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'PROVISIONED');
    assert.equal(f.provisioned.length, 1, 'The pending key is activated, not replaced');
    assert.deepEqual(
      f.rows.map((row) => [row.id, row.state]),
      [[4, 'active']],
    );
  } finally {
    await f.close();
  }
});

test('a store whose keys the owner revoked or is rotating gets no automatic key', async () => {
  const { f, automatic } = await setup();
  try {
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'PROVISIONED');
    const key = f.rows[0];
    assert.ok(key);
    key.state = 'revoked';
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'OWNER_ACTION_REQUIRED');
    assert.equal(f.provisioned.length, 1);
  } finally {
    await f.close();
  }
  const owner = await setup();
  try {
    await owner.f.ports.signer.provision({
      version: 1,
      scope: owner.f.scope,
      keyId: 2,
      firstDay: today - 1,
      lastDay: today + 30,
    });
    assert.equal(await owner.automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'OWNER_ACTION_REQUIRED');
    assert.equal(owner.f.provisioned.length, 1);
  } finally {
    await owner.f.close();
  }
});

function earlierInstallationConfig(generationHex: string) {
  return JSON.stringify({
    generationHex,
    epoch: 0,
    maxBuckets: 32,
    maxPhysicalQuantity: 10000,
    allowNoMarket: false,
    keys: [{ id: 1, publicHex: 'ab'.repeat(32), revoked: false, firstDay: today - 40, lastDay: NON_EXPIRING_LAST_DAY }],
  });
}
async function reported(ports?: (f: Awaited<ReturnType<typeof fixture>>) => Partial<SigningPorts>) {
  const stages: string[] = [];
  const f = await fixture({ shop });
  const { journal: _journal, ...base } = f.ports;
  const automatic = createAutomaticSigningProvision(
    { ...base, ...ports?.(f) },
    { onStopped: (stage) => stages.push(stage) },
  );
  return { f, automatic, stages };
}

test("a reinstall replaces the earlier installation's surviving public config by compare-and-set", async () => {
  const { f, automatic, stages } = await reported();
  try {
    f.setPublicValue(earlierInstallationConfig('22222222222242228222222222222222'));
    f.strictCompareAndSet();
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'PROVISIONED');
    assert.deepEqual(
      f.rows.map((row) => [row.id, row.state]),
      [[1, 'active']],
    );
    assert.equal(f.publicValue(), (await f.lifecycle.desiredPublicConfig(f.scope)).value);
    assert.deepEqual(stages, []);
  } finally {
    await f.close();
  }
});

test("a config claiming this installation's own generation without its keys still stops", async () => {
  const { f, automatic, stages } = await reported();
  try {
    const own = earlierInstallationConfig(f.scope.authorizationGeneration.replaceAll('-', ''));
    f.setPublicValue(own);
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'STOPPED');
    assert.equal(f.provisioned.length, 0);
    assert.equal(f.rows.length, 0);
    assert.equal(f.publicValue(), own);
    assert.deepEqual(stages, ['SIGNING_PRIOR_CONFIG']);
  } finally {
    await f.close();
  }
});

test('a config that changes after it was read is never overwritten; the next publish resumes and replaces it', async () => {
  const concurrent = earlierInstallationConfig('33333333333343338333333333333333');
  const { f, automatic, stages } = await reported((f) => ({
    signer: {
      async provision(request) {
        const created = await f.ports.signer.provision(request);
        f.setPublicValue(concurrent);
        return created;
      },
    },
  }));
  try {
    f.setPublicValue(earlierInstallationConfig('22222222222242228222222222222222'));
    f.strictCompareAndSet();
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'STOPPED');
    assert.equal(f.publicValue(), concurrent);
    assert.deepEqual(
      f.rows.map((row) => [row.id, row.state]),
      [[1, 'pending']],
    );
    assert.deepEqual(stages, ['SIGNING_PUBLISH_CONFIG']);
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'PROVISIONED');
    assert.deepEqual(
      f.rows.map((row) => [row.id, row.state]),
      [[1, 'active']],
    );
    assert.equal(f.publicValue(), (await f.lifecycle.desiredPublicConfig(f.scope)).value);
    assert.deepEqual(stages, ['SIGNING_PUBLISH_CONFIG']);
  } finally {
    await f.close();
  }
});

test("a config write Shopify refuses to this staff member is named as such, and the owner's publish resumes the key", async () => {
  let refuses = true;
  const { f, automatic, stages } = await reported((f) => ({
    bindProvider: (...bound) => {
      const { admin, observeStore } = f.ports.bindProvider(...bound);
      return {
        observeStore,
        admin: {
          ...admin,
          async set(...write) {
            if (refuses) throw new PublicationAdminError('staff_refused');
            return admin.set(...write);
          },
        },
      };
    },
  }));
  try {
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'STAFF_REFUSED');
    assert.equal(f.publicValue(), null);
    assert.deepEqual(stages, ['SIGNING_STAFF_REFUSED']);
    refuses = false;
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'PROVISIONED');
    assert.equal(f.provisioned.length, 1);
  } finally {
    await f.close();
  }
});

test("a resumed run with this installation's own stale config still stops", async () => {
  const { f, automatic, stages } = await reported();
  try {
    await f.ports.signer.provision({
      version: 1,
      scope: f.scope,
      keyId: 1,
      firstDay: today - 1,
      lastDay: NON_EXPIRING_LAST_DAY,
    });
    const own = earlierInstallationConfig(f.scope.authorizationGeneration.replaceAll('-', ''));
    f.setPublicValue(own);
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'STOPPED');
    assert.equal(f.publicValue(), own);
    assert.deepEqual(
      f.rows.map((row) => [row.id, row.state]),
      [[1, 'pending']],
    );
    assert.deepEqual(stages, ['SIGNING_PRIOR_CONFIG']);
  } finally {
    await f.close();
  }
});

test('every stopped or owner-held provisioning is reported by its step', async () => {
  const { f, automatic, stages } = await reported();
  try {
    f.store.transform = 'missing';
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'STOPPED');
    f.store.transform = 'present';
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'PROVISIONED');
    const key = f.rows[0];
    assert.ok(key);
    key.lastDay = today + 1;
    assert.equal(await automatic.ensure(actor(), 'SYNTHETIC_ID_TOKEN', 'Asia/Tokyo'), 'OWNER_ACTION_REQUIRED');
    assert.deepEqual(stages, ['SIGNING_RELEASE_READINESS', 'SIGNING_ACTIVE_KEY_WINDOW']);
  } finally {
    await f.close();
  }
});
