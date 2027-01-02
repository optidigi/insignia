import { expect, it } from 'vitest';
import { MethodConfigurationSchema } from './method-catalog.js';

const method = {
  id: 'cc756ade-f50a-4f5c-94b7-fd320a7a75e6',
  name: 'Print',
  explanation: 'Full colour',
  pricing: 'fixed',
  amount: '3.50',
  assignment: 'tags',
  productIds: [],
  tags: ['shirts'],
  tagMatch: 'any',
  translations: { nl: { name: 'Bedrukking' } },
};
it('validates rich Methods and exact decimal prices, still accepting stored legacy assignment fields', () => {
  expect(MethodConfigurationSchema.parse(method).assignment).toBe('tags');
  expect(MethodConfigurationSchema.parse({ ...method, amount: '3,50' }).amount).toBe('3.50');
  expect(
    MethodConfigurationSchema.parse({ ...method, assignment: 'manual', productIds: ['gid://shopify/Product/12'] })
      .productIds,
  ).toEqual(['12']);
  for (const amount of ['', '-1', '3.0001', 'NaN'])
    expect(MethodConfigurationSchema.safeParse({ ...method, amount }).success).toBe(false);
  expect(MethodConfigurationSchema.safeParse({ ...method, tenantShopId: 'other' }).success).toBe(false);
  expect(MethodConfigurationSchema.safeParse({ ...method, explanation: 'x'.repeat(241) }).success).toBe(false);
});
