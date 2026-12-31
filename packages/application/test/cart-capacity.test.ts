import { generateKeyPairSync } from 'node:crypto';
import { EARLIER_CART_CAPACITY } from '@insignia/contracts';
import { expect, test } from 'vitest';
import { buildPublicConfig } from '../src/keys/public-config.js';

test('the published Function limits stay the ones that earlier Functions accept', () => {
  const publicKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const config = JSON.parse(
    buildPublicConfig({
      scope: {
        shopId: 'shop',
        installationGeneration: '1',
        authorizationGeneration: '11111111-1111-4111-8111-111111111111',
        authorizationEpoch: 0,
      },
      keys: [{ id: 1, publicKey, state: 'active', firstDay: 1, lastDay: 2 }],
    }).value,
  );
  expect({ maxBuckets: config.maxBuckets, maxPhysicalQuantity: config.maxPhysicalQuantity }).toEqual({
    maxBuckets: EARLIER_CART_CAPACITY.variants,
    maxPhysicalQuantity: EARLIER_CART_CAPACITY.cartQuantity,
  });
});
