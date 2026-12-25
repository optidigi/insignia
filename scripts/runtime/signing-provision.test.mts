import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applySigningEmergency,
  qualifySigningEmergencyPlan,
  reserveSigningEmergencyRun,
} from '../../apps/web/src/server/admin/signing-emergency.ts';
import { provisionSigningKey, reserveSigningProvisionRun } from '../../apps/web/src/server/admin/signing-provision.ts';
import { required } from '../../apps/web/test/admin/support/fixtures.mts';
import { fixture } from '../../apps/web/test/admin/support/signing-owner-fixture.mts';

import { PublicationAdminError } from '../../packages/shopify/dist/index.js';

const clockStart = Date.parse('2026-10-11T12:00:00.000Z');
test('private reservation is durable and exclusive; repeating the run cannot authorize another attempt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'insignia-signing-control-'));
  try {
    const journal = await reserveSigningProvisionRun(join(directory, 'run'), {
      keyId: 7,
      firstDay: 20000,
      lastDay: 20002,
    });
    await journal.reserve('CREATE_PENDING');
    const reservation: unknown = JSON.parse(await readFile(join(directory, 'run', '001-CREATE_PENDING.json'), 'utf8'));
    assert(reservation && typeof reservation === 'object' && 'operation' in reservation);
    assert.equal(reservation.operation, 'CREATE_PENDING');
    await assert.rejects(
      reserveSigningProvisionRun(join(directory, 'run'), { keyId: 7, firstDay: 20000, lastDay: 20002 }),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a private reservation cannot authorize a different key plan', async () => {
  const f = await fixture();
  try {
    f.plan.keyId = 8;
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.classification, 'SIGNING_KEY_CONFIG_STOPPED');
    assert.equal(result.pendingCreateAttempted, false);
    assert.equal(f.requests.length, 0);
  } finally {
    await f.close();
  }
});
const failures: Record<string, (f: Awaited<ReturnType<typeof fixture>>) => void> = {
  'wrong current generation': (f) => {
    f.scope.installationGeneration = '2';
  },
  'expired identity': (f) => {
    f.identity.verify = async () => ({
      shop: 'insignia-rewrite-dev.myshopify.com',
      staffId: '1',
      sessionId: 'x',
      expiresAtMs: clockStart,
    });
  },
  'wrong provider installation': (f) => {
    const read = f.identity.readInstallation;
    f.identity.readInstallation = async (...args) => ({
      ...(await read(...args)),
      installationId: 'gid://shopify/AppInstallation/999',
    });
  },
  'staff cannot edit': (f) => {
    const exchange = f.identity.exchangeOnline;
    f.identity.exchangeOnline = async (...args) => ({ ...(await exchange(...args)), userScopes: [] });
  },
  'another Function build': (f) => {
    f.store.transform = 'drift';
  },
  'a missing validation Function': (f) => {
    f.store.validation = 'missing';
  },
  'a cart transform that does not block': (f) => {
    f.store.transform = 'non_blocking';
  },
  'a missing scope': (f) => {
    f.store.installation = { id: 'gid://shopify/AppInstallation/321', missingScopes: ['read_orders'] };
  },
  'Functions of another installation': (f) => {
    f.store.installation = { id: 'gid://shopify/AppInstallation/999', missingScopes: [] };
  },
  'a stale look at the store': (f) => {
    f.store.observedAt = new Date(clockStart - 30001).toISOString();
  },
  'first day is future': (f) => {
    f.plan.firstDay += 1;
  },
  'missing third calendar day': (f) => {
    f.plan.lastDay -= 1;
  },
  'unknown prior public config': (f) => {
    f.setPublicValue('{"unknown":true}');
  },
};
for (const [name, change] of Object.entries(failures))
  test(`no key creation or publication for ${name}`, async () => {
    const f = await fixture();
    try {
      change(f);
      if (name === 'first day is future' || name === 'missing third calendar day')
        f.ports.journal = await reserveSigningProvisionRun(join(f.directory, 'window-run'), f.plan);
      const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
      assert.equal(result.classification, 'SIGNING_KEY_CONFIG_STOPPED');
      assert.equal(result.pendingCreateAttempted, false);
      assert.equal(result.publicConfigWriteAttempted, false);
      assert.equal(result.retryAuthorized, false);
    } finally {
      await f.close();
    }
  });
