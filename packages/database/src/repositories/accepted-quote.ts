import { createHash, createPublicKey, verify } from 'node:crypto';
import { BuyerRejectedError, type QuotePersistenceDeadline } from '@insignia/application';
import {
  BASE_PRICE_FLAG_V3,
  checkCompleteSet,
  decodeEnvelope,
  decodeLineCarrierV3,
  decodeMemberCarrier,
  decodePrefixV3,
  linearLineRecordsV3,
  lineCarrierIncludedV3,
  verifyLineSetV3,
  wholeQuoteSignBytes,
} from '@insignia/cart-authorization';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../client/database.js';
import { runInsideFence } from '../client/fence-reads.js';
import { BuyerStateError } from './buyer.js';
import { validateStoredPublishedValue } from './config.js';
import { authorizationIsIssued, beginTimedIssuance, confirmTimedIssuance } from './quote-issuance.js';

type RevisionFence = {
  configId: string;
  operationId: string;
  productId: string;
  revisionId: string;
  contentHash: string;
};
type BuyerAcceptanceFence = { ownerHash: string; requestDigest: string; now: Date };
type AcceptanceInput = {
  buyerCommand?: BuyerAcceptanceFence;
  shopId: string;
  installationGeneration: string;
  authorizationGeneration: string;
  authorizationEpoch: number;
  idempotencyKey: string;
  requestDigest: string;
  effectiveRevisions: readonly RevisionFence[];
};
type StoredResult = {
  persistenceDeadline?: QuotePersistenceDeadline;
  provisionalIssuanceExpiresAt?: Date;
  quote: {
    quoteId: string;
    schemaVersion: string;
    shopId: string;
    installationGeneration: string;
    authorizationGeneration: string;
    authorizationEpoch: number;
    acceptedAt: string;
    acceptedDate: string;
    acceptedDay: number;
    validThroughDay: number;
    country: string;
    marketId: string;
    shopCurrency: string;
    shopTimezone: string;
    presentmentCurrency: string;
    presentmentExponent: number;
    policyVersion: string;
    recognizedPolicyId: string;
    trial: boolean;
    qualifyingUsageDisposition: string;
    economics: Parameters<typeof linearLineRecordsV3>[0] & { customizedQuantity: number; totalMinor: string };
  };
  authorization: {
    setId: string;
    keyId: number;
    publicKeyFingerprint: string;
    firstValidDay: number;
    lastValidDay: number;
    validThroughDay: number;
    envelopeCarrier: string;
    members: readonly { lineIndex: number; carrier: string }[];
  };
};

async function assertReplayKeyUsable(
  transaction: Kysely<Database>,
  input: Omit<AcceptanceInput, 'effectiveRevisions'>,
  keyId: number,
  fingerprint: string,
): Promise<void> {
  const key = await sql<{ state: string; public_key_fingerprint: string }>`
    SELECT state, public_key_fingerprint FROM signing_keys
    WHERE shop_id=${input.shopId} AND installation_generation=${input.installationGeneration}::bigint
      AND authorization_generation=${input.authorizationGeneration}::uuid AND key_id=${keyId}`.execute(transaction);
  if (
    !key.rows[0] ||
    !['active', 'retiring'].includes(key.rows[0].state) ||
    key.rows[0].public_key_fingerprint !== fingerprint
  )
    throw new Error('idempotency key belongs to revoked signing key');
}

