import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Agent, createServer, request } from 'node:http';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { PRODUCTION } from '../../../scripts/release/profile-fixture.mts';
import { PUBLICATION_DRAIN_MS, RESTART_WAIT_MS } from '../src/server/publication-drain.ts';
import { type BuiltProcess, startBuilt } from './support/built-process.mts';
import { uninstallSubscriptionFixture } from './support/uninstall-subscription.mts';

const APP = 'https://app.insigniacustomizer.com';
const secret = 'synthetic-drain-secret';
const scopes = ['read_products', 'write_products'];

async function body(stream: AsyncIterable<unknown>) {
  let text = '';
  for await (const chunk of stream) text += chunk;
  return text;
}

async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(ms, undefined, { signal: timer.signal }).then(() => assert.fail(`${what} took over ${ms} ms`)),
    ]);
  } finally {
    timer.abort();
  }
}

async function shopify(t: TestContext) {
  const value = randomUUID().replaceAll('-', '');
  const shop = `m${value}.myshopify.com`;
  const shopId = `gid://shopify/Shop/${BigInt(`0x${value.slice(0, 12)}`) + 1n}`;
  const installationId = 'gid://shopify/AppInstallation/31';
  const lifecycle = uninstallSubscriptionFixture(() => ({
    shop,
    shopId,
    installationId,
    appClientId: PRODUCTION.app.appClientId,
  }));
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = () => {};
  const publishing = new Promise<void>((resolve) => {
    started = resolve;
  });
  let exchanges = 0;
  const page = { pageInfo: { hasNextPage: false, endCursor: null } };
  const product = { id: 'gid://shopify/Product/555', title: 'Shirt', status: 'DRAFT', featuredMedia: null };
  const answer = async (path: string, text: string) => {
    if (path.endsWith('/oauth/access_token')) {
      if (++exchanges > 1) {
        started();
        await released;
      }
      return Response.json({
        access_token: 'synthetic-online',
        expires_in: 3600,
        scope: scopes.join(','),
        associated_user_scope: scopes.join(','),
        associated_user: { id: 23, account_owner: true },
      });
    }
    const { query, variables } = JSON.parse(text) as { query: string; variables: Record<string, unknown> };
    const enrolled = lifecycle(query, variables);
    if (enrolled) return enrolled;
    const operation = /^(?:query|mutation) (\w+)/.exec(query)?.[1];
    const data =
      operation === 'M5001StaffInstallation'
        ? {
            shop: { id: shopId, myshopifyDomain: shop, ianaTimezone: 'America/New_York' },
            currentAppInstallation: { id: installationId, accessScopes: scopes.map((handle) => ({ handle })) },
          }
        : {
            product: {
              ...product,
              variants: { nodes: [], ...page },
              media: { nodes: [], ...page },
              options: [],
              tags: [],
            },
          };
    return Response.json({ data });
  };
  const server = createServer(async (incoming, outgoing) => {
    const answered = await answer(incoming.url ?? '', await body(incoming));
    outgoing.writeHead(answered.status, { 'Content-Type': 'application/json' }).end(await answered.text());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    release();
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    shop,
    publishing,
    release,
    exchanges: () => exchanges,
  };
}

function staffToken(shop: string) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    iss: `https://${shop}/admin`,
    dest: `https://${shop}`,
    aud: PRODUCTION.app.appClientId,
    sub: '23',
    sid: 'synthetic-drain-session',
    iat: now,
    nbf: now - 1,
    exp: now + 60,
  })}`;
  return `${unsigned}.${createHmac('sha256', secret).update(unsigned).digest('base64url')}`;
}

const drains = (server: BuiltProcess) =>
  server
    .output()
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === 'web_publications_drained')
    .map(({ time: _time, ...line }) => line);

async function stopped(server: BuiltProcess, ms: number) {
  const started = performance.now();
  server.child.kill('SIGTERM');
  await within(server.closed, ms, 'the stop');
  return {
    tookMs: Math.round(performance.now() - started),
    code: server.child.exitCode,
    signal: server.child.signalCode,
  };
}

async function publishingServer(t: TestContext, shortLimitMs?: number, env: NodeJS.ProcessEnv = {}) {
  const store = await shopify(t);
  const server = await startBuilt(
    'web',
    {
      ...process.env,
      NODE_OPTIONS: `--import=${new URL('./support/drain-preload.mts', import.meta.url).href}`,
      SYNTHETIC_SHOPIFY_URL: store.url,
      ...(shortLimitMs ? { SYNTHETIC_DRAIN_LIMIT: `${PUBLICATION_DRAIN_MS}:${shortLimitMs}` } : {}),
      APP_URL: APP,
      SHOPIFY_CLIENT_ID: PRODUCTION.app.appClientId,
      SHOPIFY_CLIENT_SECRET: secret,
      INSIGNIA_SHOPIFY_APP_ID: PRODUCTION.app.appId,
      INSIGNIA_RELEASE_PROFILE: PRODUCTION.name,
      ...env,
    },
    { webPackage: process.env.M5_WEB_PACKAGE, outputTail: 65_536 },
  );
  t.after(() => server.stop());
  const agent = new Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const publish = async (key: string, signal?: AbortSignal) => {
    const sent = request(`${server.url}/api/admin/products/555/config`, {
      method: 'POST',
      agent,
      ...(signal ? { signal } : {}),
      headers: {
        Host: new URL(APP).host,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': new URL(APP).host,
        'X-Forwarded-Port': '443',
        Origin: APP,
        Authorization: `Bearer ${staffToken(store.shop)}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
    });
    sent.end(JSON.stringify({ action: 'publish', configId: 'synthetic-config', draftVersion: '1' }));
    const [response] = await once(sent, 'response');
    return { status: response.statusCode as number, body: JSON.parse(await body(response)) as Record<string, unknown> };
  };
  return { server, store, publish };
}

