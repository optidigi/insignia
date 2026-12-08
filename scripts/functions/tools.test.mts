import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ensurePinnedTool } from './tools.mts';

test('a pre-existing wrong runner/trampoline rejects by exact artifact hash without execution or download', async () => {
  const root = mkdtempSync(join(tmpdir(), 'function-tool-pin-'));
  try {
    for (const kind of ['runner', 'trampoline'] as const) {
      const path = join(root, kind);
      writeFileSync(path, 'not the approved upstream executable', { mode: 0o700 });
      await assert.rejects(ensurePinnedTool(path, kind), /Pinned Function tool drift/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('trampoline requests the pinned official asset and a failed download installs nothing', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'function-tool-route-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const destination = join(root, 'trampoline');
  let requested: string | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    requested = String(input);
    return new Response(null, { status: 504 });
  });
  await assert.rejects(ensurePinnedTool(destination, 'trampoline', 0), /HTTP 504/);
  assert.equal(existsSync(destination), false);
  assert.equal(
    requested,
    'https://github.com/Shopify/shopify-function-wasm-api/releases/download/shopify_function_trampoline/v2.0.1/shopify-function-trampoline-x86_64-linux-v2.0.1.gz',
  );
});

test('a failed or unreachable download is retried three times in total, then reports the last failure', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'function-tool-retry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const destination = join(root, 'runner');
  const answers = [() => new Response(null, { status: 503 }), () => Promise.reject(new TypeError('fetch failed'))];
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests += 1;
    return (answers[requests - 1] ?? (() => new Response(null, { status: 504 })))();
  });
  await assert.rejects(ensurePinnedTool(destination, 'runner', 0), /HTTP 504/);
  assert.equal(requests, 3);
  assert.equal(existsSync(destination), false);
});

test('a retried download still refuses bytes that are not the pinned archive, without retrying them', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'function-tool-retry-drift-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const destination = join(root, 'runner');
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests += 1;
    return requests === 1 ? new Response(null, { status: 502 }) : new Response('not the pinned archive');
  });
  await assert.rejects(ensurePinnedTool(destination, 'runner', 0), /Pinned runner archive drift/);
  assert.equal(requests, 2);
  assert.equal(existsSync(destination), false);
});
