import {
  BuyerAcceptedCartSchema,
  BuyerProposalRequestSchema,
  BuyerProposalSchema,
  CustomerArtworkPublicViewSchema,
  PurchaseViewSchema,
} from '@insignia/contracts';
import type { DurableCore, PurchaseRecord } from '@insignia/database';

type Mutable<T> = T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> } : T;

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { type TestContext, test } from 'node:test';
import {
  type ArtworkManifest,
  type ArtworkRecord,
  type ArtworkScope,
  type ArtworkStorage,
  createCustomerArtworkLinks,
  type PurchaseObservation,
  type PurchasePorts,
  reconcilePurchase as reconcile,
  type VerifiedOrder,
} from '@insignia/application';
import { createPurchaseRepository } from '../../../packages/database/dist/repositories/purchase.js';
import { createCustomerArtworkViewReader } from '../src/server/customer-artwork/view.ts';
import { handlePurchaseRequest } from '../src/server/purchase/http.ts';
import { createPurchaseServices } from '../src/server/purchase/service.ts';
import { coreFixture, record, required } from './http-fixtures.mts';
import { fixture } from './support/buyer-fixture.mts';

async function reconcilePurchase(
  input: Parameters<typeof reconcile>[0],
  ports: Omit<PurchasePorts, 'store'> & {
    store: { reconcile(observation: PurchaseObservation): Promise<PurchaseRecord | { kind: 'not_customized' }> };
  },
): Promise<PurchaseRecord> {
  let persisted: PurchaseRecord | { kind: 'not_customized' } | undefined;
  await reconcile(input, {
    ...ports,
    store: {
      reconcile: async (observation) => {
        persisted = await ports.store.reconcile(observation);
        return persisted;
      },
    },
  });
  assert.ok(persisted && 'purchaseId' in persisted, 'expected actual persisted purchase');
  return persisted;
}

