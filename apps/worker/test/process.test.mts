import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createObservability } from '@insignia/observability';
import { createWorkerResources, type QueueFaultExit, startWorkerProcess } from '../dist/process.js';
import type { PgBossRuntime } from '../dist/runtime.js';
import { barrier } from './support/barrier.mts';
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
    async stopWork() {},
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
    async stopWork() {},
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

test('a readiness request returns 503 when work stops during its probe', { timeout: 5_000 }, async (t) => {
  const probeStarted = barrier();
  const probe = barrier<boolean>();
  const queue = queueFixture({
    durableReady: true,
    async start() {},
    async work() {},
    async stopWork() {},
    async stop() {},
    checkDurableReady() {
      probeStarted.release();
      return probe.reached;
    },
  });
  const running = await startWorkerProcess({ queue, handlers: idleHandlers, port: 0 });
  t.after(async () => {
    probe.release(true);
    await running.stop();
  });
  const pending = fetch(`${running.url}/ready`);
  await probeStarted.reached;
  await running.stopWork();
  const live = await fetch(`${running.url}/live`);
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), { status: 'live', durableReady: false });
  assert.equal(running.durableReady, false);

  probe.release(true);
  const response = await pending;
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: 'not_ready', durableReady: false });
});

function faultingQueue(input: {
  probes: boolean[];
  events: string[];
  url: () => string;
  overrides?: Partial<PgBossRuntime>;
}) {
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
    ...input.overrides,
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
  assert.ok(Date.now() - started < 8_000, output);
  // pino writes asynchronously, so the event line may follow the fixture's own lines.
  assert.deepEqual(
    output.split('\n').filter((line) => line && !line.startsWith('{')),
    ['started', 'queue.stop', 'pool.close'],
  );
  assert.match(output, /"event":"worker_queue_fault_exit"/);
});

function exitSeam(withinMs = 3_000) {
  const codes: number[] = [];
  let exited!: (code: number) => void;
  const exit = new Promise<number>((resolve) => {
    exited = resolve;
  });
  return {
    codes,
    exit(code: number) {
      codes.push(code);
      exited(code);
    },
    code: () => Promise.race([exit, delay(withinMs).then(() => 'still running' as const)]),
  };
}

const never = () => new Promise<never>(() => {});

test('a probe that never settles still ends in exit 1 within the window', async () => {
  const events: string[] = [];
  let url = '';
  const { queue, fault } = faultingQueue({
    probes: [],
    events,
    url: () => url,
    overrides: { recoverFromFault: never },
  });
  const seam = exitSeam();
  const running = await startWorkerProcess({
    queue,
    handlers: idleHandlers,
    port: 0,
    queueFault: { probeIntervalMs: 50, windowMs: 200, cleanup: async () => {}, exit: seam.exit },
  });
  url = running.url;
  const started = Date.now();
  fault();
  assert.equal(await seam.code(), 1);
  assert.ok(Date.now() - started < 1_500);
});

test('a fault exit whose queue stop never settles still exits 1 within its bound', async () => {
  const events: string[] = [];
  let url = '';
  const { queue, fault } = faultingQueue({
    probes: [],
    events,
    url: () => url,
    overrides: { stop: never },
  });
  const seam = exitSeam();
  let cleaned = false;
  const running = await startWorkerProcess({
    queue,
    handlers: idleHandlers,
    port: 0,
    stopTimeoutMs: 200,
    queueFault: {
      probeIntervalMs: 50,
      windowMs: 200,
      cleanup: async () => {
        cleaned = true;
      },
      exit: seam.exit,
    },
  });
  url = running.url;
  const started = Date.now();
  fault();
  assert.equal(await seam.code(), 1);
  assert.ok(Date.now() - started < 1_500);
  assert.equal(cleaned, true);
});

test('each fault episode gets its own full window', async () => {
  const events: string[] = [];
  let url = '';
  const { queue, fault } = faultingQueue({ probes: [false, true, false, true], events, url: () => url });
  const seam = exitSeam();
  const running = await startWorkerProcess({
    queue,
    handlers: idleHandlers,
    port: 0,
    queueFault: { probeIntervalMs: 50, windowMs: 300, cleanup: async () => {}, exit: seam.exit },
  });
  url = running.url;
  try {
    fault();
    await delay(250);
    assert.deepEqual(events, ['probe.failed', 'probe.ok']);
    await delay(400);
    fault();
    await delay(250);
    assert.deepEqual(events, ['probe.failed', 'probe.ok', 'probe.failed', 'probe.ok']);
    assert.deepEqual(seam.codes, []);
    assert.equal(running.durableReady, true);
  } finally {
    await running.stop();
  }
});

test('a fault raised before the listener is attached is still supervised', async () => {
  const events: string[] = [];
  let url = '';
  const { queue } = faultingQueue({ probes: [], events, url: () => url });
  // pg-boss errors after the start check but before the subscription: the check reads ready and no
  // listener is called.
  let reads = 0;
  Object.defineProperty(queue, 'durableReady', { get: () => reads++ === 0 });
  const seam = exitSeam();
  const running = await startWorkerProcess({
    queue,
    handlers: idleHandlers,
    port: 0,
    queueFault: { probeIntervalMs: 50, windowMs: 200, cleanup: async () => {}, exit: seam.exit },
  });
  url = running.url;
  assert.equal(await seam.code(), 1);
  assert.ok(events.includes('probe.failed'), events.join());
});