const needsDatabase = {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 60_000,
};

test('an idle web ends at once with the signal, also with a keep-alive connection open', async (t) => {
  const server = await startBuilt('web', { ...process.env, SHOPIFY_CLIENT_ID: '' });
  t.after(() => server.stop());
  const agent = new Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const live = request(`${server.url}/live`, { agent }).end();
  const [response] = await once(live, 'response');
  await body(response);
  const end = await stopped(server, 2_000);
  assert.deepEqual([end.code, end.signal], [null, 'SIGTERM']);
  assert.deepEqual(drains(server), []);
  t.diagnostic(`idle stop: ${end.tookMs} ms`);
});

test(
  'a running publish finishes and answers after SIGTERM; a new one gets resend without effects',
  needsDatabase,
  async (t) => {
    const { server, store, publish } = await publishingServer(t);
    const running = publish('synthetic-running');
    await within(
      Promise.race([store.publishing, running.then((early) => assert.fail(JSON.stringify(early)))]),
      20_000,
      'the publish',
    );
    const end = stopped(server, 15_000);
    await delay(300);
    assert.equal(server.child.signalCode, null, 'web keeps running');
    const live = await fetch(`${server.url}/live`);
    assert.equal(live.status, 200, 'web keeps serving, so Traefik keeps it routed');
    await live.arrayBuffer();

    const refused = publish('synthetic-refused');
    assert.equal(await Promise.race([refused.then(() => 'answered'), delay(500, 'waiting')]), 'waiting');
    store.release();
    assert.deepEqual((await running).body, { kind: 'conflict', message: 'Draft changed. Reload before publication.' });
    const { status, body: resend } = await refused;
    assert.equal(status, 202);
    const { message: _message, ...fields } = resend;
    assert.deepEqual(fields, { kind: 'resend', minimumValidityMs: 30_000, retryAfterMs: RESTART_WAIT_MS });
    assert.equal(store.exchanges(), 2, 'the refused publish asked Shopify for nothing');

    const { code, signal, tookMs } = await end;
    assert.deepEqual([code, signal], [null, 'SIGTERM']);
    const [drain, ...others] = drains(server);
    assert.deepEqual(others, []);
    const durationMs = drain?.durationMs as number;
    assert.ok(durationMs >= 800 && durationMs <= tookMs, `${durationMs} of ${tookMs} ms`);
    assert.deepEqual(drain, {
      level: 30,
      event: 'web_publications_drained',
      publications: 1,
      durationMs,
      outcome: 'finished',
    });
    t.diagnostic(`stop ${tookMs} ms, of which the publish ${durationMs} ms`);
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    t.after(() => pool.end());
    const commands = await pool.query(`select 1 from idempotency_records where idempotency_key = 'synthetic-refused'`);
    assert.equal(commands.rowCount, 0);
  },
);

