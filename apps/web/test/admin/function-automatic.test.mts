import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PublicationAdminTransport } from '@insignia/shopify';
import { ensureStoreFunctions } from '../../src/server/admin/function-automatic.ts';
import { expected, store, tenant } from './support/function-store.mts';

const run = (s: ReturnType<typeof store>, mode?: 'draft') =>
  ensureStoreFunctions({
    tenant,
    expected,
    transport: s.transport,
    clock: () => new Date(s.clock.now),
    verifyAuthority: async () => new Date(s.clock.now + 25_000),
    ...(mode ? { mode } : {}),
  });

test('a new store’s first publish creates both Functions without blocking, so ordinary carts keep working', async () => {
  const s = store();
  assert.deepEqual(await run(s), { state: 'CREATED', readyAt: '2026-12-13T17:14:27.000Z' });
  assert.deepEqual(s.writes, ['function_transform_create', 'function_validation_create']);
  assert.equal(s.state.transform?.blockOnFailure, false);
  assert.equal(s.state.validation?.blockOnFailure, false);
});

test('until the wait has passed a publish changes nothing and says when the store is ready', async () => {
  const s = store();
  await run(s);
  s.clock.now += 29 * 60_000;
  assert.deepEqual(await run(s), { state: 'WAITING', readyAt: '2026-12-13T17:14:27.000Z' });
  assert.equal(s.writes.length, 2);
});

test('the first publish after the wait turns blocking on for both, then nothing more', async () => {
  const s = store();
  await run(s);
  s.clock.now += 30 * 60_000;
  assert.deepEqual(await run(s), { state: 'PROMOTED' });
  assert.deepEqual(s.writes.slice(2), [
    'function_validation_block',
    'function_transform_delete',
    'function_transform_create_blocking',
  ]);
  assert.equal(s.state.transform?.blockOnFailure, true);
  assert.equal(s.state.validation?.blockOnFailure, true);
  assert.deepEqual(await run(s), { state: 'PRESENT' });
  assert.equal(s.writes.length, 5);
});

test('an existing store that already blocks is never changed', async () => {
  const s = store({ transform: true, validation: true });
  assert.deepEqual(await run(s), { state: 'PRESENT' });
  assert.deepEqual(s.writes, []);
});

test('a blocking validation without a transform, as a stopped promotion leaves it, gets a blocking transform', async () => {
  const s = store({ validation: true });
  assert.deepEqual(await run(s), { state: 'PROMOTED' });
  assert.deepEqual(s.writes, ['function_transform_create_blocking']);
});

test('any other partial or foreign deployment is left to the owner, with no write', async () => {
  for (const initial of [{ transform: true }, { transform: true, validation: true, foreign: true }]) {
    const s = store(initial);
    assert.deepEqual(await run(s), { state: 'OWNER_ACTION_REQUIRED' }, JSON.stringify(initial));
    assert.deepEqual(s.writes, []);
  }
});

test('expired authority stops before any write', async () => {
  const s = store();
  const result = await ensureStoreFunctions({
    tenant,
    expected,
    transport: s.transport,
    clock: () => new Date(s.clock.now),
    verifyAuthority: async () => new Date(s.clock.now - 1),
  });
  assert.deepEqual(result, { state: 'STOPPED' });
  assert.deepEqual(s.writes, []);
});

test('an unreadable store is left to verification, with no write', async () => {
  const transport: PublicationAdminTransport = {
    async execute() {
      return { status: 403, body: {} };
    },
  };
  const s = { ...store(), transport };
  assert.deepEqual(await run(s), { state: 'UNREAD' });
});

test('the first draft write starts the wait early but never turns blocking on; the next publish does', async () => {
  const s = store();
  assert.deepEqual(await run(s, 'draft'), { state: 'CREATED', readyAt: '2026-12-13T17:14:27.000Z' });
  assert.deepEqual(s.writes, ['function_transform_create', 'function_validation_create']);
  s.clock.now += 45 * 60_000;
  assert.deepEqual(await run(s, 'draft'), { state: 'DEFERRED' });
  assert.equal(s.writes.length, 2, 'A draft write never changes deployed Functions');
  assert.deepEqual(await run(s), { state: 'PROMOTED' });
});

test('a draft write leaves blocking and partial stores alone', async () => {
  for (const initial of [{ transform: true, validation: true }, { validation: true }, { transform: true }]) {
    const s = store(initial);
    const result = await run(s, 'draft');
    assert.ok(['PRESENT', 'DEFERRED'].includes(result.state), JSON.stringify(result));
    assert.deepEqual(s.writes, []);
  }
});