export function validateEconomicConservation(value: StoredResult): void {
  const { economics } = value.quote;
  if (
    !Number.isInteger(economics.customizedQuantity) ||
    economics.customizedQuantity < 1 ||
    economics.customizedQuantity > 10000 ||
    economics.lines.length < 1 ||
    economics.lines.length > 32 ||
    !/^(0|[1-9][0-9]*)$/.test(economics.totalMinor)
  )
    throw new Error('invalid accepted quote economics');
  const limit = (1n << 64n) - 1n;
  let quantity = 0;
  let total = 0n;
  for (const [index, line] of economics.lines.entries()) {
    if (
      line.lineIndex !== index ||
      !Number.isInteger(line.quantity) ||
      line.quantity < 1 ||
      !/^(0|[1-9][0-9]*)$/.test(line.unitPriceMinor) ||
      !/^(0|[1-9][0-9]*)$/.test(line.lineTotalMinor)
    )
      throw new Error('invalid accepted quote allocation line');
    const price = BigInt(line.unitPriceMinor);
    const amount = BigInt(line.lineTotalMinor);
    if (price > limit || amount > limit || price * BigInt(line.quantity) !== amount)
      throw new Error('accepted quote allocation does not conserve money');
    quantity += line.quantity;
    total += amount;
  }
  if (
    quantity !== economics.customizedQuantity ||
    total > limit ||
    total !== BigInt(economics.totalMinor) ||
    value.authorization.members.some((member, index) => member.lineIndex !== index || !member.carrier)
  )
    throw new Error('accepted quote authorization is incomplete or nonconserving');
}

export const isWholeQuoteV2 = (envelope: string) => envelope.length === 208 && envelope.startsWith('SVNHMg');

function uuidHex(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
    throw new Error('invalid authorization UUID');
  return value.replaceAll('-', '').toLowerCase();
}

/** Historical whole-quote v2 claims (pre-v3 records and fixtures). */
function validateWholeQuoteV2Metadata(value: StoredResult): void {
  const { quote, authorization } = value;
  if (!Number.isSafeInteger(authorization.keyId) || authorization.keyId < 1 || authorization.keyId > 65535)
    throw new Error('authorization key ID is not numeric u16');
  const { header } = decodeEnvelope(authorization.envelopeCarrier);
  const members = authorization.members.map(({ lineIndex, carrier }, index) => {
    if (lineIndex !== index) throw new Error('authorization member order mismatch');
    return decodeMemberCarrier(carrier);
  });
  checkCompleteSet(header, members);
  if (
    header.keyId !== authorization.keyId ||
    header.generationHex !== uuidHex(quote.authorizationGeneration) ||
    header.epoch !== quote.authorizationEpoch ||
    header.quoteHex !== uuidHex(quote.quoteId) ||
    header.setHex !== uuidHex(authorization.setId) ||
    header.count !== quote.economics.lines.length ||
    header.currency !== quote.presentmentCurrency ||
    header.exponent !== quote.presentmentExponent ||
    header.country !== quote.country ||
    header.marketId !== quote.marketId ||
    header.validThroughDay !== quote.validThroughDay ||
    header.totalQuantity !== quote.economics.customizedQuantity ||
    header.totalMinor !== quote.economics.totalMinor ||
    authorization.firstValidDay > quote.acceptedDay ||
    authorization.lastValidDay < quote.validThroughDay ||
    authorization.validThroughDay !== quote.validThroughDay
  )
    throw new Error('persisted authorization header does not match immutable quote');
  for (const [index, member] of members.entries()) {
    const line = quote.economics.lines[index];
    if (
      !line ||
      member.index !== index ||
      member.variantId !== line.variantId ||
      member.quantity !== line.quantity ||
      member.unitMinor !== line.unitPriceMinor
    )
      throw new Error('persisted authorization member does not match immutable quote');
  }
}

/** Compare every persisted claim to the immutable economic row before INSERT. New issuance is cart-line v3;
 * the protocol is identified by the ISG2/ISG3 magic of the stored envelope carrier. */
