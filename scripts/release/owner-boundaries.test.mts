import assert from 'node:assert/strict';
import type { RequestOptions } from 'node:https';
import test from 'node:test';
import { SHOPIFY_ADMIN_API_VERSION } from '../../packages/application/src/shopify/api-version.ts';
import { SyntheticOwnerRequest, SyntheticOwnerResponse } from './boundary-fixture.mts';
import * as nativeEntry from './collector-native.mts';
import { createOwnerHttps, INSTALLATION_BOUNDARY, OWNER_ADMIN_API_VERSION } from './owner-https.mts';
import { PRODUCTION } from './profile-fixture.mts';
import { object, required } from './validation.mts';

test('the owner Admin capability uses the application Admin API version', () => {
  assert.equal(OWNER_ADMIN_API_VERSION, SHOPIFY_ADMIN_API_VERSION);
});
test('fixed Admin TLS capability talks only to the named store and refreshes its offline token once', async () => {
  assert.throws(() =>
    createOwnerHttps({
      profileName: PRODUCTION.name,
      shop: 'https://evil.example',
      deadline: 300000,
      now: () => 0,
      functionQuery: 'query Fixed { shop { id } }',
      request: () => {
        throw new Error('no request');
      },
    }),
  );
  for (const status of [200, 401]) {
    const requests: { endpoint: string; options: RequestOptions; body: string }[] = [],
      query = 'query SyntheticOriginalFunctionDocument { shop { id } }';
    const provider = createOwnerHttps({
      profileName: PRODUCTION.name,
      shop: 'synthetic-second-store.myshopify.com',
      deadline: 300000,
      now: () => 0,
      functionQuery: query,
      request(endpoint, options, callback) {
        const request = new SyntheticOwnerRequest();
        request.destroy = () => {};
        request.end = (bytes) => {
          requests.push({ endpoint, options, body: bytes.toString() });
          queueMicrotask(() => {
            const response = new SyntheticOwnerResponse();
            response.statusCode = status;
            response.headers = { 'content-type': 'application/json' };
            response.complete = true;
            response.destroy = () => {};
            callback(response);
            response.emit('data', Buffer.from(JSON.stringify(status === 200 ? { access_token: 'T' } : { error: 'x' })));
            response.emit('end');
          });
        };
        return request;
      },
    });
    const body = new URLSearchParams({
      client_id: 'C',
      client_secret: 'SYNTHETIC_PRIVATE_CLIENT_SECRET',
      grant_type: 'refresh_token',
      refresh_token: 'R',
    }).toString();
    // Another store's endpoint and any other grant are refused before a request.
    await assert.rejects(
      provider.refreshFetch('https://insignia-rewrite-dev.myshopify.com/admin/oauth/access_token', {
        method: 'POST',
        body,
      }),
    );
    const response = await provider.refreshFetch(
      'https://synthetic-second-store.myshopify.com/admin/oauth/access_token',
      {
        method: 'POST',
        body,
      },
    );
    // The status reaches the shared refresh parser, which owns its classification.
    assert.equal(response.status, status);
    assert.equal(response.headers.get('content-type'), 'application/json');
    // One refresh per collection; a second is refused without a request.
    await assert.rejects(
      provider.refreshFetch('https://synthetic-second-store.myshopify.com/admin/oauth/access_token', {
        method: 'POST',
        body,
      }),
    );
    await assert.rejects(
      provider.functions('SYNTHETIC_OWNER_TOKEN', {
        operation: 'function_ownership',
        query: 'mutation Foreign { shop { id } }',
        variables: {},
      }),
    );
    assert.equal(requests.length, 1);
    assert.equal(
      required(requests[0]).endpoint,
      'https://synthetic-second-store.myshopify.com/admin/oauth/access_token',
    );
    assert.equal(required(requests[0]).body, body);
    assert.equal(required(requests[0]).options.rejectUnauthorized, true);
    assert.equal(required(requests[0]).options.minVersion, 'TLSv1.2');
  }
  const foreignGrant = createOwnerHttps({
    profileName: PRODUCTION.name,
    shop: 'synthetic-second-store.myshopify.com',
    deadline: 300000,
    now: () => 0,
    functionQuery: 'query Fixed { shop { id } }',
    request: () => {
      throw new Error('no request');
    },
  });
  await assert.rejects(
    foreignGrant.refreshFetch('https://synthetic-second-store.myshopify.com/admin/oauth/access_token', {
      method: 'POST',
      body: new URLSearchParams({ client_id: 'C', client_secret: 'S', grant_type: 'client_credentials' }).toString(),
    }),
  );
  assert.ok(INSTALLATION_BOUNDARY.includes('currentAppInstallation { id app { id apiKey } accessScopes { handle } }'));
});

