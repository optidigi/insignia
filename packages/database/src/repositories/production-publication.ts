import {
  buildProductPolicyProjection,
  buildPublicConfig,
  newOutboxEvent,
  type ProductPolicyMode,
  publicKeyFingerprint,
} from '@insignia/application';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../client/database.js';
import { PgOutboxRepository } from './delivery/pg-outbox-repository.js';
import { createPublicationRepository, PUBLICATION_RECORDED } from './publication.js';

type Field = 'public_config' | 'registration' | 'policy';
type Tenant = {
  shopId: string;
  installationGeneration: string;
  shopifyShopId: string;
  appId: string;
};
type Target = Tenant & { field: Field; productId?: string };
type Observed = { ownerId: string; namespace: string; key: string; type: string; value: string; compareDigest: string };
export type ProductionPublicationRemote = {
  read(target: Target): Promise<Observed | null>;
  set(target: Target & { value: string; compareDigest: string | null }): Promise<{ observed: Observed }>;
};
type Projection = {
  version: 'm4-publication-v1';
  productId: string;
  shopifyShopId: string;
  generationHex: string;
  epoch: number;
  mode: ProductPolicyMode;
  publicConfig: string;
  registrationPending: string;
  registrationReady: string;
  policy: string;
};
type ProgressPhase =
  | 'prepared'
  | 'shop-config-written'
  | 'pending-written'
  | 'policy-written'
  | 'ready-written'
  | 'activation-pending'
  | 'conflict'
  | 'active';
type Progress = {
  phase: ProgressPhase;
  version: string;
  mode: ProductPolicyMode;
  prior_registration_digest: string | null;
  prior_policy_digest: string | null;
  prior_public_config_digest: string | null;
};
type Stored = {
  operation: {
    shopId: string;
    configId: string;
    operationId: string;
    revisionId: string;
    installationGeneration: string;
    operationSequence: string;
    expectedProjection: unknown;
    status: string;
  };
  progress: Progress;
};
export type PublicationAdvanceResult =
  /** Send again: a step was written, or its write did not land or could not be confirmed. */
  | { kind: 'PENDING'; phase: ProgressPhase }
  /** Nothing is written yet: it could not go live now. */
  | { kind: 'WAITING_RELEASE'; phase: 'prepared' }
  | { kind: 'ACTIVE'; phase: 'active' }
  | { kind: 'REMOTE_READY_ACTIVATION_PENDING'; phase: 'activation-pending' }
  /** A field holds a value Insignia didn't write. Nothing was written over it, and this publish has ended. */
  | { kind: 'CONFLICT'; phase: 'conflict' }
  /** The keys, the installation or a newer publish made this one impossible to finish. */
  | { kind: 'FAILED'; phase: ProgressPhase };

/** The product's Shopify enforcement anchors contradict durable publication state in a way no
 * publication can explain. Publication stops before any write; it needs support, not a retry. */
export class PublicationAnchorConflictError extends Error {
  override readonly name = 'PublicationAnchorConflictError';
}

const uuidHex = (uuid: string) => uuid.replaceAll('-', '');
const productGid = (id: string) => `gid://shopify/Product/${id}`;
export function publicationProjection(value: unknown): Projection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Publication projection missing');
  const p = value as Partial<Projection>;
  if (
    p.version !== 'm4-publication-v1' ||
    !/^[1-9][0-9]*$/.test(p.productId ?? '') ||
    !/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(p.shopifyShopId ?? '') ||
    !/^[0-9a-f]{32}$/.test(p.generationHex ?? '') ||
    !Number.isSafeInteger(p.epoch) ||
    (p.mode !== 'required' && p.mode !== 'optional') ||
    typeof p.publicConfig !== 'string' ||
    typeof p.registrationPending !== 'string' ||
    typeof p.registrationReady !== 'string' ||
    typeof p.policy !== 'string'
  )
    throw new Error('Publication projection malformed');
  return p as Projection;
}
export function exactPublicationField(observed: Observed | null, target: Target, expected: string): boolean {
  if (!observed) return false;
  const key =
    target.field === 'public_config'
      ? 'insignia_public_config_v2'
      : target.field === 'registration'
        ? 'insignia_registration_v2'
        : 'insignia_policy_v2';
  const ownerId = target.field === 'public_config' ? target.shopifyShopId : target.productId;
  return (
    observed.ownerId === ownerId &&
    observed.namespace === `app--${target.appId}` &&
    observed.key === key &&
    observed.type === (target.field === 'public_config' ? 'json' : 'single_line_text_field') &&
    observed.value === expected &&
    /^[a-f0-9]{64}$/.test(observed.compareDigest)
  );
}
const REGISTRATION_ANCHOR = /^([0-9a-f]{32}):([1-9][0-9]{0,9}):(ready|pending)$/;
const POLICY_ANCHOR = /^([0-9a-f]{32}):([1-9][0-9]{0,9}):(required|optional)$/;

