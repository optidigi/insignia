import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PoolClient } from 'pg';
import { clearRestoredWebhookJobs, RESTORABLE_QUEUE_SCHEMAS } from './restore-webhook-queue.mts';

const inboxId = '7d1f4a58-8e0e-4f3a-9a40-2c1b0f6d5e11';

/** Answers the cleanup's queries for a restored queue on `version`, with no conflicting or remaining job. */
function restoredDatabase(version: number) {
  const statements: string[] = [];
  const client = {
    async query(text: string) {
      statements.push(text.replace(/\s+/g, ' ').trim());
      if (text.includes('to_regnamespace')) return { rowCount: 1, rows: [{ installed: true }] };
      if (text.startsWith('SELECT version FROM pgboss.version')) return { rowCount: 1, rows: [{ version }] };
      return { rowCount: 0, rows: [] };
    },
  };
  return { client: client as unknown as PoolClient, statements };
}

test('an archive taken on queue schema 48 or 49 is cleaned with the same statements', async () => {
  assert.deepEqual([...RESTORABLE_QUEUE_SCHEMAS].sort(), [48, 49]);
  const runs = [];
  for (const version of [48, 49]) {
    const { client, statements } = restoredDatabase(version);
    await clearRestoredWebhookJobs(client, [inboxId]);
    runs.push(statements);
  }
  assert.deepEqual(runs[0], runs[1]);
  assert.ok(runs[0]?.some((sql) => sql.startsWith('DELETE FROM pgboss.job WHERE name=$1')));
});

test('any other restored queue schema is refused before a job is touched', async () => {
  for (const version of [43, 47, 50]) {
    const { client, statements } = restoredDatabase(version);
    await assert.rejects(clearRestoredWebhookJobs(client, [inboxId]), /Unreviewed restore queue schema/);
    assert.ok(!statements.some((sql) => /pgboss\.job|shopify_webhook_deliveries/.test(sql)));
  }
});
