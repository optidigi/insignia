import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webObservability } from '../src/server/observability.ts';
import { askUninstallReason, uninstallReason } from '../src/server/uninstall-reason.ts';

test("Shopify's choices become our codes, whatever their case or marks", () => {
  for (const [words, code] of [
    ['Testing multiple apps', 'testing_apps'],
    ['Store is closing or pausing', 'closing_or_pausing'],
    ['Not using app now', 'not_using'],
    ['Not satisfied with app features', 'features'],
    ['Not satisfied with customer support', 'support'],
    ['Too expensive', 'too_expensive'],
    ['Not working properly with store', 'not_working'],
    ['Other (please specify)', 'other'],
    ['OTHER', 'other'],
    ['too_expensive', 'too_expensive'],
    ['Other, Too expensive', 'too_expensive'],
    ['My own words', null],
  ] as const)
    assert.equal(uninstallReason(words), code, words);
});

test('a reason is kept once Shopify knows it, unknown words are not, and a failure stays inside', async (context) => {
  const warn = context.mock.method(webObservability.logger, 'warn', () => {});
  const kept: string[] = [];
  const left = { shopId: 'shop', generation: '2', shopGid: 'gid://shopify/Shop/1', since: '2026-12-28T12:00:00.000Z' };
  const ask = (answer: () => Promise<string | null>, claimed: typeof left | null = left) =>
    askUninstallReason(
      {
        uninstallReasons: {
          claim: async () => claimed,
          keep: async ({ shopId, generation }, reason) => void kept.push(`${shopId} ${generation} ${reason}`),
        },
      },
      (shopGid, since) => {
        assert.deepEqual([shopGid, since], [left.shopGid, left.since]);
        return answer();
      },
    );
  await ask(() => assert.fail('nobody left'), null);
  await ask(async () => null);
  await ask(() => Promise.reject(new Error('throttled')));
  assert.deepEqual(kept, []);
  await ask(async () => 'Too expensive');
  await ask(async () => 'Call me on 0612345678');
  assert.deepEqual(kept, ['shop 2 too_expensive', 'shop 2 other']);
  assert.deepEqual(
    warn.mock.calls.map((call) => call.arguments),
    [
      ['uninstall_reason_not_saved', { shopId: 'shop' }],
      ['uninstall_reason_unknown', { shopId: 'shop' }],
    ],
  );
});