export function validateAuthorizationMetadata(value: StoredResult): void {
  const { quote, authorization } = value;
  if (!Number.isSafeInteger(authorization.keyId) || authorization.keyId < 1 || authorization.keyId > 65535)
    throw new Error('authorization key ID is not numeric u16');
  if (isWholeQuoteV2(authorization.envelopeCarrier)) {
    validateWholeQuoteV2Metadata(value);
    return;
  }
  const { header } = decodePrefixV3(authorization.envelopeCarrier);
  if (
    header.keyId !== authorization.keyId ||
    header.generationHex !== uuidHex(quote.authorizationGeneration) ||
    header.epoch !== quote.authorizationEpoch ||
    header.quoteHex !== uuidHex(quote.quoteId) ||
    header.setHex !== uuidHex(authorization.setId) ||
    header.count !== quote.economics.lines.length ||
    header.currency !== quote.presentmentCurrency ||
    header.exponent !== quote.presentmentExponent ||
    header.country !== quote.country ||
    header.marketId !== quote.marketId ||
    header.validThroughDay !== quote.validThroughDay ||
    authorization.firstValidDay > quote.acceptedDay ||
    authorization.lastValidDay < quote.validThroughDay ||
    authorization.validThroughDay !== quote.validThroughDay
  )
    throw new Error('persisted authorization header does not match immutable quote');
  if (authorization.members.length !== header.count)
    throw new Error('persisted authorization member does not match immutable quote');
  const priced = header.flags === BASE_PRICE_FLAG_V3 ? linearLineRecordsV3(quote.economics, true) : [];
  for (const [index, { lineIndex, carrier }] of authorization.members.entries()) {
    if (lineIndex !== index) throw new Error('authorization member order mismatch');
    const decoded = decodeLineCarrierV3(carrier);
    const line = quote.economics.lines[index];
    if (
      !line ||
      decoded.prefix !== authorization.envelopeCarrier ||
      decoded.record.index !== index ||
      decoded.record.variantId !== line.variantId ||
      decoded.record.unitMinor !== line.unitPriceMinor ||
      decoded.record.baseMinor !== priced[index]?.baseMinor ||
      !lineCarrierIncludedV3(decoded)
    )
      throw new Error('persisted authorization member does not match immutable quote');
  }
}

export async function assertNewAuthorizationKey(transaction: Kysely<Database>, value: StoredResult): Promise<void> {
  const { quote, authorization } = value;
  const found = await sql<{
    public_key: Buffer;
    public_key_fingerprint: string;
    state: string;
    first_valid_day: number;
    last_valid_day: number;
  }>`SELECT public_key, public_key_fingerprint, state, first_valid_day, last_valid_day
    FROM signing_keys WHERE shop_id=${quote.shopId}
      AND installation_generation=${quote.installationGeneration}::bigint
      AND authorization_generation=${quote.authorizationGeneration}::uuid
      AND key_id=${authorization.keyId} FOR SHARE`.execute(transaction);
  const key = found.rows[0];
  if (
    key?.state !== 'active' ||
    key.public_key.length !== 32 ||
    key.first_valid_day > quote.acceptedDay ||
    key.last_valid_day < quote.validThroughDay ||
    key.first_valid_day !== authorization.firstValidDay ||
    key.last_valid_day !== authorization.lastValidDay ||
    key.public_key_fingerprint !== authorization.publicKeyFingerprint ||
    createHash('sha256').update(key.public_key).digest('hex') !== key.public_key_fingerprint
  )
    throw new Error('authorization signer does not match active durable key');
  if (isWholeQuoteV2(authorization.envelopeCarrier)) {
    const { header, signature } = decodeEnvelope(authorization.envelopeCarrier);
    const members = authorization.members.map(({ carrier }) => decodeMemberCarrier(carrier));
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key.public_key]);
    if (
      !verify(
        null,
        wholeQuoteSignBytes(header, members),
        createPublicKey({ key: spki, format: 'der', type: 'spki' }),
        signature,
      )
    )
      throw new Error('authorization signature does not match active durable key');
    return;
  }
  try {
    verifyLineSetV3(
      authorization.members.map(({ carrier }) => carrier),
      key.public_key,
    );
  } catch {
    throw new Error('authorization signature does not match active durable key');
  }
}