test('generation drift after publication cannot activate the pending key', async () => {
  const f = await fixture();
  const execute = f.transport.execute;
  try {
    f.transport.execute = async (x) => {
      const value = await execute(x);
      if (x.operation === 'set') f.scope.installationGeneration = '2';
      return value;
    };
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.publicConfigWriteAcknowledged, true);
    assert.equal(result.activationAttempted, false);
    assert.equal(required(f.rows[0]).state, 'pending');
  } finally {
    await f.close();
  }
});
test('unknown pending-key commit never causes a new seed or publication attempt', async () => {
  const f = await fixture();
  const provision = f.ports.signer.provision;
  try {
    // The signer committed the pending key but its acknowledgement was lost.
    f.ports.signer.provision = async (input) => {
      await provision(input);
      throw Error('SYNTHETIC_SIGNER_TRANSPORT_ERROR');
    };
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.ambiguousOperation, 'CREATE_PENDING');
    assert.equal(result.pendingCreateAcknowledged, false);
    assert.equal(result.publicConfigWriteAttempted, false);
    assert.equal(f.rows.length, 1);
    assert.equal(result.retryAuthorized, false);
  } finally {
    await f.close();
  }
});
test('unknown activation commit preserves uncertainty and forbids retry', async () => {
  const f = await fixture();
  const activate = f.ports.core.signingKeys.activate;
  try {
    f.ports.core.signingKeys.activate = async (...args) => {
      await activate(...args);
      throw Error('SYNTHETIC_PRIVATE_DB_ERROR');
    };
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.ambiguousOperation, 'ACTIVATE_KEY');
    assert.equal(result.activationAcknowledged, false);
    assert.equal(required(f.rows[0]).state, 'active');
    assert.equal(result.retryAuthorized, false);
  } finally {
    await f.close();
  }
});
test('CAS conflict keeps generated key pending and never repeats provider mutation', async () => {
  const f = await fixture();
  const execute = f.transport.execute;
  try {
    f.transport.execute = async (x) =>
      x.operation === 'set'
        ? {
            status: 200,
            body: { data: { metafieldsSet: { userErrors: [{ code: 'INVALID_COMPARE_DIGEST' }], metafields: [] } } },
          }
        : execute(x);
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.publicConfigWriteAcknowledged, false);
    assert.equal(result.activationAttempted, false);
    assert.equal(result.ambiguousOperation, null);
    assert.equal(required(f.rows[0]).state, 'pending');
    assert.equal(result.retryAuthorized, false);
  } finally {
    await f.close();
  }
});
test('lost publication acknowledgement may settle through exact read only, with no second mutation', async () => {
  const f = await fixture();
  const execute = f.transport.execute;
  try {
    f.transport.execute = async (x) => {
      const value = await execute(x);
      if (x.operation === 'set') throw new PublicationAdminError('network_or_timeout');
      return value;
    };
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.classification, 'SIGNING_KEY_CONFIG_PROVISIONED');
    assert.equal(result.ambiguousPublicationSettledByRead, true);
    assert.equal(f.requests.filter((x) => x === 'set').length, 1);
    assert.equal(result.retryAuthorized, false);
  } finally {
    await f.close();
  }
});
test('unsettled publication cannot activate or retry its pending key', async () => {
  const f = await fixture();
  const execute = f.transport.execute;
  let sets = 0;
  try {
    f.transport.execute = async (x) => {
      if (x.operation === 'set') {
        sets++;
        throw new PublicationAdminError('network_or_timeout');
      }
      return execute(x);
    };
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.ambiguousOperation, 'PUBLISH_CONFIG');
    assert.equal(result.activationAttempted, false);
    assert.equal(required(f.rows[0]).state, 'pending');
    assert.equal(sets, 1);
    assert.equal(result.retryAuthorized, false);
  } finally {
    await f.close();
  }
});
test('final provider drift prevents activation after acknowledged publication', async () => {
  const f = await fixture();
  const read = f.identity.readInstallation;
  let reads = 0;
  try {
    f.identity.readInstallation = async (...args) => {
      reads++;
      if (reads === 2) f.setPublicValue('{"drift":true}');
      return read(...args);
    };
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.publicConfigWriteAcknowledged, true);
    assert.equal(result.activationAttempted, false);
    assert.equal(required(f.rows[0]).state, 'pending');
  } finally {
    await f.close();
  }
});
test('trusted local midnight cannot broaden the reserved validity window', async () => {
  const initial = Date.parse('2026-10-11T14:59:59.000Z');
  const f = await fixture({ initial });
  const execute = f.transport.execute;
  try {
    f.transport.execute = async (x) => {
      const result = await execute(x);
      if (x.operation === 'set') f.clock(initial + 2000);
      return result;
    };
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.publicConfigWriteAcknowledged, true);
    assert.equal(result.activationAttempted, false);
    assert.equal(required(f.rows[0]).state, 'pending');
  } finally {
    await f.close();
  }
});
test('failed durable publication reservation admits no provider write', async () => {
  const f = await fixture();
  const reserve = f.ports.journal.reserve;
  try {
    f.ports.journal.reserve = async (name) =>
      name === 'PUBLISH_CONFIG' ? { durable: false, operation: name } : reserve(name);
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.publicConfigWriteAttempted, false);
    assert.equal(required(f.rows[0]).state, 'pending');
    assert.equal(f.requests.includes('set'), false);
  } finally {
    await f.close();
  }
});
test('existing lifecycle publishes exact config and activates only after qualified readback; grants remain private', async () => {
  const f = await fixture();
  try {
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.classification, 'SIGNING_KEY_CONFIG_PROVISIONED');
    assert.equal(required(f.rows[0]).state, 'active');
    assert.equal(result.quoteIssuanceAuthorized, false);
    assert.equal(f.publicValue(), (await f.lifecycle.desiredPublicConfig(f.scope)).value);
    assert.equal(JSON.stringify(result).includes('SYNTHETIC_ONLINE_SECRET'), false);
    assert.equal(JSON.stringify(result).includes('SYNTHETIC_ID_TOKEN'), false);
    assert.equal(JSON.stringify(result).includes('privateEnvelope'), false);
  } finally {
    await f.close();
  }
});
test('a pending-key wait cannot carry an expired look at the store into provider publication', async () => {
  const f = await fixture();
  try {
    f.store.observedAt = new Date(clockStart - 25_000).toISOString();
    const provision = f.ports.signer.provision;
    f.ports.signer.provision = async (x) => {
      const created = await provision(x);
      f.clock(clockStart + 6000);
      return created;
    };
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.classification, 'SIGNING_KEY_CONFIG_STOPPED');
    assert.equal(result.pendingCreateAcknowledged, true);
    assert.equal(result.publicConfigWriteAttempted, false);
    assert.equal(required(f.rows[0]).state, 'pending');
  } finally {
    await f.close();
  }
});

