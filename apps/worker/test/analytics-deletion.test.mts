import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAnalyticsDeletion, createVisitorDeletion } from '../dist/analytics-deletion.js';
import { AnalyticsUnavailableError } from '../dist/failure-detail.js';

const store = '3a5f3c8e-7d4b-4c57-9b57-0d7f5f0a8a11';
const person = (index: number, owner = store) => ({
  uuid: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  properties: { store: owner },
});
const configured = { POSTHOG_DELETION_KEY: 'phx_synthetic', POSTHOG_PROJECT_ID: '7' };

function deletion(
  env: NodeJS.ProcessEnv,
  persons: ReturnType<typeof person>[],
  { status = 200, pending = [] as string[], personUuid = null as string | null } = {},
) {
  const settled: string[] = [];
  const requests: { url: URL; init: RequestInit }[] = [];
  const pass = createAnalyticsDeletion({
    env,
    store: {
      claimDeletion: async () => ({ analyticsId: store, personUuid }),
      rememberDeletedPerson: async (_id, uuid) => {
        assert.ok(requests.every(({ init }) => init.method !== 'POST'));
        settled.push(uuid);
      },
      settleDeletion: async (_id, state) => void settled.push(state),
    },
    fetch: async (input, init = {}) => {
      const url = new URL(String(input));
      requests.push({ url, init });
      if (url.pathname.endsWith('/deletion_status/')) {
        assert.equal(url.searchParams.get('status'), 'pending');
        const asked = url.searchParams.get('person_uuid');
        return Response.json({ results: pending.filter((uuid) => uuid === asked) }, { status });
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
  assert.deepEqual(settled, [persons.at(-1)?.uuid, 'deleting']);
});

test('the job ends when the events of its own last request are gone, whatever other stores still wait for', async () => {
  const [own, other] = [person(1).uuid, person(2).uuid];
  for (const [personUuid, pending, state] of [
    [own, [own, other], 'deleting'],
    [own, [other], 'gone'],
    [null, [other], 'gone'],
  ] as const) {
    const { pass, settled } = deletion(configured, [], { pending: [...pending], personUuid });
    await pass.runOnce();
    assert.deepEqual(settled, [state]);
  }
});

test('the job stays, and nothing is deleted, without a key, on an error, or when another store is answered', async () => {
  for (const { pass, settled, requests } of [
    deletion({}, []),
    deletion(configured, [], { status: 503 }),
    deletion(configured, [person(1), person(2, 'another-store')]),
  ]) {
    await assert.rejects(pass.runOnce());
    assert.deepEqual(settled, []);
    assert.ok(requests.every(({ init }) => init.method !== 'POST'));
  }
});

test('only an answer that PostHog could not give counts as temporary', async () => {
  const failure = (env: NodeJS.ProcessEnv, answer: () => Promise<Response>) =>
    createAnalyticsDeletion({
      env,
      store: {
        claimDeletion: async () => ({ analyticsId: store, personUuid: null }),
        rememberDeletedPerson: async () => {},
        settleDeletion: async () => {},
      },
      fetch: answer,
    })
      .runOnce()
      .then(
        () => assert.fail('the job must fail'),
        (error: unknown) => error instanceof AnalyticsUnavailableError,
      );
  const status = (code: number) => async () => new Response('{}', { status: code });
  assert.equal(await failure(configured, status(503)), true);
  assert.equal(await failure(configured, status(429)), true);
  assert.equal(
    await failure(configured, async () => {
      throw new DOMException('timed out', 'TimeoutError');
    }),
    true,
  );
  assert.equal(await failure(configured, status(401)), false);
  assert.equal(await failure(configured, async () => new Response('<html>')), false);
  assert.equal(await failure({}, status(200)), false);
});

test('visitors of the site are deleted from their own project with events and recordings, or stay due', async () => {
  const visitor = '00000000-0000-4000-8000-000000000001';
  const own = { ...configured, POSTHOG_SITE_KEY: 'phx_site', POSTHOG_SITE_PROJECT_ID: '8' };
  async function run(env: NodeJS.ProcessEnv, answer: unknown, status = 202, ids = [visitor]) {
    const done: string[] = [];
    const requests: { url: string; key: unknown; body: unknown }[] = [];
    const logged: unknown[] = [];
    const failed = await createVisitorDeletion({
      env,
      visitors: {
        forget: async () => {},
        claimDeletions: async () => ids,
        deleted: async (deleted) => void done.push(...deleted),
      },
      logger: { warn: (...line) => void logged.push(line) },
      fetch: async (url, init) => {
        const key = new Headers(init?.headers).get('Authorization');
        requests.push({ url: String(url), key, body: JSON.parse(String(init?.body)) });
        return Response.json(answer, { status });
      },
    })
      .runOnce()
      .then(
        () => false,
        () => true,
      );
    return { done, failed, requests, logged };
  }
  const taken = { persons_deleted: 0, persons_queued_for_deletion: 1, deletion_errors: [] };
  assert.deepEqual(await run(own, taken), {
    done: [visitor],
    failed: false,
    requests: [
      {
        url: 'https://eu.posthog.com/api/projects/8/persons/bulk_delete/',
        key: 'Bearer phx_site',
        body: { distinct_ids: [visitor], delete_events: true, delete_recordings: true },
      },
    ],
    logged: [],
  });
  const unknown = await run(own, { ...taken, persons_queued_for_deletion: 0 });
  assert.deepEqual([unknown.done, unknown.logged], [[visitor], [['site_visitors_not_found', { count: 1 }]]]);
  for (const [env, answer, status] of [
    [own, { ...taken, deletion_errors: [{ person_uuid: visitor, step: 'events' }] }, 202],
    [own, { deletion_errors: [] }, 202],
    [own, taken, 403],
    [{ ...configured, POSTHOG_SITE_PROJECT_ID: '8' }, taken, 202],
  ] as const) {
    const { done, failed } = await run(env, answer, status);
    assert.deepEqual([done, failed], [[], true]);
  }
  assert.deepEqual(await run({}, {}, 202, []), { done: [], failed: false, requests: [], logged: [] });
});
