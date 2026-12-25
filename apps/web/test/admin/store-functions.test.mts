import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PublicationAdminTransport } from '@insignia/shopify';
import type { AdminActor } from '../../src/server/admin/contracts.ts';
import type { AutomaticFunctionResult } from '../../src/server/admin/function-automatic.ts';
import { createStoreFunctionSetup } from '../../src/server/admin/store-function-setup.ts';
import {
  createStorePreparation,
  draftCheckSettled,
  runStoreFunctions,
  storeFunctionsStatus,
  trackStorePreparation,
} from '../../src/server/admin/store-functions.ts';
import { expected, START, store, tenant } from './support/function-store.mts';

const actor: AdminActor = {
  shop: 'second-store.myshopify.com',
  shopId: tenant.shopifyShopId,
  installationId: 'installation-1',
  tenantShopId: tenant.shopId,
  installationGeneration: tenant.installationGeneration,
  staffId: 'staff-1',
  sessionId: 'session-1',
  expiresAtMs: START + 60_000,
  canRead: true,
  canEdit: true,
};

/** The production wiring against a fake store: which grant each request and authority check used. */
function wiring(
  s: ReturnType<typeof store>,
  options: {
    mode: 'draft' | 'publish';
    confirmed?: AdminActor | null;
    /** Makes Shopify fail this write after dispatch. */
    failing?: string;
  },
) {
  const fresh = options.confirmed === undefined ? { ...actor, expiresAtMs: START + 50_000 } : options.confirmed;
  const used: string[] = [];
  let authentications = 0;
  const tokenOf = (who: AdminActor) => (who === actor ? 'reused-token' : 'fresh-token');
  const transportFor = (credentials: {
    acquire(input: { shopId: string; installationGeneration: string }): Promise<{ kind: string; accessToken?: string }>;
  }): PublicationAdminTransport => ({
    async execute(request, beforeSend) {
      const credential = await credentials.acquire({
        shopId: tenant.shopId,
        installationGeneration: tenant.installationGeneration,
      });
      used.push(`${request.operation}:${credential.accessToken ?? credential.kind}`);
      if (request.operation === options.failing) {
        assert.ok(beforeSend?.());
        throw new Error('Synthetic provider failure after dispatch');
      }
      return s.transport.execute(request, beforeSend);
    },
  });
  const run = () =>
    runStoreFunctions({
      actor,
      mode: options.mode,
      tenant,
      expected,
      async active(who) {
        used.push(`active:${tokenOf(who)}`);
      },
      grant(who) {
        return { shop: who.shop, accessToken: tokenOf(who), expiresAtMs: START + 10 * 60_000 };
      },
      async authenticateFresh() {
        authentications++;
        return fresh;
      },
      transportFor,
      now: () => s.clock.now,
    });
  return { run, used, authentications: () => authentications };
}

test('a draft write confirms the same staff member before creating, then writes only with the fresh grant', async () => {
  const s = store();
  const w = wiring(s, { mode: 'draft' });
  const result = await w.run();
  assert.equal(result.state, 'CREATED');
  assert.equal(w.authentications(), 1);
  assert.deepEqual(s.writes, ['function_transform_create', 'function_validation_create']);
  // The deciding read uses the draft write's own grant; nothing after the confirmation does.
  const confirmedAt = w.used.indexOf('function_ownership:reused-token') + 1;
  assert.ok(confirmedAt > 0);
  assert.ok(
    w.used.slice(confirmedAt).every((entry) => entry.endsWith(':fresh-token')),
    w.used.join(', '),
  );
  assert.ok(w.used.includes('function_transform_create:fresh-token'));
  assert.ok(w.used.includes('function_validation_create:fresh-token'));
});

test('a fresh authentication that is not the same staff member, session or installation creates nothing', async () => {
  const changes: Record<string, Partial<AdminActor> | null> = {
    none: null,
    staffId: { staffId: 'staff-2' },
    sessionId: { sessionId: 'session-2' },
    shop: { shop: 'other-store.myshopify.com' },
    shopId: { shopId: 'gid://shopify/Shop/202' },
    tenantShopId: { tenantShopId: 'other-tenant' },
    installationId: { installationId: 'installation-2' },
    installationGeneration: { installationGeneration: '4' },
    canEdit: { canEdit: false },
    expired: { expiresAtMs: START },
  };
  for (const [name, change] of Object.entries(changes)) {
    const s = store();
    const w = wiring(s, { mode: 'draft', confirmed: change ? { ...actor, ...change } : null });
    assert.deepEqual(await w.run(), { state: 'UNREAD' }, name);
    assert.deepEqual(s.writes, [], name);
    assert.ok(!w.used.some((entry) => entry.endsWith(':fresh-token')), name);
  }
});

