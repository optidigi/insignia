import { describe, expect, it } from 'vitest';
import { ownBrowserError } from './browser-error.js';
import { BrowserErrorReportSchema } from './usage-events.js';

const admin = 'https://app.insigniacustomizer.com/_astro/';
const cdn = 'https://cdn.shopify.com/extensions/0199-ab/insignia-31/assets/';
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
      release: 'insignia-31',
    });
    expect(BrowserErrorReportSchema.safeParse({ error: found }).success).toBe(true);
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
    const error = { type: 'TypeError', file: 'a.js', line: 1, column: 1 };
    for (const change of [
      { type: 'Jan de Vries' },
      { file: '../secret.js' },
      { file: 'https://shop.example/a.js' },
      { line: 0 },
      { release: 'a b' },
      { message: 'x' },
    ])
      expect(BrowserErrorReportSchema.safeParse({ error: { ...error, ...change } }).success).toBe(false);
    expect(BrowserErrorReportSchema.safeParse({ error, code: 'opened' }).success).toBe(false);
  });
});
