import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BuyerAcceptanceDeclinedError,
  BuyerRejectedError,
  CatalogContextUnavailable,
  EntitlementObservationUnavailableError,
  ShopDayChangedError,
  SignerUnavailableError,
} from '@insignia/application';
import { BuyerStateError } from '@insignia/database';
import type { BuyerFailureDiagnostic } from '@insignia/observability';
import {
  CatalogReadError,
  ContextualPricingError,
  PartnerSubscriptionError,
  PrimaryMarketError,
  ShopContextError,
  ShopifyAdminUnavailableError,
  VariantAvailabilityError,
} from '@insignia/shopify';
import { handleBuyerRequest } from '../src/server/buyer/http.ts';
import { ReleaseEvidenceExpiredError } from '../src/server/production-readiness.ts';
import { buyerFixture, coreFixture, record } from './http-fixtures.mts';

const post = (body: unknown, path = '/v1/quote-proposals') =>
  new Request(`https://app.invalid${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
test('buyer authority has no fallback when production composition is absent', async () => {
  const result = await handleBuyerRequest(post({}), undefined, 'quote-proposals');
  assert.equal(result.status, 503);
  const error = record(await result.json());
  assert.equal(error.code, 'UNAVAILABLE');
  assert.ok(error.requestId);
  assert.equal(result.headers.get('Cache-Control'), 'private, no-store');
});
test('eligibility is a no-store public presentation hint with no session or quote authority', async () => {
  const result = await handleBuyerRequest(
    new Request('https://app.invalid/v1/eligibility?productId=123'),
    buyerFixture({ eligibility: async () => ({ productId: '123', configured: true }) }),
    'eligibility',
  );
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { productId: '123', configured: true });
  assert.equal(result.headers.get('Cache-Control'), 'private, no-store');
  // An ordinary product is a successful, equally uncached answer; only an unknown shop is 404.
  const ordinary = await handleBuyerRequest(
    new Request('https://app.invalid/v1/eligibility?productId=456'),
    buyerFixture({ eligibility: async () => ({ productId: '456', configured: false }) }),
    'eligibility',
  );
  assert.equal(ordinary.status, 200);
  assert.deepEqual(await ordinary.json(), { productId: '456', configured: false });
  assert.equal(ordinary.headers.get('Cache-Control'), 'private, no-store');
  const unknown = await handleBuyerRequest(
    new Request('https://app.invalid/v1/eligibility?productId=456'),
    buyerFixture({
      eligibility: async () => {
        throw new BuyerStateError('NOT_FOUND');
      },
    }),
    'eligibility',
  );
  assert.equal(unknown.status, 404);
  assert.equal(record(await unknown.json()).code, 'NOT_FOUND');
});
test('a batched eligibility answer is one no-store hint per product asked, and only the contract shape is sent', async () => {
  const products = [
    { productId: '123', configured: true },
    { productId: '456', configured: false },
  ];
  const result = await handleBuyerRequest(
    new Request('https://app.invalid/v1/eligibility?productIds=123,456'),
    buyerFixture({ eligibility: async () => ({ products }) }),
    'eligibility',
  );
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { products });
  assert.equal(result.headers.get('Cache-Control'), 'private, no-store');
  for (const invalid of [
    { products: [] },
    { products: [{ productId: '0', configured: true }] },
    { products, extra: 1 },
  ]) {
    const refused = await handleBuyerRequest(
      new Request('https://app.invalid/v1/eligibility?productIds=123,456'),
      buyerFixture({ eligibility: async () => invalid as never }),
      'eligibility',
      () => {},
    );
    assert.ok(refused.status >= 500, JSON.stringify(invalid));
  }
});
test('buyer rejects oversized bodies before authentication and never copies an unlimited stream', async () => {
  let verified = 0;
  const result = await handleBuyerRequest(
    post({ capability: 'x', padding: 'x'.repeat(130000) }),
    buyerFixture({
      guest: {
        verify: async () => {
          verified++;
          return null;
        },
      },
    }),
    'quote-proposals',
  );
  assert.equal(result.status, 400);
  assert.equal(verified, 0);
});
test('an interrupted quote body releases its reader before buyer authentication', async () => {
  const abort = new AbortController();
  let verified = 0;
  let canceled = false;
  const request = new Request('https://app.invalid/v1/quote-proposals', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: new ReadableStream({
      cancel() {
        canceled = true;
      },
    }),
    signal: abort.signal,
    // @ts-expect-error Node streaming RequestInit requires duplex; browser DOM declarations omit it.
    duplex: 'half',
  });
  const outcome = handleBuyerRequest(
    request,
    buyerFixture({
      guest: {
        verify: async () => {
          verified++;
          return null;
        },
      },
    }),
    'quote-proposals',
  );
  abort.abort();
  const result = await Promise.race([outcome, delay(150, null, { ref: false })]);
  assert.equal(result?.status, 400);
  assert.equal(verified, 0);
  assert.equal(canceled, true);
  assert.equal(request.body?.locked, false);
});

test('buyer refuses unsigned tenant fields and capability-less private requests', async () => {
  const services = buyerFixture({ guest: { verify: async () => null } });
  assert.equal((await handleBuyerRequest(post({ shopId: 'attacker' }), services, 'quote-proposals')).status, 401);
});
test('buyer failure diagnostics correlate safely without request or exception payloads', async () => {
  const seen: BuyerFailureDiagnostic[] = [];
  const secret = 'private-provider-token-and-artwork';
  const result = await handleBuyerRequest(
    new Request(`https://app.invalid/v1/config?signature=${secret}`),
    buyerFixture({
      config: async () => {
        const error = Object.assign(new Error(secret), { code: '55P03' });
        throw error;
      },
    }),
    'config',
    (value) => seen.push(value),
  );
  const body = record(await result.json());
  assert.equal(result.status, 409);
  assert.deepEqual(seen, [{ correlationId: body.requestId, buyerStage: 'config', errorClass: 'DatabaseLockTimeout' }]);
  assert.equal(JSON.stringify(seen).includes(secret), false);
});