test('retained key rotation publishes both keys by CAS before activating fresh key 2', async () => {
  const f = await fixture();
  const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  try {
    await f.lifecycle.createPending({
      scope: f.scope,
      keyId: 1,
      firstDay: f.plan.firstDay - 1,
      lastDay: f.plan.lastDay - 1,
    });
    await f.lifecycle.activate(f.scope, 1);
    const old = required(f.rows.find((row) => row.id === 1));
    // Activation scrubs the outgoing private half; the public half and identity are retained.
    const publicHalf = () =>
      digest({ ...old, state: undefined, lastDay: undefined, privateEnvelope: undefined, wrappingKeyId: undefined });
    const retained = publicHalf();
    // The fixture shop is in Asia/Tokyo; the retiring key's window ends 3 shop days after rotation.
    const retireThrough = f.ports.app.localDay(new Date(clockStart), 'Asia/Tokyo').ordinal + 3;
    const originalScope = { ...f.scope };
    const prior = await f.lifecycle.desiredPublicConfig(f.scope);
    assert.throws(
      () => f.ports.app.requireIssuanceReady({ config: prior, keyId: 1, acceptedDay: f.plan.firstDay }),
      /not issuance ready/,
    );
    assert.doesNotThrow(() =>
      f.ports.app.requireIssuanceReady({ config: prior, keyId: 1, acceptedDay: f.plan.firstDay - 1 }),
    );
    f.setPublicValue(prior.value);
    f.plan.keyId = 2;
    f.ports.journal = await reserveSigningProvisionRun(join(f.directory, 'rotation-run'), f.plan);
    const execute = f.transport.execute;
    let published = false,
      readBack = false;
    f.transport.execute = async (request) => {
      if (request.operation === 'set') {
        assert.equal(old.state, 'active');
        const pending = required(f.rows.find((row) => row.id === 2));
        assert.equal(pending.state, 'pending');
        assert.notEqual(pending.publicKeyFingerprint, old.publicKeyFingerprint);
        const fields = request.variables.metafields as { value: string; compareDigest: string }[];
        const field = required(fields[0]);
        assert.equal(field.compareDigest, 'a'.repeat(64));
        const config = JSON.parse(field.value);
        assert.equal(config.epoch, originalScope.authorizationEpoch);
        assert.equal(config.generationHex, originalScope.authorizationGeneration.replaceAll('-', ''));
        assert.deepEqual(config.keys, [
          ...JSON.parse(prior.value).keys.map((key: { id: number; lastDay: number }) =>
            key.id === 1 ? { ...key, lastDay: Math.min(key.lastDay, retireThrough) } : key,
          ),
          {
            id: 2,
            publicHex: Buffer.from(pending.publicKey).toString('hex'),
            revoked: false,
            firstDay: f.plan.firstDay,
            lastDay: f.plan.lastDay,
          },
        ]);
        published = true;
      } else if (published) readBack = true;
      return execute(request);
    };
    const activate = f.ports.core.signingKeys.activate;
    f.ports.core.signingKeys.activate = async (...args) => {
      assert.equal(published && readBack, true);
      assert.equal(old.state, 'active');
      return activate(...args);
    };
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.classification, 'SIGNING_KEY_CONFIG_PROVISIONED');
    assert.equal(result.pendingCreateAcknowledged, true);
    assert.equal(result.publicConfigWriteAcknowledged, true);
    assert.equal(result.activationAcknowledged, true);
    assert.equal(result.retryAuthorized, false);
    assert.equal(result.quoteIssuanceAuthorized, false);
    assert.equal(f.requests.filter((operation) => operation === 'set').length, 1);
    assert.equal(old.state, 'retiring');
    assert.equal(publicHalf(), retained);
    assert.equal(old.privateEnvelope, null);
    assert.equal(old.wrappingKeyId, null);
    assert.equal(old.lastDay, Math.min(f.plan.lastDay - 1, retireThrough));
    assert.deepEqual(f.scope, originalScope);
    assert.deepEqual(
      f.rows.filter((row) => row.state === 'active').map((row) => row.id),
      [2],
    );
    const current = await f.lifecycle.desiredPublicConfig(f.scope);
    assert.equal(f.publicValue(), current.value);
    assert.doesNotThrow(() =>
      f.ports.app.requireIssuanceReady({ config: current, keyId: 2, acceptedDay: f.plan.firstDay }),
    );
  } finally {
    await f.close();
  }
});

test('non-expiring rotation shortens the retiring key before publication and keeps the new key open-ended', async () => {
  const f = await fixture();
  const NON_EXPIRING = f.ports.app.NON_EXPIRING_LAST_DAY;
  try {
    await f.lifecycle.createPending({ scope: f.scope, keyId: 1, firstDay: f.plan.firstDay - 1, lastDay: NON_EXPIRING });
    await f.lifecycle.activate(f.scope, 1);
    f.setPublicValue((await f.lifecycle.desiredPublicConfig(f.scope)).value);
    f.plan.keyId = 2;
    f.plan.lastDay = NON_EXPIRING;
    f.ports.journal = await reserveSigningProvisionRun(join(f.directory, 'non-expiring-run'), f.plan);
    const today = f.ports.app.localDay(new Date(clockStart), 'Asia/Tokyo').ordinal;
    const execute = f.transport.execute;
    let publishedKeys: { id: number; lastDay: number }[] = [];
    f.transport.execute = async (request) => {
      if (request.operation === 'set') {
        const old = required(f.rows.find((row) => row.id === 1));
        // The retirement window is stored before publication, while key 1 still signs.
        assert.equal(old.state, 'active');
        assert.equal(old.lastDay, today + 3);
        const fields = request.variables.metafields as { value: string }[];
        publishedKeys = JSON.parse(required(fields[0]).value).keys;
      }
      return execute(request);
    };
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.classification, 'SIGNING_KEY_CONFIG_PROVISIONED');
    assert.deepEqual(
      publishedKeys.map(({ id, lastDay }) => ({ id, lastDay })),
      [
        { id: 1, lastDay: today + 3 },
        { id: 2, lastDay: NON_EXPIRING },
      ],
    );
    assert.deepEqual(
      f.rows.map(({ id, state, lastDay }) => ({ id, state, lastDay })),
      [
        { id: 1, state: 'retiring', lastDay: today + 3 },
        { id: 2, state: 'active', lastDay: NON_EXPIRING },
      ],
    );
    assert.equal(f.publicValue(), (await f.lifecycle.desiredPublicConfig(f.scope)).value);
    // A sentinel key is issuance ready on any later day; the retired key is not.
    const current = await f.lifecycle.desiredPublicConfig(f.scope);
    assert.doesNotThrow(() =>
      f.ports.app.requireIssuanceReady({ config: current, keyId: 2, acceptedDay: today + 10_000 }),
    );
  } finally {
    await f.close();
  }
});

test('rotation proceeds when the published config still lists a destroyed key whose window closed (12 Nov 2026)', async () => {
  const f = await fixture();
  try {
    const today = f.ports.app.localDay(new Date(clockStart), 'Asia/Tokyo').ordinal;
    await f.lifecycle.createPending({ scope: f.scope, keyId: 1, firstDay: today - 40, lastDay: today - 10 });
    await f.lifecycle.activate(f.scope, 1);
    await f.lifecycle.createPending({ scope: f.scope, keyId: 2, firstDay: today - 1, lastDay: 0x7fffffff });
    await f.lifecycle.activate(f.scope, 2);
    // Published while key 1 was still retiring; the daily job destroyed it afterwards.
    f.setPublicValue((await f.lifecycle.desiredPublicConfig(f.scope)).value);
    required(f.rows.find((row) => row.id === 1)).state = 'destroyed';
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.classification, 'SIGNING_KEY_CONFIG_PROVISIONED');
    // The new publication drops the destroyed key.
    const published = JSON.parse(f.publicValue() ?? '{}') as { keys: { id: number }[] };
    assert.deepEqual(
      published.keys.map((key) => key.id),
      [2, 7],
    );
  } finally {
    await f.close();
  }
});

