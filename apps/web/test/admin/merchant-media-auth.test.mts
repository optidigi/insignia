import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdminOnlineIdentityError } from '@insignia/shopify';
import type { MerchantMediaService } from '../../src/server/admin/merchant-media.ts';
import { handleMerchantMediaRequest } from '../../src/server/admin/merchant-media-http.ts';
import { adminServices } from './support/fixtures.mts';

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