test('installation boundary accepts the original optional GraphQL envelope metadata but never error-bearing data', async () => {
  let envelope: Record<string, unknown> = {
    data: {
      shop: { id: 'gid://shopify/Shop/123', myshopifyDomain: 'insignia-rewrite-dev.myshopify.com' },
      currentAppInstallation: {
        id: 'gid://shopify/AppInstallation/321',
        app: { id: 'gid://shopify/App/429028933633', apiKey: PRODUCTION.app.appClientId },
        accessScopes: [{ handle: 'read_products' }],
      },
    },
    extensions: { cost: { actualQueryCost: 1 } },
    errors: [],
  };
  const provider = createOwnerHttps({
    profileName: PRODUCTION.name,
    shop: 'insignia-rewrite-dev.myshopify.com',
    deadline: 300000,
    now: () => 0,
    functionQuery: 'query Synthetic {}',
    request(_endpoint, _options, callback) {
      const request = new SyntheticOwnerRequest();
      request.destroy = () => {};
      request.end = () =>
        queueMicrotask(() => {
          const response = new SyntheticOwnerResponse();
          response.statusCode = 200;
          response.headers = { 'content-type': 'application/json' };
          response.complete = true;
          response.destroy = () => {};
          callback(response);
          response.emit('data', Buffer.from(JSON.stringify(envelope)));
          response.emit('end');
        });
      return request;
    },
  });
  const result = await provider.readInstallation('SYNTHETIC_TOKEN');
  assert.equal(result.installationId, 'gid://shopify/AppInstallation/321');
  assert.ok(!JSON.stringify(result).includes('actualQueryCost'));
  envelope = { ...envelope, errors: [{ message: 'SYNTHETIC_PRIVATE_ERROR' }] };
  await assert.rejects(provider.readInstallation('SYNTHETIC_TOKEN'));
  envelope = { ...envelope, errors: [], unexpected: true };
  await assert.rejects(provider.readInstallation('SYNTHETIC_TOKEN'));
});