test('rotation still stops when a destroyed key with an open window is published', async () => {
  const f = await fixture();
  try {
    const today = f.ports.app.localDay(new Date(clockStart), 'Asia/Tokyo').ordinal;
    await f.lifecycle.createPending({ scope: f.scope, keyId: 1, firstDay: today - 40, lastDay: today + 5 });
    await f.lifecycle.activate(f.scope, 1);
    await f.lifecycle.createPending({ scope: f.scope, keyId: 2, firstDay: today - 1, lastDay: 0x7fffffff });
    await f.lifecycle.activate(f.scope, 2);
    f.setPublicValue((await f.lifecycle.desiredPublicConfig(f.scope)).value);
    required(f.rows.find((row) => row.id === 1)).state = 'destroyed';
    const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(result.classification, 'SIGNING_KEY_CONFIG_STOPPED');
    assert.equal(result.pendingCreateAttempted, false);
  } finally {
    await f.close();
  }
});

// #334: an owner rotation that stopped part-way, or an emergency epoch bump or revocation, leaves the
// stored config ahead of the published one. Quote readiness stops (exact comparison) until the
// owner rotation publishes it; these cover that the rotation can.
type Fixture = Awaited<ReturnType<typeof fixture>>;
const NON_EXPIRING = 0x7fffffff;
async function publishedActiveKey1(f: Fixture) {
  await f.lifecycle.createPending({ scope: f.scope, keyId: 1, firstDay: f.plan.firstDay - 1, lastDay: NON_EXPIRING });
  await f.lifecycle.activate(f.scope, 1);
  f.setPublicValue((await f.lifecycle.desiredPublicConfig(f.scope)).value);
}
async function issuanceReady(f: Fixture, keyId: number, at = new Date(clockStart)) {
  const desired = await f.lifecycle.desiredPublicConfig(f.scope, at);
  if (!f.ports.app.publishedConfigMatches(desired, f.publicValue())) return false;
  const acceptedDay = f.ports.app.localDay(at, 'Asia/Tokyo').ordinal;
  f.ports.app.requireIssuanceReady({ config: desired, keyId, acceptedDay });
  return true;
}
const interruptions: Record<string, (f: Fixture) => void> = {
  'the pending-key acknowledgement was lost': (f) => {
    const provision = f.ports.signer.provision;
    f.ports.signer.provision = async (input) => {
      await provision(input);
      throw Error('SYNTHETIC_SIGNER_TRANSPORT_ERROR');
    };
  },
  'it stopped before publishing': (f) => {
    const reserve = f.ports.journal.reserve;
    f.ports.journal.reserve = async (name) =>
      name === 'PUBLISH_CONFIG' ? { durable: false, operation: name } : reserve(name);
  },
  'the publication was not dispatched': (f) => {
    const execute = f.transport.execute;
    f.transport.execute = async (x) => {
      if (x.operation === 'set') throw new PublicationAdminError('network_or_timeout');
      return execute(x);
    };
  },
  'it stopped after publishing, before activation': (f) => {
    const reserve = f.ports.journal.reserve;
    f.ports.journal.reserve = async (name) =>
      name === 'ACTIVATE_KEY' ? { durable: false, operation: name } : reserve(name);
  },
};
for (const [name, interrupt] of Object.entries(interruptions))
  test(`an interrupted rotation resumes with the same plan when ${name}, without a second key`, async () => {
    const f = await fixture();
    try {
      await publishedActiveKey1(f);
      assert.equal(await issuanceReady(f, 1), true);
      const original = { journal: f.ports.journal, signer: f.ports.signer, execute: f.transport.execute };
      interrupt(f);
      const stopped = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
      assert.equal(stopped.classification, 'SIGNING_KEY_CONFIG_STOPPED');
      assert.equal(required(f.rows.find((row) => row.id === 7)).state, 'pending');
      f.ports.signer = original.signer;
      f.transport.execute = original.execute;
      f.ports.journal = await reserveSigningProvisionRun(join(f.directory, 'resume-run'), f.plan);
      const resumed = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
      assert.equal(resumed.classification, 'SIGNING_KEY_CONFIG_PROVISIONED');
      assert.equal(resumed.pendingCreateAttempted, false);
      assert.equal(f.provisioned.length, 1);
      assert.deepEqual(
        f.rows.map(({ id, state }) => ({ id, state })),
        [
          { id: 1, state: 'retiring' },
          { id: 7, state: 'active' },
        ],
      );
      assert.equal(await issuanceReady(f, 7), true);
    } finally {
      await f.close();
    }
  });

test('a rotation stopped after shortening the outgoing key blocks issuance until it is resumed', async () => {
  const f = await fixture();
  try {
    await publishedActiveKey1(f);
    f.plan.lastDay = NON_EXPIRING;
    f.ports.journal = await reserveSigningProvisionRun(join(f.directory, 'non-expiring-run'), f.plan);
    interruptions['it stopped before publishing']?.(f);
    await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    // The stored config now has the pending key and the shortened window; the published one has neither.
    assert.equal(await issuanceReady(f, 1), false);
    f.ports.journal = await reserveSigningProvisionRun(join(f.directory, 'resume-run'), f.plan);
    assert.equal(
      (await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports)).classification,
      'SIGNING_KEY_CONFIG_PROVISIONED',
    );
    assert.equal(await issuanceReady(f, 7), true);
    assert.equal(required(f.rows.find((row) => row.id === 7)).lastDay, NON_EXPIRING);
    // The tolerated differences and the replaced published value are journaled.
    const tolerance = JSON.parse(
      await readFile(join(f.directory, 'resume-run', 'published-config-tolerance.json'), 'utf8'),
    );
    assert.match(tolerance.publishedSha256, /^[0-9a-f]{64}$/);
    assert.equal(tolerance.compareDigest, 'a'.repeat(64));
    assert.deepEqual(tolerance.differences, [
      'pending key 7 not published',
      `key 1 published through day ${NON_EXPIRING}`,
    ]);
  } finally {
    await f.close();
  }
});

