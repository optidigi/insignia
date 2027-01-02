import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GeometryV1 } from '@insignia/visualizer/geometry';
import { createArtworkUpload } from '../../web/src/islands/artwork-upload.ts';
import { createBuyerApi, readBuyerConfig } from '../src/buyer.ts';
import { fetchBuyerConfig } from '../src/buyer-request.ts';
import type { CartMutationIntent } from '../src/cart.ts';
import { shirtConfig } from './buyer-configs.mts';
import { jsonRecord, record, requestUrl, required } from './support.mts';

const configContext = { proxyBase: '/apps/insignia', productId: '111' };
const planRefusal = { code: 'ENTITLEMENT_DENIED', details: { reason: 'NOT_IN_PLAN' } };

for (const status of [200, 403]) {
  test(`a finished ${status} configuration read is usable after the fetch signal expires`, async () => {
    const transportDeadline = new AbortController();
    const reply = await fetchBuyerConfig(configContext, transportDeadline.signal, async (_url, init) => {
      const body = new TextEncoder().encode(JSON.stringify(status === 200 ? shirtConfig : planRefusal));
      return new Response(
        new ReadableStream(
          {
            start(stream) {
              init?.signal?.addEventListener('abort', () => stream.error(init.signal?.reason), { once: true });
            },
            pull(stream) {
              stream.enqueue(body);
              stream.close();
            },
          },
          { highWaterMark: 0 },
        ),
        { status, headers: { 'Retry-After': '9' } },
      );
    });
    transportDeadline.abort(new DOMException('Fetch deadline elapsed', 'TimeoutError'));
    const config = readBuyerConfig(configContext, reply);
    if (status === 200) assert.equal((await config).productId, '111');
    else
      await assert.rejects(config, { status: 403, code: 'ENTITLEMENT_DENIED', reason: 'NOT_IN_PLAN', retryAfter: 9 });
  });
}

test('a configuration body captured ahead of the Designer still has the response size limit', async () => {
  const reply = await fetchBuyerConfig(configContext, undefined, async () =>
    Response.json({ ...shirtConfig, padding: 'x'.repeat(1_048_576) }),
  );
  await assert.rejects(readBuyerConfig(configContext, reply), { message: 'Response too large' });
});

test('a Shopify company price lookup cannot refuse customization on plan grounds', async () => {
  const api = createBuyerApi({
    ...configContext,
    companyLocationId: '77',
    fetchImpl: async (url) =>
      requestUrl(url) === '/products/shirt.js'
        ? Response.json(planRefusal, { status: 403 })
        : Response.json({ ...shirtConfig, handle: 'shirt' }),
  });
  await assert.rejects(api.config(), (error: unknown) => {
    assert(error instanceof Error);
    assert.deepEqual({ ...error }, { status: 403, code: undefined, retryAfter: 0 });
    return true;
  });
});

function tabStorage(values: Map<string, string>) {
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}
const SESSION_KEY = 'insignia-buyer-session:/apps/insignia';

test('verified-cart notification dispatches before returning without delaying navigation for its acknowledgement', async () => {
  let finish!: (value: Response) => void;
  let sent: RequestInit | undefined;
  const api = createBuyerApi({
    proxyBase: '/apps/insignia',
    productId: '12',
    fetchImpl: async (input, init) => {
      if (requestUrl(input).includes('/sessions?'))
        return Response.json({
          capability: 'abc.def',
          sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        });
      sent = init;
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    },
  });
  await api.confirmCartApplication('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', { fingerprint: 'a'.repeat(64), vector: [] });
  assert(sent, 'notification fetch must already be dispatched before native navigation');
  assert.equal(sent.keepalive, true);
  assert.equal(sent.credentials, 'same-origin');
  assert.equal(jsonRecord(String(sent.body)).capability, 'abc.def');
  finish(Response.json({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'APPLIED' }));
});

