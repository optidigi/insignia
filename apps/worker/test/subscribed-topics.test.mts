import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createDurableWorkerHandlers } from '../dist/handlers.js';
import type { JobContext } from '../dist/runtime.js';
import { durableCoreFixture } from './support/durable-core-fixture.mts';

const context: JobContext = { jobId: 'fixture-job', attempt: 0, signal: new AbortController().signal };
const configs = ['shopify.app.staging.toml', 'shopify.app.prod.toml'];

/** Every webhook subscription in an app config: its topics (compliance topics included) and include_fields. */
function subscriptions(file: string): { topics: string[]; includeFields: string[] | null }[] {
  const source = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
  const list = (block: string, key: string) => {
    const match = new RegExp(`^\\s*${key} = \\[([^\\]]*)\\]`, 'm').exec(block);
    return match ? [...(match[1] ?? '').matchAll(/"([^"]+)"/g)].map((value) => value[1] ?? '') : null;
  };
  return source
    .split('[[webhooks.subscriptions]]')
    .slice(1)
    .map((block) => block.split(/^\[(?!\[)/m)[0] ?? '')
    .map((block) => ({
      topics: [...(list(block, 'topics') ?? []), ...(list(block, 'compliance_topics') ?? [])],
      includeFields: list(block, 'include_fields'),
    }));
}

/** Runs one receipt of `topic` through the worker's inbox handler with every topic handler recorded. */
async function dispatch(topic: string) {
  const calls: string[] = [];
  const core = durableCoreFixture({
    webhooks: {
      async getById(id) {
        return {
          kind: 'received',
          id,
          shopId: 'shop',
          shopDomain: 'fixture.myshopify.com',
          installationGeneration: '1',
          topic,
          state: 'pending',
          resolution: 'resolved',
        };
      },
      async processUninstall() {
        calls.push('uninstall');
        return 'deactivated';
      },
    },
    customerPrivacy: {
      async processInbox() {
        calls.push('privacy');
        return { kind: 'ERASURE_STAGED', shopId: 'shop', requestedOrderCount: 0, matchedPurchaseCount: 0 };
      },
    },
    productPresence: {
      async processDeleteInbox() {
        calls.push('product-presence');
        return 'marked';
      },
    },
  });
  const handlers = createDurableWorkerHandlers(
    core,
    {
      async refresh() {
        throw new Error('no provider IO');
      },
    },
    {
      async processInbox() {
        calls.push('purchase');
        return undefined;
      },
    },
  );
  return { result: await handlers.processInbox('durable-inbox', context), calls };
}

test('every subscribed webhook topic has a worker handler: none is left deferred', async () => {
  const subscribed = new Set(configs.flatMap((file) => subscriptions(file).flatMap((entry) => entry.topics)));
  assert.ok(subscribed.has('products/delete'));
  for (const topic of subscribed) {
    const { result, calls } = await dispatch(topic);
    assert.equal(result, undefined, topic);
    assert.equal(calls.length, 1, topic);
  }
  // The check can fail: a topic with no handler is deferred and stays an unsupported webhook obligation.
  const unhandled = await dispatch('products/update');
  assert.deepEqual([unhandled.result, unhandled.calls], ['deferred', []]);
});

test('staging and production subscribe to the same topics, and products/delete sends only the product id', () => {
  const shape = (file: string) =>
    subscriptions(file)
      .map((entry) => JSON.stringify(entry))
      .sort();
  assert.deepEqual(shape('shopify.app.staging.toml'), shape('shopify.app.prod.toml'));
  for (const file of configs) {
    const productDelete = subscriptions(file).filter((entry) => entry.topics.includes('products/delete'));
    assert.deepEqual(productDelete, [{ topics: ['products/delete'], includeFields: ['id'] }], file);
  }
});
