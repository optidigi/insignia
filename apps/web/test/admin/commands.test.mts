import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AdminOnlineIdentityError,
  CatalogReadError,
  createCatalogTransport,
  PublicationAdminError,
} from '@insignia/shopify';
import { AdminAuthenticationBusyError } from '../../src/server/admin/auth.ts';
import { handleAdminRequest } from '../../src/server/admin/http.ts';
import { adminRouteOf, requestCorrelationId } from '../../src/server/admin/request-context.ts';
import { ConfigProductNotFoundError } from '../../src/server/merchant-config.ts';
import { SelectedEditPermissionError, SelectedSetupAuthorityError } from '../../src/server/selected-product.ts';
import { adminServices } from './support/fixtures.mts';

const productId = 'gid://shopify/Product/10485042479387';
const identity = {
  shop: 'alpha.myshopify.com',
  shopId: 'gid://shopify/Shop/1',
  tenantShopId: 'tenant-1',
  installationGeneration: '1',
  installationId: 'installation-1',
  staffId: 'staff-1',
  sessionId: 'session-1',
  expiresAtMs: Date.now() + 60_000,
  canRead: true,
  canEdit: true,
};
const origin = 'https://app.example.test';
function deps(overrides: Parameters<typeof adminServices>[0] = {}) {
  const calls: unknown[][] = [];
  return {
    calls,
    services: adminServices({
      appOrigin: origin,
      authenticate: async () => identity,
      catalog: {
        list: async () => ({ products: [], nextCursor: null }),
        get: async (_actor, id) =>
          id === productId ? { id, title: 'Synthetic shirt', status: 'ACTIVE', imageUrl: null, variants: [] } : null,
      },
      configs: {
        read: async (_actor, id, product) => {
          const found = await product;
          if (product && (!found || found.id !== id)) throw new ConfigProductNotFoundError();
          return {
            product: found ?? {
              id: productId,
              title: 'Synthetic shirt',
              status: 'ACTIVE',
              imageUrl: null,
              variants: [],
            },
            config: null,
          };
        },
        create: async (actor, id, key) => {
          calls.push(['create', actor.shopId, id, key]);
          return { kind: 'created', configId: 'config-1' };
        },
        save: async (actor, id, input) => {
          calls.push(['save', actor.shopId, id, input]);
          return { kind: 'saved', draftVersion: '2' };
        },
        publish: async (actor, id, input) => {
          calls.push(['publish', actor.shopId, id, input]);
          return { kind: 'accepted', state: 'REMOTE_PENDING' };
        },
      },
      ...overrides,
    }),
  };
}
function request(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`${origin}${path}`, {
    method,
    headers: {
      Authorization: 'Bearer synthetic',
      ...(body ? { Origin: origin, 'Content-Type': 'application/json', 'Idempotency-Key': 'command-123' } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

test('read requires current verified staff and exact shop, even on deep links', async () => {
  const h = deps();
  const missing = await handleAdminRequest(
    request('/api/admin/products', 'GET', undefined, { Authorization: '' }),
    h.services,
    { kind: 'list' },
  );
  assert.equal(missing.status, 401);
  const cross = await handleAdminRequest(request('/api/admin/products?shop=beta.myshopify.com'), h.services, {
    kind: 'list',
  });
  assert.equal(cross.status, 403);
  const ok = await handleAdminRequest(request('/api/admin/products/10485042479387/config'), h.services, {
    kind: 'config',
    productId,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'private, no-store');
});

test('editor GET refreshes a Shopify-rejected online grant once for the same staff session', async (t) => {
  for (const scenario of [
    { name: 'recovers', first: 401, second: 200, status: 200, attempts: 2 },
    { name: 'does not loop', first: 401, second: 401, status: 503, attempts: 2 },
    { name: 'rejects a changed installation', first: 401, second: 200, generation: '2', status: 403, attempts: 1 },
    { name: 'rejects a changed session', first: 401, second: 200, session: 'different', status: 403, attempts: 1 },
    { name: 'refreshes an expired session', first: 401, second: 200, expired: true, status: 401, attempts: 1 },
    { name: 'honors a revoked read grant', first: 401, second: 200, canRead: false, status: 403, attempts: 1 },
    { name: 'keeps permanent provider denials', first: 403, second: 200, status: 503, attempts: 1 },
  ])
    await t.test(scenario.name, async () => {
      const recoveries: boolean[] = [];
      const providerCalls: string[] = [];
      const replacement = {
        ...identity,
        installationGeneration: scenario.generation ?? identity.installationGeneration,
        sessionId: scenario.session ?? identity.sessionId,
        canRead: scenario.canRead ?? identity.canRead,
      };
      const h = deps({
        authenticate: async (_request, options) => {
          recoveries.push(options?.recoverFrom === identity);
          return options?.recoverFrom ? (scenario.expired ? null : replacement) : identity;
        },
      });
      const view = await h.services.configs.read(identity, productId);
      h.services.catalog.get = async (actor) => {
        const token = actor === replacement ? 'replacement' : 'original';
        const transport = createCatalogTransport({
          shop: actor.shop,
          accessToken: token,
          fetchImpl: async (_url, init) => {
            providerCalls.push(new Headers(init?.headers).get('X-Shopify-Access-Token') ?? '');
            const status = token === 'original' ? scenario.first : scenario.second;
            return new Response(JSON.stringify({ data: {} }), { status });
          },
        });
        await transport.read('detail', { id: productId });
        return view.product;
      };
      const response = await handleAdminRequest(request('/api/admin/products/10485042479387/config'), h.services, {
        kind: 'config',
        productId,
      });
      assert.equal(response.status, scenario.status);
      assert.deepEqual(recoveries, scenario.first === 401 ? [false, true] : [false]);
      assert.deepEqual(providerCalls, scenario.attempts === 2 ? ['original', 'replacement'] : ['original']);
      if (scenario.status === 200) assert.deepEqual(await response.json(), view);
    });
});

test('a Shopify-rejected online grant during publish does not replay the command', async () => {
  let attempts = 0;
  const refreshes: boolean[] = [];
  const h = deps({
    authenticate: async (_request, options) => {
      refreshes.push(options?.fresh === true);
      return identity;
    },
    configs: {
      publish: async () => {
        attempts++;
        throw new CatalogReadError('http_error', 'Catalog read failed', 401);
      },
    },
  });
  const response = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'POST', {
      action: 'publish',
      configId: 'config-1',
      draftVersion: '1',
    }),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(response.status, 503);
  assert.equal(attempts, 1);
  assert.deepEqual(refreshes, [false, true]);
});

test('a publish that needs a right this staff member lacks is a 403 with a code, not a failure of ours', async () => {
  const failures: unknown[] = [];
  const refusal = {
    kind: 'invalid',
    code: 'STORE_SETUP_PERMISSION_REQUIRED',
    noEffect: true,
    message: 'The store owner can publish this product.',
  } as const;
  const h = deps({
    configs: { publish: async () => refusal },
    recordAdminFailure: (failure) => void failures.push(failure),
  });
  const response = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'POST', {
      action: 'publish',
      configId: 'config-1',
      draftVersion: '1',
    }),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), refusal);
  assert.deepEqual(failures, []);
});

test('the publish review asks when this product can be published, without a product read or command', async () => {
  for (const [until, answer] of [
    ['2026-12-13T17:14:27.000Z', { storePreparingUntil: '2026-12-13T17:14:27.000Z' }],
    [null, {}],
  ] as const) {
    const asked: string[] = [];
    const h = deps({
      configs: {
        preparingUntil: async (_actor: unknown, id: string) => {
          asked.push(id);
          return until;
        },
      },
    });
    const response = await handleAdminRequest(
      request('/api/admin/products/10485042479387/config', 'POST', { action: 'prepare' }),
      h.services,
      { kind: 'config', productId },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), answer);
    assert.deepEqual(asked, [productId]);
    assert.deepEqual(h.calls, []);
  }
});