test('a publish has had its own fresh exchange and never authenticates again; deployed stores never do', async () => {
  const publish = wiring(store(), { mode: 'publish' });
  assert.equal((await publish.run()).state, 'CREATED');
  assert.equal(publish.authentications(), 0);
  for (const initial of [
    { transform: true, validation: true },
    { transform: 'non_blocking', validation: 'non_blocking' },
  ] as const) {
    const w = wiring(store(initial), { mode: 'draft' });
    await w.run();
    assert.equal(w.authentications(), 0, JSON.stringify(initial));
  }
});

test('a stop part-way asks for another publish; a store only the owner can fix says so, and draft writes stop checking', async () => {
  const stopped = store();
  const interrupted = await wiring(stopped, { mode: 'publish', failing: 'function_validation_create' }).run();
  assert.deepEqual(interrupted, { state: 'STOPPED' });
  assert.deepEqual(storeFunctionsStatus(interrupted), { status: 'interrupted' });
  assert.equal(draftCheckSettled(interrupted), false, 'A stop is checked again on the next draft write');

  for (const other of [{ otherAppTransform: true }, { otherAppValidation: true }]) {
    const w = wiring(store(other), { mode: 'draft' });
    const owner = await w.run();
    assert.deepEqual(owner, { state: 'OWNER_ACTION_REQUIRED' }, JSON.stringify(other));
    assert.deepEqual(storeFunctionsStatus(owner), { status: 'unavailable' });
    assert.equal(draftCheckSettled(owner), true, 'An owner-action store costs later draft writes nothing');
    assert.equal(w.authentications(), 0);
  }

  const statuses: Array<[AutomaticFunctionResult, ReturnType<typeof storeFunctionsStatus>]> = [
    [
      { state: 'CREATED', readyAt: '2026-12-13T17:14:27.000Z' },
      { status: 'preparing', readyAt: '2026-12-13T17:14:27.000Z' },
    ],
    [
      { state: 'WAITING', readyAt: '2026-12-13T17:14:27.000Z' },
      { status: 'preparing', readyAt: '2026-12-13T17:14:27.000Z' },
    ],
    [{ state: 'PRESENT' }, { status: 'ready' }],
    [{ state: 'PROMOTED' }, { status: 'ready' }],
    [{ state: 'UNREAD' }, { status: 'ready' }],
  ];
  for (const [result, status] of statuses) assert.deepEqual(storeFunctionsStatus(result), status, result.state);
  assert.equal(draftCheckSettled({ state: 'UNREAD' }), false);
});

test('Home and the editor learn until when a new store is preparing from the checks this process already ran', () => {
  let now = Date.parse('2026-12-13T16:50:00Z');
  const preparation = createStorePreparation(() => now);
  assert.equal(preparation.readyAt('shop:1'), null, 'Nothing is known before a check');
  preparation.record('shop:1', { state: 'CREATED', readyAt: '2026-12-13T17:14:27.000Z' });
  assert.equal(preparation.readyAt('shop:1'), '2026-12-13T17:14:27.000Z');
  assert.equal(preparation.readyAt('shop:2'), null, 'Another store or installation is unaffected');
  // A check that knows nothing new keeps what is known.
  for (const state of ['UNREAD', 'STOPPED'] as const) preparation.record('shop:1', { state });
  preparation.record('shop:1', { state: 'DEFERRED' });
  assert.equal(preparation.readyAt('shop:1'), '2026-12-13T17:14:27.000Z');
  preparation.record('shop:1', { state: 'WAITING', readyAt: '2026-12-13T17:20:00.000Z' });
  assert.equal(preparation.readyAt('shop:1'), '2026-12-13T17:20:00.000Z');
  now = Date.parse('2026-12-13T17:20:00Z');
  assert.equal(preparation.readyAt('shop:1'), null, 'Once the wait has passed nothing is shown');

  for (const settled of [{ state: 'PRESENT' }, { state: 'PROMOTED' }, { state: 'OWNER_ACTION_REQUIRED' }] as const) {
    now = Date.parse('2026-12-13T16:50:00Z');
    preparation.record('shop:1', { state: 'DEFERRED', readyAt: '2026-12-13T17:14:27.000Z' });
    assert.equal(preparation.readyAt('shop:1'), '2026-12-13T17:14:27.000Z');
    preparation.record('shop:1', settled);
    assert.equal(preparation.readyAt('shop:1'), null, `${settled.state} shows nothing`);
  }
  preparation.record('shop:1', { state: 'CREATED', readyAt: '2026-12-13T17:14:27.000Z' });
  preparation.clear('shop:1');
  assert.equal(preparation.readyAt('shop:1'), null, 'A fresh release record means the Functions block');
});

