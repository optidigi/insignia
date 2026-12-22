import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdminOnlineIdentityError } from '@insignia/shopify';
import type { MerchantMediaService } from '../../src/server/admin/merchant-media.ts';
import { handleMerchantMediaRequest } from '../../src/server/admin/merchant-media-http.ts';
import { adminActor, adminServices } from './support/fixtures.mts';

// Authentication contract of the media route only; media behaviour lives in merchant-media.test.mts.
const product = 'gid://shopify/Product/111';
const read = () =>
  new Request('https://app.example/api/admin/products/111/media?ids=image-1', {
    headers: { Authorization: 'Bearer synthetic' },
  });
const media = (readMedia: MerchantMediaService['read']) => ({ read: readMedia }) as unknown as MerchantMediaService;

test('B3: a media request whose session token is too old to exchange answers 401 with the retry signal', async () => {
  const response = await handleMerchantMediaRequest(
    read(),
    adminServices({
      authenticate: async () => {
        throw new AdminOnlineIdentityError('ONLINE_EXCHANGE_REFRESH_REQUIRED');
      },
      media: media(async () => ({ media: [] })),
    }),
    product,
  );
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('X-Shopify-Retry-Invalid-Session-Request'), '1');
  // Any other authentication failure keeps its 503.
  const other = await handleMerchantMediaRequest(
    read(),
    adminServices({
      authenticate: async () => {
        throw new AdminOnlineIdentityError('INSTALLATION_PROVIDER_READ_FAILED');
      },
      media: media(async () => ({ media: [] })),
    }),
    product,
  );
  assert.equal(other.status, 503);
});

test('a photo that arrives after its session token expired is not stored and asks for a new token', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-22T12:00:00Z') });
  const stored: number[] = [];
  const send = (seconds: number) =>
    handleMerchantMediaRequest(
      new Request('https://app.example/api/admin/products/111/media', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer synthetic',
          Origin: 'https://app.example',
          'Content-Type': 'image/png',
          'Idempotency-Key': '11111111-1111-4111-8111-111111111111',
          'X-Insignia-Setup-Authority': 'a'.repeat(64),
        },
        // Without a buffer, the time passes when the route reads the photo, after it has authenticated.
        body: new ReadableStream(
          {
            pull(controller) {
              t.mock.timers.tick(seconds * 1000);
              controller.enqueue(new Uint8Array(8));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
        duplex: 'half',
      } as RequestInit),
      adminServices({
        authenticate: async () => adminActor({ canEdit: true, expiresAtMs: Date.now() + 60_000 }),
        media: {
          upload: async (_actor: unknown, _product: unknown, _asset: unknown, bytes: Uint8Array) => {
            stored.push(bytes.byteLength);
            return {};
          },
        } as unknown as MerchantMediaService,
      }),
      product,
    );
  // Also just before the end: inspecting and storing the photo need the token too.
  for (const seconds of [56, 61]) {
    const late = await send(seconds);
    assert.equal(late.status, 401);
    assert.equal(late.headers.get('X-Shopify-Retry-Invalid-Session-Request'), '1');
    assert.equal((await late.json()).code, 'PHOTO_LATE');
  }
  assert.deepEqual(stored, []);
  assert.equal((await send(50)).status, 200);
  assert.deepEqual(stored, [8]);
});