test('only an account without product rights gets the code for it; another 403 stays without', async () => {
  const read = async (actor: object, path: string) => {
    const h = deps({ authenticate: async () => ({ ...identity, ...actor }) });
    const response = await handleAdminRequest(request(path), h.services, { kind: 'list' });
    assert.equal(response.status, 403);
    return response.json();
  };
  assert.deepEqual(await read({ canRead: false, canEdit: false }, '/api/admin/products'), {
    error: 'Read permission required',
    code: 'READ_PERMISSION_REQUIRED',
  });
  assert.deepEqual(await read({}, '/api/admin/products?shop=other.myshopify.com'), { error: 'Shop mismatch' });
});

test('the product list tells whether this person may change products', async () => {
  for (const canEdit of [true, false]) {
    const h = deps({ authenticate: async () => ({ ...identity, canEdit }) });
    const response = await handleAdminRequest(request('/api/admin/products'), h.services, { kind: 'list' });
    assert.equal((await response.json()).canEdit, canEdit);
  }
});

test('mutation refuses cross-origin and staff denial before invoking command', async () => {
  const h = deps({ authenticate: async () => ({ ...identity, canEdit: false }) });
  const body = { draftVersion: '1', draft: { version: 'm5-merchant-draft-v1' } };
  const denied = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'POST', body),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: 'Edit permission required', code: 'EDIT_PERMISSION_REQUIRED' });
  const foreign = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'POST', body, { Origin: 'https://evil.example' }),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(foreign.status, 403);
  assert.equal('code' in (await foreign.json()), false);
  assert.deepEqual(h.calls, []);
});

test('#713: a publish whose fresh session lost edit permission names it, before the command', async () => {
  let published = 0;
  const h = deps({
    authenticate: async (_request, options) => (options?.fresh ? { ...identity, canEdit: false } : identity),
    configs: {
      publish: async () => {
        published++;
        throw new Error('unreachable');
      },
    },
  });
  const response = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'POST', {
      action: 'publish',
      configId: 'config-1',
      draftVersion: '1',
    }),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'Edit permission required', code: 'EDIT_PERMISSION_REQUIRED' });
  assert.equal(published, 0);
});

