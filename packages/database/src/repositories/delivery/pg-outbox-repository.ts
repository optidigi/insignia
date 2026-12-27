import { isDeepStrictEqual } from 'node:util';
import { MAX_DURABLE_PAYLOAD_BYTES, type OutboxEvent, type OutboxRepository } from '@insignia/application';
import { type Kysely, sql, type Transaction } from 'kysely';
import type { Database } from '../../client/database.js';
import { canonicalJson } from '../../hash/canonical.js';

export class PgOutboxRepository implements OutboxRepository<Transaction<Database>> {
  constructor(private readonly database: Kysely<Database>) {}

  async add(transaction: Transaction<Database>, event: OutboxEvent): Promise<string> {
    const canonicalPayload = canonicalJson(event.payload);
    if (Buffer.byteLength(canonicalPayload, 'utf8') > MAX_DURABLE_PAYLOAD_BYTES)
      throw new TypeError('Outbox payload exceeds durable size limit');
    const normalizedPayload = JSON.parse(canonicalPayload) as unknown;
    const shop = await transaction
      .selectFrom('shops')
      .innerJoin('installation_generations as generation', (join) =>
        join
          .onRef('generation.shop_id', '=', 'shops.shop_id')
          .onRef('generation.generation', '=', 'shops.current_generation'),
      )
      .select(['shops.current_generation', 'generation.deactivated_at'])
      .where('shops.shop_id', '=', event.shopId)
      .forNoKeyUpdate('shops')
      .executeTakeFirst();
    if (!shop) throw new Error('Outbox shop does not exist');
    if (event.installationGeneration !== null && event.installationGeneration !== shop.current_generation) {
      throw new Error('Outbox event belongs to a stale installation generation');
    }
    if (event.installationGeneration !== null && shop.deactivated_at !== null) {
      throw new Error('Outbox event belongs to an inactive installation generation');
    }
    const inserted = await transaction
      .insertInto('outbox_events')
      .values({
        id: event.id,
        shop_id: event.shopId,
        installation_generation: event.installationGeneration,
        event_type: event.eventType,
        schema_version: event.schemaVersion,
        aggregate_ref: event.aggregateRef,
        payload: normalizedPayload,
        business_key: event.businessKey,
        occurred_at: event.occurredAt,
        available_at: event.availableAt,
        state: 'pending',
        attempts: 0,
        last_error_class: null,
        lease_owner: null,
        lease_until: null,
        retention_class: event.retentionClass,
        purge_after: event.purgeAfter,
        erasure_state: 'retained',
        created_at: new Date(),
      })
      .onConflict((conflict) => conflict.doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted) return inserted.id;
    if (event.businessKey === null) throw new Error('Outbox event ID collision');
    const existing = await transaction
      .selectFrom('outbox_events')
      .select([
        'id',
        'installation_generation',
        'schema_version',
        'aggregate_ref',
        'payload',
        'occurred_at',
        'available_at',
        'retention_class',
        'purge_after',
      ])
      .where('shop_id', '=', event.shopId)
      .where('event_type', '=', event.eventType)
      .where('business_key', '=', event.businessKey)
      .executeTakeFirst();
    if (
      !existing ||
      existing.installation_generation !== event.installationGeneration ||
      existing.schema_version !== event.schemaVersion ||
      existing.aggregate_ref !== event.aggregateRef ||
      existing.occurred_at.getTime() !== event.occurredAt.getTime() ||
      existing.available_at.getTime() !== event.availableAt.getTime() ||
      existing.retention_class !== event.retentionClass ||
      existing.purge_after?.getTime() !== event.purgeAfter?.getTime() ||
      !isDeepStrictEqual(existing.payload, normalizedPayload)
    ) {
      throw new Error('Outbox business key conflicts with another event');
    }
    return existing.id;
  }

  /** The row and its state stay. */
  async eraseExpiredPayloads(limit: number): Promise<number> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Invalid outbox expiry limit');
    const result = await sql<{ erased: number }>`SELECT public.expire_outbox_payloads(${limit}) AS erased`.execute(
      this.database,
    );
    return result.rows[0]?.erased ?? 0;
  }
}