test('creation starting records a provisional ready time, never earlier than the real one, until it reads back', () => {
  const started = Date.parse('2026-12-13T16:44:00Z');
  let now = started;
  const preparation = createStorePreparation(() => now);
  preparation.creating('shop:1');
  const provisional = Date.parse(preparation.readyAt('shop:1') ?? '');
  // Shopify's createdAt comes after creation starts; the provisional time errs later by a margin.
  assert.equal(provisional, started + 30 * 60_000 + 5 * 60_000);
  now += 20_000;
  preparation.record('shop:1', { state: 'CREATED', readyAt: '2026-12-13T17:14:27.000Z' });
  assert.equal(preparation.readyAt('shop:1'), '2026-12-13T17:14:27.000Z', 'The read-back time replaces it');

  // A creation that stops or cannot be read leaves no provisional promise behind; a known time stays.
  for (const state of ['STOPPED', 'UNREAD', 'OWNER_ACTION_REQUIRED'] as const) {
    preparation.clear('shop:2');
    preparation.creating('shop:2');
    preparation.record('shop:2', { state });
    assert.equal(preparation.readyAt('shop:2'), null, state);
  }
  preparation.record('shop:1', { state: 'STOPPED' });
  assert.equal(preparation.readyAt('shop:1'), '2026-12-13T17:14:27.000Z');
});

test('a creation that throws after it started leaves no provisional time, and the failure still reaches the caller', async () => {
  const preparation = createStorePreparation(() => Date.parse('2026-12-13T16:44:00Z'));
  await assert.rejects(
    trackStorePreparation(preparation, 'shop:1', async (onCreating) => {
      onCreating();
      assert.notEqual(preparation.readyAt('shop:1'), null, 'Provisional while creation runs');
      throw new Error('provider failed');
    }),
    /provider failed/,
  );
  assert.equal(preparation.readyAt('shop:1'), null);
  // A known time survives a later check that throws.
  preparation.record('shop:1', { state: 'CREATED', readyAt: '2026-12-13T17:14:27.000Z' });
  await assert.rejects(
    trackStorePreparation(preparation, 'shop:1', async () => {
      throw new Error('read failed');
    }),
  );
  assert.equal(preparation.readyAt('shop:1'), '2026-12-13T17:14:27.000Z');
  // A result is recorded as it is.
  const result = await trackStorePreparation(preparation, 'shop:2', async () => ({
    state: 'WAITING' as const,
    readyAt: '2026-12-13T17:10:00.000Z',
  }));
  assert.equal(result.state, 'WAITING');
  assert.equal(preparation.readyAt('shop:2'), '2026-12-13T17:10:00.000Z');
});

test('expired times are dropped on every write, not only when read', () => {
  let now = Date.parse('2026-12-13T16:44:00Z');
  const preparation = createStorePreparation(() => now);
  for (let shop = 0; shop < 50; shop++)
    preparation.record(`shop:${shop}`, { state: 'CREATED', readyAt: '2026-12-13T17:14:27.000Z' });
  assert.equal(preparation.size(), 50);
  now = Date.parse('2026-12-13T17:15:00Z');
  preparation.creating('shop:new');
  assert.equal(preparation.size(), 1, 'creating() prunes');
  for (let shop = 0; shop < 50; shop++)
    preparation.record(`shop:${shop}`, { state: 'CREATED', readyAt: '2026-12-13T17:14:27.000Z' });
  now = Date.parse('2026-12-13T18:00:00Z');
  preparation.record('shop:other', { state: 'STOPPED' });
  assert.equal(preparation.size(), 0, 'record() prunes');
});

test('after a failed check, early checks wait a minute before the next one; a publish checks at once', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const shopify = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Shopify is unavailable');
  });
  let release: never | null = null;
  const setup = createStoreFunctionSetup({
    app: { id: tenant.appId, clientId: expected.appKey },
    sessions: {
      active: async () => {},
      grant: () => ({ shop: actor.shop, accessToken: 'token', expiresAtMs: START + 3_600_000 }),
      call: (_actor: unknown, run: () => Promise<unknown>) => run(),
      authenticateFresh: async () => null,
      correlationId: () => undefined,
    } as unknown as Parameters<typeof createStoreFunctionSetup>[0]['sessions'],
    storedRelease: async () => release,
    logger: { info() {}, warn() {} } as unknown as Parameters<typeof createStoreFunctionSetup>[0]['logger'],
  });
  const asksShopify = async (mode: 'draft' | 'publish' | 'repair', who = actor) => {
    const before = shopify.mock.callCount();
    await setup.check({ ...who, expiresAtMs: Date.now() + 60_000 }, mode);
    return shopify.mock.callCount() > before;
  };
  assert.equal(await asksShopify('draft'), true);
  assert.equal(await asksShopify('draft'), false, 'the next view does not repeat it');
  assert.equal(await asksShopify('draft', { ...actor, tenantShopId: 'other' }), true, 'another store is not held up');
  assert.equal(await asksShopify('publish'), true);
  t.mock.timers.tick(59_000);
  assert.equal(await asksShopify('draft'), false);
  t.mock.timers.tick(1_000);
  assert.equal(await asksShopify('draft'), true);
  // A fresh release record answers for the Functions, except once they stopped a publish.
  release = {} as never;
  assert.equal(await asksShopify('publish'), false);
  assert.equal(await asksShopify('repair'), true);
});