test('large cart notifications retain normal awaited delivery instead of exceeding keepalive quota', async () => {
  let finish!: (value: Response) => void;
  let dispatched!: () => void;
  const sending = new Promise<void>((resolve) => {
    dispatched = resolve;
  });
  let sent: RequestInit | undefined;
  let returned = false;
  const api = createBuyerApi({
    proxyBase: '/apps/insignia',
    productId: '12',
    fetchImpl: async (input, init) => {
      if (requestUrl(input).includes('/sessions?'))
        return Response.json({
          capability: 'abc.def',
          sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        });
      sent = init;
      dispatched();
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    },
  });
  const confirmation = api
    .confirmCartApplication('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
      fingerprint: 'a'.repeat(64),
      vector: [],
      padding: 'x'.repeat(50 * 1024),
    })
    .then(() => {
      returned = true;
    });
  await sending;
  assert.equal(returned, false);
  assert.notEqual(sent?.keepalive, true);
  finish(Response.json({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'APPLIED' }));
  await confirmation;
});
test('buyer and artwork API use one private capability and locale proxy prefix', async () => {
  const calls: [string, RequestInit][] = [];
  const api = createBuyerApi({
    proxyBase: '/fr/apps/custom',
    productId: '12',
    fetchImpl: async (input, init = {}) => {
      const url = requestUrl(input);
      calls.push([url, init]);
      return Response.json(
        requestUrl(input).includes('/sessions')
          ? {
              capability: 'abc.def',
              sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              expiresAt: new Date(Date.now() + 60000).toISOString(),
            }
          : { groups: [], items: [], renewable: false },
      );
    },
  });
  await api.private('cart-state', { groups: [] });
  await api.artwork('/api/artwork/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/status');
  assert.equal(calls.filter(([url]) => url.includes('sessions')).length, 1);
  assert.equal(required(calls[1])[0], '/fr/apps/custom/v1/cart-state');
  assert.equal(required(calls[2])[0], '/fr/apps/custom/guest/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/status');
  for (const [, init] of calls.slice(1)) {
    assert.equal(jsonRecord(String(init.body)).capability, 'abc.def');
    assert.equal(init.credentials, 'same-origin');
  }
});

test('a guest artwork error keeps its code without marking the product as excluded from the plan', async () => {
  const api = createBuyerApi({
    ...configContext,
    fetchImpl: async (url) =>
      requestUrl(url).includes('/v1/sessions')
        ? Response.json({
            capability: 'abc.def',
            sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          })
        : Response.json(planRefusal, { status: 403 }),
  });
  await assert.rejects(api.artwork('/api/artwork'), (error: unknown) => {
    assert(error instanceof Error);
    assert.deepEqual({ ...error }, { status: 403, code: 'ENTITLEMENT_DENIED', retryAfter: 0 });
    return true;
  });
});

test('the guest artwork API refuses the original download before sending any request', async () => {
  let requests = 0;
  const api = createBuyerApi({
    proxyBase: '/apps/insignia',
    productId: '12',
    fetchImpl: async () => {
      requests++;
      return Response.json({});
    },
  });
  await assert.rejects(api.artwork('/api/artwork/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/download'), {
    message: 'Invalid artwork action',
  });
  assert.equal(requests, 0);
});

