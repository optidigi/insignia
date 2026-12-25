import { randomUUID } from 'node:crypto';
import { materialHash } from '@insignia/application';
import { decodePrefixV3 } from '@insignia/cart-authorization';
import { type Kysely, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../src/client/database.js';
import { PgAcceptedQuoteRepository } from '../src/repositories/accepted-quote.js';
import { PgQuoteRenewalRepository } from '../src/repositories/quote-renewal.js';
import { acceptance, signQuoteV3 } from './support/acceptance.js';
import { openTestDatabase } from './support/postgres.js';
import { publishedShop } from './support/purchase-fixture.js';
import { purchaseQuote } from './support/purchase-setup.js';

describe.runIf(Boolean(process.env.DATABASE_URL))('immutable owned quote renewal PostgreSQL', () => {
  let database: Kysely<Database>;
  beforeAll(async () => {
    database = await openTestDatabase();
  });
  afterAll(async () => {
    await database?.destroy();
  });
  async function quoteFixture() {
    const value = await publishedShop(database);
    const { quoteId, input, sign } = acceptance({ ...value, quote: purchaseQuote(value) }, 'same-command');
    const { quote, authorization } = sign();

    const initialRepo = new PgAcceptedQuoteRepository(database);
    const ownerBinding = 'b'.repeat(64);
    await initialRepo.accept(input, async () => ({ quote, authorization }));
    await sql`INSERT INTO buyer_quote_ownership(shop_id,installation_generation,quote_id,proposal_id,owner_binding,request_digest,created_at)
        VALUES(${value.shopId},${value.generation}::bigint,${quoteId}::uuid,${randomUUID()}::uuid,${ownerBinding},${input.requestDigest},clock_timestamp())`.execute(
      database,
    );
    const repo = new PgQuoteRenewalRepository(database);
    const command = {
      ...input,
      quoteId,
      ownerBinding,
      idempotencyKey: 'renew',
      materialHash: materialHash(quote),
      context: { country: quote.country, marketId: quote.marketId },
      requestDigest: 'c'.repeat(64),
    };
    const issuance = {
      issuedAt: '2026-10-02T12:00:00.000Z',
      issuedDay: quote.acceptedDay + 3,
      validThroughDay: quote.acceptedDay + 5,
      shopTimezone: quote.shopTimezone,
    };
    const result = { quote, issuance, authorization: signQuoteV3(value, quote, issuance.validThroughDay) };
    return { value, quote, authorization, input, initialRepo, repo, command, issuance, result, quoteId };
  }

  it('stores a set for the country and Market it was asked for, and no other, beside the unchanged quote', async () => {
    const { value, quote, repo, command, issuance, result } = await quoteFixture();
    const context = { country: 'DE', marketId: '7' };
    expect(quote).not.toMatchObject(context);
    const elsewhere = signQuoteV3(value, { ...quote, ...context }, issuance.validThroughDay);
    const commit = (authorization: typeof elsewhere) => async () => ({ ...result, authorization });
    // Signed for the original country while the buyer asked for another one, and the other way round.
    await expect(repo.renew({ ...command, context }, commit(result.authorization))).rejects.toThrow('header');
    await expect(repo.renew(command, commit(elsewhere))).rejects.toThrow('header');
    const renewed = await repo.renew({ ...command, context }, commit(elsewhere));
    expect(renewed.quote).toEqual(quote);
    expect(await repo.findCompleted({ ...command, context })).toEqual({ ...result, authorization: elsewhere });
  });

  it('serializes one signed renewal, preserves history, rejects foreign replay and expired signer coverage', async () => {
    const { value, quote, authorization, input, initialRepo, repo, command, issuance, result, quoteId } =
      await quoteFixture();
    let signatures = 0;
    const commit = async () => {
      signatures++;
      return result;
    };
    const results = await Promise.all([repo.renew(command, commit), repo.renew(command, commit)]);
    expect(signatures).toBe(1);
    expect(results[0]).toEqual(results[1]);
    expect(await repo.findCompleted(command)).toEqual(result);
    expect(await repo.getOwned({ ...command, ownerBinding: 'e'.repeat(64) })).toBeNull();
    await expect(repo.findCompleted({ ...command, ownerBinding: 'e'.repeat(64) })).rejects.toThrow('ownership');
    await expect(repo.renew({ ...command, requestDigest: 'e'.repeat(64) }, commit)).rejects.toThrow('digest');
    // Republished between the pre-fence read and signing: the buyer reviews again, as at acceptance (#336).
    await expect(
      repo.renew(
        {
          ...command,
          idempotencyKey: 'renew-after-republish',
          requestDigest: 'd'.repeat(64),
          effectiveRevisions: input.effectiveRevisions.map((revision) => ({ ...revision, operationId: randomUUID() })),
        },
        commit,
      ),
    ).rejects.toMatchObject({ name: 'BuyerRejectedError', code: 'REVIEW_REQUIRED' });
    expect(signatures).toBe(1);
    expect(await initialRepo.findCompleted(input)).toEqual({ quote, authorization });
    const persisted = await sql<{
      quote_value: unknown;
    }>`SELECT quote_value FROM accepted_quotes WHERE quote_id=${quoteId}::uuid`.execute(database);
    expect(persisted.rows[0]?.quote_value).toEqual(quote);
    await expect(
      sql`UPDATE quote_authorization_renewals SET issued_day=issued_day+1 WHERE set_id=${result.authorization.setId}::uuid`.execute(
        database,
      ),
    ).rejects.toThrow('immutable');
    await expect(
      repo.renew({ ...command, idempotencyKey: 'bad-window' }, async () => ({
        ...result,
        authorization: { ...result.authorization, setId: randomUUID(), lastValidDay: quote.acceptedDay + 2 },
      })),
    ).rejects.toThrow();

    const unauthorizedSetId = randomUUID();
    await expect(
      sql`INSERT INTO quote_authorization_sets(set_id,quote_id,shop_id,installation_generation,
      authorization_generation,authorization_epoch,key_id,public_key_fingerprint,first_valid_day,last_valid_day,
      valid_through_day,envelope_carrier,member_carriers)
      VALUES(${unauthorizedSetId}::uuid,${quoteId}::uuid,${value.shopId},${value.generation}::bigint,
        ${value.authorizationGeneration}::uuid,${value.authorizationEpoch},7,${value.publicKeyFingerprint},20000,21000,
        ${issuance.validThroughDay},${result.authorization.envelopeCarrier},${JSON.stringify(authorization.members)}::jsonb)`.execute(
        database,
      ),
    ).rejects.toThrow('fixed accepted quote');
    await expect(
      repo.renew({ ...command, idempotencyKey: 'history-tamper' }, async () => ({
        ...result,
        quote: { ...result.quote, acceptedAt: issuance.issuedAt },
      })),
    ).rejects.toThrow('modified accepted history');
    await sql`UPDATE signing_keys SET state='revoked',revoked_at=clock_timestamp(),private_envelope=NULL,wrapping_key_id=NULL,
      revocation_command_key='renew-test',revocation_reason='test' WHERE shop_id=${value.shopId} AND key_id=7`.execute(
      database,
    );
    await expect(repo.findCompleted(command)).rejects.toThrow('revoked');
    expect(decodePrefixV3(result.authorization.envelopeCarrier).header.quoteHex).toBe(quoteId.replaceAll('-', ''));
  });
});