test('an exact published config journals no tolerance', async () => {
  const f = await fixture();
  try {
    await publishedActiveKey1(f);
    assert.equal(
      (await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports)).classification,
      'SIGNING_KEY_CONFIG_PROVISIONED',
    );
    await assert.rejects(readFile(join(f.directory, 'run', 'published-config-tolerance.json')), { code: 'ENOENT' });
  } finally {
    await f.close();
  }
});

test("replacing an earlier installation's config journals its digest and generation, never its keys", async () => {
  const f = await fixture();
  try {
    const earlier = JSON.stringify({
      generationHex: '22222222222242228222222222222222',
      epoch: 3,
      maxBuckets: 32,
      maxPhysicalQuantity: 10000,
      allowNoMarket: false,
      keys: [{ id: 1, publicHex: 'ab'.repeat(32), revoked: false, firstDay: 1, lastDay: 2147483647 }],
    });
    f.setPublicValue(earlier);
    f.strictCompareAndSet();
    assert.equal(
      (await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports)).classification,
      'SIGNING_KEY_CONFIG_PROVISIONED',
    );
    assert.deepEqual(JSON.parse(await readFile(join(f.directory, 'run', 'published-config-tolerance.json'), 'utf8')), {
      publishedSha256: createHash('sha256').update(earlier).digest('hex'),
      compareDigest: createHash('sha256').update(earlier).digest('hex'),
      differences: ['earlier installation config 22222222222242228222222222222222 replaced'],
    });
  } finally {
    await f.close();
  }
});

test('a suspected leak after a stopped rotation: revoke both keys, bump the epoch, rotate to a third key', async () => {
  for (const bump of [true, false]) {
    const f = await fixture();
    try {
      await publishedActiveKey1(f);
      f.plan.keyId = 2;
      f.ports.journal = await reserveSigningProvisionRun(join(f.directory, 'stopped-run'), f.plan);
      interruptions['it stopped before publishing']?.(f);
      await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
      assert.equal(required(f.rows.find((row) => row.id === 2)).state, 'pending');
      // The abandoned pending key can only be revoked; it was never published.
      await f.lifecycle.revoke(f.scope, 2, 'incident-2', 'abandoned pending key');
      if (bump) {
        await f.lifecycle.revoke(f.scope, 1, 'incident-1', 'suspected leak');
        await f.lifecycle.incrementEpoch({ scope: f.scope, commandKey: 'incident', requestDigest: 'e'.repeat(64) });
      }
      f.plan.keyId = 3;
      f.ports.journal = await reserveSigningProvisionRun(join(f.directory, 'incident-run'), f.plan);
      const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
      assert.equal(result.classification, 'SIGNING_KEY_CONFIG_PROVISIONED', `bump ${bump}`);
      const published = JSON.parse(f.publicValue() ?? '{}');
      assert.equal(published.epoch, f.scope.authorizationEpoch);
      assert.deepEqual(
        published.keys.map(({ id, revoked }: { id: number; revoked: boolean }) => ({ id, revoked })),
        [
          { id: 1, revoked: bump },
          { id: 2, revoked: true },
          { id: 3, revoked: false },
        ],
      );
      assert.equal(await issuanceReady(f, 3), true);
      assert.equal(f.provisioned.length, 2);
    } finally {
      await f.close();
    }
  }
});

test('a key with the plan id that is not a pending key holding its envelope is never resumed', async () => {
  for (const state of ['revoked with envelope', 'pending without envelope'] as const) {
    const f = await fixture();
    try {
      await publishedActiveKey1(f);
      interruptions['it stopped before publishing']?.(f);
      await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
      const row = required(f.rows.find((candidate) => candidate.id === 7));
      if (state === 'revoked with envelope') row.state = 'revoked';
      else row.wrappingKeyId = null;
      f.ports.journal = await reserveSigningProvisionRun(join(f.directory, 'resume-run'), f.plan);
      const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
      assert.equal(result.classification, 'SIGNING_KEY_CONFIG_STOPPED', state);
      assert.equal(result.pendingCreateAcknowledged, false, state);
      assert.equal(result.publicConfigWriteAttempted, false, state);
      assert.equal(f.requests.includes('set'), false, state);
    } finally {
      await f.close();
    }
  }
});

test('resuming refuses a pending key with another window and unexplained published drift', async () => {
  for (const change of ['plan window', 'published drift'] as const) {
    const f = await fixture();
    try {
      await publishedActiveKey1(f);
      interruptions['it stopped before publishing']?.(f);
      await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
      if (change === 'plan window') f.plan.lastDay += 1;
      else f.setPublicValue(f.publicValue()?.replace('"maxBuckets":32', '"maxBuckets":31') ?? null);
      f.ports.journal = await reserveSigningProvisionRun(join(f.directory, 'resume-run'), f.plan);
      const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
      assert.equal(result.classification, 'SIGNING_KEY_CONFIG_STOPPED', change);
      assert.equal(result.publicConfigWriteAttempted, false, change);
      assert.equal(f.provisioned.length, 1, change);
    } finally {
      await f.close();
    }
  }
});

test('an active key cannot be resumed as a pending one', async () => {
  const f = await fixture();
  try {
    assert.equal(
      (await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports)).classification,
      'SIGNING_KEY_CONFIG_PROVISIONED',
    );
    f.ports.journal = await reserveSigningProvisionRun(join(f.directory, 'again-run'), f.plan);
    const again = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
    assert.equal(again.classification, 'SIGNING_KEY_CONFIG_STOPPED');
    assert.equal(again.publicConfigWriteAttempted, false);
  } finally {
    await f.close();
  }
});