function parseAnchor(value: string | undefined, pattern: RegExp) {
  const [, generationHex, revision, state] = pattern.exec(value ?? '') ?? [];
  if (!generationHex || !revision || !state) return null;
  const sequence = Number(revision);
  return sequence <= 0xffff_ffff ? { generationHex, sequence, state } : null;
}

type Anchor = NonNullable<ReturnType<typeof parseAnchor>>;

/** Anchors exactly as a deactivated generation's publication leaves them, finished or stopped by its
 * uninstall. A publication writes `pending` registration, then policy, then `ready` registration.
 * Across installations, compare generation numbers because erasure can reset the sequence. */
function deactivatedLeftover(
  registration: Anchor,
  policy: Anchor | null,
  earlier: ReadonlyMap<string, bigint>,
): boolean {
  const registrationGeneration = earlier.get(registration.generationHex);
  if (registrationGeneration === undefined) return false;
  if (registration.state === 'ready')
    return policy?.generationHex === registration.generationHex && policy.sequence === registration.sequence;
  if (!policy) return true;
  if (policy.generationHex === registration.generationHex) return policy.sequence <= registration.sequence;
  const policyGeneration = earlier.get(policy.generationHex);
  return policyGeneration !== undefined && policyGeneration < registrationGeneration;
}

/** Whether a product without a live publication has fields its next publish may replace: none, those an earlier
 * installation left, or the finished pair Shopify's Duplicate copied from another product. */
function replaceable(
  registration: Observed | null,
  policy: Observed | null,
  generationHex: string,
  earlier: ReadonlyMap<string, bigint>,
  neverPublished: boolean,
): boolean {
  if (!registration && !policy) return true;
  const r = parseAnchor(registration?.value, REGISTRATION_ANCHOR);
  const p = parseAnchor(policy?.value, POLICY_ANCHOR);
  if (!r || (policy && !p)) return false;
  if (deactivatedLeftover(r, p, earlier)) return true;
  return (
    neverPublished &&
    r.state === 'ready' &&
    p !== null &&
    r.generationHex === generationHex &&
    p.generationHex === generationHex &&
    r.sequence === p.sequence
  );
}

/** One production seam: callers select immutable revision and mode, never remote values. */
export class PgProductionPublication {
  constructor(
    private readonly database: Kysely<Database>,
    private readonly remote: ProductionPublicationRemote,
    private readonly appId: string,
    /** Whether a publish of this installation could go live now. If not, it writes nothing. */
    private readonly admit: (scope: { shopId: string; installationGeneration: string }) => Promise<boolean>,
  ) {
    if (!/^[1-9][0-9]*$/.test(appId)) throw new Error('Invalid trusted app identity');
  }

  private async load(
    shopId: string,
    configId: string,
    operationId: string,
    database: Kysely<Database> = this.database,
  ): Promise<Stored | null> {
    const result = await sql<{
      shop_id: string;
      config_id: string;
      operation_id: string;
      revision_id: string;
      installation_generation: string;
      operation_sequence: string;
      expected_projection: unknown;
      status: string;
      phase: ProgressPhase;
      version: string;
      mode: ProductPolicyMode;
      prior_registration_digest: string | null;
      prior_policy_digest: string | null;
      prior_public_config_digest: string | null;
    }>`SELECT o.shop_id, o.config_id, o.operation_id, o.revision_id,
      o.installation_generation::text, o.operation_sequence::text, o.expected_projection, o.status,
      p.phase, p.version::text, p.mode, p.prior_registration_digest, p.prior_policy_digest,
      p.prior_public_config_digest
      FROM publication_operations o JOIN m4_publication_progress p USING (shop_id, config_id, operation_id)
      WHERE o.shop_id=${shopId} AND o.config_id=${configId} AND o.operation_id=${operationId}`.execute(database);
    const row = result.rows[0];
    return row
      ? {
          operation: {
            shopId: row.shop_id,
            configId: row.config_id,
            operationId: row.operation_id,
            revisionId: row.revision_id,
            installationGeneration: row.installation_generation,
            operationSequence: row.operation_sequence,
            expectedProjection: row.expected_projection,
            status: row.status,
          },
          progress: row,
        }
      : null;
  }