test('a stale or missing entitlement observation is a retryable 503 with its own class, not a denial', async () => {
  const seen: BuyerFailureDiagnostic[] = [];
  const result = await handleBuyerRequest(
    new Request('https://app.invalid/v1/config'),
    buyerFixture({
      config: async () => {
        throw new EntitlementObservationUnavailableError();
      },
    }),
    'config',
    (value) => seen.push(value),
  );
  const body = record(await result.json());
  assert.equal(result.status, 503);
  assert.equal(body.code, 'UNAVAILABLE');
  assert.deepEqual(seen, [
    { correlationId: body.requestId, buyerStage: 'config', errorClass: 'EntitlementObservationUnavailable' },
  ]);
});
test('required cart review is diagnosed as a finite expected class without leaking exception details', async () => {
  const seen: BuyerFailureDiagnostic[] = [];
  const secret = 'private-cart-carrier-and-capability-SECRET';
  const result = await handleBuyerRequest(
    post(
      {
        capability: `${secret}.signature`,
        lines: [
          {
            key: 'line1',
            variantId: '222',
            quantity: 1,
            properties: { _insignia_quote_v2: secret },
            sellingPlan: null,
          },
        ],
      },
      '/v1/cart-state',
    ),
    buyerFixture({
      guest: {
        verify: async () => ({
          kind: 'guest',
          shopId: 'tenant',
          installationGeneration: '1',
          ownerHash: 'f'.repeat(64),
        }),
      },
      store: coreFixture({
        buyers: {
          getSession: async () => ({ sessionId: 'synthetic', expiresAt: new Date('2099-01-01T00:00:00Z') }),
          admitRequest: async () => {},
        },
      }).buyers,
      cartState: async () => {
        throw Object.assign(new BuyerRejectedError('REVIEW_REQUIRED'), { cause: new Error(secret), payload: secret });
      },
    }),
    'cart-state',
    (value) => seen.push(value),
  );
  const body = record(await result.json());
  assert.equal(result.status, 409);
  assert.equal(body.code, 'REVIEW_REQUIRED');
  assert.equal(body.acceptanceOutcome, undefined);
  assert.deepEqual(seen, [{ correlationId: body.requestId, buyerStage: 'cart-state', errorClass: 'ReviewRequired' }]);
  assert.doesNotMatch(JSON.stringify({ body, seen }), /SECRET|private-cart|payload|cause/);
});

