import { describe, expect, it } from 'vitest';
import { AdminConfigViewSchema } from './admin-view.js';

const product = { id: 'gid://shopify/Product/1', title: 'T-shirt', status: 'ACTIVE', imageUrl: null, variants: [] };

describe('admin config view: a new store preparing', () => {
  it('carries an optional ISO time a publish can succeed from, and refuses anything else', () => {
    expect(AdminConfigViewSchema.parse({ product, config: null }).storePreparingUntil).toBeUndefined();
    expect(
      AdminConfigViewSchema.parse({ product, config: null, storePreparingUntil: '2026-12-13T17:14:27.000Z' })
        .storePreparingUntil,
    ).toBe('2026-12-13T17:14:27.000Z');
    for (const storePreparingUntil of ['soon', '2026-12-13', 1])
      expect(AdminConfigViewSchema.safeParse({ product, config: null, storePreparingUntil }).success).toBe(false);
  });
});