test(
  'the stop is logged when the merchant closed the tab, so no answer is left to wait for',
  needsDatabase,
  async (t) => {
    const { server, store, publish } = await publishingServer(t);
    const tab = new AbortController();
    const running = publish('synthetic-closed', tab.signal).catch((error: Error) => error.name);
    await within(Promise.race([store.publishing, running]), 20_000, 'the publish');
    const end = stopped(server, 5_000);
    tab.abort();
    assert.equal(await running, 'AbortError');
    await delay(100);
    store.release();
    assert.equal((await end).signal, 'SIGTERM');
    assert.deepEqual(
      drains(server).map((drain) => drain.outcome),
      ['finished'],
    );
  },
);

test('usage events still waiting are sent before web ends, with no publish running', needsDatabase, async (t) => {
  const { server, store, publish } = await publishingServer(t, undefined, { POSTHOG_PROJECT_KEY: 'phc_synthetic' });
  const running = publish('synthetic-usage');
  await within(Promise.race([store.publishing, running]), 20_000, 'the publish');
  store.release();
  await running;
  const sent = () => (server.output().match(/"synthetic_usage","name":"store_installed"/g) ?? []).length;
  assert.equal(sent(), 0, 'web sends every ten seconds');
  assert.equal((await stopped(server, 5_000)).signal, 'SIGTERM');
  assert.equal(sent(), 1);
});

test(
  'a publish that arrives while web only sends usage events gets resend without effects',
  needsDatabase,
  async (t) => {
    const { server, store, publish } = await publishingServer(t, undefined, {
      POSTHOG_PROJECT_KEY: 'phc_synthetic',
      SYNTHETIC_POSTHOG_MS: '5000',
    });
    const running = publish('synthetic-before-stop');
    await within(Promise.race([store.publishing, running]), 20_000, 'the publish');
    store.release();
    await running;
    const exchanges = store.exchanges();
    const end = stopped(server, 5_000);
    await delay(200);
    const { body: late } = await publish('synthetic-late');
    assert.deepEqual([late.kind, late.retryAfterMs], ['resend', RESTART_WAIT_MS]);
    assert.equal(store.exchanges(), exchanges, 'the refused publish asked Shopify for nothing');
    assert.equal((await end).signal, 'SIGTERM');
  },
);

for (const by of ['the limit', 'a second signal'] as const)
  test(`a publish that does not finish is cut off by ${by}`, needsDatabase, async (t) => {
    assert.ok(PUBLICATION_DRAIN_MS <= 35_000, 'below the 40 s of stop_grace_period, with a margin');
    const { server, store, publish } = await publishingServer(t, by === 'the limit' ? 400 : undefined);
    const running = publish('synthetic-stuck').then(
      (early) => assert.fail(JSON.stringify(early)),
      (error: NodeJS.ErrnoException) => error.code,
    );
    await within(Promise.race([store.publishing, running]), 20_000, 'the publish');
    const end = stopped(server, 5_000);
    if (by === 'a second signal') {
      await delay(400);
      server.child.kill('SIGTERM');
    }
    const { code, signal, tookMs } = await end;
    assert.ok(tookMs >= 400, 'web waited for the publish first');
    assert.deepEqual([code, signal], [null, 'SIGTERM']);
    assert.equal(await running, 'ECONNRESET');
    const [drain, ...others] = drains(server);
    assert.deepEqual(others, []);
    assert.deepEqual([drain?.level, drain?.publications, drain?.outcome], [40, 1, 'cut_off']);
  });