test('only committed acceptance decline adds the finite outcome to compatible review response', async () => {
  const result = await handleBuyerRequest(
    post({ capability: 'synthetic.signature', lines: [] }, '/v1/cart-state'),
    buyerFixture({
      guest: {
        verify: async () => ({
          kind: 'guest',
          shopId: 'tenant',
          installationGeneration: '1',
          ownerHash: 'f'.repeat(64),
        }),
      },
      store: coreFixture({
        buyers: {
          getSession: async () => ({ sessionId: 'synthetic', expiresAt: new Date('2099-01-01T00:00:00Z') }),
          admitRequest: async () => {},
        },
      }).buyers,
      cartState: async () => {
        throw new BuyerAcceptanceDeclinedError();
      },
    }),
    'cart-state',
    () => {},
  );
  assert.equal(result.status, 409);
  const body = record(await result.json());
  assert.equal(body.code, 'REVIEW_REQUIRED');
  assert.equal(body.acceptanceOutcome, 'declined');
});

test('proposal response validation preserves a completed write and reports only its finite stage', async () => {
  const seen: BuyerFailureDiagnostic[] = [];
  let writes = 0;
  const services = buyerFixture({
    guest: {
      verify: async () => ({ kind: 'guest', shopId: 'tenant', installationGeneration: '1', ownerHash: 'f'.repeat(64) }),
    },
    store: coreFixture({
      buyers: {
        getSession: async () => ({ sessionId: 'synthetic', expiresAt: new Date('2099-01-01T00:00:00Z') }),
        admitRequest: async () => {},
      },
    }).buyers,
    propose: async () => {
      writes++;
      // A completed proposal can still fail response schema validation.
      return { proposalId: 'persisted-identity', secret: 'SECRET-private-carrier' } as never;
    },
  });
  const response = await handleBuyerRequest(
    post({
      capability: 'synthetic.signature',
      country: 'US',
      marketId: '42',
      capacity: { ordinaryLineCount: 0, inputBytes: 100 },
      groups: [
        {
          productId: '111',
          configRevisionId: 'revision',
          revisionContentHash: 'a'.repeat(64),
          design: {
            placements: [
              {
                placementId: 'front',
                methodId: 'print',
                stepId: 'small',
                artwork: { kind: 'deferred', intentId: 'later' },
              },
            ],
            options: [],
          },
          variants: [{ variantId: '222', quantity: 1 }],
        },
      ],
    }),
    services,
    'quote-proposals',
    (value) => seen.push(value),
  );
  const body = record(await response.json());
  assert.equal(writes, 1);
  assert.equal(response.status, 503);
  assert.equal(body.acceptanceOutcome, undefined);
  assert.deepEqual(seen, [
    {
      correlationId: body.requestId,
      buyerStage: 'quote-proposals',
      errorClass: 'UnexpectedFailure',
      proposalStage: 'response-validation',
    },
  ]);
  assert.doesNotMatch(JSON.stringify({ body, seen }), /SECRET|private-carrier|persisted-identity/);
});

test('empty or malformed quote selections stop before proposal credential/provider work', async () => {
  let proposals = 0;
  const services = buyerFixture({
    guest: {
      verify: async () => ({ kind: 'guest', shopId: 'tenant', installationGeneration: '1', ownerHash: 'f'.repeat(64) }),
    },
    store: coreFixture({
      buyers: {
        getSession: async () => ({ sessionId: 'synthetic', expiresAt: new Date('2099-01-01T00:00:00Z') }),
        admitRequest: async () => {},
      },
    }).buyers,
    propose: async () => {
      proposals++;
      throw new Error('synthetic reached proposal');
    },
  });
  const base = {
    capability: 'synthetic.signature',
    country: 'US',
    marketId: '42',
    capacity: { ordinaryLineCount: 0, inputBytes: 100 },
    groups: [
      {
        productId: '111',
        configRevisionId: 'revision',
        revisionContentHash: 'a'.repeat(64),
        design: {
          placements: [
            {
              placementId: 'front',
              methodId: 'print',
              stepId: 'small',
              artwork: { kind: 'deferred', intentId: 'later' },
            },
          ],
          options: [],
        },
        variants: [{ variantId: '222', quantity: 1 }],
      },
    ],
  };
  const control = await handleBuyerRequest(post(base), services, 'quote-proposals', () => {});
  assert.equal(control.status, 503);
  assert.equal(proposals, 1, 'the valid control reaches proposal composition');
  proposals = 0;
  for (const variants of [
    [],
    [null],
    [{ quantity: 1 }],
    [{ variantId: 222, quantity: 1 }],
    [{ variantId: '', quantity: 1 }],
    [{ variantId: '222', quantity: 0 }],
  ]) {
    const response = await handleBuyerRequest(
      post({ ...base, groups: [{ ...base.groups[0], variants }] }),
      services,
      'quote-proposals',
      () => {},
    );
    assert.equal(response.status, 400);
    assert.equal(proposals, 0, 'rejected selections never enter the provider/credential composition');
  }
});

