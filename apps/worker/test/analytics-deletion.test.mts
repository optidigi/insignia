import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAnalyticsDeletion } from '../dist/analytics-deletion.js';

const store = '3a5f3c8e-7d4b-4c57-9b57-0d7f5f0a8a11';
const person = (index: number, owner = store) => ({
  uuid: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  properties: { store: owner },
});
const configured = { POSTHOG_DELETION_KEY: 'phx_synthetic', POSTHOG_PROJECT_ID: '7' };

function deletion(env: NodeJS.ProcessEnv, persons: ReturnType<typeof person>[], status = 200, pending: unknown[] = []) {
  const settled: string[] = [];
  const requests: { url: URL; init: RequestInit }[] = [];
  const pass = createAnalyticsDeletion({
    env,
    store: {
      claimDeletion: async () => store,
      settleDeletion: async (_id, state) => void settled.push(state),
    },
    fetch: async (input, init = {}) => {
      const url = new URL(String(input));
      requests.push({ url, init });
      if (url.pathname.endsWith('/deletion_status/')) {
        assert.equal(url.searchParams.get('status'), 'pending');
        return Response.json({ results: pending }, { status });
      }
      const offset = Number(url.searchParams.get('offset'));
      return Response.json(init.method === 'POST' ? {} : { results: persons.slice(offset, offset + 100) }, { status });
    },
  });
  return { pass, settled, requests };
}

test('every person of an erased store is deleted with their events, and the job stays for a later look', async () => {
  const persons = Array.from({ length: 130 }, (_, index) => person(index));
  const { pass, settled, requests } = deletion(configured, persons);
  await pass.runOnce();
  const last = requests.at(-1);
  assert.equal(last?.url.href, 'https://eu.posthog.com/api/projects/7/persons/bulk_delete/');
  assert.deepEqual(JSON.parse(String(last?.init.body)), { ids: persons.map(({ uuid }) => uuid), delete_events: true });
  assert.deepEqual(settled, ['deleting']);
});

test('the job ends only without a person of the store and without a pending deletion of events', async () => {
  const waiting = deletion(configured, [], 200, [{ status: 'pending' }]);
  await waiting.pass.runOnce();
  assert.deepEqual(waiting.settled, ['deleting']);
  const done = deletion(configured, []);
  await done.pass.runOnce();
  assert.deepEqual(done.settled, ['gone']);
});

test('the job stays, and nothing is deleted, without a key, on an error, or when another store is answered', async () => {
  for (const { pass, settled, requests } of [
    deletion({}, []),
    deletion(configured, [], 503),
    deletion(configured, [person(1), person(2, 'another-store')]),
  ]) {
    await assert.rejects(pass.runOnce());
    assert.deepEqual(settled, []);
    assert.ok(requests.every(({ init }) => init.method !== 'POST'));
  }
});
