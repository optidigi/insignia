import { createHash, randomUUID } from 'node:crypto';
import { newOutboxEvent } from '@insignia/application';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { CONFIG_DRAFT_STORAGE_VERSION } from '../../src/repositories/config.js';
import { PgOutboxRepository } from '../../src/repositories/delivery/pg-outbox-repository.js';
import { PgTransactionRunner } from '../../src/repositories/delivery/pg-transaction-runner.js';
import { createTestShop, openTestDatabase, openTestDurableCore } from '../support/postgres.js';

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
      const transactions = new PgTransactionRunner(database);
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
      await expect(transactions.run((transaction) => outbox.add(transaction, oversized))).rejects.toThrow(
        'durable size limit',
      );
      await expect(
        transactions.run((transaction) =>
          outbox.add(transaction, {
            ...event(shopId, randomUUID()),
            occurredAt: future,
            availableAt: future,
            purgeAfter: new Date(future.getTime() + 179 * 24 * 60 * 60 * 1000),
          }),
        ),
      ).rejects.toThrow();
      const existing = event(shopId, randomUUID());
      await transactions.run((transaction) => outbox.add(transaction, existing));
      await expect(
        transactions.run((transaction) =>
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
      const transactions = new PgTransactionRunner(database);
      for (const payload of [{ amount: Number.NaN }, { omitted: undefined }, [undefined], { limit: Infinity }]) {
        const candidate = { ...event(shopId, randomUUID()), payload };
        await expect(transactions.run((transaction) => outbox.add(transaction, candidate))).rejects.toBeInstanceOf(
          TypeError,
        );
      }
      expect(await outbox.claim(shopId, new Date(), randomUUID(), new Date(Date.now() + 30_000), 10)).toEqual([]);
    } finally {
      await database.destroy();
    }
  });

  it('denies acknowledgement after the database lease deadline even before a new claim', async () => {
    const database = await openTestDatabase();
    try {
      const { shopId } = await createTestShop(database);
      const outbox = new PgOutboxRepository(database);
      const outboxEvent = event(shopId, randomUUID());
      await new PgTransactionRunner(database).run((transaction) => outbox.add(transaction, outboxEvent));
      const owner = randomUUID();
      const claimed = await outbox.claim(shopId, new Date(), owner, new Date(Date.now() + 30_000), 1);
      expect(claimed.map((row) => row.id)).toEqual([outboxEvent.id]);
      await sql`update outbox_events set lease_until = clock_timestamp() - interval '1 second' where id = ${outboxEvent.id}`.execute(
        database,
      );
      expect(await outbox.acknowledge(shopId, outboxEvent.id, owner, 1)).toBe('not_owned');
      const recovered = await outbox.claim(shopId, new Date(), randomUUID(), new Date(Date.now() + 30_000), 1);
      expect(recovered[0]?.attempts).toBe(2);
    } finally {
      await database.destroy();
    }
  });

  it('uses database time to decide whether an event is available', async () => {
    const database = await openTestDatabase();
    try {
      const { shopId } = await createTestShop(database);
      const outbox = new PgOutboxRepository(database);
      const candidate = { ...event(shopId, randomUUID()), availableAt: new Date(Date.now() + 60_000) };
      await new PgTransactionRunner(database).run((transaction) => outbox.add(transaction, candidate));
      const claimedFuture = new Date(Date.now() + 120_000);
      expect(
        await outbox.claim(shopId, claimedFuture, randomUUID(), new Date(claimedFuture.getTime() + 30_000), 1),
      ).toEqual([]);
      await sql`update outbox_events set available_at = clock_timestamp() - interval '1 second' where id = ${candidate.id}`.execute(
        database,
      );
      expect(
        (await outbox.claim(shopId, new Date(), randomUUID(), new Date(Date.now() + 30_000), 1)).map((row) => row.id),
      ).toEqual([candidate.id]);
    } finally {
      await database.destroy();
    }
  });

  it('fences installation-bound claims and acknowledgements after reinstall', async () => {
    const database = await openTestDatabase();
    const core = openTestDurableCore();
    try {
      const { shopId, generation } = await createTestShop(database);
      const { outbox, transactions, tenants, configs } = core;
      const oldEvent = event(shopId, randomUUID(), generation);
      await transactions.run((transaction) => outbox.add(transaction, oldEvent));
      const oldOwner = randomUUID();
      const oldClaim = await outbox.claim(shopId, new Date(), oldOwner, new Date(Date.now() + 30_000), 1);
      expect(oldClaim.map((row) => row.id)).toEqual([oldEvent.id]);
      expect(oldClaim[0]?.installationGeneration).toBe(generation);
      const nextGeneration = await transactions.run((transaction) => tenants.startInstallation(transaction, shopId));
      expect(nextGeneration).toBe('2');
      expect(await outbox.acknowledge(shopId, oldEvent.id, oldOwner, 1)).toBe('not_owned');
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
      const claimed = await outbox.claim(shopId, new Date(), randomUUID(), new Date(Date.now() + 30_000), 10);
      expect(claimed.map((row) => row.id).sort()).toEqual([independentEvent.id, newEvent.id].sort());
      expect(claimed.map((row) => row.installationGeneration).sort()).toEqual([null, nextGeneration].sort());
    } finally {
      await Promise.all([core.close(), database.destroy()]);
    }
  });

  it('leases once across independent connections and recovers a committed event after lease expiry', async () => {
    const left = await openTestDatabase();
    const right = await openTestDatabase();
    try {
      const { shopId } = await createTestShop(left);
      const outboxLeft = new PgOutboxRepository(left);
      const outboxRight = new PgOutboxRepository(right);
      const outboxEvent = event(shopId, randomUUID());
      await new PgTransactionRunner(left).run((transaction) => outboxLeft.add(transaction, outboxEvent));
      const now = new Date();
      const firstLeaseUntil = new Date(now.getTime() + 30_000);
      const leftToken = randomUUID();
      const rightToken = randomUUID();
      const [leftClaim, rightClaim] = await Promise.all([
        outboxLeft.claim(shopId, now, leftToken, firstLeaseUntil, 1),
        outboxRight.claim(shopId, now, rightToken, firstLeaseUntil, 1),
      ]);
      expect(leftClaim.length + rightClaim.length).toBe(1);
      const firstToken = leftClaim.length ? leftToken : rightToken;
      const firstAttempt = (leftClaim[0] ?? rightClaim[0])?.attempts;
      expect(firstAttempt).toBe(1);
      // Reuse the same owner to prove the attempt itself fences a stale acknowledgement.
      const recoveryToken = firstToken;
      const fakeFuture = new Date(firstLeaseUntil.getTime() + 60_000);
      expect(
        await outboxRight.claim(shopId, fakeFuture, recoveryToken, new Date(fakeFuture.getTime() + 30_000), 1),
      ).toEqual([]);
      await sql`update outbox_events set lease_until = clock_timestamp() - interval '1 second' where id = ${outboxEvent.id}`.execute(
        left,
      );
      const recovered = await outboxRight.claim(shopId, new Date(), recoveryToken, new Date(Date.now() + 30_000), 1);
      expect(recovered.map((row) => row.id)).toEqual([outboxEvent.id]);
      expect(recovered[0]?.attempts).toBe(2);
      expect(await outboxLeft.acknowledge(shopId, outboxEvent.id, firstToken, 1)).toBe('not_owned');
      expect(await outboxRight.acknowledge(shopId, outboxEvent.id, recoveryToken, 2)).toBe('acknowledged');
      expect(await outboxRight.acknowledge(shopId, outboxEvent.id, recoveryToken, 2)).toBe('already_delivered');
      expect(await outboxLeft.claim(shopId, new Date(), randomUUID(), new Date(Date.now() + 30_000), 1)).toEqual([]);
    } finally {
      await Promise.all([left.destroy(), right.destroy()]);
    }
  });
});
