import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { TestContext } from 'node:test';
import { build } from 'esbuild';
import type { Browser } from 'playwright';
import { serverPort } from './support.mts';

const photo = 'https://images.example.test/photo.svg';
export const capability = 'a'.repeat(64);

export interface PortalDesign {
  title: string;
  places: { id: string; name: string }[];
}
export interface SentFile {
  assetId: string;
  taken: boolean;
}

function configuration(design: PortalDesign, groupIndex: number) {
  const rect = (index: number) => ({
    centerX: 0.5,
    centerY: 0.3 + index * 0.25,
    width: 0.2,
    height: 0.2,
  });
  return {
    groupIndex,
    productId: '111',
    revisionId: 'revision',
    slots: design.places.map(({ id }) => ({
      groupIndex,
      placementId: id,
      productId: '111',
      revisionId: 'revision',
      methodId: 'print',
      stepId: `${id}:small`,
    })),
    selectedSetup: {
      version: 'selected-product-setup-v1',
      methodBindings: {},
      product: {
        id: '111',
        title: design.title,
        images: [{ id: 'photo', url: photo, width: 1000, height: 1200, alt: 'Front' }],
        methods: [{ id: 'print', name: 'Printing', pricing: 'fixed', amount: '5.00' }],
        views: [
          {
            id: 'front',
            name: 'Front',
            imageUrl: photo,
            imageWidth: 1000,
            imageHeight: 1200,
            calibration: {
              imageUrl: photo,
              imageWidth: 1000,
              imageHeight: 1200,
              a: { x: 0.2, y: 0.5 },
              b: { x: 0.8, y: 0.5 },
              distanceCm: 30,
            },
            placements: design.places.map(({ id, name }, index) => ({
              id,
              name,
              rect: rect(index),
              widthCm: '10',
              heightCm: '12',
              methodIds: ['print'],
              logoLaterAllowed: false,
              sizes: [{ id: 'small', name: 'Small', widthPercent: '100', prices: {} }],
            })),
          },
        ],
      },
    },
    contentHash: 'a'.repeat(64),
    variantIds: ['101'],
    positions: [],
    geometry: {
      version: 'm5-geometry-v1',
      views: [
        {
          id: 'front',
          image: { revisionId: 'photo', width: 1000, height: 1200 },
          variantImages: [],
          placements: design.places.map(({ id }, index) => ({ id, rect: rect(index) })),
        },
      ],
      steps: design.places.map(({ id }) => ({
        id: `${id}:small`,
        widthFraction: 1,
        heightFraction: 1,
        physicalMm: { width: 100, height: 120 },
      })),
    },
  };
}