test('an emergency epoch bump or revocation stops issuance; the following rotation publishes it and issuance is ready again', async () => {
  for (const emergency of ['epoch bump', 'revocation', 'both'] as const) {
    const f = await fixture();
    try {
      await publishedActiveKey1(f);
      // Runbook order: revoke the leaked key and bump the epoch, then rotate.
      if (emergency !== 'epoch bump') await f.lifecycle.revoke(f.scope, 1, 'incident-1', 'suspected leak');
      if (emergency !== 'revocation')
        await f.lifecycle.incrementEpoch({ scope: f.scope, commandKey: 'incident-1', requestDigest: 'e'.repeat(64) });
      assert.equal(await issuanceReady(f, 1).catch(() => false), false, emergency);
      const result = await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
      assert.equal(result.classification, 'SIGNING_KEY_CONFIG_PROVISIONED', emergency);
      const published = JSON.parse(f.publicValue() ?? '{}');
      assert.equal(published.epoch, f.scope.authorizationEpoch, emergency);
      assert.equal(published.keys[0].revoked, emergency !== 'epoch bump', emergency);
      assert.equal(await issuanceReady(f, 7), true, emergency);
    } finally {
      await f.close();
    }
  }
});

test('rotate, then the daily job destroys the outgoing key: issuance stays ready', async () => {
  const f = await fixture();
  try {
    await publishedActiveKey1(f);
    f.plan.lastDay = NON_EXPIRING;
    f.ports.journal = await reserveSigningProvisionRun(join(f.directory, 'rotation-run'), f.plan);
    assert.equal(
      (await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports)).classification,
      'SIGNING_KEY_CONFIG_PROVISIONED',
    );
    const outgoing = required(f.rows.find((row) => row.id === 1));
    // Window closed (last day before UTC day − 1); the worker destroys it and nothing republishes.
    const later = new Date((outgoing.lastDay + 2) * 86_400_000 + 3_600_000);
    outgoing.state = 'destroyed';
    assert.equal(await issuanceReady(f, 7, later), true);
  } finally {
    await f.close();
  }
});

// #375: one owner command revokes named keys, optionally bumps the epoch, and publishes the stricter
// config by compare-and-set with an exact readback. Publish-only mode changes no key.
type EmergencyPlan = Parameters<typeof applySigningEmergency>[0];
const leak = (overrides: Partial<EmergencyPlan> = {}): EmergencyPlan => ({
  authorizationEpoch: 0,
  revokeKeyIds: [1],
  bumpEpoch: true,
  allowNoActiveKey: true,
  reason: 'suspected leak',
  ...overrides,
});
/** `stopBefore` makes the journal refuse that step, as a crash before it would. */
async function emergency(f: Fixture, plan: EmergencyPlan, run = 'emergency-run', stopBefore?: string) {
  const journal = await reserveSigningEmergencyRun(join(f.directory, run), plan);
  const reserve = journal.reserve;
  journal.reserve = async (name) => (name === stopBefore ? { durable: false, operation: name } : reserve(name));
  return applySigningEmergency(plan, 'SYNTHETIC_ID_TOKEN', { ...f.ports, journal });
}
const published = (f: Fixture) =>
  JSON.parse(f.publicValue() ?? '{}') as { epoch: number; keys: { id: number; revoked: boolean }[] };
const sha256 = (value: string | null) =>
  createHash('sha256')
    .update(value ?? '')
    .digest('hex');
/** Counts every way a key could be created or activated; an emergency must reach none of them. */
function keyCreationProbe(f: Fixture) {
  const calls: string[] = [];
  const { provision } = f.ports.signer;
  const { createPending, activate } = f.ports.core.signingKeys;
  f.ports.signer.provision = async (...args) => {
    calls.push('provision');
    return provision(...args);
  };
  f.ports.core.signingKeys.createPending = async (...args) => {
    calls.push('createPending');
    return createPending(...args);
  };
  f.ports.core.signingKeys.activate = async (...args) => {
    calls.push('activate');
    return activate(...args);
  };
  return calls;
}

test('a leaked active key: revoke plus epoch bump publishes by compare-and-set; issuance stops until the following rotation', async () => {
  const f = await fixture();
  try {
    await publishedActiveKey1(f);
    f.strictCompareAndSet();
    const before = f.publicValue();
    const calls = keyCreationProbe(f);
    const result = await emergency(f, leak());
    assert.equal(result.classification, 'SIGNING_EMERGENCY_PUBLISHED');
    assert.equal(result.epochBumped, true);
    assert.deepEqual(result.revokedKeyIds, [1]);
    assert.equal(result.publicConfigWriteAcknowledged, true);
    assert.equal(result.activeKeyId, null);
    assert.equal(result.issuanceReady, false);
    assert.equal(f.scope.authorizationEpoch, 1);
    assert.equal(published(f).epoch, 1);
    assert.deepEqual(published(f).keys, [
      { ...JSON.parse(before ?? '{}').keys[0], revoked: true, lastDay: required(f.rows[0]).lastDay },
    ]);
    assert.equal(f.requests.filter((operation) => operation === 'set').length, 1);
    assert.deepEqual(calls, []);
    // No active key remains: issuance is blocked, which is the intended emergency result.
    assert.equal(await issuanceReady(f, 1).catch(() => false), false);
    // Journal: prior published digest, differences, new digest and readback.
    const read = async (name: string) => JSON.parse(await readFile(join(f.directory, 'emergency-run', name), 'utf8'));
    const precheck = await read('emergency-precheck.json');
    assert.equal(precheck.publishedSha256, sha256(before));
    assert.equal(precheck.compareDigest, sha256(before));
    assert.deepEqual(precheck.differences, []);
    const publication = await read('emergency-publication.json');
    assert.equal(publication.priorPublishedSha256, sha256(before));
    assert.equal(publication.desiredSha256, sha256(f.publicValue()));
    assert.deepEqual(publication.differences, [
      'epoch 0 published',
      `key 1 published through day ${NON_EXPIRING}`,
      'key 1 revocation not published',
    ]);
    const readback = await read('emergency-readback.json');
    assert.equal(readback.observedSha256, sha256(f.publicValue()));
    assert.equal(readback.issuanceReady, false);
    assert.equal(
      JSON.parse(await readFile(join(f.directory, 'emergency-run', 'result.json'), 'utf8')).classification,
      'SIGNING_EMERGENCY_PUBLISHED',
    );
    // Then rotate to a fresh key with the bumped epoch: issuance continues.
    assert.equal(
      (await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports)).classification,
      'SIGNING_KEY_CONFIG_PROVISIONED',
    );
    assert.equal(await issuanceReady(f, 7), true);
    assert.equal(published(f).epoch, 1);
  } finally {
    await f.close();
  }
});

