/** Fresh process composed like main.ts: a queue that faults during start, with shutdown steps that never settle. */
import { exitAfterFailedStart, startWorkerProcess } from '../dist/process.js';
import { queueFixture } from './support/queue-fixture.mts';

const never = () => new Promise<never>(() => {});
// Stands in for the pg pool and pg-boss timers that keep the event loop alive after a failed start.
setInterval(() => {}, 1000);
const queue = queueFixture({ durableReady: false, start: async () => {}, work: async () => {}, stop: never });
try {
  await startWorkerProcess({
    queue,
    handlers: { processInbox: async () => undefined, refreshCredential: async () => undefined },
    port: 0,
    stopTimeoutMs: 300,
  });
  console.log('started');
} catch (error) {
  await exitAfterFailedStart(error, { cleanup: never, timeoutMs: 300 });
}
