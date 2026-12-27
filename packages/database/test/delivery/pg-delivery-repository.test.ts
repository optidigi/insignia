import { createHash, randomUUID } from 'node:crypto';
import { newOutboxEvent } from '@insignia/application';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { withTransaction } from '../../src/client/database.js';
import { CONFIG_DRAFT_STORAGE_VERSION } from '../../src/repositories/config.js';
import { PgOutboxRepository } from '../../src/repositories/delivery/pg-outbox-repository.js';
import { createTestShop, openTestDatabase, openTestDurableCore, outboxRows } from '../support/postgres.js';

function event(shopId: string, businessKey: string, installationGeneration: string | null = null) {
  const now = new Date();
  return newOutboxEvent({
    shopId,
    installationGeneration,
    eventType: 'synthetic.processed',
    schemaVersion: 1,
    aggregateRef: businessKey,
    payload: { businessKey },
    businessKey,
    occurredAt: now,
    availableAt: now,
    retentionClass: 'test-transient',
    purgeAfter: new Date(now.getTime() + 60_000),
  });
}

describe('durable delivery tables on PostgreSQL 18', () => {
  it('uses PostgreSQL 18', async () => {
    const database = await openTestDatabase();
    try {
      const result = await sql<{ server_version_num: string }>`show server_version_num`.execute(database);
      expect(Math.floor(Number(result.rows[0]?.server_version_num) / 10_000)).toBe(18);
    } finally {
      await database.destroy();
    }
  });

  it('bounds payload size and retention at the durable boundary', async () => {
    const database = await openTestDatabase();
    try {
      const { shopId } = await createTestShop(database);
      const outbox = new PgOutboxRepository(database);
      const future = new Date('2099-01-01T00:00:00.000Z');
      const insertInbox = (receivedAt: Date, purgeAfter: Date) =>
        database
          .insertInto('inbox_messages')
          .values({
            id: randomUUID(),
            source: 'synthetic.provider',
            external_delivery_id: randomUUID(),
            shop_id: shopId,
            installation_generation: null,
            payload: Buffer.from('{}'),
            payload_sha256: createHash('sha256').update('{}').digest('hex'),
            received_at: receivedAt,
            state: 'pending',
            attempts: 0,
            last_error_class: null,
            retention_class: 'test-transient',
            purge_after: purgeAfter,
            lease_owner: null,
            lease_until: null,
            erasure_state: 'retained',
          })
          .returning('id')
          .executeTakeFirstOrThrow();
      await expect(insertInbox(future, new Date(future.getTime() + 179 * 24 * 60 * 60 * 1000))).rejects.toThrow();
      const receivedAt = new Date();
      const receipt = await insertInbox(receivedAt, new Date(receivedAt.getTime() + 60_000));
      const collected = await database
        .selectFrom('inbox_messages')
        .select('collected_at')
        .where('id', '=', receipt.id)
        .executeTakeFirstOrThrow();
      expect(collected.collected_at.getTime()).toBeLessThan(Date.now() + 5_000);
      await expect(
        sql`UPDATE inbox_messages SET collected_at = '2099-01-01'::timestamptz WHERE id = ${receipt.id}::uuid`.execute(
          database,
        ),
      ).rejects.toThrow('payload collection time is immutable');
      await expect(
        sql`UPDATE inbox_messages SET purge_after = collected_at + interval '181 days' WHERE id = ${receipt.id}::uuid`.execute(
          database,
        ),
      ).rejects.toThrow();
      const oversized = { ...event(shopId, randomUUID()), payload: { text: 'x'.repeat(8 * 1024 * 1024 + 1) } };
      await expect(withTransaction(database, (transaction) => outbox.add(transaction, oversized))).rejects.toThrow(
        'durable size limit',
      );
      await expect(
        withTransaction(database, (transaction) =>
          outbox.add(transaction, {
            ...event(shopId, randomUUID()),
            occurredAt: future,
            availableAt: future,
            purgeAfter: new Date(future.getTime() + 179 * 24 * 60 * 60 * 1000),
          }),
        ),
      ).rejects.toThrow();
      const existing = event(shopId, randomUUID());
      await withTransaction(database, (transaction) => outbox.add(transaction, existing));
      await expect(
        withTransaction(database, (transaction) =>
          outbox.add(transaction, {
            ...existing,
            id: randomUUID(),
            purgeAfter: new Date(existing.occurredAt.getTime() + 30_000),
          }),
        ),
      ).rejects.toThrow('Outbox business key conflicts');
      await expect(
        sql`UPDATE outbox_events SET purge_after = collected_at + interval '181 days' WHERE id = ${existing.id}::uuid`.execute(
          database,
        ),
      ).rejects.toThrow();
    } finally {
      await database.destroy();
    }
  });

  it('rejects outbox payloads that JSON serialization would silently alter', async () => {
    const database = await openTestDatabase();
    try {
      const { shopId } = await createTestShop(database);
      const outbox = new PgOutboxRepository(database);
      for (const payload of [{ amount: Number.NaN }, { omitted: undefined }, [undefined], { limit: Infinity }]) {
        const candidate = { ...event(shopId, randomUUID()), payload };
        await expect(
          withTransaction(database, (transaction) => outbox.add(transaction, candidate)),
        ).rejects.toBeInstanceOf(TypeError);
      }
      expect(await outboxRows(database, shopId)).toEqual([]);
    } finally {
      await database.destroy();
    }
  });

  it('refuses an event of an earlier installation after a reinstall and rolls its command back', async () => {
    const database = await openTestDatabase();
    const core = openTestDurableCore();
    try {
      const { shopId, generation } = await createTestShop(database);
      const { outbox, transactions, tenants, configs } = core;
      const oldEvent = event(shopId, randomUUID(), generation);
      await transactions.run((transaction) => outbox.add(transaction, oldEvent));
      const nextGeneration = await transactions.run((transaction) => tenants.startInstallation(transaction, shopId));
      expect(nextGeneration).toBe('2');
      const staleConfigId = randomUUID();
      await expect(
        transactions.run(async (transaction) => {
          await configs.createConfig(transaction, {
            shopId,
            configId: staleConfigId,
            externalProductId: staleConfigId,
            draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
            draftValue: { label: 'must roll back' },
          });
          await outbox.add(transaction, event(shopId, randomUUID(), generation));
        }),
      ).rejects.toThrow('stale installation generation');
      expect(await configs.getConfig(shopId, staleConfigId)).toBeNull();
      const independentEvent = event(shopId, randomUUID(), null);
      const newEvent = event(shopId, randomUUID(), nextGeneration);
      await transactions.run(async (transaction) => {
        await outbox.add(transaction, independentEvent);
        await outbox.add(transaction, newEvent);
      });
      const stored = Object.fromEntries(
        (await outboxRows(database, shopId)).map((row) => [row.id, row.installation_generation]),
      );
      expect(stored).toEqual({
        [oldEvent.id]: generation,
        [independentEvent.id]: null,
        [newEvent.id]: nextGeneration,
      });
    } finally {
      await Promise.all([core.close(), database.destroy()]);
    }
  });
});