test('#713: a command refused in its transaction names lost edit permission, not a changed setup authority', async () => {
  for (const [error, body] of [
    [
      new SelectedEditPermissionError('Current edit permission required'),
      { error: 'Current setup authority required', code: 'EDIT_PERMISSION_REQUIRED' },
    ],
    [
      new SelectedSetupAuthorityError('Selected setup authority changed'),
      { error: 'Current setup authority required' },
    ],
  ] as const) {
    const h = deps({
      configs: {
        save: async () => {
          throw error;
        },
      },
    });
    const response = await handleAdminRequest(
      request('/api/admin/products/10485042479387/config', 'PUT', {
        action: 'save',
        configId: 'config-1',
        draftVersion: '1',
        draft: { version: 'm5-merchant-draft-v1' },
      }),
      h.services,
      { kind: 'config', productId },
    );
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), body);
  }
});

test('save carries exact product, draft version and idempotency to durable command', async () => {
  const h = deps();
  const draft = { version: 'm5-merchant-draft-v1', mode: 'optional' };
  const response = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'PUT', {
      action: 'save',
      configId: 'config-1',
      draftVersion: '1',
      draft,
    }),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(h.calls, [
    [
      'save',
      identity.shopId,
      productId,
      { configId: 'config-1', draftVersion: '1', draft, idempotencyKey: 'command-123' },
    ],
  ]);
});

test('stale draft save is a conflict, never a success response', async () => {
  const h = deps({
    configs: {
      save: async () => ({ kind: 'conflict', message: 'Draft version changed' }),
    },
  });
  const response = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'PUT', {
      action: 'save',
      configId: 'config-1',
      draftVersion: '1',
      draft: { version: 'm5-merchant-draft-v1' },
    }),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(response.status, 409);
});

test('publish returns activation-pending truthfully and requires current edit grant', async () => {
  const h = deps();
  const response = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'POST', {
      action: 'publish',
      configId: 'config-1',
      draftVersion: '2',
    }),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(response.status, 202);
  assert.equal((await response.json()).state, 'REMOTE_PENDING');
});

test('a product missing from the verified shop cannot be changed', async () => {
  const h = deps({ catalog: { list: async () => ({ products: [], nextCursor: null }), get: async () => null } });
  const response = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'POST', { action: 'create' }),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(response.status, 404);
  assert.deepEqual(h.calls, []);
});

test('reading a product the verified shop does not have is a not-found answer, not a service failure', async () => {
  const recorded: unknown[] = [];
  const h = deps({
    recordAdminFailure: (failure) => recorded.push(failure),
    catalog: { list: async () => ({ products: [], nextCursor: null }), get: async () => null },
  });
  const response = await handleAdminRequest(request('/api/admin/products/10485042479387/config'), h.services, {
    kind: 'config',
    productId,
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'Product not found' });
  assert.deepEqual(recorded, []);
});

test('expired identity and shop supplied in command body cannot create a config', async () => {
  const expired = deps({ authenticate: async () => ({ ...identity, expiresAtMs: Date.now() - 1 }) });
  const denied = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'POST', { action: 'create' }),
    expired.services,
    { kind: 'config', productId },
  );
  assert.equal(denied.status, 401);
  const h = deps();
  const replay = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'POST', { action: 'create', shopId: 'gid://shopify/Shop/2' }),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(replay.status, 422);
  assert.deepEqual(h.calls, []);
});

test('unwired admin backend serves no private catalog data', async () => {
  const response = await handleAdminRequest(request('/api/admin/products'), undefined, { kind: 'list' });
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /Synthetic shirt|gid:\/\/shopify\/Product/);
});

test('unknown durable command failures remain unavailable without leaking details', async () => {
  const h = deps({
    configs: {
      save: async () => {
        throw new Error('synthetic internal diagnostic');
      },
    },
  });
  const response = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'PUT', {
      action: 'save',
      configId: 'config-1',
      draftVersion: '1',
      draft: { version: 'm5-merchant-draft-v1' },
    }),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'Admin service unavailable' });
});

