// #656 O3: the inspection gate (inspection-gate.ts), one per web instance, in front of the private
// inspection host that admits one decoder and answers 503 to a second caller.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { createInspectionGate } from '../../src/server/admin/inspection-gate.ts';

const inspected = {
  version: 'm6-inspection-v1' as const,
  mimeType: 'image/png' as const,
  width: 10,
  height: 20,
  originalSha256: '0'.repeat(64),
  preview: new Uint8Array(),
  previewMimeType: 'image/png' as const,
};
const bytes = new Uint8Array([1]);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A host double: each call waits until the test settles it; a second concurrent call is counted as busy. */
function host() {
  const calls: { resolve: () => void; reject: (error: Error) => void }[] = [];
  let active = 0;
  let busy = 0;
  const inspect = (_: Uint8Array) => {
    if (active) busy++;
    active++;
    return new Promise<typeof inspected>((resolve, reject) => {
      calls.push({
        resolve: () => {
          active--;
          resolve(inspected);
        },
        reject: (error) => {
          active--;
          reject(error);
        },
      });
    });
  };
  return { inspect, calls, busy: () => busy };
}

for (const failure of ['rejected', '503', 'timeout']) {
  test(`#656 O3: a read-ahead inspection that fails (${failure}) releases the inspection waiting for it`, async () => {
    // A stuck gate spins in microtasks, which starve this thread's timers: run it in a worker and terminate it.
    const worker = new Worker(new URL('./support/inspection-gate-failure.mts', import.meta.url), {
      workerData: { failure },
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([
        new Promise<string>((resolve, reject) => {
          worker.once('message', resolve);
          worker.once('error', reject);
          worker.once('exit', (code) => reject(new Error(`worker exited ${code} without an answer`)));
        }),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve('stuck'), 5000);
        }),
      ]);
      assert.equal(outcome, 'resolved', 'the waiting inspection resolves and a read-ahead is allowed again');
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }
  });
}

test('#656 O3: no read-ahead starts between a read-ahead settling and the waiting inspection resuming', async () => {
  const h = host();
  const gate = createInspectionGate(h.inspect);
  const ahead = gate.inspectAhead(bytes);
  assert.ok(ahead);
  const waiting = gate.inspect(bytes);
  await tick();
  // Runs right after the gate clears the read-ahead, before the waiting inspection resumes.
  let inWindow: ReturnType<typeof gate.inspectAhead> | undefined;
  const window = ahead.then(() => {
    inWindow = gate.inspectAhead(bytes);
  });
  h.calls[0]?.resolve();
  await window;
  assert.equal(inWindow, null, 'an inspection still waits: no read-ahead starts');
  await tick();
  assert.equal(h.calls.length, 2, 'the waiting inspection runs');
  h.calls[1]?.resolve();
  await waiting;
  assert.equal(h.busy(), 0);
});

test('#656 O3: an inspection that throws frees the decoder for a read-ahead', async () => {
  const h = host();
  const gate = createInspectionGate(h.inspect);
  const failing = gate.inspect(bytes);
  await tick();
  assert.equal(gate.inspectAhead(bytes), null, 'busy while it runs');
  h.calls[0]?.reject(new Error('Private inspection unavailable'));
  await assert.rejects(failing, /unavailable/);
  const ahead = gate.inspectAhead(bytes);
  assert.ok(ahead, 'a read-ahead is allowed again');
  h.calls[1]?.resolve();
  await ahead;
  assert.equal(h.busy(), 0);
});