  private target(tenant: Tenant, field: Field, productId: string): Target {
    return field === 'public_config' ? { ...tenant, field } : { ...tenant, field, productId: productGid(productId) };
  }

  async prepare(input: {
    shopId: string;
    configId: string;
    revisionId: string;
    operationId: string;
    mode: ProductPolicyMode;
  }): Promise<{ operationId: string; phase: ProgressPhase }> {
    if (
      !input.shopId ||
      !input.configId ||
      !input.revisionId ||
      !input.operationId ||
      input.operationId.length > 128 ||
      (input.mode !== 'required' && input.mode !== 'optional')
    )
      throw new Error('Invalid publication request');
    const existing = await this.load(input.shopId, input.configId, input.operationId);
    if (existing) {
      if (existing.operation.revisionId !== input.revisionId || existing.progress.mode !== input.mode)
        throw new Error('Publication operation idempotency conflict');
      return { operationId: input.operationId, phase: existing.progress.phase };
    }
    const preliminary = await sql<{
      generation: string;
      authorization_generation: string;
      authorization_epoch: string;
      shopify_shop_id: string;
      product_id: string;
      publication_sequence: string;
      effective_operation_id: string | null;
      recorded: boolean;
    }>`SELECT s.current_generation::text AS generation,
      i.authorization_generation::text, i.authorization_epoch::text, s.shopify_shop_id,
      c.external_product_id AS product_id, c.publication_sequence::text, c.effective_operation_id,
      ${PUBLICATION_RECORDED} AS recorded
      FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
      JOIN product_configs c ON c.shop_id=s.shop_id
      JOIN config_revisions r ON r.shop_id=c.shop_id AND r.config_id=c.config_id
      WHERE s.shop_id=${input.shopId} AND c.config_id=${input.configId} AND r.revision_id=${input.revisionId}
        AND i.deactivated_at IS NULL`.execute(this.database);
    const first = preliminary.rows[0];
    if (!first?.shopify_shop_id || !/^[1-9][0-9]*$/.test(first.product_id))
      throw new Error('Active installation and immutable Shopify Product revision required');
    const tenant: Tenant = {
      shopId: input.shopId,
      installationGeneration: first.generation,
      shopifyShopId: `gid://shopify/Shop/${first.shopify_shop_id}`,
      appId: this.appId,
    };
    const productId = first.product_id;
    const [priorConfig, priorRegistration, priorPolicy] = await Promise.all([
      this.remote.read(this.target(tenant, 'public_config', productId)),
      this.remote.read(this.target(tenant, 'registration', productId)),
      this.remote.read(this.target(tenant, 'policy', productId)),
    ]);
    // Read outside the prepare transaction, like the remote anchors it judges. That is safe: a
    // generation is deactivated once and never reactivated (a reinstall starts a new one), so the set
    // only grows: a stale read can only refuse (typed), never admit, and the
    // transaction below rechecks under lock that the current generation (whose hex is never in this
    // set) and effective record are unchanged before anything is journaled.
    const deactivated = await sql<{ authorization_generation: string; generation: string }>`
      SELECT authorization_generation::text, generation::text FROM installation_generations
      WHERE shop_id=${input.shopId} AND generation < ${first.generation}::bigint AND deactivated_at IS NOT NULL`.execute(
      this.database,
    );
    const effective = first.effective_operation_id
      ? (
          await sql<{ expected_projection: unknown; status: string }>`SELECT expected_projection, status
            FROM publication_operations WHERE shop_id=${input.shopId} AND config_id=${input.configId}
              AND operation_id=${first.effective_operation_id}`.execute(this.database)
        ).rows[0]
      : null;
    if (effective !== null && effective?.status !== 'activated')
      throw new Error('Durable effective publication is not coherent');
    const holds = (field: 'registration' | 'policy', observed: Observed | null, value: string) =>
      exactPublicationField(observed, this.target(tenant, field, productId), value);
    let own: boolean;
    if (effective) {
      const live = publicationProjection(effective.expected_projection);
      own =
        live.productId === productId &&
        live.shopifyShopId === tenant.shopifyShopId &&
        live.generationHex === uuidHex(first.authorization_generation) &&
        holds('registration', priorRegistration, live.registrationReady) &&
        holds('policy', priorPolicy, live.policy);
    } else
      own = replaceable(
        priorRegistration,
        priorPolicy,
        uuidHex(first.authorization_generation),
        new Map(deactivated.rows.map((row) => [uuidHex(row.authorization_generation), BigInt(row.generation)])),
        // A publication recorded meanwhile moves the sequence, which the transaction below refuses.
        !first.recorded,
      );
    if (!own) {
      // The latest publish ended halfway: each field still holds what that publish found, or what it wrote.
      const ended = (
        await sql<{
          expected_projection: unknown;
          prior_registration_digest: string | null;
          prior_policy_digest: string | null;
        }>`SELECT o.expected_projection, p.prior_registration_digest, p.prior_policy_digest
          FROM publication_operations o JOIN m4_publication_progress p USING (shop_id, config_id, operation_id)
          WHERE o.shop_id=${input.shopId} AND o.config_id=${input.configId} AND o.status<>'activated'
            AND o.installation_generation=${first.generation}::bigint
            AND o.operation_sequence=${first.publication_sequence}::bigint`.execute(this.database)
      ).rows[0];
      if (ended) {
        const wrote = publicationProjection(ended.expected_projection);
        own =
          ((priorRegistration?.compareDigest ?? null) === ended.prior_registration_digest ||
            holds('registration', priorRegistration, wrote.registrationPending) ||
            holds('registration', priorRegistration, wrote.registrationReady)) &&
          ((priorPolicy?.compareDigest ?? null) === ended.prior_policy_digest ||
            holds('policy', priorPolicy, wrote.policy));
      }
    }
    if (!own) throw new PublicationAnchorConflictError('The product holds publication fields Insignia did not write');

    return this.database.transaction().execute(async (tx) => {
      const locked = await sql<{
        generation: string;
        authorization_generation: string;
        authorization_epoch: string;
        shopify_shop_id: string;
        product_id: string;
        publication_sequence: string;
        effective_operation_id: string | null;
        revision_id: string;
      }>`SELECT s.current_generation::text AS generation, i.authorization_generation::text,
        i.authorization_epoch::text, s.shopify_shop_id, c.external_product_id AS product_id,
        c.publication_sequence::text, c.effective_operation_id, r.revision_id
        FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
        JOIN product_configs c ON c.shop_id=s.shop_id
        JOIN config_revisions r ON r.shop_id=c.shop_id AND r.config_id=c.config_id
        WHERE s.shop_id=${input.shopId} AND c.config_id=${input.configId} AND r.revision_id=${input.revisionId}
          AND i.deactivated_at IS NULL FOR UPDATE OF s, i, c`.execute(tx);
      const row = locked.rows[0];
      if (
        !row ||
        row.generation !== first.generation ||
        row.authorization_generation !== first.authorization_generation ||
        row.authorization_epoch !== first.authorization_epoch ||
        row.shopify_shop_id !== first.shopify_shop_id ||
        row.product_id !== productId ||
        row.effective_operation_id !== first.effective_operation_id
      )
        throw new Error('Publication installation or revision changed while preparing');
      // The config row lock orders this against the publish command that moves the pointer: a request
      // superseded while unprepared (an abandoned unprepared intent) never prepares afterwards.
      const pointer = await sql<{ revision_id: string }>`SELECT revision_id FROM m5_current_publication_pointer
        WHERE shop_id=${input.shopId} AND config_id=${input.configId}`.execute(tx);
      if (pointer.rows[0] && pointer.rows[0].revision_id !== input.revisionId)
        throw new Error('A newer publication request exists');
      const replay = await sql<{ revision_id: string; mode: ProductPolicyMode; phase: ProgressPhase }>`
        SELECT o.revision_id, p.mode, p.phase FROM publication_operations o
        JOIN m4_publication_progress p USING (shop_id, config_id, operation_id)
        WHERE o.shop_id=${input.shopId} AND o.config_id=${input.configId}
          AND o.operation_id=${input.operationId}`.execute(tx);
      if (replay.rows[0]) {
        if (replay.rows[0].revision_id !== input.revisionId || replay.rows[0].mode !== input.mode)
          throw new Error('Publication operation idempotency conflict');
        return { operationId: input.operationId, phase: replay.rows[0].phase };
      }
      if (row.publication_sequence !== first.publication_sequence)
        throw new Error('Publication installation or revision changed while preparing');
      const open = await sql<{ operation_id: string }>`SELECT p.operation_id FROM m4_publication_progress p
        JOIN publication_operations o USING (shop_id, config_id, operation_id)
        WHERE p.shop_id=${input.shopId} AND p.config_id=${input.configId}
          AND o.installation_generation=${row.generation}::bigint
          AND o.status IN ('requested','acknowledged','observed')
        LIMIT 1`.execute(tx);
      if (open.rows[0]) throw new Error('Another publication is pending');
      const nextSequence = BigInt(row.publication_sequence) + 1n;
      const keys = await sql<{
        key_id: number;
        public_key: Buffer;
        public_key_fingerprint: string;
        state: 'pending' | 'active' | 'retiring' | 'revoked' | 'destroyed';
        first_valid_day: number;
        last_valid_day: number;
      }>`SELECT key_id, public_key, public_key_fingerprint, state, first_valid_day, last_valid_day
        FROM signing_keys WHERE shop_id=${input.shopId} AND installation_generation=${row.generation}::bigint
          AND authorization_generation=${row.authorization_generation}::uuid ORDER BY key_id`.execute(tx);
      for (const key of keys.rows)
        if (publicKeyFingerprint(key.public_key) !== key.public_key_fingerprint)
          throw new Error('Durable public signing key fingerprint drift');
      const publicConfig = buildPublicConfig({
        scope: {
          shopId: input.shopId,
          installationGeneration: row.generation,
          authorizationGeneration: row.authorization_generation,
          authorizationEpoch: Number(row.authorization_epoch),
        },
        keys: keys.rows.map((key) => ({
          id: key.key_id,
          publicKey: key.public_key,
          state: key.state,
          firstDay: key.first_valid_day,
          lastDay: key.last_valid_day,
        })),
      });
      const product = buildProductPolicyProjection({
        authorizationGeneration: row.authorization_generation,
        publicationSequence: nextSequence.toString(),
        mode: input.mode,
      });
      const expected: Projection = {
        version: 'm4-publication-v1',
        productId,
        shopifyShopId: tenant.shopifyShopId,
        generationHex: uuidHex(row.authorization_generation),
        epoch: Number(row.authorization_epoch),
        mode: input.mode,
        publicConfig: publicConfig.value,
        ...product,
      };
      const operation = await createPublicationRepository(tx).request({
        shopId: input.shopId,
        configId: input.configId,
        operationId: input.operationId,
        revisionId: input.revisionId,
        installationGeneration: row.generation,
        expectedProjection: expected,
      });
      await sql`INSERT INTO m4_publication_progress (shop_id, config_id, operation_id, mode,
        prior_registration_digest, prior_policy_digest, prior_public_config_digest)
        VALUES (${input.shopId}, ${input.configId}, ${input.operationId}, ${input.mode},
          ${priorRegistration?.compareDigest ?? null}, ${priorPolicy?.compareDigest ?? null},
          ${priorConfig?.compareDigest ?? null})`.execute(tx);
      const now = new Date();
      await new PgOutboxRepository(this.database).add(
        tx,
        newOutboxEvent({
          shopId: input.shopId,
          installationGeneration: row.generation,
          eventType: 'publication.requested',
          schemaVersion: 1,
          aggregateRef: input.configId,
          payload: {
            configId: input.configId,
            revisionId: input.revisionId,
            operationId: input.operationId,
            expectedProjectionDigest: operation.expectedProjectionDigest,
          },
          businessKey: input.operationId,
          occurredAt: now,
          availableAt: now,
          retentionClass: 'publication-intent',
          purgeAfter: new Date(now.getTime() + 180 * 86400000),
        }),
      );
      return { operationId: input.operationId, phase: 'prepared' as const };
    });
  }