test('an unexpected admin failure is recorded by safe fields only and keeps the same 503', async () => {
  const recorded: unknown[] = [];
  const secret = 'password=SECRET-9f2c for alpha.myshopify.com gid://shopify/Product/10485042479387';
  const h = deps({
    recordAdminFailure: (failure) => recorded.push(failure),
    configs: {
      read: async () => {
        throw Object.assign(new RangeError(secret), { code: 'ERR_INJECTED_FAILURE' });
      },
    },
  });
  const response = await handleAdminRequest(request('/api/admin/products/10485042479387/config'), h.services, {
    kind: 'config',
    productId,
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'Admin service unavailable' });
  assert.equal(recorded.length, 1);
  const failure = recorded[0] as Record<string, unknown>;
  assert.deepEqual(Object.keys(failure).sort(), [
    'adminRoute',
    'correlationId',
    'errorClass',
    'errorCode',
    'errorFunction',
    'errorSite',
    'httpMethod',
  ]);
  assert.match(String(failure.correlationId), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(failure.adminRoute, 'product-config');
  assert.equal(failure.httpMethod, 'GET');
  assert.equal(failure.errorClass, 'RangeError');
  assert.equal(failure.errorCode, 'ERR_INJECTED_FAILURE');
  assert.match(String(failure.errorSite), /^apps\/web\/test\/admin\/commands\.test\.mts:[1-9][0-9]*$/);
  assert.doesNotMatch(JSON.stringify(recorded), /SECRET|myshopify|gid:|10485042479387|synthetic/i);

  const command = deps({
    recordAdminFailure: (failure) => recorded.push(failure),
    configs: {
      publish: async () => {
        throw new Error(secret);
      },
    },
  });
  const failed = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'POST', {
      action: 'publish',
      configId: 'config-1',
      draftVersion: '1',
    }),
    command.services,
    { kind: 'config', productId },
  );
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: 'Admin service unavailable' });
  assert.deepEqual(
    { ...(recorded[1] as object), errorSite: undefined, errorFunction: undefined, correlationId: undefined },
    {
      adminRoute: 'product-config-command',
      httpMethod: 'POST',
      errorClass: 'Error',
      errorSite: undefined,
      errorFunction: undefined,
      correlationId: undefined,
    },
  );

  const throwing = deps({
    recordAdminFailure: () => {
      throw new Error('recorder down');
    },
    configs: {
      read: async () => {
        throw new Error(secret);
      },
    },
  });
  const still = await handleAdminRequest(request('/api/admin/products/10485042479387/config'), throwing.services, {
    kind: 'config',
    productId,
  });
  assert.equal(still.status, 503);
  assert.deepEqual(await still.json(), { error: 'Admin service unavailable' });
});

test('a busy read is recorded at warn as a handled 409, not as an unexpected failure', async () => {
  const recorded: unknown[] = [];
  const h = deps({
    recordAdminFailure: (failure) => recorded.push(failure),
    configs: {
      read: async () => {
        throw Object.assign(new Error('Shopify throttled'), { transient: true });
      },
    },
  });
  const busy = await handleAdminRequest(request('/api/admin/products/10485042479387/config'), h.services, {
    kind: 'config',
    productId,
  });
  assert.equal(busy.status, 409);
  assert.equal(recorded.length, 1);
  assert.equal((recorded[0] as { httpStatus?: number }).httpStatus, 409);
});

test('an admin failure names its provider answer, internal tenant and the correlation id of its authentication', async () => {
  const recorded: Record<string, unknown>[] = [];
  const correlations: string[] = [];
  const tenantShopId = '0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f';
  const h = deps({
    recordAdminFailure: (failure) => recorded.push(failure as Record<string, unknown>),
    authenticate: async (incoming) => {
      correlations.push(requestCorrelationId(incoming));
      return { ...identity, tenantShopId };
    },
    catalog: {
      list: async () => {
        throw new CatalogReadError('http_error', 'Catalog read failed', 403);
      },
      get: async () => null,
    },
  });
  const failing = request('/api/admin/products');
  const response = await handleAdminRequest(failing, h.services, { kind: 'list' });
  assert.equal(response.status, 503);
  assert.equal(recorded.length, 1);
  assert.deepEqual(
    { ...recorded[0], errorSite: undefined, errorFunction: undefined },
    {
      adminRoute: 'catalog',
      httpMethod: 'GET',
      errorClass: 'CatalogReadError',
      errorSite: undefined,
      errorFunction: undefined,
      providerCode: 'HTTP_403',
      errorKind: 'http_error',
      correlationId: correlations[0],
      shopId: tenantShopId,
    },
  );
  await handleAdminRequest(request('/api/admin/products'), h.services, { kind: 'list' });
  assert.notEqual(recorded[1]?.correlationId, recorded[0]?.correlationId);
  assert.equal(recorded[1]?.correlationId, correlations[1]);
});

test('an authentication outage is recorded under its route; an expired session is not', async () => {
  const recorded: Record<string, unknown>[] = [];
  const outage = deps({
    recordAdminFailure: (failure) => recorded.push(failure as Record<string, unknown>),
    authenticate: async () => {
      throw new Error('Authentication unavailable');
    },
  });
  const response = await handleAdminRequest(request('/api/admin/billing'), outage.services, { kind: 'billing' });
  assert.equal(response.status, 503);
  assert.deepEqual(
    recorded.map(({ adminRoute, errorClass }) => ({ adminRoute, errorClass })),
    [{ adminRoute: 'billing', errorClass: 'Error' }],
  );
  const expired = deps({
    recordAdminFailure: (failure) => recorded.push(failure as Record<string, unknown>),
    authenticate: async () => {
      throw new AdminOnlineIdentityError('ONLINE_EXCHANGE_REFRESH_REQUIRED');
    },
  });
  assert.equal(
    (await handleAdminRequest(request('/api/admin/products'), expired.services, { kind: 'list' })).status,
    401,
  );
  assert.equal(recorded.length, 1);
});

test('refresh-required online exchange is 401 with Shopify fresh-ID-token retry signal', async () => {
  const h = deps({
    authenticate: async () => {
      throw new AdminOnlineIdentityError('ONLINE_EXCHANGE_REFRESH_REQUIRED');
    },
  });
  const response = await handleAdminRequest(
    new Request(`${origin}/api/admin/products`, {
      headers: { Authorization: 'Bearer synthetic' },
    }),
    h.services,
    { kind: 'list' },
  );
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('X-Shopify-Retry-Invalid-Session-Request'), '1');
  assert.deepEqual(await response.json(), { error: 'Authentication required' });
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
});

