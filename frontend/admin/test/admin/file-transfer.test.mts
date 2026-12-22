import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adminRequestPolicy } from '../../src/shared/admin-request-policy.ts';
import { readChunks, whileMoving } from '../../src/shared/file-transfer.ts';

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
/** A download whose bytes the test sends, and which ends with its signal as a fetch body does. */
function download(signal: AbortSignal) {
  let source: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | undefined;
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      source = controller;
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  });
  return { body, send: () => source?.enqueue(new Uint8Array(1)), end: () => source?.close() };
}

test('a slow download runs for as long as bytes arrive and stops 20 s after the last one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let file: ReturnType<typeof download> | undefined;
  let size = 0;
  const start = () => {
    size = 0;
    return whileMoving(new AbortController().signal, (signal, moved) => {
      file = download(signal);
      return readChunks(file.body, signal, (chunk) => {
        size += chunk.byteLength;
        moved();
      });
    });
  };
  const slowly = async () => {
    for (let sent = 0; sent < 10; sent++) {
      t.mock.timers.tick(19_000);
      file?.send();
      await settle();
    }
    assert.equal(size, 10);
  };
  const complete = start();
  await slowly();
  file?.end();
  await complete;

  const stalled = assert.rejects(start(), { name: 'TimeoutError' });
  await slowly();
  t.mock.timers.tick(20_000);
  await stalled;
});

test('cancelling a download ends it at once with the reason of the caller', async () => {
  const caller = new AbortController();
  const pending = assert.rejects(
    whileMoving(caller.signal, (signal) => readChunks(download(signal).body, signal, () => {})),
    { name: 'AbortError' },
  );
  caller.abort();
  await pending;
});

test('the time for a photo follows its size; every other request keeps the ordinary 10 s', () => {
  const post = (body: BodyInit) => adminRequestPolicy('/api/admin/products/111/media', { method: 'POST', body });
  assert.equal(post(new Blob([new Uint8Array(5 * 1024 * 1024)])).timeoutMs, 121_858);
  assert.equal(post(new Blob([new Uint8Array(100_000)])).timeoutMs, 19_000);
  assert.equal(post(new Blob(['x'])).minimumValidityMs, 7_000, 'the token outlasts the margin of the server');
  assert.equal(post('{}').timeoutMs, 10_000);
  assert.equal(post('{}').minimumValidityMs, 2_000);
  assert.equal(adminRequestPolicy('/api/admin/products/111/media?ids=a').timeoutMs, 10_000);
});
