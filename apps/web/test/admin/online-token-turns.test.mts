import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ADMIN_TOKEN_TURN_MS,
  createAdminAuthenticationCache,
  type OnlineAdminGrant,
} from '../../src/server/admin/auth.ts';

const key = 'shop\n23\nsession';
const turn = () => new Promise((resolve) => setImmediate(resolve));

function session() {
  const cache = createAdminAuthenticationCache();
  const log: string[] = [];
  /** A call or an exchange that logs when it is sent and when it is answered. */
  const step = (name: string) => {
    const answered = Promise.withResolvers<void>();
    return {
      answer: answered.resolve,
      fail: () => answered.reject(new Error(`${name} failed`)),
      run: async () => {
        log.push(`${name} sent`);
        await answered.promise;
        log.push(`${name} answered`);
        return {} as OnlineAdminGrant;
      },
    };
  };
  const limits: string[] = [];
  const exchange = (run: () => Promise<OnlineAdminGrant>, of = key) =>
    cache.exchange(
      of,
      run,
      () => true,
      Date.now,
      (stage) => {
        limits.push(stage);
        throw new Error('logger failed');
      },
    );
  return { cache, log, limits, step, exchange };
}

test('an exchange waits for the calls in flight, later calls wait for it, and they go before the next exchange', async () => {
  const { cache, log, step, exchange } = session();
  const [first, second, exchanged, late, next] = ['read', 'write', 'exchange', 'late call', 'next exchange'].map(step);
  const work = [cache.call(key, first!.run), cache.call(key, second!.run), exchange(exchanged!.run)];
  work.push(cache.call(key, late!.run), exchange(next!.run));
  await turn();
  assert.deepEqual(log.splice(0), ['read sent', 'write sent']);
  first!.answer();
  await turn();
  assert.deepEqual(log.splice(0), ['read answered'], 'the exchange waits for every call in flight');
  second!.answer();
  await turn();
  assert.deepEqual(log.splice(0), ['write answered', 'exchange sent']);
  exchanged!.answer();
  await turn();
  assert.deepEqual(log.splice(0), ['exchange answered', 'late call sent']);
  late!.answer();
  await turn();
  assert.deepEqual(log.splice(0), ['late call answered', 'next exchange sent']);
  next!.answer();
  await Promise.all(work);
});

test('a failed call or exchange ends its turn', async () => {
  const { cache, log, step, exchange } = session();
  const [call, exchanged, after] = ['call', 'exchange', 'after'].map(step);
  const work = Promise.allSettled([cache.call(key, call!.run), exchange(exchanged!.run), cache.call(key, after!.run)]);
  call!.fail();
  await turn();
  exchanged!.fail();
  await turn();
  assert.deepEqual(log, ['call sent', 'exchange sent', 'after sent']);
  after!.answer();
  assert.deepEqual(
    (await work).map(({ status }) => status),
    ['rejected', 'rejected', 'fulfilled'],
  );
});

test('nobody waits longer than the limit for a call or an exchange without an answer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { cache, log, limits, step, exchange } = session();
  const [stuck, slow, waiting, later] = ['stuck call', 'slow exchange', 'waiting', 'later'].map(step);
  const work = [cache.call(key, stuck!.run), exchange(slow!.run), cache.call(key, waiting!.run)];
  await turn();
  t.mock.timers.tick(ADMIN_TOKEN_TURN_MS - 1);
  await turn();
  assert.deepEqual([log.splice(0), limits.splice(0)], [['stuck call sent'], []]);
  t.mock.timers.tick(1);
  await turn();
  assert.deepEqual(log.splice(0), ['slow exchange sent'], 'the exchange goes ahead');
  assert.deepEqual(limits.splice(0), ['ONLINE_EXCHANGE_WAIT_LIMIT_REACHED'], 'logged once');
  t.mock.timers.tick(ADMIN_TOKEN_TURN_MS);
  await turn();
  assert.deepEqual(log.splice(0), ['waiting sent'], 'then the call does');
  assert.deepEqual(limits, ['PUBLISH_CALL_WAIT_LIMIT_REACHED']);
  work.push(cache.call(key, later!.run));
  await turn();
  assert.deepEqual(log.splice(0), ['later sent'], 'the same slow exchange holds up no further call');
  for (const { answer } of [stuck!, slow!, waiting!, later!]) answer();
  await Promise.all(work);
});

test('without contention, and between staff members, everything is sent at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { cache, log, limits, step, exchange } = session();
  const names = ['exchange', 'other call', 'other exchange', 'call'];
  const [exchanged, otherCall, otherExchange, call] = names.map(step);
  const work = [
    exchange(exchanged!.run),
    cache.call('shop\n24\nsession', otherCall!.run),
    exchange(otherExchange!.run, 'shop\n25\nsession'),
    cache.call('shop\n26\nsession', call!.run),
  ];
  assert.deepEqual(
    log,
    names.map((name) => `${name} sent`),
    'synchronously',
  );
  for (const { answer } of [exchanged!, otherCall!, otherExchange!, call!]) answer();
  await Promise.all(work);
  t.mock.timers.tick(ADMIN_TOKEN_TURN_MS);
  assert.deepEqual(limits, [], 'an answered exchange reports no limit');
});