const database = process.env.DATABASE_URL;
/** Artwork that was uploaded and passed its inspection. */
async function usableArtwork(core: DurableCore, scope: ArtworkScope, ownerHash: string) {
  const assetId = randomUUID();
  const now = new Date();
  const uploadRecord: ArtworkRecord = {
    assetId,
    shopId: scope.shopId,
    installationGeneration: scope.installationGeneration,
    ownerKind: scope.kind,
    ownerHash,
    declaredMime: 'image/png',
    declaredBytes: 68,
    state: 'UPLOADING',
    quarantineKey: `synthetic/${assetId}`,
    originalKey: `originals/${assetId}`,
    previewKey: `previews/${assetId}`,
    collectedAt: now,
    uploadUntil: new Date(+now + 300000),
    expiresAt: new Date(+now + 3600000),
    claimId: null,
    manifest: null,
    rejection: null,
  };
  await core.artwork.create(uploadRecord);
  await core.artwork.complete(scope, assetId, now);
  const claimId = randomUUID();
  assert.ok(await core.artwork.claim(assetId, claimId, now, new Date(+now + 360000)));
  const manifest: ArtworkManifest = {
    version: 'm6-inspection-v1',
    mimeType: 'image/png',
    byteLength: 68,
    sha256: 'c'.repeat(64),
    width: 1,
    height: 1,
    previewSha256: 'd'.repeat(64),
    previewByteLength: 68,
  };
  await core.artwork.prepare(assetId, claimId, manifest, now);
  await core.artwork.settle(assetId, claimId, now);
  return assetId;
}
async function purchase(t: TestContext, options: { deferred?: boolean } = {}) {
  const f = await fixture(t, {
    representativePricing: true,
    selectedBrowser: options.deferred,
    clock: () => new Date(),
  });
  const body = BuyerProposalRequestSchema.parse(
    options.deferred
      ? {
          ...f.body,
          groups: f.body.groups.map((group) => ({
            ...group,
            design: {
              ...group.design,
              placements: group.design.placements.map((placement) => ({
                ...placement,
                artwork: { kind: 'deferred', intentId: 'retained-slot' },
              })),
            },
          })),
        }
      : structuredClone(f.body),
  );
  required(required(body.groups[0]).variants[0]).quantity = 3;
  const proposed = await f.http('quote-proposals', body);
  assert.equal(proposed.status, 200, await proposed.clone().text());
  const proposal = BuyerProposalSchema.parse(await proposed.json());
  assert.equal(proposal.totalMinor, '9000');
  const acceptedResponse = await f.http(`quote-proposals/${proposal.proposalId}/accept`, {
    capability: f.session.capability,
    hash: proposal.hash,
    idempotencyKey: randomUUID(),
  });
  assert.equal(acceptedResponse.status, 200, await acceptedResponse.clone().text());
  const accepted = BuyerAcceptedCartSchema.parse(await acceptedResponse.json());
  const offer = await f.core.purchases.getOffer({
    shopId: f.shopId,
    installationGeneration: '1',
    quoteId: accepted.quoteId,
    authorizationSetId: accepted.setId,
  });
  assert.ok(offer);
  const order: Mutable<VerifiedOrder> = {
    shopId: f.shopId,
    installationGeneration: '1',
    orderId: `gid://shopify/Order/${BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 14)}`)}`,
    createdAt: new Date(+f.now() + 1000).toISOString(),
    updatedAt: new Date(+f.now() + 2000).toISOString(),
    observedAt: new Date(+f.now() + 3000).toISOString(),
    currency: 'EUR',
    country: 'NL',
    marketId: '42',
    contextVerified: true,
    sourceApiVersion: '2026-07',
    complete: true,
    edited: false,
    totalPriceMinor: '9000',
    test: false,
    financialStatus: 'PAID',
    cancelledAt: null,
    lines: accepted.buckets.map((bucket, index) => ({
      lineId: `gid://shopify/LineItem/${index + 100}`,
      productId: f.productId,
      variantId: bucket.variantId,
      quantity: bucket.quantity,
      currentQuantity: bucket.quantity,
      originalUnitPriceMinor: required(offer.quote.economics.lines[index]).unitPriceMinor,
      sellingPlanId: null,
      attributes: Object.entries(bucket.properties).map(([key, value]) => ({ key, value })),
    })),
    transactions: [
      {
        transactionId: 'gid://shopify/OrderTransaction/901',
        kind: 'SALE',
        status: 'SUCCESS',
        occurredAt: new Date(+f.now() + 1500).toISOString(),
        amountMinor: '9000',
        currency: 'EUR',
      },
    ],
    refunds: [],
  };
  const ports = {
    orders: { read: async () => structuredClone(order) },
    offers: { get: (input: Parameters<PurchasePorts['offers']['get']>[0]) => f.core.purchases.getOffer(input) },
    store: { reconcile: (observation: PurchaseObservation) => f.core.purchases.reconcile(observation) },
  };
  const actor = {
    shop: 'synthetic.myshopify.com',
    shopId: 'gid://shopify/Shop/1',
    installationId: 'actual',
    tenantShopId: f.shopId,
    installationGeneration: '1',
    staffId: 'owner',
    sessionId: 'verified',
    expiresAtMs: Date.now() + 60000,
    canRead: true,
    canEdit: true,
    isAccountOwner: true,
    canReadArtwork: true,
    canUploadArtwork: true,
    canReadOrders: true,
  };
  let currentActor = actor;
  const presigns: Parameters<ArtworkStorage['presignRead']>[0][] = [];
  const services = createPurchaseServices({
    core: f.core,
    appOrigin: 'https://app.example.test',
    authenticate: async () => currentActor,
    clock: f.now,
    storage: {
      presignRead: async (input) => {
        presigns.push(input);
        return `https://private.example/${encodeURIComponent(input.key)}`;
      },
    },
  });
  const http = (route = '', data: unknown = undefined, method = data === undefined ? 'GET' : 'POST') =>
    handlePurchaseRequest(
      new Request(`https://app.example.test/api/purchases/v1/${route}`, {
        method,
        headers: {
          Authorization: 'Bearer independently-verified-owner',
          Origin: 'https://app.example.test',
          ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      }),
      services,
      route.split('?')[0],
    );
  return {
    ...f,
    quoteHttp: f.http,
    order,
    offer,
    accepted,
    ports,
    actor,
    services,
    http,
    presigns,
    asActor: (value: typeof actor) => {
      currentActor = value;
    },
  };
}