test('proposal and renewal report signed-set capacity only for otherwise valid carts (#335)', async () => {
  let reached = 0;
  const services = buyerFixture({
    guest: {
      verify: async () => ({ kind: 'guest', shopId: 'tenant', installationGeneration: '1', ownerHash: 'f'.repeat(64) }),
    },
    store: coreFixture({
      buyers: {
        getSession: async () => ({ sessionId: 'synthetic', expiresAt: new Date('2099-01-01T00:00:00Z') }),
        admitRequest: async () => {},
      },
    }).buyers,
    propose: async () => {
      reached++;
      throw new BuyerRejectedError('CAPACITY_EXCEEDED');
    },
    renew: async () => {
      reached++;
      throw new Error('synthetic reached renewal');
    },
  });
  const group = (variants: { variantId: string; quantity: number }[]) => ({
    productId: '111',
    configRevisionId: 'revision',
    revisionContentHash: 'a'.repeat(64),
    design: {
      placements: [
        { placementId: 'front', methodId: 'print', stepId: 'small', artwork: { kind: 'deferred', intentId: 'later' } },
      ],
      options: [],
    },
    variants,
  });
  const variants = (count: number, quantity = 1) =>
    Array.from({ length: count }, (_, index) => ({ variantId: String(index + 1), quantity }));
  const body = (groups: unknown[]) => ({
    capability: 'synthetic.signature',
    country: 'US',
    marketId: '42',
    capacity: { ordinaryLineCount: 0, inputBytes: 100 },
    groups,
  });
  const requestDesired = (route: 'proposal' | 'renewal', value: ReturnType<typeof body>) => {
    const path = 'quotes/22222222-2222-4222-8222-222222222222/renew';
    return route === 'proposal'
      ? handleBuyerRequest(post(value), services, 'quote-proposals', () => {})
      : handleBuyerRequest(
          post({ ...value, idempotencyKey: '11111111-1111-4111-8111-111111111111' }, `/v1/${path}`),
          services,
          path,
          () => {},
        );
  };
  const expectCapacity = async (response: Response) => {
    assert.equal(response.status, 422);
    const error = record(await response.json());
    assert.equal(error.code, 'CAPACITY_EXCEEDED');
    assert.match(String(error.message), /32\b/);
    assert.match(String(error.message), /10,000/);
    assert.equal(error.details, undefined);
    assert.ok(error.requestId);
    assert.equal(error.retryable, undefined);
  };
  const seen: { value: BuyerFailureDiagnostic; level: string }[] = [];
  await expectCapacity(
    await handleBuyerRequest(post(body([group(variants(1))])), services, 'quote-proposals', (value, level) =>
      seen.push({ value, level }),
    ),
  );
  assert.deepEqual(
    seen.map(({ value, level }) => ({ errorClass: value.errorClass, level })),
    [{ errorClass: 'CapacityExceeded', level: 'info' }],
  );
  reached = 0;
  for (const groups of [
    [group(variants(16)), group(variants(17))],
    [group(variants(33))],
    Array.from({ length: 33 }, () => group(variants(1))),
    [group(variants(2, 6000))],
  ]) {
    for (const route of ['proposal', 'renewal'] as const)
      await expectCapacity(await requestDesired(route, body(groups)));
  }
  assert.equal(reached, 0, 'an oversized request never reaches proposal or renewal composition');

  // More than 200 cart lines in total: the same code with its own reason and copy, not 32 / 10,000.
  const expectCartLines = async (response: Response) => {
    assert.equal(response.status, 422);
    const error = record(await response.json());
    assert.equal(error.code, 'CAPACITY_EXCEEDED');
    assert.deepEqual(error.details, { reason: 'CART_LINES' });
    assert.doesNotMatch(String(error.message), /\b32\b|10,000/);
    assert.match(String(error.message), /too many/);
  };
  for (const [groups, ordinaryLineCount] of [
    [[group(variants(11))], 190],
    [[group(variants(1))], 201],
  ] as const)
    await expectCartLines(
      await handleBuyerRequest(
        post({ ...body([...groups]), capacity: { ordinaryLineCount, inputBytes: 100 } }),
        services,
        'quote-proposals',
        () => {},
      ),
    );
  assert.equal(reached, 0);
  await expectCartLines(
    await handleBuyerRequest(
      post(body([group(variants(1))])),
      {
        ...services,
        propose: async () => {
          throw new BuyerRejectedError('CAPACITY_EXCEEDED', 'synthetic', 'CART_LINES');
        },
      },
      'quote-proposals',
      () => {},
    ),
  );

  // A capacity issue alongside any other defect is a malformed request.
  for (const malformed of [
    { ...body([group(variants(33))]), country: 'us' },
    { ...body([group(variants(2, 6000))]), marketId: 'x' },
    body([group([...variants(32), { variantId: '', quantity: 1 }])]),
    body([...Array.from({ length: 32 }, () => group(variants(1))), group([])]),
  ]) {
    for (const route of ['proposal', 'renewal'] as const) {
      const response = await requestDesired(route, malformed);
      assert.equal(response.status, 400, route);
      assert.equal(record(await response.json()).code, 'INVALID_REQUEST', route);
    }
  }
  assert.equal(reached, 0);
});