test('generic exchange/provider/database failures do not gain the fresh-token retry response', async () => {
  for (const error of [
    new AdminOnlineIdentityError('ONLINE_EXCHANGE_FAILED'),
    new AdminOnlineIdentityError('ONLINE_GRANT_MISMATCH'),
    new AdminOnlineIdentityError('INSTALLATION_PROVIDER_READ_FAILED'),
    new Error('Identity refresh required'),
    new Error('synthetic-private-database-error'),
  ]) {
    const h = deps({
      authenticate: async () => {
        throw error;
      },
    });
    const response = await handleAdminRequest(
      new Request(`${origin}/api/admin/products`, {
        headers: { Authorization: 'Bearer synthetic' },
      }),
      h.services,
      { kind: 'list' },
    );
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('X-Shopify-Retry-Invalid-Session-Request'), null);
    assert.deepEqual(await response.json(), { error: 'Authentication unavailable' });
  }
});

test('product configuration filtering reaches the full catalog query boundary and validates cursor/limit input', async () => {
  let input: unknown;
  const h = deps({
    catalog: {
      list: async (_actor, query) => {
        input = query;
        return { products: [], nextCursor: null };
      },
    },
  });
  assert.equal(
    (
      await handleAdminRequest(request('/api/admin/products?q=shirt&configuration=published&limit=10'), h.services, {
        kind: 'list',
      })
    ).status,
    200,
  );
  assert.deepEqual(input, { query: 'shirt', cursor: null, limit: 10, configuration: 'published' });
  for (const query of [
    'configuration=garbage',
    'configuration=not_configured',
    'configuration=configured&cursor=other',
    'limit=100',
    'limit=0',
    'cursor=' + 'a'.repeat(513),
  ])
    assert.equal(
      (await handleAdminRequest(request(`/api/admin/products?${query}`), h.services, { kind: 'list' })).status,
      422,
    );
});

test('authentication lines name the admin route template of their request, never its path or query', () => {
  const routeOf = (path: string, method = 'GET') => adminRouteOf(new Request(`${origin}${path}`, { method }));
  assert.equal(routeOf('/api/admin/products?shop=alpha.myshopify.com&q=secret'), 'catalog');
  assert.equal(routeOf('/api/admin/products/10485042479387/config'), 'product-config');
  assert.equal(routeOf('/api/admin/products/10485042479387/config', 'POST'), 'product-config-command');
  assert.equal(routeOf('/api/admin/products/10485042479387/media/upload_x'), 'merchant-media');
  assert.equal(routeOf('/api/admin/preferences'), 'preferences');
  assert.equal(routeOf('/api/admin/billing'), 'billing');
  assert.equal(routeOf('/api/admin/methods/abc'), 'method');
  assert.equal(routeOf('/api/purchases/v1/abc/artwork/def/preview'), 'purchases');
  assert.equal(routeOf('/api/admin/purchases/abc/artwork-link', 'POST'), 'artwork-link');
  assert.equal(routeOf('/admin/products'), undefined);
  const first = request('/api/admin/products');
  assert.equal(requestCorrelationId(first), requestCorrelationId(first));
  assert.notEqual(requestCorrelationId(first), requestCorrelationId(request('/api/admin/products')));
  assert.deepEqual(Object.keys(first), []);
});

test('B4: a config command whose product pre-check Shopify rejects recovers the read once and runs the command once', async () => {
  const recoveries: boolean[] = [];
  let checks = 0;
  const h = deps({
    authenticate: async (_request, options) => {
      recoveries.push(options?.recoverFrom === identity);
      return identity;
    },
  });
  const get = h.services.catalog.get;
  h.services.catalog.get = async (actor, id) => {
    if (++checks === 1) throw new CatalogReadError('http_error', 'Catalog read failed', 401);
    return get(actor, id);
  };
  const response = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'POST', { action: 'create' }),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(response.status, 201);
  assert.equal(checks, 2);
  assert.deepEqual(recoveries, [false, true]);
  assert.equal(h.calls.filter(([kind]) => kind === 'create').length, 1);
});

test('B4: readiness whose online grant Shopify rejects recovers the read once for the same staff session', async () => {
  const recoveries: boolean[] = [];
  let reads = 0;
  const h = deps({
    authenticate: async (_request, options) => {
      recoveries.push(options?.recoverFrom === identity);
      return identity;
    },
    inspectReadiness: async () => {
      if (++reads === 1) throw new PublicationAdminError('unauthorized');
      return { version: 'm5-admin-technical-readiness-v1' } as never;
    },
  });
  const response = await handleAdminRequest(request('/api/admin/readiness'), h.services, { kind: 'readiness' });
  assert.equal(response.status, 200);
  assert.equal(reads, 2);
  assert.deepEqual(recoveries, [false, true]);
});

