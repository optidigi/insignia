import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { PurchaseView } from '@insignia/contracts';
import type { Page } from 'playwright';

export const purchaseId = 'd841ee12-2075-4101-b3bc-429ad31a4059';
/** An unpaid order with one customized shirt whose logo is still to come; `ERASED` has lost its design. */
export function purchaseView(state: PurchaseView['artworkState'] = 'PENDING_ARTWORK'): PurchaseView {
  return {
    version: 'm8-purchase-v1',
    isTest: false,
    purchaseId,
    orderId: 'gid://shopify/Order/1',
    orderCreatedAt: '2026-10-12T12:00:00Z',
    currency: 'USD',
    exponent: 2,
    originalTotalMinor: '9007199254740993',
    firstPaidAt: null,
    financialStatus: 'PENDING',
    cancelledAt: null,
    exceptions: [],
    canUploadArtwork: true,
    canShareCustomerArtwork: false,
    artworkVersion: 0,
    artworkState: state,
    refunds: [],
    lines: [
      {
        orderLineId: 'line1',
        title: 'Purchased shirt',
        variantTitle: 'Blue / M',
        productId: '111',
        variantId: '11',
        quantity: 2,
        unitPriceMinor: '4500',
      },
    ],
    groups:
      state === 'ERASED'
        ? []
        : [
            {
              index: 0,
              productId: '111',
              configRevisionId: 'historical1',
              variants: [{ variantId: '11', quantity: 2 }],
              placements: [
                {
                  id: 'front',
                  methodId: 'print',
                  stepId: 'small',
                  originalArtwork: { kind: 'deferred', intentId: 'intent1' },
                  currentAssetId: null,
                  currentExpiresAt: null,
                  expired: false,
                },
              ],
              geometry: null,
              presentation: {
                version: 'm5-presentation-v1',
                labels: {
                  methods: { print: 'Print' },
                  placements: { front: 'Chest', back: 'Back' },
                  steps: { small: 'Small' },
                  views: { front: 'Front', back: 'Back' },
                },
              },
              imageUrls: {},
              payloadExpiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
            },
          ],
    artworkEvents: [],
  };
}
/** The built admin server in its own process, ready to answer. `env` adds server settings. */
export async function startAdminServer(env: Record<string, string> = {}) {
  const child = spawn(
    process.execPath,
    [process.env.PURCHASE_BROWSER_ENTRY ?? new URL('../../../dist/server/entry.mjs', import.meta.url).pathname],
    {
      env: {
        PATH: process.env.PATH,
        HOST: '127.0.0.1',
        PORT: '0',
        SHOPIFY_CLIENT_ID: '11111111111111111111111111111111',
        ARTWORK_R2_ENDPOINT: 'https://private.example',
        ...env,
      },
    },
  );
  let log = '';
  child.stdout.on('data', (x) => (log += x));
  child.stderr.on('data', (x) => (log += x));
  const exited = new Promise((r) => child.once('close', r));
  const stop = async () => {
    child.kill('SIGTERM');
    await exited;
  };
  let base: string | undefined;
  for (let i = 0; i < 100; i++) {
    base = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (base) {
      try {
        if ((await fetch(`${base}/live`)).ok) break;
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!base) {
    await stop();
    assert.fail(log);
  }
  return { base, stop };
}

/** Shopify's scripts and fonts, answered locally: the pinned Polaris bundle and an empty App Bridge. */
export async function serveShopifyScripts(page: Page) {
  await page.route('https://cdn.shopify.com/shopifycloud/app-bridge.js', (r) => r.fulfill({ body: '' }));
  const polaris = await readFile(
    new URL('../../../../../frontend/admin/examples/fixtures/polaris-2.0.snapshot', import.meta.url),
  );
  assert.equal(
    createHash('sha256').update(polaris).digest('hex'),
    'af6e068300a7ec498092ecd2c4feb90bd93c43a2d8f75d27f65f86ae1f93d9f2',
  );
  await page.route('https://cdn.shopify.com/shopifycloud/polaris-2.0.js', (r) =>
    r.fulfill({ body: polaris, contentType: 'text/javascript' }),
  );
  await page.route('https://cdn.shopify.com/static/fonts/**', (r) => r.fulfill({ body: '' }));
}
