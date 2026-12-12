import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createObservability } from '@insignia/observability';
import { startWorkerProcess } from '../dist/process.js';
import type { PgBossRuntime } from '../dist/runtime.js';
import { queueFixture } from './support/queue-fixture.mts';

test('process starts queues and workers before readiness; stop makes readiness unavailable', async () => {
  const events: string[] = [];
  let ready = false;
  const queue: PgBossRuntime = {
    ensureWebhookEnqueued: async () => {
      throw new Error('Unexpected enqueue');
    },
    removeExpiredWebhookJob: async () => {
      throw new Error('Unexpected expiry');
    },
    enqueueRefresh: async () => {
      throw new Error('Unexpected refresh');
    },
    schemaVersion: async () => {
      throw new Error('Unexpected schema read');
    },
    get durableReady() {
      return ready;
    },
    observability: createObservability(),
    async checkDurableReady() {
      return this.durableReady;
    },
    async start() {
      events.push('queue.start');
    },
    async work() {
      events.push('queue.work');
      ready = true;
    },
    async stop() {
      events.push('queue.stop');
      ready = false;
    },
  };
  const process = await startWorkerProcess({
    queue,
    handlers: {
      async processInbox() {
        return undefined;
      },
      async refreshCredential() {
        return undefined;
      },
    },
    port: 0,
  });
  assert.deepEqual(events, ['queue.start', 'queue.work']);
  assert.equal((await fetch(`${process.url}/ready`)).status, 200);
  await process.stop();
  assert.deepEqual(events, ['queue.start', 'queue.work', 'queue.stop']);
  assert.equal(process.durableReady, false);
  await assert.rejects(fetch(`${process.url}/live`));
});

test('startup failure closes a started queue without reporting readiness', async () => {
  const events: string[] = [];
  const ready = false;
  const queue: PgBossRuntime = {
    ensureWebhookEnqueued: async () => {
      throw new Error('Unexpected enqueue');
    },
    removeExpiredWebhookJob: async () => {
      throw new Error('Unexpected expiry');
    },
    enqueueRefresh: async () => {
      throw new Error('Unexpected refresh');
    },
    schemaVersion: async () => {
      throw new Error('Unexpected schema read');
    },
    get durableReady() {
      return ready;
    },
    observability: createObservability(),
    async checkDurableReady() {
      return this.durableReady;
    },
    async start() {
      events.push('start');
    },
    async work() {
      throw new Error('synthetic worker registration failure');
    },
    async stop() {
      events.push('stop');
    },
  };
  await assert.rejects(
    startWorkerProcess({
      queue,
      handlers: {
        async processInbox() {
          return undefined;
        },
        async refreshCredential() {
          return undefined;
        },
      },
      port: 0,
    }),
    /synthetic worker registration failure/,
  );
  assert.deepEqual(events, ['start', 'stop']);
});

test('a queue that faulted during start fails the start and stops the queue (#917)', async () => {
  const events: string[] = [];
  // pg-boss emitted 'error' while starting (Postgres recreated): start and work resolve, but the queue is faulted.
  const queue = queueFixture({
    durableReady: false,
    async start() {
      events.push('start');
    },
    async work() {
      events.push('work');
    },
    async stop() {
      events.push('stop');
    },
  });
  await assert.rejects(
    startWorkerProcess({
      queue,
      handlers: {
        async processInbox() {
          return undefined;
        },
        async refreshCredential() {
          return undefined;
        },
      },
      port: 0,
    }),
    /Queue faulted during start/,
  );
  assert.deepEqual(events, ['start', 'work', 'stop']);
});

test('a failed start exits non-zero within its bound even when shutdown hangs (#917)', {
  timeout: 20_000,
}, async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./start-failure-process.mts', import.meta.url))], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    output += chunk;
  });
  const started = Date.now();
  const killer = setTimeout(() => child.kill('SIGKILL'), 10_000);
  const [code, signal] = (await once(child, 'exit')) as [number | null, NodeJS.Signals | null];
  clearTimeout(killer);
  assert.equal(signal, null, `worker stayed alive after a failed start:\n${output}`);
  assert.equal(code, 1, output);
  // Queue stop and cleanup each hang; both are cut off at their bound (fixture: 300 ms each).
  assert.ok(Date.now() - started < 8_000, output);
  assert.match(output, /Queue faulted during start/);
});
