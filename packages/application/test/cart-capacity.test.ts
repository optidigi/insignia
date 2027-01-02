import { generateKeyPairSync } from 'node:crypto';
import { expect, test } from 'vitest';
import { buildPublicConfig } from '../src/keys/public-config.js';

test('the published configuration keeps its two unread numbers, which every server compares', () => {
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
    maxBuckets: 32,
    maxPhysicalQuantity: 10_000,
  });
});