test('private owner packet accepts only qualified runtime loopback or fixed container transport without duplicate fields', () => {
  const packet = {
    databaseUrl: 'postgresql://insignia_runtime:SYNTHETIC_PASSWORD@127.0.0.1:55484/synthetic_rewrite?sslmode=disable',
    clientSecret: 'SYNTHETIC_PRIVATE_SECRET',
    appendPassword: 'b'.repeat(64),
    credentialKeyId: 'synthetic-key',
    credentialKeyBase64: Buffer.alloc(32, 7).toString('base64'),
    recordId: '11111111-1111-4111-8111-111111111111',
  };
  assert.deepEqual(nativeEntry.parseOwnerPrivatePacket(JSON.stringify(packet)), packet);
  // The offline-token wrapping key must be one canonical 32-byte key with a plain id.
  for (const key of [
    { credentialKeyBase64: Buffer.alloc(31, 7).toString('base64') },
    { credentialKeyBase64: `${Buffer.alloc(32, 7).toString('base64').slice(0, -2)}B=` },
    { credentialKeyId: '../key' },
    { credentialKeyId: undefined },
  ])
    assert.throws(() => nativeEntry.parseOwnerPrivatePacket(JSON.stringify({ ...packet, ...key })));
  const containerUrl =
    'postgresql://insignia_runtime:SYNTHETIC_PASSWORD@insignia-rewrite-m5-019-database:5432/insignia_rewrite?sslmode=disable';
  const renamedUrl = containerUrl.replace('/insignia_rewrite?', '/insignia?');
  for (const databaseUrl of [containerUrl, renamedUrl]) {
    assert.equal(
      nativeEntry.parseOwnerPrivatePacket(JSON.stringify({ ...packet, databaseUrl })).databaseUrl,
      databaseUrl,
    );
  }
  for (const databaseUrl of [
    containerUrl.replace(':5432/', ':5433/'),
    containerUrl.replace('/insignia_rewrite?', '/other?'),
    renamedUrl.replace('insignia_runtime', 'insignia'),
    packet.databaseUrl.replace('127.0.0.1', '0.0.0.0'),
    packet.databaseUrl.replace('insignia_runtime', 'insignia_release_append'),
    packet.databaseUrl.replace('?sslmode=disable', ''),
    `${packet.databaseUrl}&sslmode=disable`,
    packet.databaseUrl.replace('disable', 'require'),
    `${packet.databaseUrl}&options=-c%20role%3Dpostgres`,
  ]) {
    assert.throws(() => nativeEntry.parseOwnerPrivatePacket(JSON.stringify({ ...packet, databaseUrl })));
  }
  assert.throws(() =>
    nativeEntry.parseOwnerPrivatePacket(JSON.stringify(packet).replace('{', '{"clientSecret":"DUPLICATE",')),
  );
  assert.throws(() => nativeEntry.parseOwnerPrivatePacket(JSON.stringify({ ...packet, clientSecret: undefined })));
  assert.equal(
    nativeEntry.ownerPhaseForRecord(packet.recordId),
    '/var/lib/insignia/verifier/m5-trusted-release-collector-native-run-20261011-11111111-1111-4111-8111-111111111111',
  );
  for (const recordId of [
    '../escape',
    '11111111-1111-4111-8111-111111111111/escape',
    '11111111-1111-4111-8111-11111111111A',
    '00000000-0000-0000-0000-000000000000',
  ]) {
    assert.throws(() => nativeEntry.parseOwnerPrivatePacket(JSON.stringify({ ...packet, recordId })));
    assert.throws(() => nativeEntry.ownerPhaseForRecord(recordId));
  }
});

