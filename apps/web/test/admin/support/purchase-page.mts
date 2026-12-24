import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import { serveShopifyScripts, startAdminServer } from './purchase-route.mts';

/** `env` adds server settings, such as a monthly billing policy. */
export async function fixture(t: TestContext, env: Record<string, string> = {}) {
  const { base, stop } = await startAdminServer(env);
  const browser = await chromium.launch();
  let diagnostics = async () => {};
  t.after(async () => {
    try {
      await diagnostics();
    } finally {
      await browser.close();
      await stop();
    }
  });
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const dir = new URL('../../../../../.m1-artifacts/purchase-browser/', import.meta.url);
  await mkdir(dir, { recursive: true });
  diagnostics = async () => {
    const name = t.name.replace(/[^a-z0-9]+/gi, '-').slice(0, 100);
    if (!page.isClosed()) {
      await page.screenshot({ path: new URL(`${name}.png`, dir).pathname });
      await writeFile(new URL(`${name}.aria.txt`, dir), await page.locator('body').ariaSnapshot());
    }
    assert.deepEqual(errors, [], 'Purchase route must not throw unhandled browser errors');
  };
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => (window.shopify = { idToken: async () => 'synthetic-purchase-actor' }));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === base) return route.continue();
    return route.abort('blockedbyclient');
  });
  for (const pattern of ['https://cdn.shopify.com/**/icons/**', 'https://cdn.shopify.com/**/experimental/**'])
    await page.route(pattern, (route) =>
      route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"/>',
      }),
    );
  await serveShopifyScripts(page);
  return { page, base };
}

export function exportActions(page: Page) {
  return page.locator('s-button').filter({ hasText: /^(Production sheet|Download artwork)$/ });
}

/** What a production sheet drew: a text by its left edge and baseline, a box or picture by its left top corner. */
export type Drawn = {
  kind: 'text' | 'box' | 'picture';
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  size: number;
  bold: boolean;
  color: string;
  rtl: boolean;
};
/** A sheet is a picture, so its content is observed where it is drawn. Gives the pages since the last call. */
export async function sheetPages(page: Page) {
  await page.addInitScript(() => {
    const canvases = new Map<HTMLCanvasElement, Drawn[]>();
    Object.assign(window, { canvases });
    const on = (context: CanvasRenderingContext2D, drawn: Partial<Drawn>) => {
      const all = canvases.get(context.canvas) ?? [];
      canvases.set(context.canvas, all);
      const size = Number(context.font.match(/([\d.]+)px/)?.[1]);
      const bold = context.font.startsWith('bold') || Number.parseInt(context.font, 10) >= 700;
      const color = String(context.fillStyle);
      all.push({
        kind: 'box',
        text: '',
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        size,
        bold,
        color,
        rtl: context.direction === 'rtl',
        ...drawn,
      });
    };
    const { fillText, fillRect, drawImage } = CanvasRenderingContext2D.prototype;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y) {
      if (text) on(this, { kind: 'text', text, x, y, width: this.measureText(text).width });
      fillText.call(this, text, x, y);
    };
    CanvasRenderingContext2D.prototype.fillRect = function (x, y, width, height) {
      on(this, { x, y, width, height });
      fillRect.call(this, x, y, width, height);
    };
    CanvasRenderingContext2D.prototype.drawImage = function (...args: unknown[]) {
      const [, x, y, width, height] = args as [unknown, ...number[]];
      on(this, { kind: 'picture', x, y, width, height } as Partial<Drawn>);
      Reflect.apply(drawImage, this, args);
    };
  });
  return async () => {
    const pages = await page.evaluate(() => {
      const { canvases } = window as unknown as { canvases: Map<HTMLCanvasElement, Drawn[]> };
      const result = [...canvases.values()];
      canvases.clear();
      return result;
    });
    return pages.map((drawn) => {
      const joined: Drawn[] = [];
      for (const next of drawn) {
        const last = joined.at(-1);
        // A number is drawn figure by figure, from the right.
        if (
          last?.kind === 'text' &&
          next.kind === 'text' &&
          /^[\d,]+$/.test(last.text) &&
          /^[\d,]$/.test(next.text) &&
          next.y === last.y &&
          next.x < last.x
        )
          joined[joined.length - 1] = { ...next, text: next.text + last.text, width: last.x + last.width - next.x };
        else joined.push(next);
      }
      return joined;
    });
  };
}
