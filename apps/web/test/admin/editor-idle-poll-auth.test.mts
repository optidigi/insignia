import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDLE_POLL_MS } from '../../../../frontend/admin/src/islands/selected-product-polling.ts';
import type { AdminInstallation } from '../../src/server/admin/auth.ts';
import { createAdminAuthenticationCache, createAdminGrantAuthenticator } from '../../src/server/admin/auth.ts';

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
const request = new Request('https://app.example.test/api/admin/preferences', {
  headers: { Authorization: 'Bearer synthetic' },
});

function editorSession() {
  let clock = start;
  const reads = { inline: 0, background: 0 };
  const refreshing: (() => void)[] = [];
  const auth = createAdminGrantAuthenticator(
    {
      verifySessionToken: async () => ({ shop, staffId: '123', sessionId: 'session-123', expiresAtMs: clock + 60_000 }),
      exchangeOnlineGrant: async () => ({
        shop,
        staffId: '123',
        expiresAtMs: clock + 3_600_000,
        appScopes: ['write_products'],
        userScopes: ['write_products'],
      }),
      readInstallation: async (_grant, _budget, options) => {
        if (!options?.background) {
          reads.inline++;
          return installation;
        }
        reads.background++;
        return new Promise<AdminInstallation>((resolve) => refreshing.push(() => resolve(installation)));
      },
      confirmInstallation: async () => true,
    },
    () => clock,
    () => {},
    createAdminAuthenticationCache(),
  );
  return {
    reads,
    advance(ms: number) {
      clock += ms;
    },
    /** One status read: preferences, then the configuration. A background re-read (about 0.6 s on staging) lands
     * after both and before the next poll. */
    async poll() {
      assert.ok(await auth(request));
      assert.ok(await auth(request));
      for (const settle of refreshing.splice(0)) settle();
      await new Promise<void>((resolve) => setImmediate(resolve));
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