/** Shopify's app proxy turns every app 5xx into a bare 500, so only 4xx carry `code` and `Retry-After` (#336). */
const failure = async (error: unknown) => {
  const seen: { value: BuyerFailureDiagnostic; level: string }[] = [];
  const response = await handleBuyerRequest(
    new Request('https://app.invalid/v1/config?productId=1'),
    buyerFixture({
      config: async () => {
        throw error;
      },
    }),
    'config',
    (value, level) => seen.push({ value, level }),
  );
  const body = record(await response.json());
  assert.equal(typeof body.message, 'string');
  assert.ok(body.requestId);
  return {
    status: response.status,
    code: body.code,
    retryable: body.retryable,
    retryAfter: response.headers.get('Retry-After'),
    logged: seen.map(({ value, level }) => ({ errorClass: value.errorClass, level })),
    ...(body.details === undefined ? {} : { details: body.details }),
  };
};

test('buyer-actionable conditions are specific 4xx responses logged at info as expected outcomes', async () => {
  const cases = [
    ['REVIEW_REQUIRED', 409, 'ReviewRequired'],
    ['UNSUPPORTED_MARKET', 422, 'UnsupportedMarket'],
    ['ARTWORK_EXPIRED', 409, 'ArtworkExpired'],
    ['POSITION_INVALID', 422, 'PositionInvalid'],
    ['PRODUCT_UNAVAILABLE', 410, 'ProductUnavailable'],
    ['COUNTRY_REQUIRED', 400, 'CountryRequired'],
    ['ENTITLEMENT_DENIED', 403, 'EntitlementDenied'],
  ] as const;
  for (const [code, status, errorClass] of cases)
    assert.deepEqual(await failure(new BuyerRejectedError(code)), {
      status,
      code,
      retryable: undefined,
      retryAfter: null,
      logged: [{ errorClass, level: 'info' }],
    });
});

test('a rejection reason is public detail of the same mapped code, never the rejected data (#340)', async () => {
  assert.deepEqual(await failure(new BuyerRejectedError('REVIEW_REQUIRED', 'set 1234 owned elsewhere', 'NOT_OWNED')), {
    status: 409,
    code: 'REVIEW_REQUIRED',
    retryable: undefined,
    retryAfter: null,
    logged: [{ errorClass: 'ReviewRequired', level: 'info' }],
    details: { reason: 'NOT_OWNED' },
  });
});

test('a variant Shopify no longer prices (deleted) is 410 PRODUCT_UNAVAILABLE, not an outage', async () => {
  assert.deepEqual(await failure(new ContextualPricingError('missing_variant')), {
    status: 410,
    code: 'PRODUCT_UNAVAILABLE',
    retryable: undefined,
    retryAfter: null,
    logged: [{ errorClass: 'ProductUnavailable', level: 'info' }],
  });
});