  private async save(
    input: Stored,
    phase: ProgressPhase,
    observed: unknown,
    database: Kysely<Database>,
  ): Promise<boolean> {
    const result = await sql`UPDATE m4_publication_progress SET phase=${phase}, version=version+1,
      last_observed=${JSON.stringify(observed)}::jsonb, last_observed_at=clock_timestamp()
      WHERE shop_id=${input.operation.shopId} AND config_id=${input.operation.configId}
        AND operation_id=${input.operation.operationId} AND version=${input.progress.version}::bigint`.execute(
      database,
    );
    return result.numAffectedRows === 1n;
  }

  private async current(input: Stored, database: Kysely<Database>): Promise<boolean> {
    const result = await sql<{ generation: string; authorization_generation: string; epoch: string; sequence: string }>`
      SELECT s.current_generation::text AS generation, i.authorization_generation::text,
        i.authorization_epoch::text AS epoch, c.publication_sequence::text AS sequence
      FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
      JOIN product_configs c ON c.shop_id=s.shop_id
      WHERE s.shop_id=${input.operation.shopId} AND c.config_id=${input.operation.configId}
        AND i.deactivated_at IS NULL`.execute(database);
    const row = result.rows[0];
    const expected = publicationProjection(input.operation.expectedProjection);
    if (
      !(
        row &&
        row.generation === input.operation.installationGeneration &&
        row.authorization_generation.replaceAll('-', '') === expected.generationHex &&
        Number(row.epoch) === expected.epoch &&
        row.sequence === input.operation.operationSequence
      )
    )
      return false;
    const keys = await sql<{
      key_id: number;
      public_key: Buffer;
      public_key_fingerprint: string;
      state: 'pending' | 'active' | 'retiring' | 'revoked' | 'destroyed';
      first_valid_day: number;
      last_valid_day: number;
    }>`SELECT key_id, public_key, public_key_fingerprint, state, first_valid_day, last_valid_day
      FROM signing_keys WHERE shop_id=${input.operation.shopId}
        AND installation_generation=${row.generation}::bigint
        AND authorization_generation=${row.authorization_generation}::uuid
      ORDER BY key_id`.execute(database);
    if (keys.rows.some((key) => publicKeyFingerprint(key.public_key) !== key.public_key_fingerprint)) return false;
    let currentConfig: ReturnType<typeof buildPublicConfig>;
    try {
      currentConfig = buildPublicConfig({
        scope: {
          shopId: input.operation.shopId,
          installationGeneration: row.generation,
          authorizationGeneration: row.authorization_generation,
          authorizationEpoch: Number(row.epoch),
        },
        keys: keys.rows.map((key) => ({
          id: key.key_id,
          publicKey: key.public_key,
          state: key.state,
          firstDay: key.first_valid_day,
          lastDay: key.last_valid_day,
        })),
      });
    } catch {
      // The pure registry builder rejects deterministic invalid premises.
      // Database/provider failures still escape rather than becoming false evidence.
      return false;
    }
    return currentConfig.value === expected.publicConfig;
  }