test('a guest upload saves one App Proxy request with a usable status preview and can fall back on the same asset', async () => {
  const assetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const expiresAt = '2099-01-08T00:00:00Z';
  const preview = {
    url: 'https://private.example/raster.png',
    width: 20,
    height: 10,
    expiresAt: '2099-01-01T00:05:00Z',
  };
  for (const [inline, usesInline] of [
    [preview, true],
    [undefined, false],
    [{ ...preview, expiresAt: '2000-01-01T00:00:00Z' }, false],
    [{ ...preview, url: 'http://private.example/raster.png' }, false],
  ] as const) {
    const calls: string[] = [];
    let polls = 0;
    const fetchImpl: typeof fetch = async (target, init) => {
      const { pathname, search } = new URL(requestUrl(target), 'https://shop.example');
      const route = pathname.replace('/fr/apps/custom/', '');
      calls.push(route + search);
      if (route === 'v1/sessions') return Response.json({ capability: 'abc.def', sessionId: assetId, expiresAt });
      if (route === '/quarantine') {
        assert.equal(init?.method, 'PUT');
        return new Response(null, { status: 200 });
      }
      assert.equal(init?.cache, 'no-store');
      assert.equal(jsonRecord(String(init?.body)).capability, 'abc.def');
      if (route === 'guest')
        return Response.json({
          assetId,
          expiresAt,
          upload: { url: 'https://private.example/quarantine', headers: {} },
        });
      if (route.endsWith('/complete')) return Response.json({ state: 'QUEUED' });
      if (route.endsWith('/status'))
        return Response.json({ state: ++polls === 1 ? 'INSPECTING' : 'USABLE', expiresAt, preview: inline });
      if (route.endsWith('/preview')) return Response.json(preview);
      throw new Error('Unexpected artwork route');
    };
    const api = createBuyerApi({ proxyBase: '/fr/apps/custom', productId: '12', fetchImpl });
    const flow = createArtworkUpload({
      api: api.artwork,
      put: async (url, { headers, body }) => (await fetchImpl(url, { method: 'PUT', headers, body })).status,
      includeStatusPreview: true,
      pause: async () => {},
    });
    const result = await flow.upload(new File(['data'], 'logo.png', { type: 'image/png' }), () => {});
    assert.equal(result.assetId, assetId);
    assert.equal(result.url, preview.url);
    assert.equal(result.aspectRatio, 2);
    assert.deepEqual(calls, [
      'v1/sessions?productId=12',
      'guest',
      '/quarantine',
      `guest/${assetId}/complete`,
      `guest/${assetId}/status?includePreview=1`,
      `guest/${assetId}/status?includePreview=1`,
      ...(usesInline ? [] : [`guest/${assetId}/preview`]),
    ]);
  }
});

test('private session survives another instance without persisting design or URLs', async () => {
  const values = new Map<string, string>();
  const storage = tabStorage(values);
  let sessions = 0;
  const fetchImpl: typeof fetch = async (input) =>
    Response.json(
      requestUrl(input).includes('/sessions')
        ? {
            capability: `cap${++sessions}.def`,
            sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          }
        : { groups: [], items: [], renewable: false },
    );
  await createBuyerApi({ proxyBase: '/apps/insignia', productId: '12', fetchImpl, storage }).private('cart-state', {});
  await createBuyerApi({ proxyBase: '/en/apps/insignia', productId: '13', fetchImpl, storage }).private(
    'cart-state',
    {},
  );
  assert.equal(sessions, 1);
  assert.deepEqual(Object.keys(jsonRecord(required([...values.values()][0]))).sort(), [
    'capability',
    'expiresAt',
    'sessionId',
  ]);
});
test('a tab whose unused session expired server-side mints one replacement and retries', async () => {
  const values = new Map<string, string>();
  const storage = tabStorage(values);
  values.set(
    'insignia-buyer-session:/apps/insignia',
    JSON.stringify({
      capability: 'stale.def',
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    }),
  );
  let sessions = 0;
  const used: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    if (requestUrl(input).includes('/sessions'))
      return Response.json({
        capability: `fresh${++sessions}.def`,
        sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        expiresAt: new Date(Date.now() + 604800000).toISOString(),
      });
    const capability = String(jsonRecord(String(init?.body)).capability);
    used.push(capability);
    return capability === 'stale.def'
      ? Response.json({ code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 })
      : Response.json({ groups: [], items: [], renewable: false });
  };
  const api = createBuyerApi({ proxyBase: '/apps/insignia', productId: '12', fetchImpl, storage });
  await api.private('cart-state', {});
  await api.private('cart-state', {});
  assert.equal(sessions, 1);
  assert.deepEqual(used, ['stale.def', 'fresh1.def', 'fresh1.def']);
  assert.equal(jsonRecord(required(values.get('insignia-buyer-session:/apps/insignia'))).capability, 'fresh1.def');
});