/** The upload page of an order, with a stand-in for the server that keeps what was sent and what the store took. */
export async function openPortal(t: Pick<TestContext, 'after'>, browser: Browser, designs: PortalDesign[]) {
  const bundled = await build({
    stdin: {
      contents: "import {mountCustomerArtwork} from './src/designer/customer-artwork';mountCustomerArtwork();",
      resolveDir: new URL('..', import.meta.url).pathname,
      sourcefile: 'portal.tsx',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    jsxImportSource: 'preact',
    loader: { '.css': 'empty' },
    define: { 'import.meta.env.DEV': 'false', 'import.meta.env.PROD': 'true' },
  });
  const script = bundled.outputFiles[0];
  assert(script);
  const configurations = designs.map(configuration);
  const slots = configurations.flatMap((entry) => entry.slots);
  const purchaseId = '11111111-1111-4111-8111-111111111111';
  const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
  const order = {
    /** By `groupIndex:placementId`. */
    sent: new Map<string, SentFile>(),
    cancelled: false,
    version: 0,
    attached: [] as string[],
    actions: [] as string[],
    authorizations: [] as string[],
    previews: 0,
    /** Runs before an action is answered. */
    before: undefined as ((action: string) => void) | undefined,
    take(key: string) {
      const file = order.sent.get(key);
      assert(file);
      file.taken = true;
    },
  };
  const keyOf = (slot: { groupIndex: number; placementId: string }) => `${slot.groupIndex}:${slot.placementId}`;
  const previewOf = () => ({
    url: `https://images.example.test/logo-${++order.previews}.svg`,
    expiresAt: new Date(Date.now() + (order.previews === 1 ? 60000 : 3600000)).toISOString(),
  });
  function answer(body: Record<string, unknown>): unknown {
    if (order.cancelled) return undefined;
    const missing = () => slots.filter((slot) => !order.sent.has(keyOf(slot)));
    const base = () => ({ purchaseId, expiresAt, artworkVersion: order.version, slots: missing() });
    switch (body.action) {
      case 'view': {
        const received = slots.flatMap((slot) => {
          const file = order.sent.get(keyOf(slot));
          const shown = file && previewOf();
          return shown
            ? [
                {
                  groupIndex: slot.groupIndex,
                  placementId: slot.placementId,
                  ...file,
                  preview: { ...shown, url: `${shown.url}?file=${file.assetId}`, aspectRatio: 1 },
                },
              ]
            : [];
        });
        return { ...base(), ...(received.length && { received }), currency: 'USD', configurations };
      }
      case 'begin':
        return {
          assetId: randomUUID(),
          expiresAt,
          upload: { url: 'https://upload.example.test/original', headers: {} },
        };
      case 'complete':
        return { state: 'QUEUED', expiresAt };
      case 'status':
        return { state: 'USABLE', expiresAt };
      case 'preview':
        return { ...previewOf(), width: 100, height: 100 };
      case 'attach': {
        assert.match(String(body.requestId), /^[a-f0-9-]{36}$/);
        const key = `${body.groupIndex}:${body.placementId}`;
        if (body.expectedVersion !== order.version || order.sent.get(key)?.taken) return undefined;
        order.version++;
        order.attached.push(key);
        order.sent.set(key, { assetId: String(body.assetId), taken: false });
        return base();
      }
      default:
        throw new Error('Unexpected action');
    }
  }
  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://fixture').pathname;
      const send = (type: string, body: string | Buffer) => {
        res.setHeader('Content-Type', type);
        res.end(body);
      };
      if (path === '/artwork-upload')
        return send(
          'text/html',
          '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/designer.css"></head><body><script type="module" src="/portal.js"></script></body></html>',
        );
      if (path === '/portal.js') return send('text/javascript', script.text);
      if (path === '/designer.css')
        return send('text/css', await readFile(new URL('../dist/insignia-designer.css', import.meta.url)));
      if (path === '/api/customer-artwork/v1') {
        let raw = '';
        for await (const chunk of req) raw += String(chunk);
        const body = JSON.parse(raw);
        order.actions.push(body.action);
        order.authorizations.push(String(req.headers.authorization));
        assert(!raw.includes(capability), 'the link secret stays out of the request');
        order.before?.(body.action);
        const response = answer(body);
        if (!response) res.statusCode = 409;
        return send(
          'application/json',
          JSON.stringify(response ?? { error: 'Customer artwork link or slot unavailable' }),
        );
      }
      res.statusCode = 404;
      res.end();
    })().catch((error) => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('https://images.example.test/**', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1200"><rect width="1000" height="1200" fill="navy"/></svg>',
    }),
  );
  await page.route('https://upload.example.test/**', (route) =>
    route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' } }),
  );
  return {
    order,
    page,
    errors,
    async open() {
      await page.goto('about:blank');
      await page.goto(`http://127.0.0.1:${serverPort(server)}/artwork-upload#capability=${capability}`);
    },
    choose: (name: string) =>
      page.locator('input[type=file]').setInputFiles({
        name,
        mimeType: 'image/svg+xml',
        buffer: Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>',
        ),
      }),
  };
}