function lightCatalog(product: { id: string; isGiftCard?: true } | null, currency = 'EUR') {
  const reads: string[] = [];
  return {
    reads,
    catalog: {
      list: async () => ({ products: [], nextCursor: null }),
      get: async () => {
        reads.push('get');
        return assert.fail('save and create make no full product read');
      },
      identity: async (_actor: unknown, id: string) => {
        reads.push(`identity:${id}`);
        return { product, shopCurrency: currency };
      },
    },
  };
}
const saveBody = {
  action: 'save',
  configId: 'config-1',
  draftVersion: '1',
  draft: { version: 'm5-merchant-draft-v1' },
};

test('#713: save and create make one light identity read and hand it to the command', async () => {
  for (const [method, body, kind] of [
    ['PUT', saveBody, 'save'],
    ['POST', { action: 'create' }, 'create'],
  ] as const) {
    const light = lightCatalog({ id: productId });
    const sources: unknown[] = [];
    const h = deps({
      catalog: light.catalog,
      configs: {
        save: async (_actor, _id, _input, source) => {
          sources.push(source);
          return { kind: 'saved', draftVersion: '2' };
        },
        create: async (_actor, _id, _key, _authority, source) => {
          sources.push(source);
          return { kind: 'created', configId: 'config-1' };
        },
      },
    });
    const response = await handleAdminRequest(
      request('/api/admin/products/10485042479387/config', method, body),
      h.services,
      { kind: 'config', productId },
    );
    assert.equal(response.status, kind === 'save' ? 200 : 201, kind);
    assert.deepEqual(light.reads, [`identity:${productId}`], kind);
    assert.deepEqual(sources, [{ product: { id: productId }, shopCurrency: 'EUR' }], kind);
  }
});

test('a gift card is refused at create and save, before the command, but its setup can be removed', async () => {
  const h = deps({
    catalog: lightCatalog({ id: productId, isGiftCard: true }).catalog,
    configs: { remove: async () => 'removed' as const },
  });
  const send = (method: string, body: object) =>
    handleAdminRequest(request('/api/admin/products/10485042479387/config', method, body), h.services, {
      kind: 'config',
      productId,
    });
  for (const [method, body] of [
    ['PUT', saveBody],
    ['POST', { action: 'create' }],
  ] as const) {
    const response = await send(method, body);
    assert.equal(response.status, 422);
    assert.equal((await response.json()).code, 'GIFT_CARD_UNSUPPORTED');
  }
  assert.equal((await send('POST', { action: 'remove', draftVersion: '2' })).status, 200);
});

test('removing a setup is its own command: only for staff who may edit, and never while customization is live', async () => {
  const removed: unknown[] = [];
  let answer: 'removed' | 'live' | 'changed' = 'removed';
  const light = lightCatalog({ id: productId });
  const h = deps({
    catalog: light.catalog,
    configs: {
      remove: async (_actor, id, input, source) => {
        removed.push({ id, version: input.draftVersion, source });
        return answer;
      },
    },
  });
  const send = (body: Record<string, unknown> = { action: 'remove', draftVersion: '2' }) =>
    handleAdminRequest(request('/api/admin/products/10485042479387/config', 'POST', body), h.services, {
      kind: 'config',
      productId,
    });
  const done = await send();
  assert.deepEqual([done.status, await done.json()], [200, { removed: true }]);
  assert.deepEqual(light.reads, [`identity:${productId}`]);
  assert.deepEqual(removed, [
    { id: productId, version: '2', source: { product: { id: productId }, shopCurrency: 'EUR' } },
  ]);
  answer = 'live';
  const live = await send();
  assert.deepEqual([live.status, (await live.json()).code], [409, undefined]);
  answer = 'changed';
  const changed = await send();
  assert.deepEqual([changed.status, (await changed.json()).code], [409, 'SETUP_CHANGED']);
  for (const body of [
    { action: 'remove' },
    { action: 'remove', draftVersion: 2 },
    { action: 'remove', draftVersion: '2', configId: 'config-1' },
  ])
    await send(body).catch(() => null);
  assert.equal(removed.length, 3, 'the draft version is required and nothing else is accepted');
});

test('#713: create answers with the id alone unless the request opts in to the draft and version', async () => {
  const full = {
    kind: 'created' as const,
    configId: 'config-1',
    draftVersion: '1',
    installationGeneration: '1',
    draft: { version: 'm5-merchant-draft-v1' },
  };
  const h = deps({ configs: { create: async () => full } });
  const send = async (headers: Record<string, string>) => {
    const response = await handleAdminRequest(
      request('/api/admin/products/10485042479387/config', 'POST', { action: 'create' }, headers),
      h.services,
      { kind: 'config', productId },
    );
    assert.equal(response.status, 201);
    return response.json();
  };
  // A tab loaded before the opt-in parses the answer strictly.
  for (const headers of [{}, { 'X-Insignia-Create-Result': 'other' }] as Record<string, string>[])
    assert.deepEqual(await send(headers), { kind: 'created', configId: 'config-1' });
  assert.deepEqual(await send({ 'X-Insignia-Create-Result': 'version' }), full);
});