test('a replacement session that is also rejected surfaces the error without looping', async () => {
  let sessions = 0;
  let privateCalls = 0;
  const fetchImpl: typeof fetch = async (input) => {
    if (requestUrl(input).includes('/sessions'))
      return Response.json({
        capability: `cap${++sessions}.def`,
        sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      });
    privateCalls++;
    return Response.json({ code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 });
  };
  const api = createBuyerApi({ proxyBase: '/apps/insignia', productId: '12', fetchImpl });
  await assert.rejects(api.private('cart-state', {}), { status: 401 });
  assert.equal(sessions, 2);
  assert.equal(privateCalls, 2);
});

test('simultaneous product controls share one owner session before any private request', async () => {
  const values = new Map<string, string>();
  const storage = tabStorage(values);
  let sessions = 0;
  const caps: unknown[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = requestUrl(input);
    if (url.includes('/sessions')) {
      sessions++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return Response.json({
        capability: `cap${sessions}.def`,
        sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      });
    }
    caps.push(jsonRecord(String(init.body)).capability);
    return Response.json({ groups: [], items: [], renewable: false });
  };
  await Promise.all(
    [12, 13].map((id) =>
      createBuyerApi({ proxyBase: '/apps/insignia', productId: String(id), fetchImpl, storage }).private(
        'cart-state',
        {},
      ),
    ),
  );
  assert.equal(sessions, 1);
  assert.deepEqual(caps, ['cap1.def', 'cap1.def']);
});
test('tabs opening together create one shared session, and every tab follows the stored one (#340)', async () => {
  const values = new Map<string, string>();
  let sessions = 0;
  const used: unknown[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    if (requestUrl(input).includes('/sessions')) {
      const n = ++sessions;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return Response.json({
        capability: `cap${n}.def`,
        sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      });
    }
    used.push(jsonRecord(String(init.body)).capability);
    return Response.json({ groups: [], items: [], renewable: false });
  };
  const [first, second] = [tabStorage(values), tabStorage(values)].map((storage) =>
    createBuyerApi({ proxyBase: '/apps/insignia', productId: '12', fetchImpl, storage }),
  );
  await Promise.all([first, second].map((api) => required(api).private('cart-state', {})));
  assert.equal(sessions, 1);
  assert.deepEqual(used, ['cap1.def', 'cap1.def']);
  values.set(
    SESSION_KEY,
    JSON.stringify({ capability: 'other.def', sessionId: 's', expiresAt: new Date(Date.now() + 60000).toISOString() }),
  );
  await required(first).private('cart-state', {});
  assert.equal(used.at(-1), 'other.def');
});
test('an expired or malformed stored session is removed and replaced', async () => {
  for (const stored of [
    JSON.stringify({ capability: 'old.def', sessionId: 's', expiresAt: new Date(Date.now() - 1).toISOString() }),
    '{not json',
  ]) {
    const values = new Map([[SESSION_KEY, stored]]);
    const used: unknown[] = [];
    const api = createBuyerApi({
      proxyBase: '/apps/insignia',
      productId: '12',
      storage: tabStorage(values),
      fetchImpl: async (input, init = {}) => {
        if (requestUrl(input).includes('/sessions'))
          return Response.json({
            capability: 'new.def',
            sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          });
        used.push(jsonRecord(String(init.body)).capability);
        return Response.json({ groups: [], items: [], renewable: false });
      },
    });
    await api.private('cart-state', {});
    assert.deepEqual(used, ['new.def']);
    assert.equal(jsonRecord(required(values.get(SESSION_KEY))).capability, 'new.def');
  }
});
test('an exhausted session quota keeps its reason on the port error; other 429s carry none (#371)', async () => {
  for (const [body, reason] of [
    [{ code: 'RATE_LIMITED', details: { reason: 'SESSION_QUOTA' } }, 'SESSION_QUOTA'],
    [{ code: 'RATE_LIMITED' }, undefined],
    [{ code: 'BUSY', details: { reason: 'SESSION_QUOTA' } }, undefined],
  ] as const) {
    const api = createBuyerApi({
      proxyBase: '/apps/insignia',
      productId: '12',
      fetchImpl: async (input) =>
        requestUrl(input).includes('/sessions')
          ? Response.json({
              capability: 'abc.def',
              sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              expiresAt: new Date(Date.now() + 60000).toISOString(),
            })
          : Response.json({ ...body, message: 'Limit', requestId: 'r' }, { status: 429 }),
    });
    const error = record(await api.private('quote-proposals', {}).catch((error: unknown) => error));
    assert.equal(error.code, body.code);
    assert.equal(error.reason, reason, JSON.stringify(body));
  }
});
test('advisory cart fingerprints are bounded hashes, and a running cart change is known in every locale', async () => {
  const { advisoryFingerprint, cartJournal } = await import('../src/buyer.ts');
  assert.equal(await advisoryFingerprint('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const values = new Map<string, string>();
  const storage: Pick<Storage, 'getItem' | 'setItem'> = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  // The flag that Shopify versions 47 and 55 also read, as they leave it during a write.
  values.set('insignia-cart-unresolved-v2', '1');
  const digest = 'a'.repeat(64);
  const intent: CartMutationIntent = {
    version: 2,
    phase: 'pending',
    before: digest,
    goal: digest,
    quote: digest,
    abandoned: [{ set: digest, at: 1 }],
  };
  cartJournal(storage, '/nl/').writeIntent(intent);
  assert.deepEqual(cartJournal(storage, '/en/').readIntent(), intent);
  assert.equal(values.get('insignia-cart-unresolved-v2'), '0', 'it can’t block a page of an earlier version later on');
});
test('browser rejects malformed successful responses and validates geometry before state', async () => {
  const api = createBuyerApi({
    proxyBase: '/apps/insignia',
    productId: '1',
    fetchImpl: async () =>
      Response.json({
        version: 'm7-config-v1',
        productId: '1',
        revisionId: 'r',
        contentHash: 'a'.repeat(64),
        methods: [],
        placements: [],
        steps: [],
        options: [],
        variants: [],
        geometry: { version: 'wrong' },
        imageUrls: {},
        ready: true,
      }),
  });
  await assert.rejects(api.config());
  const malformed = createBuyerApi({
    proxyBase: '/apps/insignia',
    productId: '1',
    fetchImpl: async () => Response.json({ ready: true }),
  });
  await assert.rejects(malformed.config(), /Customization response unavailable/);
});
test('a company sees the garment prices of its own Shopify session, or is refused', async () => {
  const requests: string[] = [];
  const read = async (variant: object, { currency = 'EUR', handle = 'shirt' as string | null, status = 200 } = {}) => {
    const config = await createBuyerApi({
      proxyBase: '/nl/apps/insignia',
      productId: '111',
      country: 'NL',
      companyLocationId: '77',
      fetchImpl: async (url) => {
        requests.push(String(url));
        return Response.json(
          String(url).includes('/products/')
            ? { title: 'Shirt', variants: [{ id: 101, title: 'S', ...variant }] }
            : {
                ...shirtConfig,
                shopCurrency: currency,
                ...(handle && { handle }),
              },
          { status: String(url).includes('/products/') ? status : 200 },
        );
      },
    }).config();
    return config.variants[0]?.baseUnitMinor;
  };
  const rule = { min: 1, max: null, increment: 1 };
  assert.equal(await read({ price: 54000, quantity_rule: rule, quantity_price_breaks: [] }), '54000');
  assert.deepEqual(requests, [
    '/nl/apps/insignia/v1/config?productId=111&country=NL&company=1',
    '/nl/products/shirt.js',
  ]);
  assert.equal(await read({ price: 150000 }, { currency: 'JPY' }), '1500');
  assert.equal(await read({ price: 150 }, { currency: 'KWD' }), '1500');
  for (const refused of [
    { price: 54000, quantity_rule: { ...rule, min: 5 } },
    { price: 54000, quantity_rule: { ...rule, max: 10 } },
    { price: 54000, quantity_rule: { ...rule, increment: 5 } },
    { price: 54000, quantity_price_breaks: [{ minimum_quantity: 10, price: 50000 }] },
    { price: 54000, id: 102 },
  ])
    await assert.rejects(read(refused), { code: 'COMPANY_BUYER' });
  await assert.rejects(read({}, { status: 404 }), { code: 'COMPANY_BUYER' });
  await assert.rejects(read({}, { status: 503 }), { status: 503 });
  await assert.rejects(read({ price: 54000 }, { handle: null }), { code: 'COMPANY_BUYER' });
});
test('the storefront reads a product with a photo and a position for each of 250 variants', async () => {
  const variants = Array.from({ length: 250 }, (_, index) => String(1001 + index));
  const geometry = structuredClone(shirtConfig.geometry) as GeometryV1;
  const view = required(geometry.views[0]);
  const [placement] = view.placements;
  view.variantImages = variants.map((variantId) => ({ variantId, image: required(view.image) }));
  required(placement).variantOverrides = variants.map((variantId) => ({ variantId, rect: required(placement).rect }));
  const config = await createBuyerApi({
    proxyBase: '/apps/insignia',
    productId: '111',
    fetchImpl: async () => Response.json({ ...shirtConfig, geometry }),
  }).config();
  assert.equal((config.geometry as GeometryV1).views[0]?.variantImages.length, 250);
});
test('numeric buyer variants select existing GID-specific preview images and geometry overrides', async () => {
  const { normalizeBuyerGeometry } = await import('../src/buyer.ts');
  const geometry: GeometryV1 = {
    version: 'm5-geometry-v1',
    views: [
      {
        id: 'front',
        variantImages: [
          { variantId: 'gid://shopify/ProductVariant/123', image: { revisionId: 'image', width: 100, height: 100 } },
        ],
        placements: [
          {
            id: 'front',
            rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
            variantOverrides: [
              {
                variantId: 'gid://shopify/ProductVariant/123',
                rect: { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.3 },
              },
            ],
          },
        ],
      },
    ],
    steps: [],
  };
  const result = normalizeBuyerGeometry(geometry);
  assert.equal(required(required(required(result.views[0]).variantImages)[0]).variantId, '123');
  assert.equal(
    required(required(required(required(result.views[0]).placements)[0]).variantOverrides)[0]?.variantId,
    '123',
  );
  assert.equal(
    required(required(required(geometry.views[0]).variantImages)[0]).variantId,
    'gid://shopify/ProductVariant/123',
  );
});

for (const [status, code, outcome, expected] of [
  [409, 'REVIEW_REQUIRED', 'declined', 'declined'],
  [409, 'REVIEW_REQUIRED', undefined, undefined],
  [500, 'REVIEW_REQUIRED', 'declined', undefined],
  [409, 'OTHER', 'declined', undefined],
  [409, 'REVIEW_REQUIRED', 'unknown', undefined],
] as const) {
  test(`terminal acceptance proof is bounded: ${status}/${code}/${outcome}`, async () => {
    const api = createBuyerApi({
      proxyBase: '/apps/insignia',
      productId: '12',
      fetchImpl: async () => Response.json({ code, acceptanceOutcome: outcome }, { status }),
    });
    await assert.rejects(api.config(), (error) => {
      assert.equal(Reflect.get(error as object, 'acceptanceOutcome'), expected);
      return true;
    });
  });
}

function scripted(responses: (() => Response)[]) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    if (requestUrl(input).includes('/sessions'))
      return Response.json({
        capability: 'cap.def',
        sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      });
    calls.push({
      path: new URL(requestUrl(input), 'https://shop.invalid').pathname,
      body: jsonRecord(String(init?.body)),
    });
    return required(responses[calls.length - 1] ?? responses.at(-1))();
  };
  return { calls, api: createBuyerApi({ proxyBase: '/apps/insignia', productId: '12', fetchImpl }) };
}
const busy =
  (retryAfter: string | null = '0') =>
  () =>
    Response.json(
      { code: 'BUSY', message: 'Busy', requestId: 'r', retryable: true },
      { status: 409, headers: retryAfter === null ? {} : { 'Retry-After': retryAfter } },
    );
