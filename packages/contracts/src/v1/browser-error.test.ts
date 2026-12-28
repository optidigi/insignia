import { describe, expect, it } from 'vitest';
import { ownBrowserError } from './browser-error.js';
import { BrowserErrorReportSchema, DesignerReportSchema } from './usage-events.js';

const admin = 'https://app.insigniacustomizer.com/_astro/';
const cdn = 'https://cdn.shopify.com/extensions/0199aaaa-1111-7222-8333-444455556666/insignia-31/assets/';
const failure = (stack: string, name = 'TypeError') => Object.assign(new Error('Jan de Vries'), { name, stack });

describe('a crash in the browser', () => {
  it('is only a listed name and the first place in a file of ours', () => {
    const chrome = failure(
      `TypeError: Jan de Vries\n    at f (https://theme.example/a.js:1:2)\n    at xt (${admin}Orders.BX-m_w1a.js:3:41)\n    at ${admin}b.js:1:1`,
    );
    expect(ownBrowserError(chrome, admin)).toEqual({
      type: 'TypeError',
      file: 'Orders.BX-m_w1a.js',
      line: 3,
      column: 41,
    });
    const safari = failure(`xt@${cdn}insignia-designer-frame.js?v=1:2:900\nglobal code@${cdn}b.js:1:1`, 'ShopNamed');
    const found = ownBrowserError(safari, cdn);
    expect(found).toEqual({
      type: 'Error',
      file: 'insignia-designer-frame.js',
      line: 2,
      column: 900,
      release: '0199aaaa-1111-7222-8333-444455556666',
    });
    expect(DesignerReportSchema.safeParse({ error: found }).success).toBe(true);
  });

  it('is nothing of ours without a file of ours, or when a request was aborted', () => {
    for (const reason of [
      failure('TypeError: x\n    at f (https://theme.example/_astro/a.js:1:2)'),
      failure(`AbortError: x\n    at f (${admin}a.js:1:2)`, 'AbortError'),
      'text',
      undefined,
      null,
    ])
      expect(ownBrowserError(reason, admin)).toBeNull();
  });

  it('can carry no text, address or path to the server', () => {
    const place = { type: 'TypeError', line: 1, column: 1 };
    const admin = { ...place, file: 'Orders.BX-m_w1a.js' };
    const designer = { ...place, file: 'insignia-designer-frame.js', release: '0199aaaa-1111-7222-8333-444455556666' };
    const accepts = (schema: typeof BrowserErrorReportSchema | typeof DesignerReportSchema, error: object) =>
      schema.safeParse({ error }).success;
    expect([accepts(BrowserErrorReportSchema, admin), accepts(DesignerReportSchema, designer)]).toEqual([true, true]);
    for (const change of [
      { type: 'Jan de Vries' },
      { file: '../secret.js' },
      { file: 'https://shop.example/a.js' },
      { file: 'jan.de.vries.gmail.com.js' },
      { file: 'Jan_de_Vries_Kerkstraat_12_Amsterdam.js' },
      { line: 0 },
      { release: 'jan.de.vries-gmail.com' },
      { message: 'x' },
    ]) {
      expect(accepts(BrowserErrorReportSchema, { ...admin, ...change })).toBe(false);
      expect(accepts(DesignerReportSchema, { ...designer, ...change })).toBe(false);
    }
    expect(BrowserErrorReportSchema.safeParse({ error: admin, code: 'opened' }).success).toBe(false);
  });
});