test('repeated faults run one supervisor: probes never overlap and the process exits once', async () => {
  const events: string[] = [];
  let url = '';
  let inFlight = 0;
  let maxInFlight = 0;
  const { queue, fault } = faultingQueue({
    probes: [],
    events,
    url: () => url,
    overrides: {
      async recoverFromFault() {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await delay(30);
        inFlight--;
        events.push('probe.failed');
        return false;
      },
    },
  });
  const seam = exitSeam();
  const running = await startWorkerProcess({
    queue,
    handlers: idleHandlers,
    port: 0,
    queueFault: { probeIntervalMs: 50, windowMs: 300, cleanup: async () => {}, exit: seam.exit },
  });
  url = running.url;
  fault();
  fault();
  await delay(20);
  fault();
  assert.equal(await seam.code(), 1);
  await delay(400);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(seam.codes, [1]);
});

test('no probe runs once a stop has begun', async () => {
  const events: string[] = [];
  let url = '';
  const { queue, fault } = faultingQueue({ probes: [], events, url: () => url });
  const seam = exitSeam();
  const running = await startWorkerProcess({
    queue,
    handlers: idleHandlers,
    port: 0,
    queueFault: { probeIntervalMs: 50, windowMs: 200, cleanup: async () => {}, exit: seam.exit },
  });
  url = running.url;
  fault();
  await running.stop();
  await delay(400);
  assert.deepEqual(
    events.filter((event) => event.startsWith('probe.')),
    [],
  );
  assert.deepEqual(seam.codes, []);
});

test('a fault raised as a probe passes starts a new episode instead of being missed', async () => {
  const events: string[] = [];
  let url = '';
  let raiseAgain = true;
  const harness = faultingQueue({
    probes: [],
    events,
    url: () => url,
    overrides: {
      async recoverFromFault() {
        if (raiseAgain) {
          raiseAgain = false;
          events.push('probe.ok');
          harness.fault();
          return true;
        }
        events.push('probe.failed');
        return false;
      },
    },
  });
  const seam = exitSeam();
  const running = await startWorkerProcess({
    queue: harness.queue,
    handlers: idleHandlers,
    port: 0,
    queueFault: { probeIntervalMs: 50, windowMs: 200, cleanup: async () => {}, exit: seam.exit },
  });
  url = running.url;
  harness.fault();
  assert.equal(await seam.code(), 1);
  const probes = events.filter((event) => event.startsWith('probe.'));
  assert.equal(probes[0], 'probe.ok');
  assert.ok(probes.length >= 2 && probes.slice(1).every((event) => event === 'probe.failed'), events.join());
});

test('a stop during a fault exit waits for it, and the pool closes once after the passes stop', async () => {
  const events: string[] = [];
  let url = '';
  let finishStop!: () => void;
  const { queue, fault } = faultingQueue({
    probes: [],
    events,
    url: () => url,
    overrides: {
      async stopWork() {},
      stop: () =>
        new Promise<void>((resolve) => {
          events.push('queue.stop');
          finishStop = resolve;
        }),
    },
  });
  const resources = createWorkerResources({
    async closePool() {
      events.push('pool.close');
    },
  });
  resources.attachPasses(async () => {
    events.push('passes.stop');
  });
  const seam = exitSeam();
  const running = await startWorkerProcess({
    queue,
    handlers: idleHandlers,
    port: 0,
    queueFault: { probeIntervalMs: 50, windowMs: 150, cleanup: resources.release, exit: seam.exit },
  });
  url = running.url;
  fault();
  while (!events.includes('queue.stop')) await delay(10);
  let signalled = false;
  const signal = (async () => {
    await Promise.all([running.stopWork(), resources.stopPasses()]);
    await running.stop();
    await resources.release();
  })().then(() => {
    signalled = true;
  });
  await delay(100);
  assert.equal(signalled, false, 'the signal path went on while jobs were still finishing');
  assert.deepEqual(
    events.filter((event) => !event.startsWith('probe.')),
    ['queue.stop', 'passes.stop'],
  );
  finishStop();
  assert.equal(await seam.code(), 1);
  await signal;
  assert.deepEqual(
    events.filter((event) => !event.startsWith('probe.')),
    ['queue.stop', 'passes.stop', 'pool.close'],
  );
});

test('worker resources stop the passes before the pool, each once, and stop passes attached after release', async () => {
  const events: string[] = [];
  const resources = createWorkerResources({
    async closePool() {
      events.push('pool.close');
    },
  });
  resources.attachPasses(async () => {
    await delay(20);
    events.push('passes.stop');
  });
  await Promise.all([resources.release(), resources.release(), resources.stopPasses()]);
  assert.deepEqual(events, ['passes.stop', 'pool.close']);
  const late = createWorkerResources({ closePool: async () => {} });
  await late.release();
  let lateStopped = false;
  late.attachPasses(async () => {
    lateStopped = true;
  });
  assert.equal(lateStopped, true);
});

test('the pool still closes when stopping the passes fails', async () => {
  let closed = false;
  const resources = createWorkerResources({
    async closePool() {
      closed = true;
    },
  });
  resources.attachPasses(async () => {
    throw new Error('synthetic pass stop failure');
  });
  await assert.rejects(resources.release(), /synthetic pass stop failure/);
  assert.equal(closed, true);
});
