import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createObservability } from '@insignia/observability';
import { type QueueFaultExit, startWorkerProcess } from '../dist/process.js';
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
    onFault() {},
    async recoverFromFault() {
      return true;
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
    onFault() {},
    async recoverFromFault() {
      return true;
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

const idleHandlers = {
  async processInbox() {
    return undefined;
  },
  async refreshCredential() {
    return undefined;
  },
};

/** A started queue whose pg-boss `error` the test raises; `recoverFromFault` answers with the next probe result. */
function faultingQueue(input: { probes: boolean[]; events: string[]; url: () => string }) {
  let ready = false;
  let raise = () => {};
  const queue = queueFixture({
    async checkDurableReady() {
      return ready;
    },
    async start() {},
    async work() {
      ready = true;
    },
    async stop() {
      input.events.push('queue.stop');
      // The health server still answers while work stops.
      input.events.push(
        await fetch(`${input.url()}/live`).then(
          (response) => (response.ok ? 'server.open' : 'server.closed'),
          () => 'server.closed',
        ),
      );
    },
    onFault(listener) {
      raise = listener;
    },
    async recoverFromFault() {
      const healthy = input.probes.shift() ?? false;
      input.events.push(healthy ? 'probe.ok' : 'probe.failed');
      if (healthy) ready = true;
      return healthy;
    },
  });
  // The fixture spread copies values; readiness must track the queue.
  Object.defineProperty(queue, 'durableReady', { get: () => ready });
  return {
    queue,
    fault() {
      ready = false;
      raise();
    },
  };
}

test('a queue fault after start that persists stops work, then health, then the pool, and exits 1', async () => {
  const events: string[] = [];
  let url = '';
  const { queue, fault } = faultingQueue({ probes: [], events, url: () => url });
  let exited!: (code: number) => void;
  const exit = new Promise<number>((resolve) => {
    exited = resolve;
  });
  const queueFault: QueueFaultExit = {
    probeIntervalMs: 50,
    windowMs: 200,
    async cleanup() {
      events.push('pool.close');
      events.push(
        await fetch(`${url}/live`).then(
          () => 'server.open',
          () => 'server.closed',
        ),
      );
    },
    exit: (code) => exited(code),
  };
  const running = await startWorkerProcess({ queue, handlers: idleHandlers, port: 0, queueFault });
  url = running.url;
  const started = Date.now();
  fault();
  assert.equal((await fetch(`${url}/ready`)).status, 503);
  const code = await Promise.race([exit, delay(3_000).then(() => 'still running')]);
  assert.equal(code, 1);
  assert.ok(Date.now() - started < 2_000);
  const probes = events.filter((event) => event.startsWith('probe.'));
  assert.ok(probes.length >= 2 && probes.every((event) => event === 'probe.failed'), events.join());
  assert.deepEqual(
    events.filter((event) => !event.startsWith('probe.')),
    ['queue.stop', 'server.open', 'pool.close', 'server.closed'],
  );
});

test('a transient queue fault that recovers clears readiness and does not exit', async () => {
  const events: string[] = [];
  let url = '';
  const { queue, fault } = faultingQueue({ probes: [false, true], events, url: () => url });
  let exitCode: number | undefined;
  const running = await startWorkerProcess({
    queue,
    handlers: idleHandlers,
    port: 0,
    queueFault: { probeIntervalMs: 50, windowMs: 400, cleanup: async () => {}, exit: (code) => (exitCode = code) },
  });
  url = running.url;
  try {
    fault();
    assert.equal((await fetch(`${url}/ready`)).status, 503);
    // Past the whole window: the recovered queue must not be torn down.
    await delay(800);
    assert.deepEqual(events, ['probe.failed', 'probe.ok']);
    assert.equal(exitCode, undefined);
    assert.equal((await fetch(`${url}/ready`)).status, 200);
    assert.equal(running.durableReady, true);
  } finally {
    events.length = 0;
    await running.stop();
  }
});

test('a queue fault after start that persists exits the process with code 1 within its bound', {
  timeout: 20_000,
}, async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./queue-fault-process.mts', import.meta.url))], {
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
  assert.equal(signal, null, `worker stayed alive with a lasting queue fault:\n${output}`);
  assert.equal(code, 1, output);
  // Fixture window: 500 ms.
  assert.ok(Date.now() - started < 8_000, output);
  // pino writes asynchronously, so the event line may follow the fixture's own lines.
  assert.deepEqual(
    output.split('\n').filter((line) => line && !line.startsWith('{')),
    ['started', 'queue.stop', 'pool.close'],
  );
  assert.match(output, /"event":"worker_queue_fault_exit"/);
});
