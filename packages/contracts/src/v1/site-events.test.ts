import { describe, expect, it } from 'vitest';
import { SiteEventSchema, SiteReportSchema } from './site-events.js';
import { UsageEventSchema } from './usage-events.js';

const context = { page: 'home', language: 'en', source: 'search', consent: 'open' };
const accepts = (report: unknown) => SiteReportSchema.safeParse(report).success;

describe('site events', () => {
  it('accepts a listed event with its fixed codes and nothing else', () => {
    const event = { name: 'site_demo_opened', properties: { demo: 'designer' } };
    expect(accepts({ event, ...context })).toBe(true);
    expect(accepts({ event })).toBe(false);
    expect(accepts({ event, ...context, visitor: '1' })).toBe(false);
    expect(accepts({ event, ...context, source: 'https://example.com' })).toBe(false);
    expect(accepts({ event: { ...event, properties: { demo: 'my-logo.png' } }, ...context })).toBe(false);
    expect(accepts({ event: { ...event, properties: { ...event.properties, store: 'x' } }, ...context })).toBe(false);
  });
  it('shares no name with the events of stores, nor with errors', () => {
    const names = SiteEventSchema.options.map(({ shape }) => shape.name.value);
    expect(names.every((name) => name.startsWith('site_'))).toBe(true);
    const ofStores = UsageEventSchema.options.map(({ shape }) => shape.name.value as string);
    expect(ofStores.filter((name) => name.startsWith('site_'))).toEqual([]);
  });
});
