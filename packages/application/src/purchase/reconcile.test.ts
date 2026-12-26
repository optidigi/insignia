import { describe, expect, it, vi } from 'vitest';
import { required } from '../../test/fixture-assertions.js';
import { signedOrderFixture } from '../../test/signed-order-fixture.js';
import { StoreReleaseError } from '../keys/store-release.js';
import { CheckoutUnverifiedError, type PurchaseObservation, type VerifiedOrder } from './model.js';
import { firstPaidTime, reconcilePurchase } from './reconcile.js';

function fixture() {
  const { order, offer } = signedOrderFixture();
  const ports = {
    orders: { read: vi.fn(async () => order) },
    offers: { get: vi.fn(async () => offer) },
    store: { reconcile: vi.fn(async (observation: unknown) => observation) },
  };
  return { order, offer, ports };
}
/** As Shopify reports every order: without a country or Market. */
function unlocated() {
  const { offer, ports, ...rest } = fixture();
  const order: VerifiedOrder = {
    ...rest.order,
    country: null,
    marketId: null,
    contextVerified: false,
    checkoutOrigin: { creatorAppId: 'gid://shopify/App/77', sourceName: 'web', checkoutTokenDigest: 'a'.repeat(64) },
  };
  return { order, offer, ports: { ...ports, orders: { read: async () => order } } };
}
describe('verified purchase reconciliation', () => {
  it('passes only scoped order identity to independent readers for discovery and inbox reconciliation', async () => {
    const { order, ports } = fixture();
    const identity = {
      shopId: order.shopId,
      installationGeneration: order.installationGeneration,
      orderId: order.orderId,
    };
    for (const metadata of [
      { since: '2026-10-01T00:00:00Z', until: order.observedAt, cursor: 'page-2', claimToken: 'claim-a' },
      { inboxId: 'inbox-a', attempts: 2, claimToken: 'claim-b' },
    ]) {
      await reconcilePurchase({ ...identity, ...metadata }, ports);
      expect(ports.orders.read).toHaveBeenLastCalledWith(identity);
    }
  });

  it('binds a qualified checkout offer to actual merchandise without inventing observed localization', async () => {
    const { order, ports } = fixture();
    order.country = null;
    order.marketId = null;
    order.contextVerified = false;
    const origin = {
      creatorAppId: 'gid://shopify/App/77',
      sourceName: 'web',
      checkoutTokenDigest: 'a'.repeat(64),
    };
    const providerOrder: VerifiedOrder = { ...order, checkoutOrigin: origin };
    const checkout = {
      admit: vi.fn(async () => ({ creatorAppId: origin.creatorAppId, enforcementObservedAt: order.observedAt })),
    };
    const observation = await reconcilePurchase(
      { shopId: order.shopId, installationGeneration: '1', orderId: order.orderId },
      { ...ports, orders: { read: async () => providerOrder }, checkout },
    );
    expect(observation).toMatchObject({
      exception: null,
      firstPaidAt: '2026-10-20T10:00:00.000Z',
      order: { country: null, marketId: null, contextVerified: false },
      bindings: [
        {
          evidence: {
            kind: 'signed_offer_order_match',
            creatorAppId: origin.creatorAppId,
            checkoutTokenDigest: origin.checkoutTokenDigest,
            enforcementObservedAt: order.observedAt,
            checkoutContext: null,
          },
        },
      ],
    });
    providerOrder.orderId = 'gid://shopify/Order/10';
    const second = await reconcilePurchase(
      { shopId: order.shopId, installationGeneration: '1', orderId: providerOrder.orderId },
      { ...ports, orders: { read: async () => providerOrder }, checkout },
    );
    expect(second).toMatchObject({
      exception: null,
      bindings: [{ authorizationSetId: '22222222-2222-4222-8222-222222222222' }],
    });
  });

  it('stores an order without a match when the store check refuses it, and nothing without a certain answer', async () => {
    for (const [error, stored] of [
      [new StoreReleaseError('functions_not_blocking'), 1],
      [new CheckoutUnverifiedError(), 0],
    ] as const) {
      const { order, ports } = unlocated();
      const admit = vi.fn(async () => Promise.reject(error));
      const result = reconcilePurchase(
        { shopId: order.shopId, installationGeneration: '1', orderId: order.orderId },
        { ...ports, checkout: { admit } },
      );
      if (stored) expect(await result).toMatchObject({ bindings: [], exception: 'CHECKOUT_ENFORCEMENT_UNVERIFIED' });
      else await expect(result).rejects.toBe(error);
      expect(ports.store.reconcile).toHaveBeenCalledTimes(stored);
    }
  });

  it('reuses the evidence of an order already matched to the same set, but still verifies its lines', async () => {
    const { order, offer, ports } = unlocated();
    const evidence = {
      kind: 'signed_offer_order_match' as const,
      creatorAppId: 'gid://shopify/App/77',
      checkoutTokenDigest: 'a'.repeat(64),
      enforcementObservedAt: '2026-10-20T10:01:00.000Z',
      checkoutContext: null,
    };
    const matches = { get: vi.fn(async () => evidence) };
    const checkout = { admit: vi.fn(async () => Promise.reject(new CheckoutUnverifiedError())) };
    const read = () =>
      reconcilePurchase(
        { shopId: order.shopId, installationGeneration: '1', orderId: order.orderId },
        { ...ports, checkout, matches },
      );
    expect(await read()).toMatchObject({ exception: null, bindings: [{ evidence }] });
    expect(matches.get).toHaveBeenCalledWith({
      shopId: order.shopId,
      orderId: order.orderId,
      authorizationSetId: offer.authorization.setId,
    });
    required(order.lines[0]).variantId = 'gid://shopify/ProductVariant/9';
    expect(await read()).toMatchObject({ exception: 'ORDER_LINE_MISMATCH', bindings: [] });
    expect(checkout.admit).not.toHaveBeenCalled();
  });

  it('refuses unknown origins, absent or stale enforcement and partial provider context', async () => {
    for (const problem of [
      'missing_origin',
      'pos',
      'missing_token',
      'other_creator',
      'refused',
      'stale',
      'partial_context',
    ]) {
      const { order, ports } = fixture();
      const origin = { creatorAppId: 'gid://shopify/App/77', sourceName: 'web', checkoutTokenDigest: 'a'.repeat(64) };
      const providerOrder: VerifiedOrder = {
        ...order,
        country: null,
        marketId: null,
        contextVerified: false,
        checkoutOrigin: origin,
      };
      if (problem === 'missing_origin') providerOrder.checkoutOrigin = undefined;
      if (problem === 'pos') origin.sourceName = 'pos';
      if (problem === 'missing_token') origin.checkoutTokenDigest = '';
      if (problem === 'other_creator') origin.creatorAppId = 'gid://shopify/App/88';
      if (problem === 'partial_context') providerOrder.country = 'DE';
      const checkout = {
        admit: async () =>
          problem === 'refused'
            ? null
            : {
                creatorAppId: 'gid://shopify/App/77',
                enforcementObservedAt: problem === 'stale' ? '2026-12-31T23:59:00Z' : order.observedAt,
              },
      };
      const observation = await reconcilePurchase(
        { shopId: order.shopId, installationGeneration: '1', orderId: order.orderId },
        { ...ports, orders: { read: async () => providerOrder }, checkout },
      );
      expect(observation, problem).toMatchObject({ bindings: [], exception: expect.any(String) });
    }
  });

  it('checkout admission cannot replace signature, merchandise or observed-context verification', async () => {
    for (const problem of ['variant', 'price', 'carrier', 'provider_context', 'currency']) {
      const { order, ports } = fixture();
      const providerOrder: VerifiedOrder = {
        ...order,
        country: null,
        marketId: null,
        contextVerified: false,
        checkoutOrigin: {
          creatorAppId: 'gid://shopify/App/77',
          sourceName: 'web',
          checkoutTokenDigest: 'a'.repeat(64),
        },
      };
      if (problem === 'variant') required(providerOrder.lines[0]).variantId = 'gid://shopify/ProductVariant/9';
      if (problem === 'price') required(providerOrder.lines[0]).originalUnitPriceMinor = '3000';
      if (problem === 'carrier') required(required(providerOrder.lines[0]).attributes[0]).value = 'invalid';
      if (problem === 'provider_context') {
        providerOrder.contextVerified = true;
        providerOrder.country = 'US';
        providerOrder.marketId = '42';
      }
      if (problem === 'currency') providerOrder.currency = 'USD';
      const checkout = {
        admit: vi.fn(async () => ({ creatorAppId: 'gid://shopify/App/77', enforcementObservedAt: order.observedAt })),
      };
      const observation = await reconcilePurchase(
        { shopId: order.shopId, installationGeneration: '1', orderId: order.orderId },
        { ...ports, orders: { read: async () => providerOrder }, checkout },
      );
      expect(observation, problem).toMatchObject({ bindings: [], exception: expect.any(String) });
      expect(checkout.admit).not.toHaveBeenCalled();
    }
  });
  it('binds the exact renewed set at order creation despite delayed delivery and records Shopify payment', async () => {
    const { ports, offer } = fixture();
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: 'gid://shopify/Order/9' }, ports);
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({
        exception: null,
        firstPaidAt: '2026-10-20T10:00:00.000Z',
        bindings: [
          expect.objectContaining({
            authorizationSetId: offer.authorization.setId,
            quote: offer.quote,
            lines: [
              expect.objectContaining({ orderLineId: 'line-0', quantity: 1 }),
              expect.objectContaining({ orderLineId: 'line-1', quantity: 2 }),
            ],
          }),
        ],
      }),
    );
  });
  it.each([
    [
      'pre-discount base-price fallback',
      (order: VerifiedOrder) => {
        order.lines = order.lines.map((line) => ({ ...line, originalUnitPriceMinor: '2000' }));
      },
      'ORDER_LINE_MISMATCH',
    ],
    [
      'unverified market context',
      (order: VerifiedOrder) => {
        order.contextVerified = false;
        order.marketId = null;
      },
      'CONTEXT_UNVERIFIED',
    ],
    [
      'different independently observed market',
      (order: VerifiedOrder) => {
        order.marketId = '43';
      },
      'ORDER_CONTEXT_MISMATCH',
    ],
    [
      'subscription purchase',
      (order: VerifiedOrder) => {
        order.lines = order.lines.map((line) => ({ ...line, sellingPlanId: 'subscription' }));
      },
      'ORDER_LINE_MISMATCH',
    ],
    [
      'duplicate physical index',
      (order: VerifiedOrder) => {
        order.lines = order.lines.map((line) => ({ ...line, attributes: required(order.lines[0]).attributes }));
      },
      'ORDER_LINE_MISMATCH',
    ],
    [
      'marker with no carrier',
      (order: VerifiedOrder) => {
        order.lines = order.lines.map((line) => ({
          ...line,
          attributes: line.attributes.filter((attribute) => attribute.key !== '_insignia_line_v3'),
        }));
      },
      'INVALID_ORDER_CARRIERS',
    ],
  ] as const)('records %s as an explicit unbound exception', async (_label, change, expected) => {
    const { order, ports } = fixture();
    change(order);
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports);
    expect(ports.store.reconcile).toHaveBeenCalledWith(expect.objectContaining({ exception: expected, bindings: [] }));
  });
  const sale = (occurredAt: string | null, change: Partial<VerifiedOrder['transactions'][number]> = {}) => ({
    transactionId: `sale-${occurredAt}`,
    kind: 'SALE',
    status: 'SUCCESS',
    occurredAt,
    amountMinor: '4550',
    currency: 'EUR',
    ...change,
  });
  it.each([
    ['PAID', '2026-10-22T10:00:00.000Z'],
    ['AUTHORIZED', null],
    ['PENDING', null],
    ['PARTIALLY_PAID', null],
    ['EXPIRED', null],
    ['VOIDED', null],
    ['PARTIALLY_REFUNDED', null],
    ['REFUNDED', null],
    ['UNKNOWN', null],
    ['A_NEW_STATUS', null],
  ])('takes only Shopify’s PAID as paid: %s', async (financialStatus, expected) => {
    const { order, ports } = fixture();
    order.financialStatus = financialStatus;
    order.transactions = [sale('2026-10-22T10:00:00.000Z', { amountMinor: '9100' })];
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports);
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({ exception: null, bindings: [expect.anything()], firstPaidAt: expected }),
    );
  });
  it.each<[string, VerifiedOrder['transactions'], string]>([
    ['one payment', [sale('2026-10-21T10:00:00.000Z')], '2026-10-21T10:00:00.000Z'],
    [
      'two payments, as a card and a gift card',
      [sale('2026-10-20T10:00:02.000Z'), sale('2026-10-20T10:00:01.000Z')],
      '2026-10-20T10:00:02.000Z',
    ],
    [
      'five payments, in any order',
      ['23', '21', '25', '22', '24'].map((day) =>
        sale(`2026-10-${day}T10:00:00.000Z`, { kind: 'CAPTURE', amountMinor: '1' }),
      ),
      '2026-10-25T10:00:00.000Z',
    ],
    [
      'a payment and a refund at the same time',
      [sale('2026-10-21T10:00:00.000Z'), sale('2026-10-21T10:00:00.000Z', { kind: 'REFUND' })],
      '2026-10-21T10:00:00.000Z',
    ],
    [
      'later transactions that paid nothing',
      [
        sale('2026-10-21T10:00:00.000Z'),
        sale('2026-10-22T10:00:00.000Z', { kind: 'REFUND' }),
        sale('2026-10-22T10:00:00.000Z', { kind: 'AUTHORIZATION' }),
        sale('2026-10-22T10:00:00.000Z', { status: 'FAILURE' }),
      ],
      '2026-10-21T10:00:00.000Z',
    ],
    ['no payment', [], '2026-10-20T10:00:00.000Z'],
    ['a payment without a time', [sale(null)], '2026-10-20T10:00:00.000Z'],
    ['an unreadable time', [sale('soon')], '2026-10-20T10:00:00.000Z'],
    ['a payment two hours before the order', [sale('2026-10-20T08:00:00.000Z')], '2026-10-20T10:00:00.000Z'],
    ['a payment after the read', [sale('2099-01-01T00:00:00.000Z')], 'observedAt'],
  ])('dates a PAID order, never flags it: %s', async (_label, transactions, expected) => {
    const { order, ports } = fixture();
    order.transactions = transactions;
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports);
    const observation = ports.store.reconcile.mock.calls[0]?.[0] as PurchaseObservation;
    expect(observation).toMatchObject({ exception: null, bindings: [expect.anything()] });
    expect(Date.parse(observation.firstPaidAt ?? '')).toBe(
      Date.parse(expected === 'observedAt' ? order.observedAt : expected),
    );
  });
  it('never throws on an order whose own dates cannot be read', () => {
    const { order } = fixture();
    order.transactions = [sale('2026-10-21T10:00:00.000Z')];
    expect(firstPaidTime({ ...order, createdAt: 'unknown' })).toBe('unknown');
    expect(firstPaidTime({ ...order, observedAt: 'unknown' })).toBe(order.createdAt);
  });
  it('refuses incomplete or wrong-tenant independently fetched facts before durable mutation', async () => {
    const { order, ports } = fixture();
    order.shopId = 'other';
    await expect(
      reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports),
    ).rejects.toThrow('ORDER_OWNERSHIP_MISMATCH');
    expect(ports.store.reconcile).not.toHaveBeenCalled();
  });
  it('retains verified economic and first-paid facts while tombstoning expired production detail', async () => {
    const { order, ports, offer } = fixture();
    offer.payloadExpiresAt = '2026-12-01T00:00:00.000Z';
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports);
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({
        exception: null,
        firstPaidAt: '2026-10-20T10:00:00.000Z',
        bindings: [
          expect.objectContaining({
            designPayload: null,
            payloadCollectedAt: offer.payloadCollectedAt,
            payloadExpiresAt: offer.payloadExpiresAt,
            quote: offer.quote,
          }),
        ],
      }),
    );
  });
  it('reconciles a delayed successful payment after detail erasure without renewing its collection deadline', async () => {
    const { order, ports, offer } = fixture();
    offer.designPayload = null;
    offer.payloadExpiresAt = '2026-10-28T10:00:00.000Z';
    order.transactions = [{ ...required(order.transactions[0]), occurredAt: '2026-12-01T10:00:00.000Z' }];
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports);
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({
        exception: null,
        firstPaidAt: '2026-12-01T10:00:00.000Z',
        bindings: [expect.objectContaining({ designPayload: null, payloadExpiresAt: '2026-10-28T10:00:00.000Z' })],
      }),
    );
  });
  it('rejects an order created after the historical signer was revoked', async () => {
    const { order, ports, offer } = fixture();
    offer.keyRevokedAt = '2026-10-20T09:00:00.000Z';
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports);
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({ exception: 'AUTHORIZATION_REVOKED_AT_PURCHASE', bindings: [] }),
    );
  });
  it('preserves an order made before revocation when delivery or payment arrives later', async () => {
    const { order, ports, offer } = fixture();
    offer.keyRevokedAt = '2026-10-21T09:00:00.000Z';
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports);
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({
        exception: null,
        bindings: [expect.objectContaining({ quoteId: offer.quote.quoteId })],
      }),
    );
  });
  it('binds a prior-installation order and delayed payment under a currently authenticated reinstall, with the design while it is kept', async () => {
    const { order, ports, offer } = fixture();
    order.installationGeneration = '2';
    order.transactions = [{ ...required(order.transactions[0]), occurredAt: '2026-12-01T10:00:00.000Z' }];
    offer.installationWindow.deactivatedAt = '2026-10-21T00:00:00.000Z';
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '2', orderId: order.orderId }, ports);
    expect(ports.offers.get).toHaveBeenCalledWith(expect.objectContaining({ installationGeneration: '2' }));
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({
        exception: null,
        firstPaidAt: '2026-12-01T10:00:00.000Z',
        bindings: [expect.objectContaining({ quote: offer.quote, designPayload: offer.designPayload })],
      }),
    );
  });
  it('never admits a prior-installation order through the current installation checkout enforcement', async () => {
    const { order, ports, offer } = fixture();
    order.installationGeneration = '2';
    order.country = null;
    order.marketId = null;
    order.contextVerified = false;
    order.checkoutOrigin = {
      creatorAppId: 'gid://shopify/App/77',
      sourceName: 'web',
      checkoutTokenDigest: 'a'.repeat(64),
    };
    offer.installationWindow.deactivatedAt = '2026-10-21T00:00:00.000Z';
    const checkout = {
      admit: vi.fn(async () => ({ creatorAppId: 'gid://shopify/App/77', enforcementObservedAt: order.observedAt })),
    };
    await reconcilePurchase(
      { shopId: 'shop', installationGeneration: '2', orderId: order.orderId },
      { ...ports, checkout },
    );
    expect(checkout.admit).not.toHaveBeenCalled();
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({ exception: 'CHECKOUT_ENFORCEMENT_UNVERIFIED', bindings: [] }),
    );
  });
  it('reports the payment beside a prior-installation admission refusal, still without admitting the offer (#818)', async () => {
    const { order, ports, offer } = fixture();
    order.installationGeneration = '2';
    order.country = null;
    order.marketId = null;
    order.contextVerified = false;
    order.checkoutOrigin = {
      creatorAppId: 'gid://shopify/App/77',
      sourceName: 'web',
      checkoutTokenDigest: 'a'.repeat(64),
    };
    order.transactions = [{ ...required(order.transactions[0]), occurredAt: null }];
    offer.installationWindow.deactivatedAt = '2026-10-21T00:00:00.000Z';
    const checkout = {
      admit: vi.fn(async () => ({ creatorAppId: 'gid://shopify/App/77', enforcementObservedAt: order.observedAt })),
    };
    await reconcilePurchase(
      { shopId: 'shop', installationGeneration: '2', orderId: order.orderId },
      { ...ports, checkout },
    );
    expect(checkout.admit).not.toHaveBeenCalled();
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({
        exception: 'CHECKOUT_ENFORCEMENT_UNVERIFIED',
        bindings: [],
        firstPaidAt: order.createdAt,
      }),
    );
  });
  it('does not authorize a new order using an old installation after deactivation', async () => {
    const { order, ports, offer } = fixture();
    order.installationGeneration = '2';
    offer.installationWindow.deactivatedAt = '2026-10-20T09:00:00.000Z';
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '2', orderId: order.orderId }, ports);
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({ exception: 'INSTALLATION_INACTIVE_AT_PURCHASE', bindings: [] }),
    );
  });
  it('keeps an observation exception when a provider reports a future-created order', async () => {
    const { order, ports } = fixture();
    order.observedAt = '2026-10-19T00:00:00.000Z';
    order.transactions = [];
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports);
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({ exception: 'INVALID_ORDER_TIME', bindings: [] }),
    );
  });
  it.each(['2026-07', '2026-10'] as const)('binds an order Shopify read at Admin API %s', async (version) => {
    const { order, ports } = fixture();
    order.sourceApiVersion = version;
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports);
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({ exception: null, bindings: [expect.anything()], order }),
    );
  });
  it('keeps an observation exception for an order read at an unsupported Admin API version', async () => {
    const { order, ports } = fixture();
    (order as { sourceApiVersion: string }).sourceApiVersion = '2027-01';
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports);
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({ exception: 'UNSUPPORTED_ORDER_BOUNDARY', bindings: [] }),
    );
  });
  it('verifies an edited order in full and saves no payment time for it', async () => {
    const { order, ports } = fixture();
    order.edited = true;
    order.refunds = [
      {
        refundId: 'refund-1',
        occurredAt: '2026-10-22T10:00:00.000Z',
        currency: 'EUR',
        amountMinor: '3034',
        lines: [{ lineId: 'line-0', quantity: 1, amountMinor: '3034' }],
      },
    ];
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports);
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({
        exception: null,
        bindings: [expect.objectContaining({ quoteId: expect.any(String) })],
        firstPaidAt: null,
        order,
      }),
    );
    order.lines = order.lines.map((line, index) =>
      index ? line : { ...line, variantId: 'gid://shopify/ProductVariant/999' },
    );
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports);
    expect(ports.store.reconcile).toHaveBeenLastCalledWith(
      expect.objectContaining({ exception: 'ORDER_LINE_MISMATCH', bindings: [] }),
    );
  });
  it('does not rebind a refunded line using its current remaining quantity', async () => {
    const { order, ports } = fixture();
    order.lines = order.lines.map((line) => ({ ...line, currentQuantity: 0 }));
    await reconcilePurchase({ shopId: 'shop', installationGeneration: '1', orderId: order.orderId }, ports);
    expect(ports.store.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({
        exception: null,
        bindings: [
          expect.objectContaining({
            lines: [expect.objectContaining({ quantity: 1 }), expect.objectContaining({ quantity: 2 })],
          }),
        ],
      }),
    );
  });
});
