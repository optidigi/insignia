import test from 'node:test';
import { generateFixtures } from './generate-fixtures.mts';

test('cart-line v3 Function fixtures are reproduced by the production TypeScript issuer', async () => {
  await generateFixtures(true);
});