const review = () => Response.json({ code: 'REVIEW_REQUIRED', message: 'Review', requestId: 'r' }, { status: 409 });
const accept = 'quote-proposals/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/accept';

test('acceptance retries a BUSY response twice with the same idempotent command, then surfaces it', async () => {
  const { api, calls } = scripted([busy()]);
  await assert.rejects(api.private(accept, { hash: 'h', idempotencyKey: 'k1' }), { status: 409, code: 'BUSY' });
  assert.equal(calls.length, 3);
  assert.deepEqual(new Set(calls.map((call) => JSON.stringify(call))).size, 1, 'every retry repeats the same command');
  assert.equal(calls[0]?.body.idempotencyKey, 'k1');
});

test('acceptance honours Retry-After before retrying and returns the next outcome', async () => {
  const { api, calls } = scripted([busy('1'), review]);
  const started = Date.now();
  await assert.rejects(api.private(accept, { hash: 'h', idempotencyKey: 'k2' }), { code: 'REVIEW_REQUIRED' });
  assert.ok(Date.now() - started >= 1000, 'waited for Retry-After');
  assert.equal(calls.length, 2);
});

test('only acceptance BUSY is retried automatically', async () => {
  const proposal = scripted([busy()]);
  await assert.rejects(proposal.api.private('quote-proposals', {}), { code: 'BUSY' });
  assert.equal(proposal.calls.length, 1);
  const reviewed = scripted([review]);
  await assert.rejects(reviewed.api.private(accept, { hash: 'h', idempotencyKey: 'k3' }), { code: 'REVIEW_REQUIRED' });
  assert.equal(reviewed.calls.length, 1);
  const outage = scripted([() => new Response('<html>theme</html>', { status: 500 })]);
  await assert.rejects(outage.api.private(accept, { hash: 'h', idempotencyKey: 'k4' }), { status: 500 });
  assert.equal(outage.calls.length, 1);
});

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

