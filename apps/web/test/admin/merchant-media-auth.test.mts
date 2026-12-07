import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdminOnlineIdentityError, CatalogReadError } from '@insignia/shopify';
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

test('B3: a media read whose online grant Shopify revoked recovers once for the same staff session', async () => {
  const actor = adminActor();
  const options: unknown[] = [];
  let reads = 0;
  const services = adminServices({
    authenticate: async (_request, received) => {
      options.push(received);
      return adminActor();
    },
    media: media(async () => {
      if (++reads === 1) throw new CatalogReadError('http_error', 'Catalog read failed', 401);
      return { media: [] };
    }),
  });
  const response = await handleMerchantMediaRequest(read(), services, product);
  assert.equal(response.status, 200);
  assert.equal(reads, 2);
  assert.equal(options.length, 2);
  assert.equal((options[1] as { recoverFrom?: unknown }).recoverFrom !== undefined, true);
  // A recovery that finds another staff session refuses the read.
  let refusedReads = 0;
  const refused = await handleMerchantMediaRequest(
    read(),
    adminServices({
      authenticate: async (_request, received) => (received?.recoverFrom ? adminActor({ sessionId: 'other' }) : actor),
      media: media(async () => {
        refusedReads++;
        throw new CatalogReadError('http_error', 'Catalog read failed', 401);
      }),
    }),
    product,
  );
  assert.equal(refused.status, 403);
  assert.equal(refusedReads, 1);
});