/** Opaque PostgreSQL facade for the application quote service. The exclusive shop and installation
 * row lock holds installation changes (reinstall, uninstall), publication activation, authorization
 * epoch bumps, signing key provisioning, rotation and revocation, and same-key acceptance until
 * commit. It stays exclusive:
 * a shared lock would let a stream of acceptances starve those writers (#381). */
export class PgAcceptedQuoteRepository {
  constructor(private readonly database: Kysely<Database>) {}

  async getActive(shopId: string, installationGeneration: string) {
    const result = await sql<{
      shop_id: string;
      generation: string;
      shopify_shop_id: string | null;
      authorization_generation: string;
      authorization_epoch: string;
    }>`
      SELECT s.shop_id, s.current_generation::text AS generation, s.shopify_shop_id,
        i.authorization_generation::text AS authorization_generation,
        i.authorization_epoch::text AS authorization_epoch
      FROM shops s JOIN installation_generations i
        ON i.shop_id = s.shop_id AND i.generation = s.current_generation
      WHERE s.shop_id = ${shopId} AND s.current_generation = ${installationGeneration}::bigint
        AND i.deactivated_at IS NULL`.execute(this.database);
    const row = result.rows[0];
    if (!row?.shopify_shop_id) return null;
    return {
      shopId: row.shop_id,
      installationGeneration: row.generation,
      shopifyShopGid: `gid://shopify/Shop/${row.shopify_shop_id}`,
      authorizationGeneration: row.authorization_generation,
      authorizationEpoch: Number(row.authorization_epoch),
    };
  }

  async findCompleted<T extends StoredResult = StoredResult>(
    input: Omit<AcceptanceInput, 'effectiveRevisions'>,
  ): Promise<T | null> {
    return this.database.transaction().execute((transaction) => this.completed<T>(transaction, input));
  }

  private async completed<T extends StoredResult>(
    transaction: Kysely<Database>,
    input: Omit<AcceptanceInput, 'effectiveRevisions'>,
  ): Promise<T | null> {
    const found = await sql<{
      request_digest: string;
      authorization_generation: string;
      authorization_epoch: string;
      current_authorization_generation: string;
      current_authorization_epoch: string;
      quote_value: unknown;
      set_id: string;
      key_id: number;
      public_key_fingerprint: string;
      first_valid_day: number;
      last_valid_day: number;
      valid_through_day: number;
      envelope_carrier: string;
      member_carriers: unknown;
      provisional_issuance_expires_at: Date | null;
    }>`
      SELECT q.request_digest, q.authorization_generation::text, q.authorization_epoch::text,
        i.authorization_generation::text AS current_authorization_generation,
        i.authorization_epoch::text AS current_authorization_epoch,
        q.quote_value, a.set_id::text, a.key_id,
        a.public_key_fingerprint, a.first_valid_day, a.last_valid_day, a.valid_through_day,
        a.envelope_carrier, a.member_carriers, a.provisional_issuance_expires_at
      FROM accepted_quotes q
      JOIN quote_authorization_sets a ON a.quote_id = q.quote_id
      JOIN shops s ON s.shop_id = q.shop_id AND s.current_generation = q.installation_generation
      JOIN installation_generations i ON i.shop_id = s.shop_id AND i.generation = s.current_generation
      WHERE q.shop_id = ${input.shopId} AND q.installation_generation = ${input.installationGeneration}::bigint
        AND i.deactivated_at IS NULL AND q.idempotency_key = ${input.idempotencyKey}
        AND ${authorizationIsIssued}
      ORDER BY a.created_at ASC LIMIT 1 FOR SHARE OF s, i`.execute(transaction);
    const row = found.rows[0];
    if (!row) return null;
    if (
      row.authorization_generation !== input.authorizationGeneration ||
      row.authorization_epoch !== String(input.authorizationEpoch) ||
      row.current_authorization_generation !== input.authorizationGeneration ||
      row.current_authorization_epoch !== String(input.authorizationEpoch)
    )
      throw new Error('idempotency key belongs to revoked authorization identity');
    if (row.request_digest !== input.requestDigest) throw new Error('idempotency digest conflict');
    await assertReplayKeyUsable(transaction, input, row.key_id, row.public_key_fingerprint);
    return {
      quote: row.quote_value,
      ...(row.provisional_issuance_expires_at && { provisionalIssuanceExpiresAt: row.provisional_issuance_expires_at }),
      authorization: {
        setId: row.set_id,
        keyId: row.key_id,
        publicKeyFingerprint: row.public_key_fingerprint,
        firstValidDay: row.first_valid_day,
        lastValidDay: row.last_valid_day,
        validThroughDay: row.valid_through_day,
        envelopeCarrier: row.envelope_carrier,
        members: row.member_carriers,
      },
    } as T;
  }