  private async observe(tenant: Tenant, productId: string) {
    const [publicConfig, registration, policy] = await Promise.all([
      this.remote.read(this.target(tenant, 'public_config', productId)),
      this.remote.read(this.target(tenant, 'registration', productId)),
      this.remote.read(this.target(tenant, 'policy', productId)),
    ]);
    return { publicConfig, registration, policy };
  }

  async advance(shopId: string, configId: string, operationId: string): Promise<PublicationAdvanceResult> {
    return this.database.transaction().execute(async (tx) => {
      // Serialize bounded provider dispatch with key, epoch, installation and publication changes.
      await sql`SELECT s.shop_id FROM shops s
      JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
      JOIN product_configs c ON c.shop_id=s.shop_id
      WHERE s.shop_id=${shopId} AND c.config_id=${configId}
      FOR UPDATE OF s, i, c`.execute(tx);
      const stored = await this.load(shopId, configId, operationId, tx);
      if (!stored) throw new Error('Publication was not prepared');
      const { operation, progress } = stored;
      if (progress.phase === 'active') return { kind: 'ACTIVE', phase: 'active' };
      if (progress.phase === 'conflict') return { kind: 'CONFLICT', phase: 'conflict' };
      if (['failed', 'superseded'].includes(operation.status)) return { kind: 'FAILED', phase: progress.phase };
      const journal = createPublicationRepository(tx);
      if (!(await this.current(stored, tx))) {
        await journal.fail(shopId, configId, operationId, 'publication-premise-changed');
        return { kind: 'FAILED', phase: progress.phase };
      }
      const conflict = async (observed: unknown): Promise<PublicationAdvanceResult> => {
        if (!(await this.save(stored, 'conflict', observed, tx)))
          throw new Error('Publication progress changed under its lock');
        await journal.fail(shopId, configId, operationId, 'publication-field-conflict');
        return { kind: 'CONFLICT', phase: 'conflict' };
      };
      const expected = publicationProjection(operation.expectedProjection);
      const tenant: Tenant = {
        shopId,
        installationGeneration: operation.installationGeneration,
        shopifyShopId: expected.shopifyShopId,
        appId: this.appId,
      };
      const productId = expected.productId;
      const [remote, admitted] = await Promise.all([
        this.observe(tenant, productId),
        progress.phase === 'prepared' ? this.admit(tenant) : true,
      ]);
      if (!admitted) return { kind: 'WAITING_RELEASE', phase: 'prepared' };
      const byField = {
        public_config: remote.publicConfig,
        registration: remote.registration,
        policy: remote.policy,
      };
      const desired =
        progress.phase === 'prepared'
          ? {
              field: 'public_config' as const,
              value: expected.publicConfig,
              prior: progress.prior_public_config_digest,
              next: 'shop-config-written' as const,
            }
          : progress.phase === 'shop-config-written'
            ? {
                field: 'registration' as const,
                value: expected.registrationPending,
                prior: progress.prior_registration_digest,
                next: 'pending-written' as const,
              }
            : progress.phase === 'pending-written'
              ? {
                  field: 'policy' as const,
                  value: expected.policy,
                  prior: progress.prior_policy_digest,
                  next: 'policy-written' as const,
                }
              : progress.phase === 'policy-written'
                ? {
                    field: 'registration' as const,
                    value: expected.registrationReady,
                    prior: remote.registration?.compareDigest ?? null,
                    next: 'ready-written' as const,
                  }
                : null;
      if (!desired) {
        if (
          !exactPublicationField(
            remote.publicConfig,
            this.target(tenant, 'public_config', productId),
            expected.publicConfig,
          ) ||
          !exactPublicationField(
            remote.registration,
            this.target(tenant, 'registration', productId),
            expected.registrationReady,
          ) ||
          !exactPublicationField(remote.policy, this.target(tenant, 'policy', productId), expected.policy)
        )
          return conflict(remote);
        if (progress.phase === 'ready-written') {
          const acknowledged = await journal.acknowledge(shopId, configId, operationId);
          if (acknowledged !== 'acknowledged') throw new Error('M3 publication acknowledgement stale');
          const observed = await journal.observe({ shopId, configId, operationId, projection: expected });
          if (observed !== 'observed') throw new Error('M3 publication projection mismatch');
          if (!(await this.save(stored, 'activation-pending', remote, tx)))
            throw new Error('Publication progress changed under its lock');
        }
        return { kind: 'REMOTE_READY_ACTIVATION_PENDING', phase: 'activation-pending' };
      }
      const target = this.target(tenant, desired.field, productId);
      const actual = byField[desired.field];
      if (
        desired.field === 'policy' &&
        !exactPublicationField(
          remote.registration,
          this.target(tenant, 'registration', productId),
          expected.registrationPending,
        )
      )
        return conflict(remote);
      if (
        desired.field === 'registration' &&
        progress.phase === 'policy-written' &&
        (!exactPublicationField(remote.policy, this.target(tenant, 'policy', productId), expected.policy) ||
          (!exactPublicationField(
            remote.registration,
            this.target(tenant, 'registration', productId),
            expected.registrationPending,
          ) &&
            !exactPublicationField(
              remote.registration,
              this.target(tenant, 'registration', productId),
              expected.registrationReady,
            )))
      )
        return conflict(remote);
      if (!exactPublicationField(actual, target, desired.value)) {
        if ((actual?.compareDigest ?? null) !== desired.prior) return conflict(remote);
        try {
          await this.remote.set({ ...target, value: desired.value, compareDigest: desired.prior });
        } catch (error) {
          // The write, or an earlier one whose answer was lost, may have landed: the next step reads before it writes.
          if (error && typeof error === 'object' && 'kind' in error) return { kind: 'PENDING', phase: progress.phase };
          throw error;
        }
      }
      const readback = await this.observe(tenant, productId);
      const done =
        desired.field === 'public_config'
          ? readback.publicConfig
          : desired.field === 'registration'
            ? readback.registration
            : readback.policy;
      if (!exactPublicationField(done, target, desired.value)) return { kind: 'PENDING', phase: progress.phase };
      if (!(await this.save(stored, desired.next, readback, tx)))
        throw new Error('Publication progress changed under its lock');
      return { kind: 'PENDING', phase: desired.next };
    });
  }
}