test('transient conditions are 409 BUSY with a retryable flag and Retry-After, logged at warn with their class', async () => {
  const cases = [
    [Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }), 'DatabaseLockTimeout'],
    [new ShopDayChangedError(), 'ShopDayChanged'],
    [new ContextualPricingError('throttled'), 'ProviderReadUnavailable'],
    [new ContextualPricingError('network_or_timeout'), 'ProviderReadUnavailable'],
    [new ContextualPricingError('provider_unavailable'), 'ProviderReadUnavailable'],
    [new PrimaryMarketError('network'), 'ProviderReadUnavailable'],
    [new PrimaryMarketError('provider_unavailable'), 'ProviderReadUnavailable'],
    [new VariantAvailabilityError('provider_unavailable'), 'ProviderReadUnavailable'],
    [new ShopContextError('network'), 'ProviderReadUnavailable'],
    [new ShopContextError('provider_unavailable'), 'ProviderReadUnavailable'],
    [new CatalogContextUnavailable('stale'), 'ProviderReadUnavailable'],
    [new ShopifyAdminUnavailableError('Catalog read failed'), 'ProviderReadUnavailable'],
    // Release evidence read before the fence lapsed before signing; the retry reads a newer record (#345).
    [new ReleaseEvidenceExpiredError(), 'ReleaseEvidenceExpired'],
  ] as const;
  for (const [error, errorClass] of cases) {
    const result = await failure(error);
    assert.deepEqual(
      result,
      {
        status: 409,
        code: 'BUSY',
        retryable: true,
        retryAfter: result.retryAfter && /^[1-9]$/.test(result.retryAfter) ? result.retryAfter : 'a small integer',
        logged: [{ errorClass, level: 'warn' }],
      },
      error.message,
    );
  }
});

test('the per-visitor session limit is 429 SESSION_RATE_LIMITED with Retry-After and is not marked retryable (#348)', async () => {
  const session = async (error: BuyerStateError) => {
    const response = await handleBuyerRequest(
      post({}, '/v1/sessions?productId=1'),
      buyerFixture({
        session: async () => {
          throw error;
        },
      }),
      'sessions',
    );
    const body = record(await response.json());
    return {
      status: response.status,
      code: body.code,
      retryable: body.retryable,
      retryAfter: response.headers.get('Retry-After'),
    };
  };
  assert.deepEqual(await session(new BuyerStateError('SESSION_RATE_LIMITED', 1500)), {
    status: 429,
    code: 'SESSION_RATE_LIMITED',
    retryable: undefined,
    retryAfter: '1500',
  });
  // Shop-wide safety ceilings keep the generic code; nothing tells the buyer when they lift.
  assert.deepEqual(await session(new BuyerStateError('RATE_LIMITED')), {
    status: 429,
    code: 'RATE_LIMITED',
    retryable: undefined,
    retryAfter: null,
  });
});

test('an exhausted session quota is 429 RATE_LIMITED with reason SESSION_QUOTA, logged at info (#371)', async () => {
  const seen: { value: BuyerFailureDiagnostic; level: string }[] = [];
  const response = await handleBuyerRequest(
    post({}, '/v1/sessions?productId=1'),
    buyerFixture({
      session: async () => {
        throw new BuyerRejectedError('RATE_LIMITED', 'synthetic quota', 'SESSION_QUOTA');
      },
    }),
    'sessions',
    (value, level) => seen.push({ value, level }),
  );
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), null);
  const body = record(await response.json());
  assert.deepEqual(
    { code: body.code, details: body.details, retryable: body.retryable },
    { code: 'RATE_LIMITED', details: { reason: 'SESSION_QUOTA' }, retryable: undefined },
  );
  assert.deepEqual(
    seen.map(({ value, level }) => ({ errorClass: value.errorClass, level })),
    [{ errorClass: 'SessionQuotaExhausted', level: 'info' }],
  );
});

