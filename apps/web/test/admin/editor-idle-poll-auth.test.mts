import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDLE_POLL_MS } from '../../../../frontend/admin/src/islands/selected-product-polling.ts';
import {
  ADMIN_INSTALLATION_REUSE_MS,
  type AdminAuthenticationOptions,
  type AdminInstallation,
  createAdminAuthenticationCache,
  createAdminGrantAuthenticator,
} from '../../src/server/admin/auth.ts';

// #964: the open editor's idle status read is two authenticated requests (preferences, then the product's
// configuration). The server reuses an installation observation for 30 s and re-reads one reused at 20 s or older in
// the background (#913). A 30 s idle poll landed on the reuse limit, so every other poll re-read the installation
// inline. The poll must land inside the refresh-ahead window, allowing for timer delay and request latency.

const start = Date.now();
const shop = 'alpha.myshopify.com';
const installation: AdminInstallation = {
  shop,
  shopId: 'gid://shopify/Shop/1',
  installationId: 'current',
  trustedInstallationId: 'current',
  tenantShopId: 'tenant-1',
  installationGeneration: '1',
  active: true,
  grantedScopes: ['write_products'],
};
const request = (path: string) =>
  new Request(`https://app.example.test/api/admin/${path}`, { headers: { Authorization: 'Bearer synthetic' } });
const preferences = request('preferences');
const configuration = request('products/1/config');

function editorSession() {
  let clock = start;
  let sessionId = 'session-123';
  let exchanges = 0;
  let inlineInstallation = installation;
  const reads = { inline: 0, background: 0 };
  const refreshing: ((value: AdminInstallation) => void)[] = [];
  let nextConfirmation: ((observed: AdminInstallation) => Promise<boolean>) | undefined;
  let nextExchange: (() => Promise<void>) | undefined;
  const auth = createAdminGrantAuthenticator(
    {
      verifySessionToken: async () => ({ shop, staffId: '123', sessionId, expiresAtMs: clock + 60_000 }),
      exchangeOnlineGrant: async () => {
        exchanges++;
        const hold = nextExchange;
        nextExchange = undefined;
        if (hold) await hold();
        return {
          shop,
          staffId: '123',
          expiresAtMs: clock + 3_600_000,
          appScopes: ['write_products'],
          userScopes: ['write_products'],
        };
      },
      readInstallation: async (_grant, _budget, options) => {
        if (!options?.background) {
          reads.inline++;
          return inlineInstallation;
        }
        reads.background++;
        return new Promise<AdminInstallation>((resolve) => refreshing.push(resolve));
      },
      confirmInstallation: async (observed) => {
        const confirm = nextConfirmation;
        nextConfirmation = undefined;
        return confirm ? confirm(observed) : true;
      },
    },
    () => clock,
    () => {},
    createAdminAuthenticationCache(),
  );
  async function finishRefresh(value = installation) {
    const resolve = refreshing.shift();
    assert.ok(resolve, 'a background refresh is in flight');
    resolve(value);
    await new Promise<void>((done) => setImmediate(done));
  }
  return {
    reads,
    finishRefresh,
    get exchanges() {
      return exchanges;
    },
    advance(ms: number) {
      clock += ms;
    },
    setInlineInstallation(value: AdminInstallation) {
      inlineInstallation = value;
    },
    holdNewSessionExchange() {
      sessionId = 'new-session';
      const started = Promise.withResolvers<void>();
      const result = Promise.withResolvers<void>();
      nextExchange = () => {
        started.resolve();
        return result.promise;
      };
      return { started: started.promise, finish: result.resolve };
    },
    preferences: () => auth(preferences),
    configuration: (options?: AdminAuthenticationOptions) => auth(configuration, options),
    holdConfirmation() {
      const started = Promise.withResolvers<AdminInstallation>();
      const result = Promise.withResolvers<boolean>();
      nextConfirmation = (observed) => {
        started.resolve(observed);
        return result.promise;
      };
      return { started: started.promise, confirm: result.resolve, fail: result.reject };
    },
    /** One status read: preferences, then the configuration. A background re-read (about 0.6 s on staging) lands
     * after both and before the next poll. */
    async poll() {
      assert.ok(await auth(preferences));
      assert.ok(await auth(configuration));
      if (refreshing.length) await finishRefresh();
    },
  };
}

for (const lateMs of [-2_000, 0, 2_000])
  test(`#964: an idle editor's poll (${lateMs} ms off schedule) never waits for an installation read after the first`, async () => {
    const session = editorSession();
    await session.poll(); // The editor's load reads the installation once.
    for (let poll = 0; poll < 10; poll++) {
      session.advance(IDLE_POLL_MS + lateMs);
      await session.poll();
    }
    assert.equal(session.reads.inline, 1, 'every idle poll answers from the reused observation');
    assert.equal(session.reads.background, 10, 'each idle poll renews it with one background read');
  });