function viewSave(options: { read?: () => Promise<unknown>; save?: () => Promise<unknown> } = {}) {
  const events: string[] = [];
  const view = {
    product: { id: productId, title: 'Synthetic shirt', status: 'ACTIVE', imageUrl: null, variants: [] },
    config: { configId: 'config-1', draftVersion: '2' },
  };
  const h = deps({
    catalog: {
      list: async () => ({ products: [], nextCursor: null }),
      identity: async () => ({ product: { id: productId }, shopCurrency: 'EUR' }),
      get: async (_actor, id) => {
        events.push('product-read');
        return { id, title: 'Synthetic shirt', status: 'ACTIVE', imageUrl: null, variants: [] };
      },
    },
    configs: {
      save: async () => {
        events.push('save');
        return ((await options.save?.()) ?? { kind: 'saved', draftVersion: '2' }) as never;
      },
      read: async (_actor, _id, product) => {
        await product;
        events.push('view-read');
        return ((await options.read?.()) ?? view) as never;
      },
    },
  });
  const send = (headers: Record<string, string> = {}) =>
    handleAdminRequest(request('/api/admin/products/10485042479387/config', 'PUT', saveBody, headers), h.services, {
      kind: 'config',
      productId,
    });
  return { events, view, send, h };
}

test('#656: a save that opts in answers with the view read after it commits; without the header, as before', async () => {
  const opted = viewSave();
  const response = await opted.send({ 'X-Insignia-Save-Result': 'view' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { kind: 'saved', draftVersion: '2', view: opted.view });
  assert.equal(opted.events.at(-1), 'view-read', 'the view is read after the save committed');
  assert.ok(opted.events.indexOf('save') < opted.events.indexOf('view-read'));
  for (const headers of [{}, { 'X-Insignia-Save-Result': 'other' }] as Record<string, string>[]) {
    const plain = viewSave();
    const answer = await plain.send(headers);
    assert.deepEqual(await answer.json(), { kind: 'saved', draftVersion: '2' });
    assert.deepEqual(plain.events, ['save']);
  }
});

test('#656: a saved view that cannot be read leaves the committed save answered with its version alone', async () => {
  for (const read of [
    async () => {
      throw new Error('Shopify unavailable');
    },
    async () => ({ product: { id: 'gid://shopify/Product/999' }, config: null }),
  ]) {
    const failing = viewSave({ read });
    const response = await failing.send({ 'X-Insignia-Save-Result': 'view' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { kind: 'saved', draftVersion: '2' });
  }
});

test('#656: a save that does not commit answers as before, with no view', async () => {
  const conflict = viewSave({ save: async () => ({ kind: 'conflict', message: 'Draft changed' }) });
  const response = await conflict.send({ 'X-Insignia-Save-Result': 'view' });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { kind: 'conflict', message: 'Draft changed' });
  assert.equal(conflict.events.includes('view-read'), false);
});

test('#713: a missing product, or one Shopify answers for another product, is 404 before any save or create', async () => {
  for (const answered of [null, { id: 'gid://shopify/Product/999' }])
    for (const [method, body] of [
      ['PUT', saveBody],
      ['POST', { action: 'create' }],
    ] as const) {
      const light = lightCatalog(answered);
      const h = deps({ catalog: light.catalog });
      const response = await handleAdminRequest(
        request('/api/admin/products/10485042479387/config', method, body),
        h.services,
        { kind: 'config', productId },
      );
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: 'Product not found' });
      assert.deepEqual(light.reads, [`identity:${productId}`]);
      assert.deepEqual(h.calls, []);
    }
});

test("#713: another shop's actor never reaches the identity read or the command", async () => {
  const light = lightCatalog({ id: productId });
  const h = deps({ catalog: light.catalog });
  const response = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config?shop=beta.myshopify.com', 'PUT', saveBody),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(response.status, 403);
  assert.deepEqual(light.reads, []);
  assert.deepEqual(h.calls, []);
});

test('#713: a revoked grant repeats only the identity read, once, then saves once', async () => {
  const recoveries: boolean[] = [];
  let reads = 0;
  const sources: unknown[] = [];
  const h = deps({
    authenticate: async (_request, options) => {
      recoveries.push(options?.recoverFrom === identity);
      return identity;
    },
    configs: {
      save: async (_actor, _id, _input, source) => {
        sources.push(source);
        return { kind: 'saved', draftVersion: '2' };
      },
    },
  });
  h.services.catalog.identity = async (_actor, id) => {
    if (++reads === 1) throw new CatalogReadError('http_error', 'Catalog read failed', 401);
    return { product: { id }, shopCurrency: 'USD' };
  };
  const response = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'PUT', saveBody),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(response.status, 200);
  assert.equal(reads, 2);
  assert.deepEqual(recoveries, [false, true]);
  assert.deepEqual(sources, [{ product: { id: productId }, shopCurrency: 'USD' }]);
});

test('#713: publish keeps the full product read at the route', async () => {
  const reads: string[] = [];
  const h = deps();
  const get = h.services.catalog.get;
  h.services.catalog.get = async (actor, id) => {
    reads.push('get');
    return get(actor, id);
  };
  h.services.catalog.identity = async () => assert.fail('publish makes no light identity read');
  const response = await handleAdminRequest(
    request('/api/admin/products/10485042479387/config', 'POST', {
      action: 'publish',
      configId: 'config-1',
      draftVersion: '2',
    }),
    h.services,
    { kind: 'config', productId },
  );
  assert.equal(response.status, 202);
  assert.deepEqual(reads, ['get']);
});