test('an order placed with a set renewed for another country binds, and records that country', {
  skip: !database,
}, async (t) => {
  const f = await purchase(t);
  const { quoteId } = f.accepted;
  const response = await f.quoteHttp(`quotes/${quoteId}/renew`, {
    ...f.body,
    country: 'DE',
    marketId: '7',
    idempotencyKey: randomUUID(),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const renewed = BuyerAcceptedCartSchema.parse(await response.json());
  f.order.lines = f.order.lines.map((line, index) => ({
    ...line,
    attributes: Object.entries(required(renewed.buckets[index]).properties).map(([key, value]) => ({ key, value })),
  }));
  f.order.country = 'DE';
  f.order.marketId = '7';
  const result = await reconcilePurchase(
    { shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId },
    f.ports,
  );
  const binding = required(result.bindings[0]);
  assert.equal(required(result.observations.at(-1)).exception, null);
  assert.equal(binding.authorizationSetId, renewed.setId);
  const { country, marketId, economics } = record(binding.economics);
  assert.deepEqual({ country, marketId }, { country: 'DE', marketId: '7' });
  assert.equal(record(economics).marketContext, 'NL:42', 'the accepted quote is recorded as it was accepted');
});

test('actual quote/signing/PG purchase authority is independent from cart confirmation and supports distinct orders and refunds', {
  skip: !database,
}, async (t) => {
  const f = await purchase(t);
  assert.deepEqual(
    await f.core.purchases.list({ shopId: f.shopId, installationGeneration: '1', kind: 'merchant' }),
    [],
  );
  await f.http('quote-proposals'); // No private request can create an order from a browser quote hint.
  const result = await reconcilePurchase(
    { shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId },
    f.ports,
  );
  assert.equal(result.bindings.length, 1);
  assert.equal(result.firstPaidAt, required(f.order.transactions[0]).occurredAt);
  const response = await f.http(result.purchaseId);
  assert.equal(response.status, 200, await response.clone().text());
  const view = PurchaseViewSchema.parse(await response.json());
  assert.equal(view.originalTotalMinor, '9000');
  assert.equal(view.isTest, false);
  assert.equal(required(view.groups[0]).configRevisionId, f.group.configRevisionId);
  assert.equal(required(required(view.groups[0]).variants[0]).quantity, 3);
  // A whole-set order: ordered-line design vectors equal the accepted physical groups exactly.
  assert.deepEqual(
    view.groups.map(({ index, productId, configRevisionId, variants }) => ({
      index,
      productId,
      configRevisionId,
      variants,
    })),
    f.offer.quote.physicalGroups.map(({ productId, configRevisionId, variants }, index) => ({
      index,
      productId,
      configRevisionId,
      variants,
    })),
  );
  assert.equal(
    view.lines.reduce((sum, line) => sum + BigInt(line.unitPriceMinor) * BigInt(line.quantity), 0n),
    9000n,
  );
  assert.equal(view.artworkState, 'READY');
  assert.equal(
    (await reconcilePurchase({ shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId }, f.ports))
      .purchaseId,
    result.purchaseId,
  );
  f.order.orderId = `${f.order.orderId}1`;
  const second = await reconcilePurchase(
    { shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId },
    f.ports,
  );
  assert.notEqual(second.purchaseId, result.purchaseId);
  f.order.financialStatus = 'PARTIALLY_REFUNDED';
  f.order.updatedAt = new Date(+f.now() + 4000).toISOString();
  f.order.observedAt = new Date(+f.now() + 5000).toISOString();
  f.order.refunds = [
    {
      refundId: 'gid://shopify/Refund/999',
      occurredAt: new Date(+f.now() + 3500).toISOString(),
      currency: 'EUR',
      amountMinor: '3000',
      lines: [{ lineId: required(f.order.lines[0]).lineId, quantity: 1, amountMinor: '3000' }],
    },
  ];
  const refunded = await reconcilePurchase(
    { shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId },
    f.ports,
  );
  assert.equal(refunded.firstPaidAt, second.firstPaidAt);
  assert.equal(required(refunded.refunds[0]).amountMinor, '3000');
  assert.equal(record(record(required(refunded.bindings[0]).economics).economics).totalMinor, '9000');
  let statements = 0;
  const countedPurchases = createPurchaseRepository(
    f.db.withPlugin({
      transformQuery({ node }) {
        statements++;
        return node;
      },
      async transformResult({ result }) {
        return result;
      },
    }),
  );
  const countedList = createPurchaseServices({
    core: coreFixture({ purchases: countedPurchases }),
    appOrigin: 'https://app.example.test',
    authenticate: async () => f.actor,
    clock: f.now,
  });
  assert.equal((await countedList.list(f.actor, { limit: 1, before: null })).items.length, 1);
  const oneOrderStatements = statements;
  statements = 0;
  const listed = await countedList.list(f.actor, { limit: 20, before: null });
  t.diagnostic(
    `Orders with ready artwork used ${oneOrderStatements} SQL statements for one row and ${statements} for two`,
  );
  assert.ok(statements <= oneOrderStatements, 'hydration and artwork authorization should be page-batched');
  assert.equal(listed.items.length, 2);
  for (const item of listed.items) {
    assert.equal(item.artworkState, 'READY');
    const placement = required(required(item.groups[0]).placements[0]);
    assert.equal(placement.currentAssetId, required(f.group.design.placements[0]).artwork.revisionId);
    assert.equal(placement.expired, false);
    assert.ok(placement.currentExpiresAt);
    assert.equal(item.refunds.length, item.purchaseId === second.purchaseId ? 1 : 0);
  }
  const original = await f.http(
    `${result.purchaseId}/artwork/${required(f.group.design.placements[0]).artwork.revisionId}/download`,
  );
  assert.equal(original.status, 200, await original.clone().text());
  assert.match(required(required(f.presigns.at(-1)).downloadFilename), /\.png$/);
  const metadataRoute = `${result.purchaseId}/artwork/${required(f.group.design.placements[0]).artwork.revisionId}/download`;
  const metadata = await handlePurchaseRequest(
    new Request(`https://app.example.test/api/purchases/v1/${metadataRoute}?metadata=1`, {
      headers: { Authorization: 'Bearer independently-verified-owner' },
    }),
    f.services,
    metadataRoute,
  );
  const originalMetadata = record(await metadata.json());
  assert.equal(originalMetadata.contentType, 'image/png');
  assert.match(String(originalMetadata.sha256), /^[a-f0-9]{64}$/);
  assert.equal(typeof originalMetadata.byteLength, 'number');
  const available = await f.core.purchases.list(
    { shopId: f.shopId, installationGeneration: '1', kind: 'merchant' },
    { artwork: 'complete', sort: 'date-desc', limit: 50 },
  );
  assert.ok(
    available.some((entry) => entry?.purchaseId === result.purchaseId),
    'server artwork filter must agree with the real retained original',
  );
  const unavailable = await f.core.purchases.list(
    { shopId: f.shopId, installationGeneration: '1', kind: 'merchant' },
    { artwork: 'needed', sort: 'date-desc', limit: 50 },
  );
  assert.equal(
    unavailable.some((entry) => entry?.purchaseId === result.purchaseId),
    false,
  );
  assert.equal(
    required(f.presigns.at(-1)).key,
    `synthetic/${required(f.group.design.placements[0]).artwork.revisionId}/o`,
  );
});

test('merchant HTTP rejects forged tenant/body/origin and foreign asset; verified provenance attaches with CAS; a locked order stays locked', {
  skip: !database,
}, async (t) => {
  const f = await purchase(t);
  const result = await reconcilePurchase(
    { shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId },
    f.ports,
  );
  f.asActor({ ...f.actor, canReadOrders: false });
  assert.equal((await f.http(result.purchaseId)).status, 403);
  f.asActor(f.actor);
  assert.equal(
    (
      await f.http(`${result.purchaseId}/artwork`, {
        expectedVersion: 0,
        groupIndex: 0,
        placementId: 'front',
        assetId: required(f.group.design.placements[0]).artwork.revisionId,
        shopId: 'forged',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.http(`${result.purchaseId}/artwork`, {
        expectedVersion: 0,
        groupIndex: 0,
        placementId: 'front',
        assetId: required(f.group.design.placements[0]).artwork.revisionId,
      })
    ).status,
    410,
  );
  const badOrigin = await handlePurchaseRequest(
    new Request(`https://app.example.test/api/purchases/v1/${result.purchaseId}/artwork`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer verified',
        Origin: 'https://elsewhere.example',
        'Content-Type': 'application/json',
      },
      body: '{}',
    }),
    f.services,
    `${result.purchaseId}/artwork`,
  );
  assert.equal(badOrigin.status, 403);
  const scope: ArtworkScope = { shopId: f.shopId, installationGeneration: '1', kind: 'merchant' };
  const assetId = await usableArtwork(f.core, scope, 'a'.repeat(64));
  const command = { expectedVersion: 0, groupIndex: 0, placementId: 'front', assetId };
  const attached = await f.http(`${result.purchaseId}/artwork?pixels=1`, command);
  assert.equal(attached.status, 200, await attached.clone().text());
  const view = PurchaseViewSchema.parse(await attached.json());
  assert.equal(view.artworkVersion, 1);
  assert.equal(required(required(view.groups[0]).placements[0]).currentAssetId, assetId);
  // The size of the new file, only for a page that asks.
  assert.deepEqual(required(required(view.groups[0]).placements[0]).pixels, { width: 1, height: 1 });
  assert.equal((await (await f.http(result.purchaseId)).text()).includes('"pixels"'), false);
  assert.equal(
    record(required(required(view.groups[0]).placements[0]).originalArtwork).revisionId,
    required(f.group.design.placements[0]).artwork.revisionId,
  );
  assert.equal((await f.http(`${result.purchaseId}/artwork`, command)).status, 409);
  // Merchants could lock artwork before; those orders stay locked.
  await f.pool.query(
    "INSERT INTO purchase_artwork_events(event_id,shop_id,installation_generation,purchase_id,version,kind) VALUES(gen_random_uuid(),$1,1,$2::uuid,2,'LOCK')",
    [f.shopId, result.purchaseId],
  );
  assert.equal((await (await f.http(result.purchaseId)).json()).artworkState, 'ARTWORK_LOCKED');
  const listed = required((await f.services.list(f.actor, { limit: 20, before: null })).items[0]);
  assert.equal(listed.artworkState, 'ARTWORK_LOCKED');
  assert.equal(required(required(listed.groups[0]).placements[0]).currentAssetId, assetId);
  assert.equal((await f.http(`${result.purchaseId}/artwork`, { ...command, expectedVersion: 2 })).status, 409);
  assert.equal((await f.http(`${result.purchaseId}/artwork/${randomUUID()}/download`)).status, 410);
  const recorded = required(await f.core.purchases.get(scope, result.purchaseId)).bindings;
  f.order.edited = true;
  f.order.updatedAt = new Date(+f.now() + 8000).toISOString();
  f.order.observedAt = new Date(+f.now() + 9000).toISOString();
  await reconcilePurchase({ shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId }, f.ports);
  // Staff edited it, every line is still there: the recorded purchase stays, without an order to review.
  const edited = required(await f.core.purchases.get(scope, result.purchaseId));
  assert.equal(edited.observations[0]?.exception, 'ORDER_EDITED');
  assert.deepEqual(edited.bindings, recorded);
  assert.deepEqual((await f.http(result.purchaseId).then((r) => r.json())).exceptions, []);
  f.order.lines = f.order.lines.map((line) => ({ ...line, variantId: 'gid://shopify/ProductVariant/999' }));
  f.order.updatedAt = new Date(+f.now() + 10000).toISOString();
  f.order.observedAt = new Date(+f.now() + 11000).toISOString();
  await reconcilePurchase({ shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId }, f.ports);
  const changed = await f.http(result.purchaseId).then((r) => r.json());
  assert.deepEqual(changed.exceptions, ['UNSUPPORTED_ORDER_EDIT']);
  assert.deepEqual(required(await f.core.purchases.get(scope, result.purchaseId)).bindings, recorded);
});

test('HTTP projection never restores original artwork when an expired replacement is masked before cleanup', {
  skip: !database,
}, async (t) => {
  const f = await purchase(t);
  const result = await reconcilePurchase(
    { shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId },
    f.ports,
  );
  const scope: ArtworkScope = { shopId: f.shopId, installationGeneration: '1', kind: 'merchant' };
  const stored = await f.core.purchases.get(scope, result.purchaseId);
  // Repository reads mask expired ATTACH identities before physical cleanup sets erasedAt.
  const readback: PurchaseRecord = {
    ...required(stored),
    artworkState: 'ERASED',
    artworkVersion: 1,
    artworkEvents: [
      {
        eventId: randomUUID(),
        version: 1,
        kind: 'ATTACH',
        groupIndex: null,
        placementId: null,
        assetId: null,
        expiresAt: new Date(+f.now() - 1).toISOString(),
        erasedAt: null,
      },
    ],
  };
  const services = createPurchaseServices({
    core: coreFixture({ ...f.core, purchases: { ...f.core.purchases, get: async () => readback } }),
    appOrigin: 'https://app.example.test',
    authenticate: async () => f.actor,
    clock: f.now,
  });
  const response = await handlePurchaseRequest(
    new Request(`https://app.example.test/api/purchases/v1/${result.purchaseId}`, {
      headers: { Authorization: 'Bearer verified' },
    }),
    services,
    result.purchaseId,
  );
  assert.equal(response.status, 200, await response.clone().text());
  const view = PurchaseViewSchema.parse(await response.json());
  assert.equal(view.artworkState, 'ERASED');
  assert.equal(required(required(view.groups[0]).placements[0]).currentAssetId, null);
});

test('after a reinstall an order keeps its designs, and says so only when the uninstall deleted them', {
  skip: !database,
}, async (t) => {
  const f = await purchase(t);
  const result = await reconcilePurchase(
    { shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId },
    f.ports,
  );
  assert.equal((await f.services.get(f.actor, result.purchaseId))?.erasedByUninstall, undefined);
  await f.pool.query('UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=$1', [
    f.shopId,
  ]);
  await f.pool.query('INSERT INTO installation_generations(shop_id,generation) VALUES($1,2)', [f.shopId]);
  await f.pool.query('UPDATE shops SET current_generation=2 WHERE shop_id=$1', [f.shopId]);
  const read = (clock: () => Date) =>
    createPurchaseServices({
      core: f.core,
      appOrigin: 'https://app.example.test',
      authenticate: async () => f.actor,
      clock,
    }).get({ ...f.actor, installationGeneration: '2', expiresAtMs: +clock() + 60_000 }, result.purchaseId);
  const kept = required(await read(f.now));
  assert.equal(kept.groups.length, 1);
  assert.equal(kept.erasedByUninstall, undefined);
  assert.equal(kept.canShareCustomerArtwork, false, 'a customer link belongs to one installation');
  // The store stayed uninstalled for longer than its order data is kept.
  await f.pool.query(
    "UPDATE installation_generations SET activated_at=activated_at-interval '73 hours',deactivated_at=deactivated_at-interval '73 hours' WHERE shop_id=$1 AND generation=1",
    [f.shopId],
  );
  const view = required(await read(f.now));
  assert.equal(view.groups.length, 0);
  assert.equal(view.erasedByUninstall, true);
  assert.equal((await read(() => new Date(+f.now() + 5 * 365 * 86_400_000)))?.erasedByUninstall, undefined);
  await f.pool.query(
    'UPDATE purchase_design_payloads SET payload=NULL,erased_at=clock_timestamp() WHERE purchase_id=$1::uuid',
    [result.purchaseId],
  );
  assert.equal((await read(f.now))?.erasedByUninstall, true, 'the cleanup after the uninstall');
  await f.pool.query(
    'UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=$1 AND generation=1',
    [f.shopId],
  );
  assert.equal((await read(f.now))?.erasedByUninstall, undefined, 'a customer erasure before the uninstall');
  await f.pool.query(
    "UPDATE installation_generations SET deactivated_at=deactivated_at-interval '73 hours' WHERE shop_id=$1 AND generation=1",
    [f.shopId],
  );
  assert.equal((await read(f.now))?.erasedByUninstall, true);
  const client = await f.pool.connect();
  try {
    // A fence without the customer's own request, which this test does not need.
    await client.query("SET session_replication_role='replica'");
    await client.query(
      'INSERT INTO customer_order_erasure_fences(shop_id,order_id,source_inbox_id) SELECT shop_id,order_id,gen_random_uuid() FROM purchase_orders WHERE purchase_id=$1::uuid',
      [result.purchaseId],
    );
    assert.equal((await read(f.now))?.erasedByUninstall, undefined, 'a customer erasure after the uninstall');
    // The erasure of the store fences each of its orders too.
    await client.query(
      'INSERT INTO shop_privacy_fences(shop_id,installation_generation,source_inbox_id) VALUES($1,1,gen_random_uuid())',
      [f.shopId],
    );
  } finally {
    client.release(true);
  }
  assert.equal((await read(f.now))?.erasedByUninstall, true, 'the erasure of the store, then a quick reinstall');
});

/** What the production order reader reports for an order that staff made from a draft. */
const fromDraft = {
  country: null,
  marketId: null,
  contextVerified: false,
  checkoutOrigin: {
    creatorAppId: 'gid://shopify/App/1354745',
    sourceName: 'shopify_draft_order',
    checkoutTokenDigest: 'a'.repeat(64),
  },
} satisfies Partial<VerifiedOrder>;
const admitted = {
  admit: async ({ order }: { order: VerifiedOrder }) => ({
    creatorAppId: String(order.checkoutOrigin?.creatorAppId),
    enforcementObservedAt: order.observedAt,
  }),
};

test('a draft order recorded with an exception gets its design on its next read, at the price staff agreed', {
  skip: !database,
}, async (t) => {
  const f = await purchase(t);
  const [line] = f.order.lines;
  Object.assign(f.order, fromDraft, {
    lines: [{ ...required(line), quantity: 2, currentQuantity: 2, originalUnitPriceMinor: '2500' }],
    totalPriceMinor: '5000',
    transactions: [],
    financialStatus: 'PENDING',
  });
  // As a server from before this rule recorded it.
  const refused = await f.core.purchases.reconcile({
    order: structuredClone(f.order),
    bindings: [],
    exception: 'ORDER_LINE_MISMATCH',
    firstPaidAt: null,
  });
  assert('purchaseId' in refused);
  // Any change to the order in Shopify makes discovery and the webhook read it again.
  f.order.updatedAt = new Date(+f.now() + 4000).toISOString();
  f.order.observedAt = new Date(+f.now() + 5000).toISOString();
  const result = await reconcilePurchase(
    { shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId },
    { ...f.ports, checkout: admitted },
  );
  assert.equal(result.purchaseId, refused.purchaseId);
  const view = required(await f.services.get(f.actor, result.purchaseId));
  assert.deepEqual(view.exceptions, []);
  assert.equal(view.artworkState, 'READY');
  assert.equal(view.originalTotalMinor, '5000');
  assert.deepEqual(
    view.lines.map(({ quantity, unitPriceMinor }) => [quantity, unitPriceMinor]),
    [[2, '2500']],
  );
  assert.equal(required(required(view.groups[0]).variants[0]).quantity, 2, 'production makes the ordered quantity');
  assert.equal(view.recordedWithoutDesign, undefined);
  assert.equal(view.priceDiffers, true);
});

test('a draft approved after its design was deleted says what to do and keeps the order lines', {
  skip: !database,
}, async (t) => {
  const f = await purchase(t);
  const approvedAt = new Date(+new Date(f.offer.payloadExpiresAt) + 86_400_000).toISOString();
  Object.assign(f.order, fromDraft, {
    createdAt: approvedAt,
    updatedAt: approvedAt,
    observedAt: approvedAt,
    transactions: [],
  });
  const result = await reconcilePurchase(
    { shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId },
    { ...f.ports, checkout: admitted },
  );
  const view = required(await f.services.get(f.actor, result.purchaseId));
  assert.deepEqual(view.exceptions, []);
  assert.deepEqual(view.groups, []);
  assert.equal(view.lines.length, f.order.lines.length);
  assert.equal(view.artworkState, 'ERASED');
  assert.equal(view.canShareCustomerArtwork, false);
  assert.equal(view.recordedWithoutDesign, true);
  assert.equal(view.priceDiffers, undefined);
});

test('an order created in time but first matched after its design was deleted says what to do; one erased later does not', {
  skip: !database,
}, async (t) => {
  const f = await purchase(t);
  const observedAt = new Date(+new Date(f.offer.payloadExpiresAt) + 86_400_000).toISOString();
  Object.assign(f.order, { updatedAt: observedAt, observedAt });
  const result = await reconcilePurchase(
    { shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId },
    f.ports,
  );
  assert.equal((await f.services.get(f.actor, result.purchaseId))?.recordedWithoutDesign, true);
  // A design that was stored with its order and erased later is not one the order never had.
  f.order.orderId = `${f.order.orderId}1`;
  f.order.observedAt = f.order.updatedAt = new Date(+f.now() + 3000).toISOString();
  const stored = await reconcilePurchase(
    { shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId },
    f.ports,
  );
  await f.pool.query(
    'UPDATE purchase_design_payloads SET payload=NULL,erased_at=clock_timestamp() WHERE purchase_id=$1::uuid',
    [stored.purchaseId],
  );
  const erased = required(await f.services.get(f.actor, stored.purchaseId));
  assert.equal(erased.artworkState, 'ERASED');
  assert.equal(erased.recordedWithoutDesign, undefined);
});

test('an order first read after a reinstall stays without its design (spec §5.5)', {
  skip: !database,
}, async (t) => {
  const f = await purchase(t);
  // What the production order reader reports for every order (packages/shopify/src/orders/read-order.ts).
  Object.assign(f.order, {
    installationGeneration: '2',
    country: null,
    marketId: null,
    contextVerified: false,
    checkoutOrigin: {
      creatorAppId: 'gid://shopify/App/77',
      sourceName: 'web',
      checkoutTokenDigest: 'a'.repeat(64),
    },
  } satisfies Partial<VerifiedOrder>);
  const uninstalledAt = new Date(+new Date(f.order.createdAt) + 500).toISOString();
  await f.pool.query('UPDATE installation_generations SET deactivated_at=$2 WHERE shop_id=$1', [
    f.shopId,
    uninstalledAt,
  ]);
  await f.pool.query('INSERT INTO installation_generations(shop_id,generation,activated_at) VALUES($1,2,$2)', [
    f.shopId,
    uninstalledAt,
  ]);
  await f.pool.query('UPDATE shops SET current_generation=2 WHERE shop_id=$1', [f.shopId]);
  const scope = { shopId: f.shopId, installationGeneration: '2' };
  const offer = await f.core.purchases.getOffer({
    ...scope,
    quoteId: f.accepted.quoteId,
    authorizationSetId: f.accepted.setId,
  });
  assert.ok(offer?.designPayload, 'the design itself is still stored and readable');
  const result = await reconcilePurchase(
    { ...scope, orderId: f.order.orderId },
    { ...f.ports, checkout: { admit: () => assert.fail('the later installation cannot vouch for this checkout') } },
  );
  assert.deepEqual(result.bindings, []);
  assert.equal(result.observations.at(-1)?.exception, 'CHECKOUT_ENFORCEMENT_UNVERIFIED');
  const view = required(
    await f.services.get(
      { ...f.actor, installationGeneration: '2', expiresAtMs: +f.now() + 60_000 },
      result.purchaseId,
    ),
  );
  assert.deepEqual(view.groups, []);
  assert.equal(view.erasedByUninstall, undefined);
});

test('real old Lean purchase issues a working customer link before payment and uses new upload-only frozen read projection', {
  skip: !database,
}, async (t) => {
  const f = await purchase(t, { deferred: true });
  f.order.financialStatus = 'PENDING';
  f.order.transactions = [];
  const persisted = await reconcilePurchase(
    { shopId: f.shopId, installationGeneration: '1', orderId: f.order.orderId },
    f.ports,
  );
  assert.equal(persisted.firstPaidAt, null);
  const links = createCustomerArtworkLinks({
    store: f.core.customerArtwork,
    secret: 'local-only-customer-capability-test-secret',
    appOrigin: 'https://app.example.test',
    clock: f.now,
  });
  const issued = await links.issue(
    { kind: 'merchant', shopId: f.shopId, installationGeneration: '1' },
    { purchaseId: persisted.purchaseId, requestId: randomUUID() },
  );
  const capability = new URLSearchParams(new URL(issued.url).hash.slice(1)).get('capability');
  assert(capability);
  let available = true;
  const reader = createCustomerArtworkViewReader({
    core: f.core,
    links,
    previewImages: async (_scope, target) => {
      assert.equal(target.productId, f.productId);
      assert.equal(target.revisionId, f.group.configRevisionId);
      return Object.fromEntries(available ? [['photo', 'https://frozen.example.test/photo.png']] : []);
    },
    storage: { presignRead: async ({ key }) => `https://private.example/${encodeURIComponent(key)}` },
  });
  const view = CustomerArtworkPublicViewSchema.parse(await reader(capability));
  assert.equal(view.configurations[0]?.selectedSetup, undefined);
  assert.equal(view.configurations[0]?.readProduct?.views[0]?.imageUrl, 'https://frozen.example.test/photo.png');
  assert.deepEqual(view.configurations[0]?.variantIds, ['222']);
  assert.equal(view.slots[0]?.placementId, 'front');
  assert.equal(view.artworkVersion, 0);
  assert.equal(view.configurations[0]?.readProduct?.methods[0]?.amount, '0');
  assert.equal(view.configurations[0]?.readProduct?.views[0]?.placements[0]?.sizes[0]?.prices.print, undefined);
  const merchant = PurchaseViewSchema.parse(await (await f.http(persisted.purchaseId)).json());
  assert.equal(merchant.canShareCustomerArtwork, true);
  available = false;
  const degraded = CustomerArtworkPublicViewSchema.parse(await reader(capability));
  assert.equal(degraded.configurations[0]?.readProduct?.views[0]?.imageUrl, '');
  assert.deepEqual(degraded.configurations[0]?.readProduct?.images, []);
  assert.equal(degraded.slots.length, 1);
  assert.equal(
    (await f.core.purchases.get({ shopId: f.shopId, installationGeneration: '1' }, persisted.purchaseId))
      ?.artworkVersion,
    0,
  );

  // The shopper sends the wrong file, then the right one, until the store takes it.
  assert.equal(view.received, undefined, 'pages from before this field refuse an answer that has it');
  const place = { groupIndex: 0, placementId: 'front' };
  const owner = createHash('sha256').update(capability).digest('hex');
  const send = async (expectedVersion: number) => {
    const assetId = await usableArtwork(
      f.core,
      { shopId: f.shopId, installationGeneration: '1', kind: 'guest', ownerHash: owner },
      owner,
    );
    const answer = await links.attach(capability, { ...place, assetId, expectedVersion, requestId: randomUUID() });
    assert.ok(!('received' in answer));
    return assetId;
  };
  const received = async () => {
    const { slots, received } = CustomerArtworkPublicViewSchema.parse(await reader(capability));
    assert.deepEqual(slots, []);
    return required(required(received)[0]);
  };
  const read = async (assetId: string, action: string) => {
    const route = `${persisted.purchaseId}/artwork/${assetId}/${action}`;
    return handlePurchaseRequest(
      new Request(`https://app.example.test/api/purchases/v1/${route}`, {
        headers: { Authorization: 'Bearer independently-verified-owner' },
      }),
      f.services,
      route.split('?')[0],
    );
  };
  const wrong = await send(0);
  const first = await received();
  assert.deepEqual(
    { ...place, assetId: first.assetId, taken: first.taken },
    { ...place, assetId: wrong, taken: false },
  );
  assert.equal(first.preview.url, `https://private.example/${encodeURIComponent(`previews/${wrong}`)}`);
  const right = await send(1);
  const order = PurchaseViewSchema.parse(await (await f.http(persisted.purchaseId)).json());
  assert.equal(required(required(order.groups[0]).placements[0]).currentAssetId, right);
  assert.deepEqual(
    order.artworkEvents.map((event) => event.assetId),
    [wrong, right],
  );
  // An open page still names the first file; its history may be read. Looking at the new one takes nothing.
  // Without a place it is a page from before this, which can't say what the file is for.
  for (const action of ['download', 'preview'])
    for (const use of ['', '?place=0:front', '?sheet=1&place=0:front'])
      assert.equal((await read(wrong, action + use)).status, 409);
  assert.equal((await read(right, 'download?place=0:back')).status, 409);
  assert.equal((await read(right, 'download?place=front')).status, 400);
  assert.equal((await read(wrong, 'download?history=1')).status, 200);
  assert.equal((await read(right, 'preview?place=0:front')).status, 200);
  assert.equal((await received()).taken, false);
  // The production sheet takes it.
  assert.equal((await read(right, 'preview?sheet=1&place=0:front')).status, 200);
  assert.equal((await received()).taken, true);
  await assert.rejects(send(2), /CUSTOMER_ARTWORK_UNAVAILABLE/);
  assert.equal((await received()).assetId, right);
});
