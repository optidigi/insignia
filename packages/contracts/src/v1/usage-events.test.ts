import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BrowserUsageEventSchema,
  DesignerReportSchema,
  designerDay,
  orderUsageResult,
  UsageEventSchema,
} from './usage-events.js';

const accepted = (name: string, properties: unknown) => UsageEventSchema.safeParse({ name, properties }).success;

describe('usage events', () => {
  it('accepts a listed event with exactly its own properties', () => {
    expect(accepted('product_published', { first: true })).toBe(true);
    expect(accepted('product_published', { first: false, placements: 3, artwork_later: true })).toBe(true);
    expect(accepted('publish_refused', { code: 'FREE_PRODUCT_TAKEN' })).toBe(true);
    expect(accepted('order_recorded', { result: 'MATCHED', test_order: false, artwork_to_follow: true })).toBe(true);
  });

  it('refuses other events, extra or missing properties, and free text', () => {
    expect(accepted('product_viewed', {})).toBe(false);
    expect(accepted('product_published', { first: true, title: 'Mug' })).toBe(false);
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
      'plans_asked',
      'production_sheet_downloaded',
      'artwork_zip_downloaded',
      'artwork_file_downloaded',
      'products_searched',
      'list_filtered',
      'product_list_downloaded',
    ]);
  });

  it('names strings only from fixed lists, so no text can pass', () => {
    for (const { shape } of UsageEventSchema.options)
      for (const field of Object.values(shape.properties.shape as Record<string, z.ZodType>)) {
        const inner = field instanceof z.ZodOptional ? (field.unwrap() as z.ZodType) : field;
        expect(['enum', 'number', 'boolean']).toContain(inner.type);
      }
  });

  it('takes one listed code from a shopper’s page and nothing beside it', () => {
    const accepted = (value: unknown) => DesignerReportSchema.safeParse(value).success;
    expect(accepted({ code: 'opened' })).toBe(true);
    for (const value of [{ code: 'opened', visit: '1' }, { code: 'Logo of Jan' }, { code: ['opened'] }, {}, null])
      expect(accepted(value)).toBe(false);
  });

  it('turns a day of codes into a funnel, and ignores a code it does not know', () => {
    const properties = designerDay({
      opened: 9,
      left_artwork: 3,
      left_quantities: 2,
      left_review: 1,
      added_to_cart: 2,
      refused_file_too_large: 4,
      later_code: 5,
    });
    expect(accepted('designer_day_counted', properties)).toBe(true);
    expect(Object.fromEntries(Object.entries(properties).filter(([, value]) => value))).toEqual({
      opened: 9,
      reached_quantities: 5,
      reached_review: 3,
      added_to_cart: 2,
      left: 6,
      refused_file_too_large: 4,
    });
  });

  it('sends an unknown order result as OTHER, never its message', () => {
    expect(orderUsageResult(null)).toBe('MATCHED');
    expect(orderUsageResult('ORDER_EDITED')).toBe('ORDER_EDITED');
    expect(orderUsageResult('Quote 7 of jan@example.com failed')).toBe('OTHER');
  });
});