test('a BUSY whose Retry-After was stripped still waits at least one second before retrying', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { api, calls } = scripted([busy(null), review]);
  const pending = api.private(accept, { hash: 'h', idempotencyKey: 'k5' }).catch((error: unknown) => error);
  await settle();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(999);
  await settle();
  assert.equal(calls.length, 1, 'no retry inside the server lock_timeout window');
  t.mock.timers.tick(251);
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(((await pending) as { code?: unknown }).code, 'REVIEW_REQUIRED');
});

test('a long Retry-After is capped at ten seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { api, calls } = scripted([busy('3600'), review]);
  const pending = api.private(accept, { hash: 'h', idempotencyKey: 'k6' }).catch((error: unknown) => error);
  await settle();
  t.mock.timers.tick(9_999);
  await settle();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(251);
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(((await pending) as { code?: unknown }).code, 'REVIEW_REQUIRED');
});

test('aborting during the BUSY wait stops the acceptance without another attempt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { api, calls } = scripted([busy('5'), review]);
  const controller = new AbortController();
  const pending = api
    .private(accept, { hash: 'h', idempotencyKey: 'k7' }, controller.signal)
    .catch((error: unknown) => error);
  await settle();
  assert.equal(calls.length, 1);
  controller.abort(new Error('closed'));
  assert.equal(((await pending) as Error).message, 'closed');
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(calls.length, 1);
});