  private async lockBuyerCommand(transaction: Kysely<Database>, input: Omit<AcceptanceInput, 'effectiveRevisions'>) {
    const fence = input.buyerCommand;
    if (
      !fence ||
      !/^[a-f0-9]{64}$/.test(fence.ownerHash) ||
      !/^[a-f0-9]{64}$/.test(fence.requestDigest) ||
      !Number.isFinite(+fence.now)
    )
      throw new Error('invalid buyer acceptance fence');
    const session = await sql<{ session_id: string }>`SELECT session_id FROM buyer_sessions
      WHERE shop_id=${input.shopId} AND installation_generation=${input.installationGeneration}::bigint
      AND owner_hash=${fence.ownerHash} AND created_at<=${fence.now} AND expires_at>${fence.now}
      FOR UPDATE`.execute(transaction);
    const id = session.rows[0]?.session_id;
    if (!id) throw new Error('buyer acceptance session unavailable');
    const command = await sql<{ request_digest: string; declined_at: Date | null }>`SELECT request_digest, declined_at
      FROM buyer_commands WHERE session_id=${id}::uuid AND kind='accept' AND idempotency_key=${input.idempotencyKey}
      FOR UPDATE`.execute(transaction);
    const row = command.rows[0];
    if (!row || row.request_digest !== fence.requestDigest) throw new Error('buyer acceptance command unavailable');
    return { ...row, sessionId: id };
  }

  async resolveBuyerAcceptance<T extends StoredResult = StoredResult>(
    input: Omit<AcceptanceInput, 'effectiveRevisions'> & { buyerCommand: BuyerAcceptanceFence },
  ): Promise<{ outcome: 'declined' } | { outcome: 'accepted'; result: T }> {
    return this.database.transaction().execute(async (transaction) => {
      const active = await sql`SELECT 1 FROM shops s JOIN installation_generations i
        ON i.shop_id=s.shop_id AND i.generation=s.current_generation
        WHERE s.shop_id=${input.shopId} AND s.current_generation=${input.installationGeneration}::bigint
        AND i.deactivated_at IS NULL AND i.authorization_generation=${input.authorizationGeneration}::uuid
        AND i.authorization_epoch=${input.authorizationEpoch} FOR UPDATE OF s,i`.execute(transaction);
      if (!active.rows.length) throw new Error('inactive buyer acceptance scope');
      const command = await this.lockBuyerCommand(transaction, input);
      const completed = await this.completed<T>(transaction, input);
      if (completed) return { outcome: 'accepted', result: completed };
      // An incomplete retained receipt must never be interpreted as absence.
      const receipt = await sql`SELECT 1 FROM accepted_quotes WHERE shop_id=${input.shopId}
        AND installation_generation=${input.installationGeneration}::bigint AND idempotency_key=${input.idempotencyKey}`.execute(
        transaction,
      );
      if (receipt.rows.length) throw new Error('buyer acceptance receipt unavailable');
      if (!command.declined_at)
        await sql`UPDATE buyer_commands SET declined_at=${input.buyerCommand.now}
        WHERE session_id=${command.sessionId}::uuid AND kind='accept' AND idempotency_key=${input.idempotencyKey}`.execute(
          transaction,
        );
      return { outcome: 'declined' };
    });
  }

