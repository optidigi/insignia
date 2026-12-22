import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ArtworkScope } from '@insignia/application';
import { createArtworkGuestAuthority } from '../../src/server/artwork/guest.ts';
import { handleArtworkRequest } from '../../src/server/artwork/http.ts';
import { artworkAdmission, artworkFixture, coreFixture, effectiveRevision, required } from '../http-fixtures.mts';

test('oversized unauthenticated bodies are denied promptly without consuming another stream branch', async () => {
  let routingCalls = 0;
  const authority = createArtworkGuestAuthority({
    secret: 'synthetic-body-bound',
    verifyProxy: async () => {
      routingCalls++;
      return null;
    },
    core: coreFixture({}),
  });
  const request = new Request('https://app.invalid/api/artwork/guest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: 'x'.repeat(4096),
  });
  const verification = authority.verify(request);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    assert.equal(
      await Promise.race([
        verification,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve('blocked'), 200);
        }),
      ]),
      null,
    );
    assert.equal(routingCalls, 0);
  } finally {
    clearTimeout(timer);
    if (!request.bodyUsed) void request.body?.cancel();
  }
});

test('guest resource capability requires current signed routing, generation and session ownership, and a publication to start', async () => {
  let now = 1000000,
    generation = '1',
    published = true,
    signedShop = 'alpha.myshopify.com';
  const authority = createArtworkGuestAuthority({
    clock: () => now,
    secret: 'synthetic-guest-session-key',
    verifyProxy: async () => ({ shop: signedShop }),
    core: coreFixture({
      tenants: {
        getShopByDomain: async (shop) =>
          shop === 'alpha.myshopify.com'
            ? { shopId: 'tenant-1', shopDomain: shop, shopifyShopId: null, currentGeneration: generation }
            : null,
        getCurrentAdminInstallation: async () => ({ active: true, generation, externalInstallationId: null }),
      },
      acceptedQuotes: {
        getEffective: async (_shop, product) => (published && product === '123' ? effectiveRevision() : null),
      },
    }),
  });
  const url = 'https://app.invalid/api/artwork/guest/session?productId=123';
  const grant = await authority.issue(new Request(url));
  assert.ok(grant);
  const request = () =>
    new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://alpha.myshopify.com' },
      body: JSON.stringify({ capability: grant.token }),
    });
  const scope = await authority.verify(request());
  assert(scope);
  assert.equal(scope.shopId, 'tenant-1');
  assert.equal(scope.installationGeneration, '1');
  assert.match(required(scope.ownerHash), /^[a-f0-9]{64}$/);
  const admission = new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ capability: grant.token, contentType: 'image/png', byteLength: 3 }),
  });
  let admitted: { scope: ArtworkScope; declaration: { contentType: string; byteLength: number } } | undefined;
  const response = await handleArtworkRequest(
    admission,
    {
      appOrigin: 'https://app.invalid',
      authenticate: async () => null,
      verifyGuest: authority.verify,
      ensureInspectionReady: async () => {},
      artwork: artworkFixture({
        begin: async (scope, declaration) => {
          admitted = { scope, declaration };
          return artworkAdmission({ state: 'UPLOADING' });
        },
      }),
    },
    { audience: 'guest', kind: 'begin' },
  );
  assert.equal(response.status, 201);
  assert.equal(required(admitted).scope.ownerHash, scope.ownerHash);
  assert.deepEqual(required(admitted).declaration, { contentType: 'image/png', byteLength: 3 });
  const another = await authority.issue(new Request(url));
  assert.notEqual(
    required(
      await authority.verify(
        new Request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ capability: required(another).token }),
        }),
      ),
    ).ownerHash,
    required(scope.ownerHash),
  );
  const [tokenBody, tokenSignature] = grant.token.split('.');
  const alteredSignature = Buffer.from(required(tokenSignature), 'base64url');
  // Change authenticated bytes, not unused base64url padding bits.
  alteredSignature[0] = required(alteredSignature[0]) ^ 1;
  assert.equal(
    await authority.verify(
      new Request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ capability: `${tokenBody}.${alteredSignature.toString('base64url')}` }),
      }),
    ),
    null,
  );
  assert.equal(
    required(
      await authority.verify(
        new Request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: 'https://storefront.example.test' },
          body: JSON.stringify({ capability: grant.token }),
        }),
      ),
    )?.ownerHash,
    required(scope.ownerHash),
  );
  generation = '2';
  assert.equal(await authority.verify(request()), null);
  generation = '1';
  // Customization taken off the product the session started on: no new session, but this one still serves the
  // shopper's other products and the customized items already in the cart.
  published = false;
  assert.equal(await authority.issue(new Request(url)), null);
  assert.equal(required(await authority.verify(request())).ownerHash, scope.ownerHash);
  published = true;
  signedShop = 'foreign.myshopify.com';
  assert.equal(await authority.verify(request()), null);
  signedShop = 'alpha.myshopify.com';
  assert.equal(await authority.issue(new Request(`${url}&productId=456`)), null);
  now += 4 * 60 * 60 * 1000;
  assert.equal(await authority.verify(request()), null);
});