test('a revoked token, missing scope or retired API version stays 503 UNAVAILABLE at error level, never BUSY', async () => {
  const cases = [
    // 401, 403, ACCESS_DENIED, other non-200 or a substituted API version from each provider read.
    [new ContextualPricingError('unauthorized'), 'ProviderReadUnavailable'],
    [new ContextualPricingError('forbidden'), 'ProviderReadUnavailable'],
    [new ContextualPricingError('graphql_error'), 'ProviderReadUnavailable'],
    [new ContextualPricingError('credential_missing'), 'ProviderReadUnavailable'],
    [new PrimaryMarketError('provider_error'), 'ProviderReadUnavailable'],
    [new PrimaryMarketError('invalid_shape'), 'ProviderReadUnavailable'],
    [new ShopContextError('provider_error'), 'ProviderReadUnavailable'],
    [new VariantAvailabilityError('provider_error'), 'ProviderReadUnavailable'],
    [new VariantAvailabilityError('credential_unavailable'), 'ProviderReadUnavailable'],
    [new CatalogContextUnavailable('wrong_identity'), 'ProviderReadUnavailable'],
    [new Error('Catalog read failed'), 'UnexpectedFailure'],
    [new Error('REVIEW_REQUIRED'), 'UnexpectedFailure'],
    // Each release evidence failure keeps its own class (#345).
    [new Error('Function artifact evidence invalid or mismatched'), 'ReleaseEvidenceMismatch'],
    [new Error('Function artifact expected build unavailable'), 'ReleaseEvidenceMissing'],
    [new Error('Trusted release source unavailable'), 'ReleaseSourceUnavailable'],
  ] as const;
  for (const [error, errorClass] of cases)
    assert.deepEqual(
      await failure(error),
      {
        status: 503,
        code: 'UNAVAILABLE',
        retryable: undefined,
        retryAfter: null,
        logged: [{ errorClass, level: 'error' }],
      },
      error.message,
    );
});

test('an unavailable, rate-limited or timed-out signer is 503 UNAVAILABLE with its own class (spec §8.3 "anything else")', async () => {
  for (const code of ['TRANSPORT', 'UNAVAILABLE', 'RATE_LIMITED', 'KEY_UNAVAILABLE'] as const)
    assert.deepEqual(
      await failure(new SignerUnavailableError(code)),
      {
        status: 503,
        code: 'UNAVAILABLE',
        retryable: undefined,
        retryAfter: null,
        logged: [{ errorClass: 'SignerUnavailable', level: 'error' }],
      },
      code,
    );
});

// Spec §8.3: Shopify 429, 5xx, network failure or timeout are transient. Config, proposal, acceptance
// and renewal all read the Partner subscription (entitlement), so it answers like the Admin reads.
test('a throttled, failing or unreachable Partner subscription read is 409 BUSY like other Shopify reads', async () => {
  for (const kind of ['rate_limited', 'provider_unavailable', 'network_or_timeout'] as const)
    assert.deepEqual(
      await failure(new PartnerSubscriptionError(kind)),
      {
        status: 409,
        code: 'BUSY',
        retryable: true,
        retryAfter: '2',
        logged: [{ errorClass: 'ProviderReadUnavailable', level: 'warn' }],
      },
      kind,
    );
  // Credentials, a non-public app, a missing shop, another 4xx, a retired API version or a changed
  // response shape fail the same way on every retry.
  for (const kind of [
    'provider_error',
    'auth_or_permission',
    'app_not_public',
    'shop_not_found',
    'feature_unavailable',
    'invalid_request',
    'malformed_response',
  ] as const)
    assert.deepEqual(
      await failure(new PartnerSubscriptionError(kind)),
      {
        status: 503,
        code: 'UNAVAILABLE',
        retryable: undefined,
        retryAfter: null,
        logged: [{ errorClass: 'ProviderReadUnavailable', level: 'error' }],
      },
      kind,
    );
});

test('an UNSUPPORTED_MARKET refusal logs its check and Market IDs while the buyer response is unchanged', async () => {
  const attempt = async (error: unknown) => {
    const seen: BuyerFailureDiagnostic[] = [];
    const response = await handleBuyerRequest(
      new Request('https://app.invalid/v1/config?productId=1'),
      buyerFixture({
        config: async () => {
          throw error;
        },
      }),
      'config',
      (value) => seen.push(value),
    );
    const body = record(await response.json());
    return { status: response.status, body: { ...body, requestId: undefined }, seen: seen.map((v) => ({ ...v })) };
  };
  const plain = await attempt(new BuyerRejectedError('UNSUPPORTED_MARKET', 'free text'));
  const known = await attempt(
    new BuyerRejectedError('UNSUPPORTED_MARKET', 'free text', undefined, {
      reason: 'MARKET_NOT_PRIMARY',
      storefrontMarketId: '99',
      primaryMarketId: '42',
    }),
  );
  const partial = await attempt(
    new BuyerRejectedError('UNSUPPORTED_MARKET', 'other text', undefined, {
      reason: 'CURRENCY_MISMATCH',
      storefrontMarketId: '99',
    }),
  );
  // The response never carries the reason or IDs: identical code, message, status and keys.
  for (const result of [known, partial]) {
    assert.equal(result.status, plain.status);
    assert.deepEqual(result.body, plain.body);
    assert.deepEqual(Object.keys(result.body).sort(), ['code', 'message', 'requestId']);
  }
  assert.equal(plain.seen[0]?.refusalReason, undefined);
  assert.deepEqual(known.seen[0] && { ...known.seen[0], correlationId: undefined }, {
    correlationId: undefined,
    buyerStage: 'config',
    errorClass: 'UnsupportedMarket',
    refusalReason: 'MARKET_NOT_PRIMARY',
    storefrontMarketId: '99',
    primaryMarketId: '42',
  });
  assert.deepEqual(partial.seen[0] && { ...partial.seen[0], correlationId: undefined }, {
    correlationId: undefined,
    buyerStage: 'config',
    errorClass: 'UnsupportedMarket',
    refusalReason: 'CURRENCY_MISMATCH',
    storefrontMarketId: '99',
  });
  assert.equal('primaryMarketId' in (partial.seen[0] ?? {}), false);
});

