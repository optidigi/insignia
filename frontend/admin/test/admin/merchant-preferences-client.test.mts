import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantPreferencesCommandSchema, type MerchantPreferencesView } from '@insignia/contracts';
import { createMerchantPreferencesClient } from '../../src/shared/merchant-preferences-client.ts';

const initial = (): MerchantPreferencesView => ({
  version: 'merchant-preferences-v1',
  authority: 'a'.repeat(64),
  shop: 'example.myshopify.com',
  guidanceVersion: '0',
  wordingVersion: '0',
  notificationsVersion: '0',
  usageStatisticsVersion: '0',
  guidance: { dismissed: false, completedSteps: [] },
  overlays: { en: { locale: 'en', messages: {} } },
  notifications: { customerArtworkEmail: true },
  usageStatistics: true,
});
function journal() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}
test('a lost acknowledgement resumes the identical preference intent across a new page client', async () => {
  let view = initial();
  const storage = journal();
  const writes: { key: string | null; body: string }[] = [];
  let lose = true;
  const request = async (_path: string, init?: RequestInit): Promise<unknown> => {
    if (!init?.method) return structuredClone(view);
    const body = String(init.body),
      key = new Headers(init.headers).get('Idempotency-Key');
    writes.push({ key, body });
    const command = MerchantPreferencesCommandSchema.parse(JSON.parse(body));
    if (command.action !== 'guidance') throw new Error('Unexpected section');
    if (writes.length === 1) view = { ...view, guidanceVersion: '1', guidance: command.guidance };
    if (lose) {
      lose = false;
      throw new Error('Response lost after commit');
    }
    return { kind: 'saved', preferences: structuredClone(view) };
  };
  const first = createMerchantPreferencesClient(request, storage, () => 'original-guidance-key');
  await first.read();
  await assert.rejects(() => first.saveGuidance({ dismissed: true, completedSteps: ['product'] }), /lost/);
  const reloaded = createMerchantPreferencesClient(request, storage, () => 'must-not-replace-original-key');
  assert.equal((await reloaded.read()).guidance.dismissed, true);
  assert.deepEqual(writes[1], writes[0]);
  assert.equal(storage.getItem('insignia:pending-preferences:v1:example.myshopify.com:guidance'), null);
});
test('a prior-installation pending write never dispatches with a new authority', async () => {
  const storage = journal();
  storage.setItem(
    'insignia:pending-preferences:v1:example.myshopify.com:guidance',
    JSON.stringify({
      key: 'old-authority-key',
      command: {
        action: 'guidance',
        authority: 'b'.repeat(64),
        expectedVersion: '0',
        guidance: { dismissed: true, completedSteps: [] },
      },
    }),
  );
  let writes = 0;
  const client = createMerchantPreferencesClient(async (_path, init) => {
    if (init?.method) writes++;
    return initial();
  }, storage);
  await assert.rejects(() => client.read(), /authority changed/);
  assert.equal(writes, 0);
});
test('unavailable pending-command custody refuses a write rather than losing its retry identity', async () => {
  let writes = 0;
  const client = createMerchantPreferencesClient(async (_path, init) => {
    if (init?.method) writes++;
    return initial();
  }, null);
  await client.read();
  await assert.rejects(() => client.saveGuidance({ dismissed: true, completedSteps: [] }), /custody/);
  assert.equal(writes, 0);
});
test('a refresh cannot silently restamp a stale edited guidance snapshot with a newer CAS version', async () => {
  let view = initial();
  let release: (() => void) | undefined;
  let block = false;
  let sentVersion: string | undefined;
  const storage = journal();
  const request = async (_path: string, init?: RequestInit): Promise<unknown> => {
    if (!init?.method) {
      if (block) {
        block = false;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return structuredClone(view);
    }
    const command = MerchantPreferencesCommandSchema.parse(JSON.parse(String(init.body)));
    sentVersion = command.expectedVersion;
    throw Object.assign(new Error('Changed'), { status: 409 });
  };
  const client = createMerchantPreferencesClient(request, storage, () => 'stale-guidance-key');
  await client.read();
  block = true;
  const refresh = client.read();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const edit = client.saveGuidance({ dismissed: true, completedSteps: [] });
  view = { ...view, guidanceVersion: '1', guidance: { dismissed: false, completedSteps: ['test'] } };
  release?.();
  await refresh;
  await assert.rejects(() => edit, /changed/i);
  assert.equal(sentVersion, '0', 'version belongs to the observed draft, not a later in-flight refresh');
});
test('#451: a Shopify BUSY 409 keeps the pending intent and its wording; it is not a conflict', async () => {
  const storage = journal();
  const keys: (string | null)[] = [];
  let busy = true;
  const request = async (_path: string, init?: RequestInit): Promise<unknown> => {
    if (!init?.method) return initial();
    keys.push(new Headers(init.headers).get('Idempotency-Key'));
    if (busy) {
      busy = false;
      throw Object.assign(new Error('Shopify is busy right now. Wait a few seconds and try again.'), {
        status: 409,
        code: 'BUSY',
      });
    }
    return {
      kind: 'saved',
      preferences: { ...initial(), guidanceVersion: '1', guidance: { dismissed: true, completedSteps: [] } },
    };
  };
  const client = createMerchantPreferencesClient(request, storage, () => 'busy-guidance-key');
  await client.read();
  await assert.rejects(() => client.saveGuidance({ dismissed: true, completedSteps: [] }), /Shopify is busy/);
  assert.notEqual(storage.getItem('insignia:pending-preferences:v1:example.myshopify.com:guidance'), null);
  const reloaded = createMerchantPreferencesClient(request, storage, () => 'must-not-replace-original-key');
  await reloaded.read();
  assert.deepEqual(keys, ['busy-guidance-key', 'busy-guidance-key']);
  assert.equal(storage.getItem('insignia:pending-preferences:v1:example.myshopify.com:guidance'), null);
});

test('the customer email choice saves as its own section with its own version, key and journal entry', async () => {
  let view = initial();
  const storage = journal();
  const writes: { key: string | null; command: unknown }[] = [];
  let lose = true;
  const request = async (_path: string, init?: RequestInit): Promise<unknown> => {
    if (!init?.method) return structuredClone(view);
    const command = MerchantPreferencesCommandSchema.parse(JSON.parse(String(init.body)));
    writes.push({ key: new Headers(init.headers).get('Idempotency-Key'), command });
    if (command.action !== 'notifications') throw new Error('Unexpected section');
    if (command.expectedVersion !== view.notificationsVersion)
      throw Object.assign(new Error('changed'), { status: 409 });
    if (writes.length === 1) view = { ...view, notificationsVersion: '1', notifications: command.notifications };
    if (lose) {
      lose = false;
      throw new Error('Response lost after commit');
    }
    return { kind: 'saved', preferences: structuredClone(view) };
  };
  const first = createMerchantPreferencesClient(request, storage, () => 'original-notifications-key');
  await first.read();
  await assert.rejects(() => first.saveNotifications({ customerArtworkEmail: false }), /lost/);
  const reloaded = createMerchantPreferencesClient(request, storage, () => 'must-not-replace-original-key');
  assert.equal((await reloaded.read()).notifications.customerArtworkEmail, false);
  assert.deepEqual(
    writes.map((write) => write.key),
    ['original-notifications-key', 'original-notifications-key'],
  );
  assert.deepEqual(writes[0]?.command, {
    action: 'notifications',
    authority: 'a'.repeat(64),
    expectedVersion: '0',
    notifications: { customerArtworkEmail: false },
  });
  assert.equal(storage.getItem('insignia:pending-preferences:v1:example.myshopify.com:notifications'), null);
  assert.equal(view.guidanceVersion, '0');
  assert.equal(view.wordingVersion, '0');
});
test('opening a page with nothing to resume reads the store preferences once', async () => {
  let reads = 0;
  const client = createMerchantPreferencesClient(async (_path, init) => {
    if (!init?.method) reads++;
    return initial();
  }, journal());
  assert.equal((await client.read()).notifications.customerArtworkEmail, true);
  assert.equal(reads, 1);
});

function notificationsServer(outcomes: ('saved' | 502)[]) {
  let view = initial();
  const writes: { key: string | null; command: unknown }[] = [];
  const committed = new Set<string | null>();
  const request = async (_path: string, init?: RequestInit): Promise<unknown> => {
    if (!init?.method) return structuredClone(view);
    const command = MerchantPreferencesCommandSchema.parse(JSON.parse(String(init.body)));
    const key = new Headers(init.headers).get('Idempotency-Key');
    writes.push({ key, command });
    if (command.action !== 'notifications') throw new Error('Unexpected section');
    if ((outcomes.shift() ?? 'saved') === 502) throw Object.assign(new Error('Bad gateway'), { status: 502 });
    if (!committed.has(key)) {
      if (command.expectedVersion !== view.notificationsVersion)
        throw Object.assign(new Error('changed'), { status: 409 });
      committed.add(key);
      view = {
        ...view,
        notificationsVersion: String(Number(view.notificationsVersion) + 1),
        notifications: command.notifications,
      };
    }
    return { kind: 'saved', preferences: structuredClone(view) };
  };
  return { request, writes, current: () => view };
}
test('retrying a failed save resends only the unresolved write with its original key', async () => {
  const server = notificationsServer([502, 'saved', 502]);
  let keys = 0;
  const client = createMerchantPreferencesClient(server.request, journal(), () => `notifications-key-${++keys}`);
  await client.read();
  await assert.rejects(() => client.saveNotifications({ customerArtworkEmail: false }), /Bad gateway/);
  assert.equal(
    (await client.retryNotifications({ customerArtworkEmail: false })).notifications.customerArtworkEmail,
    false,
  );
  assert.deepEqual(
    server.writes.map((write) => write.key),
    ['notifications-key-1', 'notifications-key-1'],
  );
  assert.equal(server.current().notificationsVersion, '1');
});
test('a refresh reads the current choices without resending an unfinished save, which can still be retried', async () => {
  const server = notificationsServer([502]);
  let keys = 0;
  const client = createMerchantPreferencesClient(server.request, journal(), () => `notifications-key-${++keys}`);
  await client.read();
  await assert.rejects(() => client.saveNotifications({ customerArtworkEmail: false }), /Bad gateway/);
  assert.equal((await client.refresh()).notifications.customerArtworkEmail, true);
  assert.equal(server.writes.length, 1);
  await client.retryNotifications({ customerArtworkEmail: false });
  assert.deepEqual(
    server.writes.map((write) => write.key),
    ['notifications-key-1', 'notifications-key-1'],
  );
});
test('retrying with nothing left to resume sends one new write', async () => {
  const server = notificationsServer([]);
  let rejected = true;
  const request = async (path: string, init?: RequestInit) => {
    if (init?.method && rejected) {
      rejected = false;
      throw Object.assign(new Error('Unprocessable'), { status: 422 });
    }
    return server.request(path, init);
  };
  let keys = 0;
  const client = createMerchantPreferencesClient(request, journal(), () => `notifications-key-${++keys}`);
  await client.read();
  await assert.rejects(() => client.saveNotifications({ customerArtworkEmail: false }), /Unprocessable/);
  assert.equal(
    (await client.retryNotifications({ customerArtworkEmail: false })).notifications.customerArtworkEmail,
    false,
  );
  assert.deepEqual(
    server.writes.map((write) => write.key),
    ['notifications-key-2'],
  );
});