test('stalled body readers have a finite authentication deadline even if cancellation stalls', async () => {
  const authority = createArtworkGuestAuthority({
    secret: 'synthetic-body-bound',
    verifyProxy: async () => null,
    core: coreFixture({}),
  });
  const stream = new ReadableStream({ pull: () => new Promise(() => {}), cancel: () => new Promise(() => {}) });
  const request = new Request('https://app.invalid/api/artwork/guest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: stream,
    // @ts-expect-error Node requires duplex for a streaming body; DOM RequestInit omits it.
    duplex: 'half',
  });
  const started = Date.now();
  assert.equal(await authority.verify(request), null);
  assert.ok(Date.now() - started < 4000);
});

test('resolveShop admits a signed active shop and product without requiring a publication; resolve still does', async () => {
  let active = true,
    signedShop: string | null = 'alpha.myshopify.com';
  const authority = createArtworkGuestAuthority({
    secret: 'synthetic-guest-session-key',
    verifyProxy: async () => (signedShop ? { shop: signedShop } : null),
    core: coreFixture({
      tenants: {
        getShopByDomain: async (shop) =>
          shop === 'alpha.myshopify.com'
            ? { shopId: 'tenant-1', shopDomain: shop, shopifyShopId: null, currentGeneration: '1' }
            : null,
        getCurrentAdminInstallation: async () => ({ active, generation: '1', externalInstallationId: null }),
      },
      acceptedQuotes: { getEffective: async (_shop, product) => (product === '123' ? effectiveRevision() : null) },
    }),
  });
  const get = (query: string) => new Request(`https://app.invalid/v1/eligibility?${query}`);
  const scope = { shopId: 'tenant-1', installationGeneration: '1' };
  assert.deepEqual(await authority.resolveShop(get('productId=456')), { ...scope, productId: '456' });
  assert.equal(await authority.resolve(get('productId=456')), null, 'resolve keeps requiring a publication');
  assert.deepEqual(await authority.resolve(get('productId=123')), { ...scope, productId: '123' });
  for (const query of ['productId=0', 'productId=abc', 'productId=1&productId=2', ''])
    assert.equal(await authority.resolveShop(get(query)), null, query);
  assert.equal(await authority.resolveShop(new Request(get('productId=456').url, { method: 'POST' })), null);
  active = false;
  assert.equal(await authority.resolveShop(get('productId=456')), null, 'inactive installation');
  active = true;
  signedShop = 'unknown.myshopify.com';
  assert.equal(await authority.resolveShop(get('productId=456')), null, 'unknown shop');
  signedShop = null;
  assert.equal(await authority.resolveShop(get('productId=456')), null, 'unsigned request');
});
