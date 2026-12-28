import { describe, expect, it } from 'vitest';
import { BrowserUsageEventSchema, orderUsageResult, UsageEventSchema } from './usage-events.js';

const accepted = (name: string, properties: unknown) => UsageEventSchema.safeParse({ name, properties }).success;

describe('usage events', () => {
  it('accepts a listed event with exactly its own properties', () => {
    expect(accepted('product_published', {})).toBe(true);
    expect(accepted('publish_refused', { code: 'FREE_PRODUCT_TAKEN' })).toBe(true);
    expect(accepted('order_recorded', { result: 'MATCHED', test_order: false, artwork_to_follow: true })).toBe(true);
  });

  it('refuses other events, extra or missing properties, and free text', () => {
    expect(accepted('product_viewed', {})).toBe(false);
    expect(accepted('product_published', { title: 'Mug' })).toBe(false);
    expect(accepted('order_recorded', { result: 'MATCHED', test_order: false })).toBe(false);
    expect(accepted('publish_refused', { code: 'Shop fancy.myshopify.com is not ready' })).toBe(false);
    expect(accepted('translations_saved', { languages: 'nl' })).toBe(false);
    expect(UsageEventSchema.safeParse({ name: 'setup_created', properties: {}, shop: 'a' }).success).toBe(false);
  });

  it('lets a browser report only what it alone knows', () => {
    expect(BrowserUsageEventSchema.options.map(({ shape }) => shape.name.value)).toEqual([
      'screen_opened',
      'theme_status_seen',
      'editor_tool_used',
      'setup_copied',
      'store_preview_opened',
      'store_preview_failed',
      'plan_page_opened',
      'production_sheet_downloaded',
      'artwork_zip_downloaded',
      'products_searched',
    ]);
  });

  it('names strings only from fixed lists, so no text can pass', () => {
    for (const { shape } of UsageEventSchema.options)
      for (const field of Object.values(shape.properties.shape as Record<string, { type: string }>))
        expect(['enum', 'number', 'boolean']).toContain(field.type);
  });

  it('sends an unknown order result as OTHER, never its message', () => {
    expect(orderUsageResult(null)).toBe('MATCHED');
    expect(orderUsageResult('ORDER_EDITED')).toBe('ORDER_EDITED');
    expect(orderUsageResult('Quote 7 of jan@example.com failed')).toBe('OTHER');
  });
});
