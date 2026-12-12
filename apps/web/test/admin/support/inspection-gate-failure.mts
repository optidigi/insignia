// #656 O3: runs in a worker thread (inspection-gate.test.mts). A gate stuck on a failed read-ahead spins in
// microtasks, which no timer on the same thread can interrupt; the test terminates this worker instead.
import { parentPort, workerData } from 'node:worker_threads';
import { createInspectionGate } from '../../../src/server/admin/inspection-gate.ts';

const failure: string = workerData.failure;
const calls: { resolve: () => void; reject: (error: Error) => void }[] = [];
const inspected = {
  version: 'm6-inspection-v1' as const,
  mimeType: 'image/png' as const,
  width: 10,
  height: 20,
  originalSha256: '0'.repeat(64),
  preview: new Uint8Array(),
  previewMimeType: 'image/png' as const,
};
const gate = createInspectionGate(
  () =>
    new Promise((resolve, reject) => {
      calls.push({ resolve: () => resolve(inspected), reject });
    }),
);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const bytes = new Uint8Array([1]);
const sent = () => calls.length;

const ahead = gate.inspectAhead(bytes);
if (!ahead) throw new Error('a free decoder admits a read-ahead');
const aheadFailed = ahead.then(
  () => false,
  () => true,
);
const waiter = gate.inspect(bytes);
await tick();
if (sent() !== 1) throw new Error('the waiter waits for the read-ahead');
// The read-ahead fails: the host answers 503, refuses it, or the client's deadline passes.
calls[0]?.reject(
  failure === 'timeout'
    ? new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    : new Error(failure === '503' ? 'Private inspection unavailable' : 'Private inspection rejected'),
);
if (!(await aheadFailed)) throw new Error('the read-ahead failed');
await tick();
if (sent() !== 2) throw new Error('the waiter inspects once the read-ahead failed');
calls[1]?.resolve();
await waiter;
const again = gate.inspectAhead(bytes);
if (!again) throw new Error('a read-ahead is allowed again');
calls[2]?.resolve();
await again;
parentPort?.postMessage('resolved');