test('a refused verification request reports its stage and a secret-free reason code', async () => {
  const { createReleaseVerificationServer, releaseVerificationRejectionReason } = await import('./server.mts');
  const binding = {
    shopId: 'synthetic-tenant',
    installationGeneration: '1',
    appClientId: PRODUCTION.app.appClientId,
    authorizationGeneration: '22222222-2222-4222-8222-222222222222',
    authorizationEpoch: 0,
    externalInstallationId: 'gid://shopify/AppInstallation/321',
  };
  const request = {
    requestId: '11111111-1111-4111-8111-111111111111',
    binding,
    expectedActiveAppVersionRef: PRODUCTION.activeVersionRef,
    deadlineMs: Date.now() + 60_000,
  };
  const rejections: unknown[] = [];
  const failures = [
    new assert.AssertionError({ message: 'fixed_runtime_required' }),
    Object.assign(new Error('password authentication failed: SYNTHETIC_SECRET postgres://u:SYNTHETIC_SECRET@h/db'), {
      code: '28P01',
    }),
    new Error('SYNTHETIC_SECRET'),
    new Error('synthetic_secret_value'),
    Object.assign(new Error('x'), { name: 'Synthetic Secret!', code: 'postgres://SYNTHETIC_SECRET' }),
  ];
  const server = createReleaseVerificationServer({
    profileName: PRODUCTION.name,
    readBinding: async () => binding,
    records: { read: async () => null },
    collect: async () => {
      throw required(failures.shift());
    },
    onRejected: (rejection) => rejections.push(rejection),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert(address && typeof address !== 'string');
    for (const body of [request, request, request, request, request, { ...request, token: 'SYNTHETIC_SECRET' }]) {
      const response: Response = await fetch(`http://127.0.0.1:${address.port}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 503);
      assert.equal(object(await response.json()).state, 'UNCERTAIN');
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.deepEqual(rejections, [
    { stage: 'collection', reason: 'fixed_runtime_required' },
    { stage: 'collection', reason: 'Error:28P01' },
    { stage: 'collection', reason: 'Error' },
    { stage: 'collection', reason: 'Error' },
    { stage: 'collection', reason: 'Error' },
    { stage: 'admission', reason: 'AssertionError:ERR_ASSERTION' },
  ]);
  assert.ok(!/synthetic|secret|postgres/i.test(JSON.stringify(rejections)));
  assert.equal(releaseVerificationRejectionReason('fixed_runtime_required'), 'non_error_thrown');
});

test('private verification receiver independently fences generation and admits only closed metadata', async () => {
  const { createReleaseVerificationServer } = await import('./server.mts');
  const binding = {
    shopId: 'synthetic-tenant',
    installationGeneration: '1',
    appClientId: PRODUCTION.app.appClientId,
    authorizationGeneration: '22222222-2222-4222-8222-222222222222',
    authorizationEpoch: 0,
    externalInstallationId: 'gid://shopify/AppInstallation/321',
  };
  let calls = 0;
  const request = {
    requestId: '11111111-1111-4111-8111-111111111111',
    binding,
    expectedActiveAppVersionRef: PRODUCTION.activeVersionRef,
    deadlineMs: Date.now() + 60_000,
  };
  const server = createReleaseVerificationServer({
    profileName: PRODUCTION.name,
    readBinding: async () => binding,
    records: { read: async () => null },
    collect: async (input) => {
      calls++;
      return {
        classification: 'TRUSTED_RELEASE_COLLECT_APPEND_ACK',
        appendAttempted: true,
        appendAcknowledged: true,
        ambiguousWrite: false,
        retryAuthorized: false,
        recordId: input.requestId,
      };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const [value, status] of [
      [{ ...request, binding: { ...binding, authorizationEpoch: 1 } }, 503],
      [{ ...request, token: 'SYNTHETIC_FORBIDDEN' }, 503],
      [request, 200],
    ] as const) {
      const address = server.address();
      assert(address && typeof address !== 'string');
      const response = await fetch(`http://127.0.0.1:${address.port}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
      });
      assert.equal(response.status, status);
      const reply = await response.json();
      assert.equal(object(reply).state, status === 200 ? 'COMPLETE' : 'UNCERTAIN');
    }
    assert.equal(calls, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('receiver reuses a stored record only while it stays fresh for the refresh lead (#345)', async () => {
  const { createReleaseVerificationServer } = await import('./server.mts');
  const { RELEASE_REFRESH_LEAD_MS } = await import('../../apps/web/src/server/admin/release-verification.ts');
  const binding = {
    shopId: 'synthetic-tenant',
    installationGeneration: '1',
    appClientId: PRODUCTION.app.appClientId,
    authorizationGeneration: '22222222-2222-4222-8222-222222222222',
    authorizationEpoch: 0,
    externalInstallationId: 'gid://shopify/AppInstallation/321',
  };
  const now = Date.parse('2026-11-12T02:00:00.000Z');
  // The stored-record port answers by its own freshness rule at the instant it is asked about:
  // here a record valid until `storedUntil`.
  let storedUntil = 0,
    collections = 0;
  const asked: { now: number; ref: string; scope: unknown }[] = [];
  const server = createReleaseVerificationServer({
    profileName: PRODUCTION.name,
    now: () => now,
    readBinding: async () => binding,
    records: {
      read: async (request) => {
        asked.push({ now: +request.now, ref: request.expectedActiveAppVersionRef, scope: request.scope });
        return +request.now < storedUntil
          ? ({ record: { recordId: '33333333-3333-4333-8333-333333333333' } } as never)
          : null;
      },
    },
    collect: async (input) => {
      collections++;
      return {
        classification: 'TRUSTED_RELEASE_COLLECT_APPEND_ACK',
        appendAttempted: true,
        appendAcknowledged: true,
        ambiguousWrite: false,
        retryAuthorized: false,
        recordId: input.requestId,
      };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const verify = async () => {
    const address = server.address();
    assert(address && typeof address !== 'string');
    const response = await fetch(`http://127.0.0.1:${address.port}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: '11111111-1111-4111-8111-111111111111',
        binding,
        expectedActiveAppVersionRef: PRODUCTION.activeVersionRef,
        deadlineMs: now + 60_000,
      }),
    });
    assert.equal(response.status, 200);
    return object(await response.json());
  };
  try {
    // A record that lapses within the lead is what a refresh ahead of expiry asks about: collect.
    storedUntil = now + RELEASE_REFRESH_LEAD_MS - 1;
    assert.equal((await verify()).recordId, '11111111-1111-4111-8111-111111111111');
    assert.equal(collections, 1);
    // A sibling's just-collected record still answers an on-demand request without collecting again.
    storedUntil = now + 20_000;
    assert.equal((await verify()).recordId, '33333333-3333-4333-8333-333333333333');
    assert.equal(collections, 1);
    // Asked about this binding's record for the reviewed release, `RELEASE_REFRESH_LEAD_MS` ahead.
    assert.deepEqual(asked[0], {
      now: now + RELEASE_REFRESH_LEAD_MS,
      ref: PRODUCTION.activeVersionRef,
      scope: binding,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('collector transport awaits preparation beyond observation TTL within the authenticated deadline', async (t) => {
  const { createReleaseVerificationClient } = await import('../../apps/web/src/server/admin/release-verification.ts');
  const { createReleaseVerificationServer } = await import('./server.mts');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'm5-verification-wait-'));
  const socket = join(directory, 'collector.sock');
  const binding = {
    shopId: 'synthetic-tenant',
    installationGeneration: '1',
    appClientId: PRODUCTION.app.appClientId,
    authorizationGeneration: '22222222-2222-4222-8222-222222222222',
    authorizationEpoch: 0,
    externalInstallationId: 'gid://shopify/AppInstallation/321',
  };
  let started: () => void = () => {
    throw new Error('Admission uninitialized');
  };
  let finish: () => void = () => {
    throw new Error('Preparation uninitialized');
  };
  const admitted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const preparation = new Promise<void>((resolve) => {
    finish = resolve;
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-10-12T12:00:00Z') });
  const server = createReleaseVerificationServer({
    profileName: PRODUCTION.name,
    readBinding: async () => binding,
    records: { read: async () => null },
    async collect(input) {
      started();
      await preparation;
      return {
        classification: 'TRUSTED_RELEASE_COLLECT_APPEND_ACK',
        appendAttempted: true,
        appendAcknowledged: true,
        ambiguousWrite: false,
        retryAuthorized: false,
        recordId: input.requestId,
      };
    },
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  try {
    const result = createReleaseVerificationClient(socket, PRODUCTION.activeVersionRef).collect({
      requestId: '11111111-1111-4111-8111-111111111111',
      binding,
      expectedActiveAppVersionRef: PRODUCTION.activeVersionRef,
      deadlineMs: Date.now() + 90_000,
    });
    const settled = result.then(
      (value) => value,
      () => ({ state: 'TRANSPORT_FAILED' }),
    );
    await admitted;
    t.mock.timers.tick(31_000); // Fresh provider observations are collected after preparation, not restamped.
    finish();
    assert.equal((await settled).state, 'COMPLETE');
  } finally {
    t.mock.timers.reset();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('the token validity window never exceeds what the credential store accepts', () => {
  const now = 1_000_000;
  // A buyer request may carry a deadline up to 300 s away (deploy O regression: 309 s was refused).
  assert.equal(nativeEntry.credentialWindowMs(now + 300_000, now), 300_000);
  assert.equal(nativeEntry.credentialWindowMs(now + 299_000, now), 300_000);
  assert.equal(nativeEntry.credentialWindowMs(now + 100_000, now), 110_000);
  assert.equal(nativeEntry.credentialWindowMs(now + 1_000, now), 30_000);
});