test('an emergency that keeps an active key leaves issuance ready with it', async () => {
  for (const scenario of ['epoch bump only', 'leaked pending key of a stopped rotation'] as const) {
    const f = await fixture();
    try {
      await publishedActiveKey1(f);
      let plan = leak({ revokeKeyIds: [], allowNoActiveKey: false });
      if (scenario === 'leaked pending key of a stopped rotation') {
        interruptions['it stopped before publishing']?.(f);
        await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
        assert.equal(required(f.rows.find((row) => row.id === 7)).state, 'pending');
        plan = leak({ revokeKeyIds: [7], allowNoActiveKey: false });
      }
      const result = await emergency(f, plan);
      assert.equal(result.classification, 'SIGNING_EMERGENCY_PUBLISHED', scenario);
      assert.equal(result.activeKeyId, 1, scenario);
      assert.equal(result.issuanceReady, true, scenario);
      assert.equal(published(f).epoch, 1, scenario);
      assert.equal(await issuanceReady(f, 1), true, scenario);
      if (scenario !== 'epoch bump only')
        assert.deepEqual(
          published(f).keys.map(({ id, revoked }) => ({ id, revoked })),
          [
            { id: 1, revoked: false },
            { id: 7, revoked: true },
          ],
        );
    } finally {
      await f.close();
    }
  }
});

test('an emergency refuses to leave no active key unless the plan says so, and writes nothing', async () => {
  const f = await fixture();
  try {
    await publishedActiveKey1(f);
    const before = f.publicValue();
    const result = await emergency(f, leak({ allowNoActiveKey: false }));
    assert.equal(result.classification, 'SIGNING_EMERGENCY_STOPPED');
    assert.equal(result.epochBumped, false);
    assert.equal(f.scope.authorizationEpoch, 0);
    assert.equal(required(f.rows[0]).state, 'active');
    assert.equal(f.publicValue(), before);
    assert.equal(f.requests.includes('set'), false);
  } finally {
    await f.close();
  }
});

const emergencyInterruptions: Record<string, string | ((f: Fixture) => void)> = {
  'it stopped before the epoch bump': 'BUMP_EPOCH',
  'it stopped after the epoch bump, before revoking': 'REVOKE_KEYS',
  'it stopped before publishing': 'PUBLISH_CONFIG',
  'the publication was not dispatched': (f) => {
    const execute = f.transport.execute;
    f.transport.execute = async (x) => {
      if (x.operation === 'set') throw new PublicationAdminError('not_dispatched');
      return execute(x);
    };
  },
  'it stopped after publishing, before the readback': 'READ_CONFIG_CLOSE',
};
for (const [name, interrupt] of Object.entries(emergencyInterruptions))
  test(`an interrupted emergency resumes with the same plan when ${name}, without a second epoch bump`, async () => {
    const f = await fixture();
    try {
      await publishedActiveKey1(f);
      const execute = f.transport.execute;
      if (typeof interrupt === 'function') interrupt(f);
      const stopped = await emergency(f, leak(), 'stopped-run', typeof interrupt === 'string' ? interrupt : undefined);
      assert.equal(stopped.classification, 'SIGNING_EMERGENCY_STOPPED');
      f.transport.execute = execute;
      const resumed = await emergency(f, leak(), 'resume-run');
      assert.equal(resumed.classification, 'SIGNING_EMERGENCY_PUBLISHED');
      assert.equal(resumed.epochBumped, true);
      assert.equal(f.scope.authorizationEpoch, 1);
      assert.equal(published(f).epoch, 1);
      assert.equal(required(published(f).keys[0]).revoked, true);
      assert.equal(required(f.rows[0]).state, 'revoked');
    } finally {
      await f.close();
    }
  });

test('publish-only publishes a saved but unpublished revocation and epoch bump, and changes no key', async () => {
  const f = await fixture();
  try {
    await publishedActiveKey1(f);
    await f.lifecycle.revoke(f.scope, 1, 'incident-1', 'suspected leak');
    await f.lifecycle.incrementEpoch({ scope: f.scope, commandKey: 'incident-1', requestDigest: 'e'.repeat(64) });
    const calls = keyCreationProbe(f);
    const stored = (await f.lifecycle.desiredPublicConfig(f.scope)).value;
    const publishOnly = leak({ authorizationEpoch: 1, revokeKeyIds: [], bumpEpoch: false });
    const result = await emergency(f, publishOnly);
    assert.equal(result.classification, 'SIGNING_EMERGENCY_PUBLISHED');
    assert.equal(result.epochBumped, false);
    assert.equal(f.scope.authorizationEpoch, 1);
    assert.equal(f.publicValue(), stored);
    assert.deepEqual(calls, []);
    // Already published: a second run reads back only.
    const again = await emergency(f, publishOnly, 'again-run');
    assert.equal(again.classification, 'SIGNING_EMERGENCY_PUBLISHED');
    assert.equal(again.publicConfigWriteAttempted, false);
    assert.equal(f.requests.filter((operation) => operation === 'set').length, 1);
  } finally {
    await f.close();
  }
});

test('publish-only stops when the published config differs other than by tightening', async () => {
  for (const drift of ['another field', 'published epoch ahead of the database']) {
    const f = await fixture();
    try {
      await publishedActiveKey1(f);
      const value = required(f.publicValue());
      f.setPublicValue(
        drift === 'another field'
          ? value.replace('"maxBuckets":32', '"maxBuckets":31')
          : value.replace('"epoch":0', '"epoch":1'),
      );
      const result = await emergency(f, leak({ revokeKeyIds: [], bumpEpoch: false }));
      assert.equal(result.classification, 'SIGNING_EMERGENCY_STOPPED', drift);
      assert.equal(result.publicConfigWriteAttempted, false, drift);
      assert.equal(f.requests.includes('set'), false, drift);
    } finally {
      await f.close();
    }
  }
});