test('#713: the editor GET hands its one product read, still in flight, to the view', { timeout: 5000 }, async () => {
  let gets = 0;
  const handed: unknown[] = [];
  let answer: (() => void) | undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const product = { id: productId, title: 'Synthetic shirt', status: 'ACTIVE' as const, imageUrl: null, variants: [] };
  const h = deps({
    catalog: {
      list: async () => ({ products: [], nextCursor: null }),
      get: async () => {
        gets++;
        await answered;
        return product;
      },
    },
    configs: {
      read: async (_actor, _id, read) => {
        assert.ok(read instanceof Promise);
        answer?.();
        handed.push(await read);
        return { product, config: null };
      },
    },
  });
  const response = await handleAdminRequest(request('/api/admin/products/10485042479387/config'), h.services, {
    kind: 'config',
    productId,
  });
  assert.equal(response.status, 200);
  assert.equal(gets, 1);
  assert.deepEqual(handed, [product]);
});

test('#713: a product another shop answers for is 404 from the in-flight read too', async () => {
  const h = deps({
    catalog: {
      list: async () => ({ products: [], nextCursor: null }),
      get: async () => ({
        id: 'gid://shopify/Product/999',
        title: 'Other',
        status: 'ACTIVE',
        imageUrl: null,
        variants: [],
      }),
    },
  });
  const response = await handleAdminRequest(request('/api/admin/products/10485042479387/config'), h.services, {
    kind: 'config',
    productId,
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'Product not found' });
});

test('#713: one timing line per save, create and read, by stage and outcome only; other commands log none', async () => {
  const lines: import('@insignia/observability').ConfigTimingDiagnostic[] = [];
  const h = deps({ recordConfigTiming: (line) => lines.push(line) });
  const correlated: string[] = [];
  for (const [method, body, status] of [
    ['PUT', saveBody, 200],
    ['POST', { action: 'create' }, 201],
    ['GET', undefined, 200],
    ['POST', { action: 'publish', configId: 'config-1', draftVersion: '2' }, 202],
  ] as const) {
    const sent = request('/api/admin/products/10485042479387/config', method, body);
    correlated.push(requestCorrelationId(sent));
    const response = await handleAdminRequest(sent, h.services, { kind: 'config', productId });
    assert.equal(response.status, status);
  }
  assert.deepEqual(
    lines.map((line) => [line.operation, line.outcome, line.correlationId, line.spans.map((span) => span.stage)]),
    [
      ['save', 'success', correlated[0], ['authentication', 'product-read']],
      ['create', 'success', correlated[1], ['authentication', 'product-read']],
      ['read', 'success', correlated[2], ['authentication', 'product-read']],
    ],
  );
  for (const line of lines) {
    assert.ok(Number.isInteger(line.totalMs));
    assert.doesNotMatch(JSON.stringify(line), /alpha|Synthetic|config-1|command-123|Product\/|staff/);
  }
  const missing = deps({
    recordConfigTiming: (line) => lines.push(line),
    catalog: { list: async () => ({ products: [], nextCursor: null }), get: async () => null },
  });
  lines.length = 0;
  await handleAdminRequest(request('/api/admin/products/10485042479387/config', 'PUT', saveBody), missing.services, {
    kind: 'config',
    productId,
  });
  assert.deepEqual(
    lines.map((line) => [line.operation, line.outcome]),
    [['save', 'not_found']],
  );
});

test('BUSY promises that nothing happened: only authentication answers it for a write, never the command', async () => {
  const command = { configId: 'config-1', draftVersion: '1' };
  const throttled = Object.assign(new Error('Shopify throttled'), { transient: true });
  const refuse = async () => {
    throw throttled;
  };
  for (const [method, body] of [
    ['POST', { action: 'create' }],
    ['PUT', { action: 'save', ...command, draft: {} }],
    ['POST', { action: 'publish', ...command }],
    ['POST', { action: 'take-off', ...command }],
  ] as const) {
    const send = async (services: ReturnType<typeof deps>['services']) => {
      const response = await handleAdminRequest(
        request('/api/admin/products/10485042479387/config', method, body),
        services,
        { kind: 'config', productId },
      );
      return [response.status, (await response.json()).code];
    };
    const unauthenticated = deps({
      authenticate: async () => {
        throw new AdminAuthenticationBusyError();
      },
    });
    assert.deepEqual(await send(unauthenticated.services), [409, 'BUSY'], body.action);
    assert.deepEqual(unauthenticated.calls, []);
    if (body.action === 'publish' || body.action === 'take-off') {
      let checks = 0;
      const unconfirmed = deps({
        authenticate: async () => {
          if (++checks > 1) throw new AdminAuthenticationBusyError();
          return identity;
        },
      });
      assert.deepEqual(await send(unconfirmed.services), [409, 'BUSY'], body.action);
      assert.equal(checks, 2);
      assert.deepEqual(unconfirmed.calls, []);
    }
    const started = deps({ configs: { create: refuse, save: refuse, publish: refuse } });
    assert.deepEqual(await send(started.services), [503, undefined], body.action);
  }
});
