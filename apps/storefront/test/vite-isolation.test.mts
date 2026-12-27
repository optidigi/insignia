import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';
import type { Plugin } from 'vite';
import { createStorefrontTestServer as createServer, deferred, selectedFrameAssets, serverPort } from './support.mts';

test('parallel storefront servers own independent optimizer caches and survive another fixture closing', async () => {
  const first = await createServer({ server: { host: '127.0.0.1', port: 0, strictPort: true } });
  let second: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    second = await createServer({
      plugins: [selectedFrameAssets()],
      server: { host: '127.0.0.1', port: 0, strictPort: true },
    });
    assert.notEqual(
      first.config.cacheDir,
      second.config.cacheDir,
      'different fixture configurations must not invalidate each other’s module cache',
    );
    await Promise.all([first.listen(), second.listen()]);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${serverPort(first.httpServer)}/`);
    await page.waitForFunction(() => !!customElements.get('insignia-buyer'));
    await first.close();
    await assert.rejects(access(first.config.cacheDir));
    await page.goto(`http://127.0.0.1:${serverPort(second.httpServer)}/`);
    await page.waitForFunction(() => !!customElements.get('insignia-buyer'));
    await access(second.config.cacheDir);
  } finally {
    await browser?.close();
    await first.close();
    await second?.close();
  }
  await assert.rejects(access(first.config.cacheDir));
  if (second) await assert.rejects(access(second.config.cacheDir));
});

test('a fixture closed while its post-scan dependency bundle runs leaves no optimizer write behind', {
  timeout: 30_000,
}, async (t) => {
  const bundleStarted = deferred();
  const bundleClosed = deferred();
  const releaseBundle = deferred();
  let bundling = false;
  // Vite runs these plugins in its dependency scan too; only the bundle's input is a dependency
  // record.
  const observer: Plugin = {
    name: 'observe-dependency-bundle',
    buildStart(options) {
      if (Array.isArray(options.input)) return;
      bundling = true;
      bundleStarted.resolve();
      return releaseBundle.promise;
    },
    closeBundle() {
      if (!bundling) return;
      bundling = false;
      bundleClosed.resolve();
    },
  };
  const creatingServer = createServer({
    logLevel: 'silent',
    optimizeDeps: { rolldownOptions: { plugins: [observer] } },
    server: { host: '127.0.0.1', port: 0, strictPort: true },
  });
  t.after(async () => {
    releaseBundle.resolve();
    const server = await creatingServer.catch(() => undefined);
    await server?.close();
  });
  const server = await creatingServer;
  await server.listen();
  // Let Vite's crawl-end handler take ownership of the post-scan bundle before closing the fixture.
  await server.environments.client.waitForRequestsIdle();
  await bundleStarted.promise;
  assert(bundling, 'the fixture must close while the dependency bundle is in flight');
  const closing = server.close();
  // Closing can wait for the optimizer, so let the bundle finish before awaiting close.
  releaseBundle.resolve();
  await closing;
  await assert.rejects(access(server.config.cacheDir));
  await bundleClosed.promise;
  await assert.rejects(access(server.config.cacheDir), 'a closed fixture must not recreate its optimizer cache');
});

test('a server whose free port is taken before it binds tries another one', async () => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0, strictPort: true } });
  const http = server.httpServer;
  assert(http);
  const listen = http.listen.bind(http);
  let binds = 0;
  http.listen = ((...args: Parameters<typeof listen>) => {
    if (++binds > 1) return listen(...args);
    queueMicrotask(() => http.emit('error', Object.assign(new Error('taken'), { code: 'EADDRINUSE' })));
    return http;
  }) as typeof http.listen;
  try {
    await server.listen();
    assert.equal(binds, 2);
    assert((await fetch(`http://127.0.0.1:${serverPort(http)}/`)).ok);
  } finally {
    await server.close();
  }
});