test('a half-finished creation is completed without blocking and waits from the newest deployment', async () => {
  for (const [initial, write] of [
    [{ transform: 'non_blocking' }, 'function_validation_create'],
    [{ validation: 'non_blocking' }, 'function_transform_create'],
  ] as const) {
    for (const mode of [undefined, 'draft'] as const) {
      const s = store(initial);
      // The older deployment's wait has passed; the completing one still gets its full 30 minutes.
      assert.deepEqual(await run(s, mode), { state: 'CREATED', readyAt: '2026-12-13T17:14:27.000Z' });
      assert.deepEqual(s.writes, [write]);
      assert.equal(s.state.transform?.blockOnFailure, false);
      assert.equal(s.state.validation?.blockOnFailure, false);
      s.clock.now += 29 * 60_000;
      assert.deepEqual(await run(s), { state: 'WAITING', readyAt: '2026-12-13T17:14:27.000Z' });
      s.clock.now += 60_000;
      assert.deepEqual(await run(s), { state: 'PROMOTED' });
      assert.equal(s.state.transform?.blockOnFailure, true);
      assert.equal(s.state.validation?.blockOnFailure, true);
    }
  }
});

test('the ready time comes from Shopify’s createdAt, not the server clock', async () => {
  const s = store({ skewMs: -7_000 });
  assert.deepEqual(await run(s), { state: 'CREATED', readyAt: '2026-12-13T17:14:20.000Z' });
});

test('a creation write first confirms the staff member; nothing else asks for it', async () => {
  const confirm = (s: ReturnType<typeof store>, answer: boolean, calls: string[]) =>
    ensureStoreFunctions({
      tenant,
      expected,
      transport: s.transport,
      clock: () => new Date(s.clock.now),
      verifyAuthority: async () => new Date(s.clock.now + 25_000),
      mode: 'draft',
      async confirmCreation() {
        calls.push(`confirm after ${s.writes.length} writes`);
        return answer;
      },
    });
  const calls: string[] = [];
  const refused = store();
  assert.deepEqual(await confirm(refused, false, calls), { state: 'UNREAD' });
  assert.deepEqual(refused.writes, []);
  const confirmed = store();
  assert.equal((await confirm(confirmed, true, calls)).state, 'CREATED');
  assert.equal(confirmed.writes.length, 2);
  assert.deepEqual(calls, ['confirm after 0 writes', 'confirm after 0 writes']);
  // Deployed stores (waiting, blocking or partial) need no creation, so no confirmation.
  for (const s of [confirmed, store({ transform: true, validation: true }), store({ transform: true })])
    await confirm(s, true, calls);
  assert.equal(calls.length, 2);
});

test('another app’s cart transform or validation leaves a new store to the owner before any confirmation or write', async () => {
  for (const other of [{ otherAppTransform: true }, { otherAppValidation: true }])
    for (const mode of ['draft', 'publish'] as const) {
      const s = store(other);
      let confirmations = 0;
      const result = await ensureStoreFunctions({
        tenant,
        expected,
        transport: s.transport,
        clock: () => new Date(s.clock.now),
        verifyAuthority: async () => new Date(s.clock.now + 25_000),
        mode,
        async confirmCreation() {
          confirmations++;
          return true;
        },
      });
      const label = `${JSON.stringify(other)} ${mode}`;
      assert.deepEqual(result, { state: 'OWNER_ACTION_REQUIRED' }, label);
      assert.deepEqual(s.writes, [], label);
      assert.equal(confirmations, 0, `${label}: no fresh exchange for a store that cannot be set up`);
    }
});

test('a draft write that finds the store still waiting says until when, from the deployments it already read', async () => {
  const s = store();
  await run(s, 'draft');
  // Another process (a restart) checks again: nothing is written, and the wait is the one Shopify's createdAt gives.
  s.clock.now += 10 * 60_000;
  assert.deepEqual(await run(s, 'draft'), { state: 'DEFERRED', readyAt: '2026-12-13T17:14:27.000Z' });
  assert.equal(s.writes.length, 2);
  s.clock.now += 20 * 60_000;
  assert.deepEqual(await run(s, 'draft'), { state: 'DEFERRED' });
});

test('only an actual creation announces itself, after confirmation and before its first write', async () => {
  const s = store();
  const events: string[] = [];
  const draft = () =>
    ensureStoreFunctions({
      tenant,
      expected,
      transport: s.transport,
      clock: () => new Date(s.clock.now),
      verifyAuthority: async () => new Date(s.clock.now + 25_000),
      mode: 'draft',
      confirmCreation: async () => {
        events.push('confirmed');
        return true;
      },
      onCreating: () => events.push(`creating after ${s.writes.length} writes`),
    });
  await draft();
  assert.deepEqual(events, ['confirmed', 'creating after 0 writes']);
  await draft();
  assert.equal(events.length, 2, 'Existing deployments are not a creation');
  const blocking = store({ transform: true, validation: true });
  let announced = false;
  await ensureStoreFunctions({
    tenant,
    expected,
    transport: blocking.transport,
    clock: () => new Date(blocking.clock.now),
    verifyAuthority: async () => new Date(blocking.clock.now + 25_000),
    onCreating: () => {
      announced = true;
    },
  });
  assert.equal(announced, false);
});
