import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SiteEventSchema, SiteReportSchema } from './site-events.js';
import {
  BrowserUsageEventSchema,
  DesignerReportSchema,
  designerCounts,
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
      'list_filtered',
      'product_list_downloaded',
      'publish_refused',
    ]);
  });

  it('names strings only from fixed lists, so no text can pass', () => {
    for (const { shape } of UsageEventSchema.options)
      for (const field of Object.values(shape.properties.shape as Record<string, z.ZodType>)) {
        const inner = field instanceof z.ZodOptional ? (field.unwrap() as z.ZodType) : field;
        expect(['enum', 'number', 'boolean']).toContain(inner.type);
      }
  });

  it('gives a property one type in all events, as PostHog can read only one', () => {
    const types = new Map<string, string>();
    const { event: _, ...context } = SiteReportSchema.shape;
    const all = [...UsageEventSchema.options, ...SiteEventSchema.options];
    for (const fields of [...all.map(({ shape }) => shape.properties.shape), context])
      for (const [name, field] of Object.entries(fields as Record<string, z.ZodType>)) {
        const { type } = z.toJSONSchema(field);
        const known = type === 'integer' ? 'number' : type;
        expect(known, name).toBe(types.get(name) ?? known);
        types.set(name, String(known));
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

  it('adds up reports with and without details, per device too', () => {
    const day: Record<string, number> = {};
    for (const report of [
      // An older Designer.
      { code: 'opened' },
      { code: 'left_review' },
      { code: 'opened', device: 'phone', language: 'nl', took: '2_to_5s' },
      { code: 'left_quantities', device: 'phone', used: ['low_resolution', 'low_resolution', 'artwork_later'] },
      { code: 'opened', device: 'phone', from: 'cart' },
      { code: 'added_to_cart', device: 'phone', used: ['low_resolution', 'several_placements'] },
      { code: 'opened', device: 'computer', language: 'en', from: 'saved_design' },
      { code: 'left_artwork', device: 'computer', used: ['started_new'] },
    ])
      for (const name of designerCounts(DesignerReportSchema.parse(report))) day[name] = (day[name] ?? 0) + 1;
    const properties = designerDay(day);
    expect(accepted('designer_day_counted', properties)).toBe(true);
    expect(Object.fromEntries(Object.entries(properties).filter(([, value]) => value))).toEqual({
      opened: 4,
      reached_quantities: 3,
      reached_review: 2,
      added_to_cart: 1,
      left: 3,
      phone_opened: 2,
      phone_opened_2_to_5s: 1,
      phone_reached_quantities: 2,
      phone_reached_review: 1,
      phone_added_to_cart: 1,
      phone_left: 1,
      computer_opened: 1,
      computer_left: 1,
      language_nl: 1,
      language_en: 1,
      opened_from_cart: 1,
      opened_saved_design: 1,
      low_resolution_seen: 2,
      low_resolution_added: 1,
      added_several_placements: 1,
      started_new: 1,
    });
  });

  it('sends an unknown order result as OTHER, never its message', () => {
    expect(orderUsageResult(null)).toBe('MATCHED');
    expect(orderUsageResult('ORDER_EDITED')).toBe('ORDER_EDITED');
    expect(orderUsageResult('Quote 7 of jan@example.com failed')).toBe('OTHER');
  });
});