  /** The version shoppers customize. A product whose customization was taken off (`optional`) has none. */
  async getEffective(shopId: string, productId: string) {
    const result = await sql<{
      config_id: string;
      revision_id: string;
      operation_id: string;
      schema_version: string | null;
      published_value: unknown;
      content_hash: string | null;
    }>`
      SELECT c.config_id, c.effective_revision_id AS revision_id,
        c.effective_operation_id AS operation_id, r.schema_version, r.published_value, r.content_hash
      FROM product_configs c
      JOIN shops s ON s.shop_id = c.shop_id
      JOIN installation_generations i ON i.shop_id = s.shop_id AND i.generation = s.current_generation
      JOIN publication_operations p ON p.shop_id = c.shop_id AND p.config_id = c.config_id
        AND p.operation_id = c.effective_operation_id
      LEFT JOIN config_revisions r ON r.shop_id = c.shop_id AND r.config_id = c.config_id
        AND r.revision_id = c.effective_revision_id
      WHERE c.shop_id = ${shopId} AND c.external_product_id = ${productId}
        AND i.deactivated_at IS NULL AND p.installation_generation = s.current_generation
        AND p.status = 'activated' AND p.revision_id = c.effective_revision_id
        AND publication_is_live(c.shop_id, c.config_id, p.operation_sequence, c.publication_sequence)
        AND p.expected_projection->>'mode' IS DISTINCT FROM 'optional'
        AND p.observed_projection = p.expected_projection
        AND p.observed_projection_digest = p.expected_projection_digest`.execute(this.database);
    const row = result.rows[0];
    if (!row) return null;
    if (row.schema_version === null || row.content_hash === null)
      throw new Error('effective published revision integrity mismatch');
    const config = validateStoredPublishedValue(
      {
        shopId,
        revisionId: row.revision_id,
        schemaVersion: row.schema_version,
        publishedValue: row.published_value,
        contentHash: row.content_hash,
      },
      productId,
    );
    return { config, configId: row.config_id, operationId: row.operation_id };
  }