test('an emergency never creates or activates a key', async () => {
  // A plan is only revocations, an optional epoch bump and the no-active-key consent.
  for (const plan of [
    { ...leak(), activateKeyId: 7 },
    { ...leak(), keyId: 7, firstDay: 0, lastDay: NON_EXPIRING },
    leak({ revokeKeyIds: [0] }),
    leak({ revokeKeyIds: [1, 1] }),
    leak({ reason: '' }),
  ])
    assert.throws(() => qualifySigningEmergencyPlan(plan as EmergencyPlan), JSON.stringify(plan));
  for (const pending of ['unpublished', 'published'] as const) {
    const f = await fixture();
    try {
      await publishedActiveKey1(f);
      interruptions[
        pending === 'unpublished' ? 'it stopped before publishing' : 'it stopped after publishing, before activation'
      ]?.(f);
      await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
      const calls = keyCreationProbe(f);
      const before = f.publicValue();
      // The plan does not name pending key 7.
      const result = await emergency(f, leak({ revokeKeyIds: [], bumpEpoch: true, allowNoActiveKey: false }));
      assert.deepEqual(calls, [], pending);
      assert.equal(required(f.rows.find((row) => row.id === 7)).state, 'pending', pending);
      if (pending === 'unpublished') {
        // Publishing would make the never-published pending key verifiable: refused before any write.
        assert.equal(result.classification, 'SIGNING_EMERGENCY_STOPPED');
        assert.equal(f.scope.authorizationEpoch, 0);
        assert.equal(f.publicValue(), before);
      } else {
        assert.equal(result.classification, 'SIGNING_EMERGENCY_PUBLISHED');
        assert.equal(result.activeKeyId, 1);
        assert.deepEqual(
          published(f).keys.map(({ id, revoked }) => ({ id, revoked })),
          [
            { id: 1, revoked: false },
            { id: 7, revoked: false },
          ],
        );
      }
    } finally {
      await f.close();
    }
  }
});

test('an emergency and a concurrent rotation are serialized: the later writer stops without overwriting', async () => {
  // A rotation paused before publishing; the emergency revokes its pending key too.
  for (const pendingInPlan of [false, true]) {
    const f = await fixture();
    try {
      await publishedActiveKey1(f);
      f.strictCompareAndSet();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let paused!: () => void;
      const reached = new Promise<void>((resolve) => {
        paused = resolve;
      });
      const reserve = f.ports.journal.reserve;
      f.ports.journal.reserve = async (name) => {
        if (name === 'PUBLISH_CONFIG') {
          paused();
          await gate;
        }
        return reserve(name);
      };
      const rotation = provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', f.ports);
      await reached;
      const result = await emergency(f, leak({ revokeKeyIds: pendingInPlan ? [1, 7] : [1] }));
      release();
      const rotated = await rotation;
      if (!pendingInPlan) {
        // The rotation's pending key is not in the plan, so the emergency refuses before any write.
        assert.equal(result.classification, 'SIGNING_EMERGENCY_STOPPED');
        assert.equal(rotated.classification, 'SIGNING_KEY_CONFIG_PROVISIONED');
        assert.equal(await issuanceReady(f, 7), true);
      } else {
        assert.equal(result.classification, 'SIGNING_EMERGENCY_PUBLISHED');
        // The rotation sees the bumped epoch and stops: no publication, no activation.
        // The rotation's compare-and-set is stale (in production its credential check also sees the
        // bumped epoch): it stops without publishing or activating.
        assert.equal(rotated.classification, 'SIGNING_KEY_CONFIG_STOPPED');
        assert.equal(rotated.publicConfigWriteAcknowledged, false);
        assert.equal(rotated.activationAttempted, false);
        assert.equal(required(f.rows.find((row) => row.id === 7)).state, 'revoked');
        assert.deepEqual(
          published(f).keys.map(({ id, revoked }) => ({ id, revoked })),
          [
            { id: 1, revoked: true },
            { id: 7, revoked: true },
          ],
        );
        assert.equal(published(f).epoch, 1);
      }
    } finally {
      await f.close();
    }
  }
  // A rotation completes while the emergency is paused after reading the published config.
  for (const writer of ['rotation', 'another compare-and-set writer'] as const) {
    const f = await fixture();
    try {
      await publishedActiveKey1(f);
      f.strictCompareAndSet();
      const rotationJournal = f.ports.journal;
      const journal = await reserveSigningEmergencyRun(join(f.directory, 'paused-run'), leak());
      const settle = journal.settle;
      journal.settle = async (name, outcome) => {
        await settle(name, outcome);
        if (name !== 'READ_CONFIG_BEFORE') return;
        if (writer === 'rotation')
          assert.equal(
            (await provisionSigningKey(f.plan, 'SYNTHETIC_ID_TOKEN', { ...f.ports, journal: rotationJournal }))
              .classification,
            'SIGNING_KEY_CONFIG_PROVISIONED',
          );
        else f.setPublicValue(required(f.publicValue()).replace('"maxBuckets":32', '"maxBuckets":31'));
      };
      const raced = await applySigningEmergency(leak(), 'SYNTHETIC_ID_TOKEN', { ...f.ports, journal });
      assert.equal(raced.classification, 'SIGNING_EMERGENCY_STOPPED', writer);
      assert.equal(raced.publicConfigWriteAcknowledged, false, writer);
      assert.equal(raced.ambiguousOperation, null, writer);
      // The concurrent writer's publication stands.
      assert.equal(published(f).epoch, 0, writer);
      assert.equal(required(published(f).keys[0]).revoked, false, writer);
      if (writer !== 'rotation') assert.match(required(f.publicValue()), /"maxBuckets":31/);
      if (writer === 'rotation') {
        // Its pre-check saw the rotation's key in the database: it stopped before any write.
        assert.equal(f.scope.authorizationEpoch, 0);
        // Re-running the same plan completes against the rotation's publication.
        const again = await emergency(f, leak(), 'again-run');
        assert.equal(again.classification, 'SIGNING_EMERGENCY_PUBLISHED');
        assert.equal(again.activeKeyId, 7);
        assert.equal(again.issuanceReady, true);
        assert.equal(f.scope.authorizationEpoch, 1);
        assert.equal(await issuanceReady(f, 7), true);
      } else {
        // The compare-and-set was refused after the database changes; the same plan completes them.
        assert.equal(raced.publicConfigWriteAttempted, true);
        assert.equal(f.scope.authorizationEpoch, 1);
      }
    } finally {
      await f.close();
    }
  }
});
