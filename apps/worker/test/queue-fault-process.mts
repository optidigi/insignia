/** Fresh process composed like main.ts: the queue starts, then faults for good after start. */
import { startWorkerProcess } from '../dist/process.js';
import { queueFixture } from './support/queue-fixture.mts';

// Stands in for the pg pool and pg-boss timers that keep the event loop alive while the worker runs.
setInterval(() => {}, 1000);
let ready = false;
let fault = () => {};
const queue = queueFixture({
  start: async () => {},
  work: async () => {
    ready = true;
  },
  stop: async () => {
    console.log('queue.stop');
  },
  onFault(listener) {
    fault = listener;
  },
  // Postgres stays unreachable: every probe fails.
  recoverFromFault: async () => false,
});
// The fixture spread copies values; readiness must track the queue.
Object.defineProperty(queue, 'durableReady', { get: () => ready });
await startWorkerProcess({
  queue,
  handlers: { processInbox: async () => undefined, refreshCredential: async () => undefined },
  port: 0,
  queueFault: {
    cleanup: async () => console.log('pool.close'),
    probeIntervalMs: 100,
    windowMs: 500,
  },
});
console.log('started');
ready = false;
fault();