  async accept<T extends StoredResult>(input: AcceptanceInput, commit: () => Promise<T>): Promise<T> {
    if (
      !input.shopId ||
      !/^[1-9][0-9]*$/.test(input.installationGeneration) ||
      !/^[0-9a-f]{64}$/.test(input.requestDigest) ||
      !input.idempotencyKey ||
      input.effectiveRevisions.length === 0
    )
      throw new Error('invalid accepted quote command');
    const stored = await this.database.transaction().execute(async (transaction) => {
      // Provider IO completed before this fence, so the lock is held only for stored checks and
      // signing. A waiter gives up quickly with SQLSTATE 55P03 (retryable) instead of queueing.
      // Stored-fact reads inside `commit` run on this connection (runInsideFence): a holder that
      // needed another pool connection would wait for waiters holding them all (#381).
      await sql`SET LOCAL lock_timeout = '2s'`.execute(transaction);
      const active = await sql<{ generation: string; authorization_generation: string; authorization_epoch: string }>`
        SELECT s.current_generation::text AS generation,
          i.authorization_generation::text AS authorization_generation,
          i.authorization_epoch::text AS authorization_epoch
        FROM shops s JOIN installation_generations i
          ON i.shop_id = s.shop_id AND i.generation = s.current_generation
        WHERE s.shop_id = ${input.shopId} AND i.deactivated_at IS NULL
        FOR UPDATE OF s, i`.execute(transaction);
      const current = active.rows[0];
      if (
        !current ||
        current.generation !== input.installationGeneration ||
        current.authorization_generation !== input.authorizationGeneration ||
        current.authorization_epoch !== String(input.authorizationEpoch)
      )
        throw new Error('inactive tenant or installation authorization fence');

      const previous = await sql<{
        request_digest: string;
        authorization_generation: string;
        authorization_epoch: string;
        quote_value: unknown;
        set_id: string;
        key_id: number;
        public_key_fingerprint: string;
        first_valid_day: number;
        last_valid_day: number;
        valid_through_day: number;
        envelope_carrier: string;
        member_carriers: unknown;
        provisional_issuance_expires_at: Date | null;
        issued: boolean;
      }>`
        SELECT q.request_digest, q.authorization_generation::text, q.authorization_epoch::text,
          q.quote_value, a.set_id::text, a.key_id,
          a.public_key_fingerprint, a.first_valid_day, a.last_valid_day, a.valid_through_day,
          a.envelope_carrier, a.member_carriers, a.provisional_issuance_expires_at,
          ${authorizationIsIssued} AS issued
        FROM accepted_quotes q LEFT JOIN quote_authorization_sets a ON a.quote_id = q.quote_id
        WHERE q.shop_id = ${input.shopId} AND q.installation_generation = ${input.installationGeneration}::bigint
          AND q.idempotency_key = ${input.idempotencyKey}
        ORDER BY a.created_at ASC LIMIT 1`.execute(transaction);
      if (previous.rows[0]) {
        const row = previous.rows[0];
        if (
          row.authorization_generation !== input.authorizationGeneration ||
          row.authorization_epoch !== String(input.authorizationEpoch)
        )
          throw new Error('idempotency key belongs to revoked authorization identity');
        if (row.request_digest !== input.requestDigest) throw new Error('idempotency digest conflict');
        if (!row.issued) throw new BuyerStateError('CONFLICT');
        await assertReplayKeyUsable(transaction, input, row.key_id, row.public_key_fingerprint);
        return {
          quote: row.quote_value,
          ...(row.provisional_issuance_expires_at && {
            provisionalIssuanceExpiresAt: row.provisional_issuance_expires_at,
          }),
          authorization: {
            setId: row.set_id,
            keyId: row.key_id,
            publicKeyFingerprint: row.public_key_fingerprint,
            firstValidDay: row.first_valid_day,
            lastValidDay: row.last_valid_day,
            validThroughDay: row.valid_through_day,
            envelopeCarrier: row.envelope_carrier,
            members: row.member_carriers,
          },
        } as T;
      }

      if (input.buyerCommand) {
        const command = await this.lockBuyerCommand(transaction, input);
        if (command.declined_at) throw new Error('buyer acceptance declined');
      }

      for (const revision of [...input.effectiveRevisions].sort((a, b) => a.configId.localeCompare(b.configId))) {
        const effective = await sql<{ config_id: string }>`
          SELECT c.config_id FROM product_configs c
          JOIN config_revisions r ON r.shop_id = c.shop_id AND r.config_id = c.config_id
            AND r.revision_id = c.effective_revision_id
          JOIN publication_operations p ON p.shop_id = c.shop_id AND p.config_id = c.config_id
            AND p.operation_id = c.effective_operation_id
          WHERE c.shop_id = ${input.shopId} AND c.config_id = ${revision.configId}
            AND c.external_product_id = ${revision.productId}
            AND r.revision_id = ${revision.revisionId} AND r.content_hash = ${revision.contentHash}
            AND p.operation_id = ${revision.operationId} AND p.revision_id = r.revision_id
            AND p.installation_generation = ${input.installationGeneration}::bigint
            AND p.status = 'activated' AND publication_is_live(c.shop_id, c.config_id, p.operation_sequence, c.publication_sequence)
            AND p.observed_projection = p.expected_projection
            AND p.observed_projection_digest = p.expected_projection_digest
          FOR UPDATE OF c`.execute(transaction);
        if (!effective.rows[0])
          throw new BuyerRejectedError('REVIEW_REQUIRED', 'effective publication changed before quote acceptance');
      }

      const result = await runInsideFence(this.database, transaction, commit);
      const { persistenceDeadline } = result;
      if (persistenceDeadline) await beginTimedIssuance(transaction, persistenceDeadline);
      validateEconomicConservation(result);
      validateAuthorizationMetadata(result);
      await assertNewAuthorizationKey(transaction, result);
      const { quote, authorization } = result;
      if (
        quote.shopId !== input.shopId ||
        quote.installationGeneration !== input.installationGeneration ||
        quote.authorizationGeneration !== input.authorizationGeneration ||
        quote.authorizationEpoch !== input.authorizationEpoch ||
        quote.validThroughDay !== quote.acceptedDay + 2 ||
        authorization.validThroughDay !== quote.validThroughDay ||
        authorization.firstValidDay > quote.acceptedDay ||
        authorization.lastValidDay < quote.validThroughDay ||
        authorization.members.length !== quote.economics.lines.length
      )
        throw new Error('quote persistence identity or validity mismatch');
      await sql`
        INSERT INTO accepted_quotes (quote_id, shop_id, installation_generation, authorization_generation,
          authorization_epoch, idempotency_key, request_digest, schema_version, accepted_at, accepted_date,
          accepted_day, valid_through_day, country, market_id, shop_currency, shop_timezone,
          presentment_currency, presentment_exponent, policy_version, recognized_policy_id,
          trial, qualifying_usage_disposition, customized_quantity, total_minor, quote_value)
        VALUES (${quote.quoteId}::uuid, ${quote.shopId}, ${quote.installationGeneration}::bigint,
          ${quote.authorizationGeneration}::uuid, ${quote.authorizationEpoch}::bigint,
          ${input.idempotencyKey}, ${input.requestDigest}, ${quote.schemaVersion}, ${quote.acceptedAt}::timestamptz,
          ${quote.acceptedDate}::date, ${quote.acceptedDay}, ${quote.validThroughDay}, ${quote.country},
          ${quote.marketId}::numeric, ${quote.shopCurrency}, ${quote.shopTimezone}, ${quote.presentmentCurrency},
          ${quote.presentmentExponent}, ${quote.policyVersion}, ${quote.recognizedPolicyId}, ${quote.trial},
          ${quote.qualifyingUsageDisposition}, ${quote.economics.customizedQuantity},
          ${quote.economics.totalMinor}::numeric, ${JSON.stringify(quote)}::jsonb)`.execute(transaction);
      await sql`
        INSERT INTO quote_authorization_sets (set_id, quote_id, shop_id, installation_generation,
          authorization_generation, authorization_epoch, key_id, public_key_fingerprint,
          first_valid_day, last_valid_day, valid_through_day, envelope_carrier, member_carriers,
          provisional_issuance_expires_at)
        VALUES (${authorization.setId}::uuid, ${quote.quoteId}::uuid, ${quote.shopId},
          ${quote.installationGeneration}::bigint, ${quote.authorizationGeneration}::uuid,
          ${quote.authorizationEpoch}::bigint, ${authorization.keyId}, ${authorization.publicKeyFingerprint},
          ${authorization.firstValidDay}, ${authorization.lastValidDay}, ${authorization.validThroughDay},
          ${authorization.envelopeCarrier},
          ${JSON.stringify(authorization.members)}::jsonb, ${persistenceDeadline?.expiresAt ?? null})`.execute(
        transaction,
      );
      persistenceDeadline?.assertOpen();
      return result;
    });
    if (stored.persistenceDeadline)
      await confirmTimedIssuance(this.database, stored.authorization.setId, stored.persistenceDeadline);
    return stored;
  }
}
