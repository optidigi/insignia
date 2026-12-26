import assert from 'node:assert/strict';
import { once } from 'node:events';
import { installWorkerSignalHandlers, startWorkerProcess } from '../dist/process.js';
import { createPgBossRuntime, type JobContext } from '../dist/runtime.js';
import { queueBoundaryHandoff } from './queue-handoff-fixture.mts';

const schema = process.argv[2];
assert.ok(schema && process.env.DATABASE_URL);
const queue = createPgBossRuntime({
  connectionString: process.env.DATABASE_URL,
  schema,
  credentialKeysReady: true,
  webhookHandoff: queueBoundaryHandoff,
});
let reportBothStarted = () => {};
const bothStarted = new Promise<void>((resolve) => {
  reportBothStarted = resolve;
});
let attempts = 0;
async function failWhenAborted({ signal }: JobContext): Promise<never> {
  if (++attempts === 2) reportBothStarted();
  await once(signal, 'abort');
  throw new Error('synthetic handler aborted before finishing');
}
const running = await startWorkerProcess({
  queue,
  handlers: {
    processInbox: (_inboxId, job) => failWhenAborted(job),
    refreshCredential: (_shopId, _generation, job) => failWhenAborted(job),
  },
  port: 0,
});
installWorkerSignalHandlers(running.stop);
await bothStarted;
process.send?.('both handlers started');
