import assert from 'node:assert/strict';
import { once } from 'node:events';
import { installWorkerSignalHandlers, startWorkerProcess } from '../dist/process.js';
import { createPgBossRuntime } from '../dist/runtime.js';
import { queueBoundaryHandoff } from './queue-handoff-fixture.mts';
import { barrier } from './support/barrier.mts';

const schema = process.argv[2];
assert.ok(schema && process.env.DATABASE_URL);
const queue = createPgBossRuntime({
  connectionString: process.env.DATABASE_URL,
  schema,
  credentialKeysReady: true,
  webhookHandoff: queueBoundaryHandoff,
});
const started = barrier();
const running = await startWorkerProcess({
  queue,
  handlers: {
    async processInbox(_inboxId, { signal }) {
      started.release();
      await once(signal, 'abort');
      throw new Error('synthetic handler aborted before finishing');
    },
  },
  port: 0,
});
installWorkerSignalHandlers(running.stop);
await started.reached;
process.send?.('handler started');