async function pollDuringRefresh({ newSession = false } = {}) {
  const session = editorSession();
  await session.poll();
  session.advance(IDLE_POLL_MS);
  assert.equal((await session.preferences())?.actor.canEdit, true);
  const exchange = newSession ? session.holdNewSessionExchange() : undefined;
  const confirmation = session.holdConfirmation();
  const second = session.configuration();
  assert.equal((await confirmation.started).installationGeneration, '1');
  return { session, confirmation, second, exchange };
}

const readOnly = { ...installation, grantedScopes: ['read_products'] };

test('#1015: a refresh finishing during the second poll request avoids a duplicate Shopify read', async () => {
  const { session, confirmation, second } = await pollDuringRefresh();
  session.advance(600);
  await session.finishRefresh(readOnly);
  confirmation.confirm(true);

  const actor = (await second)?.actor;
  assert.deepEqual(session.reads, { inline: 1, background: 1 });
  assert.equal(actor?.canRead, true);
  assert.equal(actor?.canEdit, false);
});

for (const refreshed of [
  { ...installation, installationGeneration: '2' },
  { ...installation, active: false },
]) {
  test(`#1015: a ${refreshed.active ? 'replaced' : 'deactivated'} installation still requires an inline read and new grant`, async () => {
    const { session, confirmation, second } = await pollDuringRefresh();
    session.setInlineInstallation(refreshed);
    await session.finishRefresh(refreshed);
    confirmation.confirm(true); // The durable reply was for generation 1 before the change.

    const result = await second;
    if (refreshed.active) assert.equal(result?.actor.installationGeneration, '2');
    else assert.equal(result, null);
    assert.deepEqual(session.reads, { inline: 2, background: 1 });
    assert.equal(session.exchanges, 2);
  });
}

for (const lookupFails of [false, true]) {
  test(`#1015: a refresh cannot authorize when confirmation ${lookupFails ? 'throws' : 'returns false'}`, async () => {
    const { session, confirmation, second } = await pollDuringRefresh();
    await session.finishRefresh(readOnly);
    session.setInlineInstallation({ ...installation, active: false });
    if (lookupFails) confirmation.fail(new Error('confirmation failed'));
    else confirmation.confirm(false);

    assert.equal(await second, null);
    assert.deepEqual(session.reads, { inline: 2, background: 1 });
  });
}

test('#1015: a refresh expires from the start of its read while confirmation waits', async () => {
  const { session, confirmation, second } = await pollDuringRefresh();
  session.advance(600);
  await session.finishRefresh(readOnly);
  session.advance(ADMIN_INSTALLATION_REUSE_MS - 600);
  confirmation.confirm(true);

  assert.equal((await second)?.actor.canEdit, true);
  assert.deepEqual(session.reads, { inline: 2, background: 1 });
});

for (const refreshFirst of [false, true]) {
  test(`#1015: an inline observation published ${refreshFirst ? 'after' : 'before'} the refresh requires the waiter to read`, async () => {
    const { session, confirmation, second } = await pollDuringRefresh();
    if (refreshFirst) await session.finishRefresh(installation);
    session.setInlineInstallation(readOnly);
    assert.equal((await session.configuration({ fresh: true }))?.actor.canEdit, false);
    if (!refreshFirst) await session.finishRefresh(installation);
    assert.equal(
      (await session.configuration())?.actor.canEdit,
      false,
      'the refresh does not overwrite the inline update',
    );
    confirmation.confirm(true);

    assert.equal((await second)?.actor.canEdit, false);
    assert.deepEqual(session.reads, { inline: 3, background: 1 });
  });
}

test('#1015: a confirmed refresh can expire while the request exchanges its online grant', async () => {
  const { session, confirmation, second, exchange } = await pollDuringRefresh({ newSession: true });
  assert.ok(exchange);
  await session.finishRefresh(readOnly);
  confirmation.confirm(true);
  await exchange.started;
  session.advance(ADMIN_INSTALLATION_REUSE_MS);
  exchange.finish();

  assert.equal((await second)?.actor.canEdit, true);
  assert.deepEqual(session.reads, { inline: 2, background: 1 });
});

test('#1015: an uninstall during a new grant exchange requires an inline installation read', async () => {
  const { session, confirmation, second, exchange } = await pollDuringRefresh({ newSession: true });
  assert.ok(exchange);
  await session.finishRefresh();
  confirmation.confirm(true);
  await exchange.started;
  session.setInlineInstallation({ ...installation, active: false });
  exchange.finish();

  assert.equal(await second, null);
  assert.deepEqual(session.reads, { inline: 2, background: 1 });
});