test('a provider read failure logs which fixed provider kind failed; the response stays generic (D1)', async () => {
  const cases = [
    [new VariantAvailabilityError('provider_error'), 'variant_availability.provider_error', 503],
    [new VariantAvailabilityError('wrong_identity'), 'variant_availability.wrong_identity', 503],
    [new VariantAvailabilityError('provider_unavailable'), 'variant_availability.provider_unavailable', 409],
    [new ContextualPricingError('graphql_error'), 'contextual_pricing.graphql_error', 503],
    [new PrimaryMarketError('wrong_shop'), 'primary_market.wrong_shop', 503],
    [new ShopContextError('provider_error'), 'shop_context.provider_error', 503],
    [new PartnerSubscriptionError('app_not_public'), 'partner_subscription.app_not_public', 503],
    [new CatalogContextUnavailable('wrong_identity'), 'catalog_context.wrong_identity', 503],
    [new CatalogReadError('graphql_error', 'Catalog GraphQL response invalid'), 'catalog.graphql_error', 503],
    [new CatalogReadError('invalid_shape', 'Invalid availability product'), 'catalog.invalid_shape', 503],
    [
      new ShopifyAdminUnavailableError('Catalog read failed', 'internal_server_error'),
      'shopify_admin.internal_server_error',
      409,
    ],
    [new ShopifyAdminUnavailableError('Catalog read timed out', 'timeout'), 'shopify_admin.timeout', 409],
    [new ShopifyAdminUnavailableError('Catalog read failed', 'network'), 'shopify_admin.network', 409],
    [new ShopifyAdminUnavailableError('Catalog read failed'), 'shopify_admin.unavailable', 409],
  ] as const;
  for (const [error, providerKind, status] of cases) {
    const seen: BuyerFailureDiagnostic[] = [];
    const response = await handleBuyerRequest(
      new Request('https://app.invalid/v1/config?productId=1'),
      buyerFixture({
        config: async () => {
          throw error;
        },
      }),
      'config',
      (value) => seen.push(value),
    );
    const body = record(await response.json());
    assert.equal(response.status, status, providerKind);
    // Byte-identical to every other failure of the same status: no kind, message or provider text.
    assert.deepEqual(
      { ...body, requestId: 'fixed' },
      status === 409
        ? {
            code: 'BUSY',
            message: 'Customization is busy. Try again in a moment.',
            requestId: 'fixed',
            retryable: true,
          }
        : { code: 'UNAVAILABLE', message: 'Customization request could not be completed.', requestId: 'fixed' },
      providerKind,
    );
    assert.deepEqual(
      seen.map((value) => ({ errorClass: value.errorClass, providerKind: value.providerKind })),
      [{ errorClass: 'ProviderReadUnavailable', providerKind }],
      providerKind,
    );
  }
  // A failure that is not a provider read carries no provider kind.
  const seen: BuyerFailureDiagnostic[] = [];
  await handleBuyerRequest(
    new Request('https://app.invalid/v1/config?productId=1'),
    buyerFixture({
      config: async () => {
        throw new Error('Catalog read failed');
      },
    }),
    'config',
    (value) => seen.push(value),
  );
  assert.deepEqual(
    seen.map((value) => Object.hasOwn(value, 'providerKind')),
    [false],
  );
});
