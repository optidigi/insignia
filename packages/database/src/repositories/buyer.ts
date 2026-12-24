import { type AcceptedQuote, BuyerRejectedError, type QuoteAuthorizationSet } from '@insignia/application';
import { type Kysely, sql, type Transaction } from 'kysely';
import type { Database } from '../client/database.js';
import { authorizationIsIssued } from './quote-issuance.js';

export type BuyerCommandIdentity = { kind: 'accept' | 'renew'; key: string; requestDigest: string };
export type BuyerScope = { shopId: string; installationGeneration: string; ownerHash: string };
export type BuyerSession = { sessionId: string; expiresAt: Date };
export type BuyerProposal = {
  id: string;
  requestDigest: string;
  materialHash: string;
  request: unknown;
  candidate: unknown;
  expiresAt: Date;
};
export class BuyerStateError extends Error {
  constructor(
    public readonly code: 'NOT_FOUND' | 'CONFLICT' | 'RATE_LIMITED' | 'SESSION_RATE_LIMITED' | 'INVALID',
    /** SESSION_RATE_LIMITED only: whole seconds until the visitor window admits another session. */
    public readonly retryAfterSeconds?: number,
  ) {
    super(code);
  }
}
const fail = (code: BuyerStateError['code'], retryAfterSeconds?: number): never => {
  throw new BuyerStateError(code, retryAfterSeconds);
};
/** A lifetime quota of the session is exhausted: RATE_LIMITED until the session expires (#371). */
const quotaExhausted = (): never => {
  throw new BuyerRejectedError('RATE_LIMITED', 'buyer session quota exhausted', 'SESSION_QUOTA');
};
const active = sql`EXISTS(SELECT 1 FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation WHERE s.shop_id=b.shop_id AND s.current_generation=b.installation_generation AND i.deactivated_at IS NULL)`;
function bounded(value: unknown, bytes: number) {
  const encoded = JSON.stringify(value);
  if (!encoded || Buffer.byteLength(encoded) > bytes) fail('INVALID');
  return encoded;
}
/**
 * Shop-wide safety ceilings sit far above legitimate traffic. Per-visitor protection comes from
 * short-lived unused sessions and, when Cloudflare supplies a client address, a per-address
 * issuance limit keyed by an HMAC of that address (owner decision, 11 November 2026). The limit is
 * a sliding hour: a session stops counting one hour after it was issued (owner decision, 12 November 2026).
 */
export const BUYER_SESSION_POLICY = {
  shopIssuancePerMinute: 600,
  shopActiveSessions: 100_000,
  unusedSessionMs: 86_400_000,
  maxSessionMs: 604_800_000,
  sessionWritesPerMinute: 60,
  /**
   * Lifetime counts of one buyer session, which every tab shares for up to 7 days (#340). Sized for
   * days of active editing, where each edit re-quotes (owner decision, 12 November 2026, #371):
   * a 429 here (`details.reason` SESSION_QUOTA) lasts until the session expires and never mints a replacement.
   */
  sessionDrafts: 100,
  /** Proposals are retained privately until the session or its artwork ends, so expired ones count. */
  sessionProposals: 1000,
  /** Refused proposals for a company (#1228), so that its prices can't be found by guessing. Then all of them are. */
  sessionCompanyRefusals: 20,
  /** Cart applications plus pending accept/renew reservations; each reservation holds one slot. */
  sessionCartApplications: 250,
  /**
   * Sessions one worker erasure statement may remove. Erasing a full session cascades to some 1,600
   * rows and took 0.13–0.25 s on the development host, so ten stay well inside the worker's 10 s
   * statement timeout; a timed-out statement rolls back and would retry the same oldest sessions.
   */
  cleanupSessionsPerStatement: 10,
  visitorSessionsPerHour: 60,
  visitorWindowMs: 3_600_000,
} as const;
function validScope(scope: BuyerScope) {
  if (!/^[a-f0-9]{64}$/.test(scope.ownerHash) || !/^[1-9][0-9]*$/.test(scope.installationGeneration)) fail('INVALID');
}
/** Marks a refused company proposal, which is kept as a row without request or candidate that no read can return. */
const REFUSED_DIGEST = '0'.repeat(64);
/** Every command serializes on the owned session, without browser-supplied tenant authority. */
export function createBuyerRepository(db: Kysely<Database>) {
  async function session(tx: Kysely<Database>, scope: BuyerScope, now: Date, lock = false) {
    validScope(scope);
    return (
      await sql<{
        session_id: string;
        expires_at: Date;
        grant_expires_at: Date | null;
        created_at: Date;
        write_window: Date;
        write_count: number;
      }>`
      SELECT b.* FROM buyer_sessions b WHERE b.shop_id=${scope.shopId} AND b.installation_generation=${scope.installationGeneration}::bigint
      AND b.owner_hash=${scope.ownerHash} AND b.created_at<=${now} AND b.expires_at>${now} AND ${active} ${lock ? sql`FOR UPDATE` : sql``}`.execute(
        tx,
      )
    ).rows[0];
  }
  /**
   * Every buyer session write waits behind a held shop fence no longer than the fence itself (spec §8.4,
   * owner decision 2, 24 November 2026): 55P03 is a retryable 409 BUSY and rolls back everything the
   * transaction wrote. The bound covers every lock it takes: the shop and installation rows, the session
   * row and a concurrent write of the same idempotency key.
   */
  async function boundLockWait(tx: Transaction<Database>) {
    await sql`SET LOCAL lock_timeout = '2s'`.execute(tx);
  }
  async function write<T>(
    scope: BuyerScope,
    now: Date,
    run: (tx: Transaction<Database>, row: NonNullable<Awaited<ReturnType<typeof session>>>) => Promise<T>,
    charge = true,
  ) {
    return db.transaction().execute(async (tx) => {
      await boundLockWait(tx);
      // Installation lock prevents a concurrent uninstall crossing a successful command.
      const tenant =
        await sql`SELECT i.generation FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
        WHERE s.shop_id=${scope.shopId} AND i.generation=${scope.installationGeneration}::bigint AND i.deactivated_at IS NULL FOR SHARE OF s,i`.execute(
          tx,
        );
      if (!tenant.rows.length) fail('NOT_FOUND');
      const row = await session(tx, scope, now, true);
      if (!row) return fail('NOT_FOUND');
      if (charge) await chargeWrite(tx, row, now);
      return run(tx, row);
    });
  }
  async function chargeWrite(
    tx: Transaction<Database>,
    row: NonNullable<Awaited<ReturnType<typeof session>>>,
    now: Date,
  ) {
    const reset = +now >= +row.write_window + 60000;
    if (!reset && row.write_count >= BUYER_SESSION_POLICY.sessionWritesPerMinute) fail('RATE_LIMITED');
    await sql`UPDATE buyer_sessions SET write_window=${reset ? now : row.write_window},write_count=${reset ? 1 : row.write_count + 1} WHERE session_id=${row.session_id}::uuid`.execute(
      tx,
    );
  }
  /** The first stored design or proposal extends an unused session once, to its capability grant. */
  async function retain(tx: Transaction<Database>, row: NonNullable<Awaited<ReturnType<typeof session>>>) {
    if (!row.grant_expires_at || +row.expires_at >= +row.grant_expires_at) return row;
    await sql`UPDATE buyer_sessions SET expires_at=grant_expires_at WHERE session_id=${row.session_id}::uuid`.execute(
      tx,
    );
    return { ...row, expires_at: row.grant_expires_at };
  }
  function validCommand(input: BuyerCommandIdentity) {
    if (
      !['accept', 'renew'].includes(input.kind) ||
      typeof input.key !== 'string' ||
      input.key.length < 1 ||
      input.key.length > 128 ||
      !/^[a-f0-9]{64}$/.test(input.requestDigest)
    )
      fail('INVALID');
  }
  async function command(tx: Transaction<Database>, sessionId: string, input: BuyerCommandIdentity) {
    validCommand(input);
    const row = (
      await sql<{
        application_id: string | null;
        request_digest: string;
      }>`SELECT application_id,request_digest FROM buyer_commands WHERE session_id=${sessionId}::uuid AND kind=${input.kind} AND idempotency_key=${input.key}`.execute(
        tx,
      )
    ).rows[0];
    if (row && row.request_digest !== input.requestDigest) fail('CONFLICT');
    return row;
  }
  async function applicationCapacity(tx: Transaction<Database>, sessionId: string) {
    const n = (
      await sql<{
        n: string;
      }>`SELECT ((SELECT count(*) FROM cart_applications WHERE session_id=${sessionId}::uuid)+(SELECT count(*) FROM buyer_commands WHERE session_id=${sessionId}::uuid AND application_id IS NULL))::text n`.execute(
        tx,
      )
    ).rows[0];
    if (Number(n?.n) >= BUYER_SESSION_POLICY.sessionCartApplications) quotaExhausted();
  }
  async function count(
    tx: Transaction<Database>,
    table: 'design_drafts' | 'quote_proposals' | 'cart_applications' | 'buyer_commands',
    id: string,
    maximum: number,
  ) {
    const n = (
      await sql<{ n: string }>`SELECT count(*)::text n FROM ${sql.table(table)} WHERE session_id=${id}::uuid`.execute(
        tx,
      )
    ).rows[0];
    if (Number(n?.n) >= maximum) quotaExhausted();
  }
  async function companyRefusalsLeft(tx: Kysely<Database>, sessionId: string) {
    const n = (
      await sql<{
        n: string;
      }>`SELECT count(*)::text n FROM quote_proposals WHERE session_id=${sessionId}::uuid AND request_digest=${REFUSED_DIGEST}`.execute(
        tx,
      )
    ).rows[0];
    if (Number(n?.n) >= BUYER_SESSION_POLICY.sessionCompanyRefusals) quotaExhausted();
  }
  return {
    /** A committed terminal marker can be replayed without preparing or reserving again. */
    async commandDeclined(scope: BuyerScope, input: BuyerCommandIdentity & { now: Date }): Promise<boolean> {
      validScope(scope);
      validCommand(input);
      const result = await sql<{ request_digest: string; declined_at: Date | null }>`
        SELECT c.request_digest,c.declined_at FROM buyer_commands c
        JOIN buyer_sessions b ON b.session_id=c.session_id AND b.shop_id=c.shop_id
          AND b.installation_generation=c.installation_generation
        WHERE b.shop_id=${scope.shopId} AND b.installation_generation=${scope.installationGeneration}::bigint
          AND b.owner_hash=${scope.ownerHash} AND b.created_at<=${input.now} AND b.expires_at>${input.now}
          AND ${active} AND c.kind=${input.kind} AND c.idempotency_key=${input.key}`.execute(db);
      const row = result.rows[0];
      if (row && row.request_digest !== input.requestDigest) fail('CONFLICT');
      return row?.declined_at != null;
    },
    /**
     * Commit admission before authoritative provider work, including failures in later commands.
     * One atomic per-session counter update: no shop or installation row lock, so admission never
     * waits behind the shop fence itself. It can wait on the session row while another write of the
     * same session holds it; such a write takes the row only after it has the shop lock.
     */
    async admitRequest(scope: BuyerScope, now: Date) {
      validScope(scope);
      const limit = BUYER_SESSION_POLICY.sessionWritesPerMinute;
      const charged = await sql`UPDATE buyer_sessions b SET
          write_window=CASE WHEN ${now}::timestamptz>=b.write_window+interval '60 seconds' THEN ${now}::timestamptz ELSE b.write_window END,
          write_count=CASE WHEN ${now}::timestamptz>=b.write_window+interval '60 seconds' THEN 1 ELSE b.write_count+1 END
        WHERE b.shop_id=${scope.shopId} AND b.installation_generation=${scope.installationGeneration}::bigint
          AND b.owner_hash=${scope.ownerHash} AND b.created_at<=${now} AND b.expires_at>${now} AND ${active}
          AND (${now}::timestamptz>=b.write_window+interval '60 seconds' OR b.write_count<${limit})
        RETURNING b.session_id`.execute(db);
      if (charged.rows.length) return;
      if (await session(db, scope, now)) fail('RATE_LIMITED');
      fail('NOT_FOUND');
    },
    /** Pending reservations consume one of the session's cart-application slots; uncertainty never refunds a slot. */
    async reserveCommand(
      scope: BuyerScope,
      input: BuyerCommandIdentity & { now: Date },
    ): Promise<{ applicationId: string | null }> {
      return write(
        scope,
        input.now,
        async (tx, row) => {
          const prior = await command(tx, row.session_id, input);
          if (prior) {
            // Only completed replay skips admission. Pending retries can repeat expensive provider work.
            if (!prior.application_id) await chargeWrite(tx, row, input.now);
            return { applicationId: prior.application_id };
          }
          await count(tx, 'buyer_commands', row.session_id, BUYER_SESSION_POLICY.sessionCartApplications);
          await applicationCapacity(tx, row.session_id);
          await chargeWrite(tx, row, input.now);
          await sql`INSERT INTO buyer_commands(shop_id,installation_generation,session_id,kind,idempotency_key,request_digest,created_at) VALUES(${scope.shopId},${scope.installationGeneration}::bigint,${row.session_id}::uuid,${input.kind},${input.key},${input.requestDigest},${input.now})`.execute(
            tx,
          );
          return { applicationId: null };
        },
        false,
      );
    },
    async completeCommand(
      scope: BuyerScope,
      input: BuyerCommandIdentity & { applicationId: string; now: Date },
    ): Promise<{ applicationId: string }> {
      return write(
        scope,
        input.now,
        async (tx, row) => {
          const prior = await command(tx, row.session_id, input);
          if (!prior) return fail('NOT_FOUND');
          if (prior.application_id) return { applicationId: prior.application_id };
          const app =
            await sql`SELECT 1 FROM cart_applications WHERE application_id=${input.applicationId}::uuid AND session_id=${row.session_id}::uuid`.execute(
              tx,
            );
          if (!app.rows.length) fail('NOT_FOUND');
          await sql`UPDATE buyer_commands SET application_id=${input.applicationId}::uuid WHERE session_id=${row.session_id}::uuid AND kind=${input.kind} AND idempotency_key=${input.key}`.execute(
            tx,
          );
          return { applicationId: input.applicationId };
        },
        false,
      );
    },
    /** Atomically fill the reserved slot; concurrent completed retries return the original application. */
    async finishApplication(
      scope: BuyerScope,
      input: BuyerCommandIdentity & {
        id: string;
        quoteId: string;
        ownerBinding: string;
        expectedFingerprint: string;
        now: Date;
        assertIssuanceOpen?(): void;
      },
    ): Promise<{ applicationId: string }> {
      return write(
        scope,
        input.now,
        async (tx, row) => {
          const prior = await command(tx, row.session_id, input);
          if (!prior) return fail('NOT_FOUND');
          if (prior.application_id) {
            const app =
              await sql`SELECT 1 FROM cart_applications WHERE application_id=${prior.application_id}::uuid AND session_id=${row.session_id}::uuid AND quote_id=${input.quoteId}::uuid AND expected_fingerprint=${input.expectedFingerprint}`.execute(
                tx,
              );
            if (!app.rows.length) fail('CONFLICT');
            return { applicationId: prior.application_id };
          }
          const own =
            await sql`SELECT 1 FROM buyer_quote_ownership WHERE shop_id=${scope.shopId} AND installation_generation=${scope.installationGeneration}::bigint AND quote_id=${input.quoteId}::uuid AND owner_binding=${input.ownerBinding}`.execute(
              tx,
            );
          if (!own.rows.length) fail('NOT_FOUND');
          await count(tx, 'cart_applications', row.session_id, BUYER_SESSION_POLICY.sessionCartApplications);
          input.assertIssuanceOpen?.();
          await sql`INSERT INTO cart_applications(application_id,shop_id,installation_generation,session_id,quote_id,expected_fingerprint,created_at,expires_at) VALUES(${input.id}::uuid,${scope.shopId},${scope.installationGeneration}::bigint,${row.session_id}::uuid,${input.quoteId}::uuid,${input.expectedFingerprint},${input.now},${row.expires_at})`.execute(
            tx,
          );
          await sql`UPDATE buyer_commands SET application_id=${input.id}::uuid WHERE session_id=${row.session_id}::uuid AND kind=${input.kind} AND idempotency_key=${input.key}`.execute(
            tx,
          );
          input.assertIssuanceOpen?.();
          return { applicationId: input.id };
        },
        false,
      );
    },
    async issueSession(input: {
      scope: BuyerScope;
      sessionId: string;
      expiresAt: Date;
      now: Date;
      /** Keyed HMAC of the visitor address; absent means no trusted address, so only shop ceilings apply. */
      visitorKey?: Uint8Array | null;
    }): Promise<BuyerSession> {
      const { scope, now, expiresAt, sessionId } = input;
      const visitorKey = input.visitorKey ? Buffer.from(input.visitorKey) : null;
      validScope(scope);
      if (!(+expiresAt > +now && +expiresAt <= +now + BUYER_SESSION_POLICY.maxSessionMs)) fail('INVALID');
      if (visitorKey && visitorKey.byteLength !== 32) fail('INVALID');
      return db.transaction().execute(async (tx) => {
        await boundLockWait(tx);
        const tenant =
          await sql`SELECT s.shop_id FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation WHERE s.shop_id=${scope.shopId} AND s.current_generation=${scope.installationGeneration}::bigint AND i.deactivated_at IS NULL FOR UPDATE OF s,i`.execute(
            tx,
          );
        if (!tenant.rows.length) fail('NOT_FOUND');
        const old = await session(tx, scope, now);
        if (old) return { sessionId: old.session_id, expiresAt: old.grant_expires_at ?? old.expires_at };
        // Expired owner tokens never revive or gain a new deadline.
        const used =
          await sql`SELECT 1 FROM buyer_sessions WHERE shop_id=${scope.shopId} AND installation_generation=${scope.installationGeneration}::bigint AND owner_hash=${scope.ownerHash}`.execute(
            tx,
          );
        if (used.rows.length) fail('NOT_FOUND');
        const admission = (
          await sql<{
            window_at: Date;
            issued: number;
          }>`SELECT * FROM buyer_admission WHERE shop_id=${scope.shopId} AND installation_generation=${scope.installationGeneration}::bigint`.execute(
            tx,
          )
        ).rows[0];
        const reset = !admission || +now >= +admission.window_at + 60000;
        if (admission && !reset && admission.issued >= BUYER_SESSION_POLICY.shopIssuancePerMinute) fail('RATE_LIMITED');
        const n = (
          await sql<{
            n: string;
          }>`SELECT count(*)::text n FROM buyer_sessions WHERE shop_id=${scope.shopId} AND installation_generation=${scope.installationGeneration}::bigint AND expires_at>${now}`.execute(
            tx,
          )
        ).rows[0];
        if (Number(n?.n) >= BUYER_SESSION_POLICY.shopActiveSessions) fail('RATE_LIMITED');
        if (visitorKey) {
          const visitor = (
            await sql<{
              issued_at: Date[];
            }>`SELECT ARRAY(SELECT t FROM unnest(issued_at) t WHERE t>${new Date(+now - BUYER_SESSION_POLICY.visitorWindowMs)} ORDER BY t) issued_at
            FROM buyer_visitor_admission WHERE shop_id=${scope.shopId} AND installation_generation=${scope.installationGeneration}::bigint AND visitor_key=${visitorKey} FOR UPDATE`.execute(
              tx,
            )
          ).rows[0];
          // Sessions issued within the last hour, oldest first; the shop row lock serializes issuance.
          const recent = visitor?.issued_at ?? [];
          const limit = BUYER_SESSION_POLICY.visitorSessionsPerHour;
          if (recent.length >= limit) {
            const admitsAt = +(recent[recent.length - limit] as Date) + BUYER_SESSION_POLICY.visitorWindowMs;
            fail('SESSION_RATE_LIMITED', Math.max(1, Math.ceil((admitsAt - +now) / 1000)));
          }
          const issued = [...recent, now].map((at) => at.toISOString());
          // window_at only moves forward: a web instance whose clock lags must not let the purge drop the row early.
          await sql`INSERT INTO buyer_visitor_admission(shop_id,installation_generation,visitor_key,window_at,issued_at) VALUES(${scope.shopId},${scope.installationGeneration}::bigint,${visitorKey},${now},${issued}::timestamptz[]) ON CONFLICT(shop_id,installation_generation,visitor_key) DO UPDATE SET window_at=GREATEST(buyer_visitor_admission.window_at,EXCLUDED.window_at),issued_at=EXCLUDED.issued_at`.execute(
            tx,
          );
        }
        // Unused sessions expire early; first use extends them to the full capability grant.
        const unusedUntil = new Date(Math.min(+expiresAt, +now + BUYER_SESSION_POLICY.unusedSessionMs));
        await sql`INSERT INTO buyer_admission VALUES(${scope.shopId},${scope.installationGeneration}::bigint,${reset ? now : (admission?.window_at ?? now)},${reset ? 1 : (admission?.issued ?? 0) + 1}) ON CONFLICT(shop_id,installation_generation) DO UPDATE SET window_at=EXCLUDED.window_at,issued=EXCLUDED.issued`.execute(
          tx,
        );
        await sql`INSERT INTO buyer_sessions(session_id,shop_id,installation_generation,owner_hash,created_at,expires_at,grant_expires_at,write_window) VALUES(${sessionId}::uuid,${scope.shopId},${scope.installationGeneration}::bigint,${scope.ownerHash},${now},${unusedUntil},${expiresAt},${now})`.execute(
          tx,
        );
        return { sessionId, expiresAt };
      });
    },
    /** expiresAt is the lifetime private state may use; an unused session is live for 24 hours only. */
    async getSession(scope: BuyerScope, now: Date): Promise<BuyerSession | null> {
      const row = await session(db, scope, now);
      return row ? { sessionId: row.session_id, expiresAt: row.grant_expires_at ?? row.expires_at } : null;
    },
    async saveDesign(
      scope: BuyerScope,
      input: { id: string; expectedVersion: number; value: unknown; now: Date; expiresAt?: Date },
    ) {
      const payload = bounded(input.value, 120000);
      if (
        !Number.isSafeInteger(input.expectedVersion) ||
        input.expectedVersion < 0 ||
        input.expectedVersion >= 2147483647
      )
        fail('INVALID');
      return write(scope, input.now, async (tx, live) => {
        const row = await retain(tx, live);
        const expiresAt = input.expiresAt ?? row.expires_at;
        if (!(+expiresAt > +input.now && +expiresAt <= +row.expires_at)) fail('INVALID');
        if (input.expectedVersion === 0) {
          await count(tx, 'design_drafts', row.session_id, BUYER_SESSION_POLICY.sessionDrafts);
          const inserted =
            await sql`INSERT INTO design_drafts VALUES(${input.id}::uuid,${scope.shopId},${scope.installationGeneration}::bigint,${row.session_id}::uuid,1,${payload}::jsonb,${expiresAt}) ON CONFLICT(design_id) DO NOTHING RETURNING design_id`.execute(
              tx,
            );
          if (!inserted.rows.length) fail('CONFLICT');
        } else {
          const updated =
            await sql`UPDATE design_drafts SET version=version+1,payload=${payload}::jsonb,expires_at=LEAST(expires_at,${expiresAt}) WHERE design_id=${input.id}::uuid AND session_id=${row.session_id}::uuid AND version=${input.expectedVersion} AND expires_at>${input.now} RETURNING design_id`.execute(
              tx,
            );
          if (!updated.rows.length) fail('CONFLICT');
        }
        return { id: input.id, version: input.expectedVersion + 1, value: input.value };
      });
    },
    async getDesign(scope: BuyerScope, id: string, now: Date) {
      validScope(scope);
      const row = (
        await sql<{
          design_id: string;
          version: string;
          payload: unknown;
          expires_at: Date;
        }>`SELECT d.* FROM design_drafts d JOIN buyer_sessions b ON b.session_id=d.session_id WHERE d.design_id=${id}::uuid AND b.shop_id=${scope.shopId} AND b.installation_generation=${scope.installationGeneration}::bigint AND b.owner_hash=${scope.ownerHash} AND b.created_at<=${now} AND b.expires_at>${now} AND d.expires_at>${now} AND ${active}`.execute(
          db,
        )
      ).rows[0];
      return row
        ? { id: row.design_id, version: Number(row.version), value: row.payload, expiresAt: row.expires_at }
        : null;
    },
    async putProposal(
      scope: BuyerScope,
      input: {
        id: string;
        requestDigest: string;
        materialHash: string;
        request: unknown;
        candidate: unknown;
        /** Priced for a company: refused once the session has used up its refusals, also when it is right. */
        company?: boolean;
        expiresAt: Date;
        retainPrivateUntil?: Date;
        now: Date;
      },
    ): Promise<BuyerProposal> {
      const request = bounded(input.request, 120000),
        candidate = bounded(input.candidate, 240000);
      return write(scope, input.now, async (tx, live) => {
        const row = await retain(tx, live);
        const retainPrivateUntil = input.retainPrivateUntil ?? row.expires_at;
        if (
          !(
            +retainPrivateUntil <= +row.expires_at &&
            +retainPrivateUntil >= +input.expiresAt &&
            +input.expiresAt > +input.now &&
            +input.expiresAt <= +input.now + 300000 &&
            +input.expiresAt <= +row.expires_at
          )
        )
          fail('INVALID');
        await sql`DELETE FROM quote_proposals WHERE session_id=${row.session_id}::uuid AND retain_private_until<=${input.now}`.execute(
          tx,
        );
        await count(tx, 'quote_proposals', row.session_id, BUYER_SESSION_POLICY.sessionProposals);
        if (input.company) await companyRefusalsLeft(tx, row.session_id);
        const result =
          await sql`INSERT INTO quote_proposals VALUES(${input.id}::uuid,${scope.shopId},${scope.installationGeneration}::bigint,${row.session_id}::uuid,${input.requestDigest},${input.materialHash},${request}::jsonb,${candidate}::jsonb,${input.now},${input.expiresAt},${retainPrivateUntil}) ON CONFLICT(proposal_id) DO NOTHING RETURNING proposal_id`.execute(
            tx,
          );
        if (!result.rows.length) fail('CONFLICT');
        return {
          id: input.id,
          requestDigest: input.requestDigest,
          materialHash: input.materialHash,
          request: input.request,
          candidate: input.candidate,
          expiresAt: input.expiresAt,
        };
      });
    },
    /** Answers a session without refusals left before a proposal reads prices; storing it checks again under the lock. */
    async assertCompanyRefusalsLeft(scope: BuyerScope, now: Date): Promise<void> {
      const row = await session(db, scope, now);
      if (!row) return fail('NOT_FOUND');
      await companyRefusalsLeft(db, row.session_id);
    },
    /** Counts a refused company proposal against the session, which costs the same writes as a stored one. */
    async refuseCompanyProposal(scope: BuyerScope, input: { id: string; now: Date }): Promise<void> {
      await write(scope, input.now, async (tx, live) => {
        const row = await retain(tx, live);
        await count(tx, 'quote_proposals', row.session_id, BUYER_SESSION_POLICY.sessionProposals);
        await companyRefusalsLeft(tx, row.session_id);
        await sql`INSERT INTO quote_proposals VALUES(${input.id}::uuid,${scope.shopId},${scope.installationGeneration}::bigint,${row.session_id}::uuid,${REFUSED_DIGEST},${REFUSED_DIGEST},'{}'::jsonb,'{}'::jsonb,${input.now},${new Date(+input.now + 1)},${row.expires_at})`.execute(
          tx,
        );
      });
    },
    /** Retained reads enable completed-command replay only; expired proposals never grant new acceptance. */
    async getProposal(scope: BuyerScope, id: string, now: Date, allowExpired = false): Promise<BuyerProposal | null> {
      const row = await session(db, scope, now);
      if (!row) return null;
      const p = (
        await sql<{
          proposal_id: string;
          request_digest: string;
          material_hash: string;
          desired_request: unknown;
          candidate: unknown;
          expires_at: Date;
        }>`SELECT p.* FROM quote_proposals p JOIN buyer_sessions b ON b.session_id=p.session_id WHERE p.proposal_id=${id}::uuid AND p.session_id=${row.session_id}::uuid AND ${allowExpired ? sql`p.retain_private_until>${now}` : sql`p.expires_at>${now}`} AND b.owner_hash=${scope.ownerHash} AND b.expires_at>${now} AND ${active}`.execute(
          db,
        )
      ).rows[0];
      return p
        ? {
            id: p.proposal_id,
            requestDigest: p.request_digest,
            materialHash: p.material_hash,
            request: p.desired_request,
            candidate: p.candidate,
            expiresAt: p.expires_at,
          }
        : null;
    },
    async linkQuote(
      scope: BuyerScope,
      input: {
        quoteId: string;
        proposalId: string;
        ownerBinding: string;
        requestDigest: string;
        now: Date;
        assertIssuanceOpen?(): void;
      },
    ) {
      return write(
        scope,
        input.now,
        async (tx, row) => {
          const proposal =
            await sql`SELECT 1 FROM quote_proposals WHERE proposal_id=${input.proposalId}::uuid AND session_id=${row.session_id}::uuid AND retain_private_until>${input.now}`.execute(
              tx,
            );
          if (!proposal.rows.length) fail('NOT_FOUND');
          const q =
            await sql`SELECT quote_id FROM accepted_quotes WHERE quote_id=${input.quoteId}::uuid AND shop_id=${scope.shopId} AND installation_generation=${scope.installationGeneration}::bigint AND request_digest=${input.requestDigest}`.execute(
              tx,
            );
          if (!q.rows.length) fail('NOT_FOUND');
          input.assertIssuanceOpen?.();
          await sql`INSERT INTO buyer_quote_ownership VALUES(${scope.shopId},${scope.installationGeneration}::bigint,${input.quoteId}::uuid,${input.proposalId}::uuid,${input.ownerBinding},${input.requestDigest},${input.now}) ON CONFLICT DO NOTHING`.execute(
            tx,
          );
          const own =
            await sql`SELECT 1 FROM buyer_quote_ownership WHERE shop_id=${scope.shopId} AND installation_generation=${scope.installationGeneration}::bigint AND quote_id=${input.quoteId}::uuid AND owner_binding=${input.ownerBinding} AND request_digest=${input.requestDigest}`.execute(
              tx,
            );
          if (!own.rows.length) fail('CONFLICT');
          input.assertIssuanceOpen?.();
          await sql`INSERT INTO purchase_offer_payloads(shop_id,installation_generation,quote_id,collected_at,expires_at,payload) SELECT ${scope.shopId},${scope.installationGeneration}::bigint,${input.quoteId}::uuid,b.created_at,p.retain_private_until,p.desired_request FROM quote_proposals p JOIN buyer_sessions b ON b.session_id=p.session_id WHERE p.proposal_id=${input.proposalId}::uuid AND p.shop_id=${scope.shopId} AND p.installation_generation=${scope.installationGeneration}::bigint ON CONFLICT DO NOTHING`.execute(
            tx,
          );
          input.assertIssuanceOpen?.();
        },
        false,
      );
    },
    async getOwnedQuote(scope: BuyerScope, id: string, ownerBinding: string, now: Date) {
      if (!(await session(db, scope, now))) return null;
      const row = (
        await sql<{
          quote_id: string;
          proposal_id: string;
          request_digest: string;
          owner_binding: string;
        }>`SELECT o.* FROM buyer_quote_ownership o JOIN buyer_sessions b ON b.shop_id=o.shop_id AND b.installation_generation=o.installation_generation WHERE o.shop_id=${scope.shopId} AND o.installation_generation=${scope.installationGeneration}::bigint AND o.quote_id=${id}::uuid AND o.owner_binding=${ownerBinding} AND b.owner_hash=${scope.ownerHash} AND b.expires_at>${now} AND ${active}`.execute(
          db,
        )
      ).rows[0];
      return row
        ? {
            quoteId: row.quote_id,
            proposalId: row.proposal_id,
            requestDigest: row.request_digest,
            ownerBinding: row.owner_binding,
          }
        : null;
    },
    async getQuoteDesign(scope: BuyerScope, id: string, ownerBinding: string, now: Date) {
      const row = await session(db, scope, now);
      if (!row) return null;
      const p = (
        await sql<{
          proposal_id: string;
          desired_request: unknown;
          candidate: unknown;
          material_hash: string;
        }>`SELECT p.* FROM buyer_quote_ownership o JOIN quote_proposals p ON p.proposal_id=o.proposal_id AND p.shop_id=o.shop_id AND p.installation_generation=o.installation_generation JOIN buyer_sessions b ON b.session_id=p.session_id WHERE o.shop_id=${scope.shopId} AND o.installation_generation=${scope.installationGeneration}::bigint AND o.quote_id=${id}::uuid AND o.owner_binding=${ownerBinding} AND p.session_id=${row.session_id}::uuid AND p.retain_private_until>${now} AND b.owner_hash=${scope.ownerHash} AND b.expires_at>${now} AND ${active}`.execute(
          db,
        )
      ).rows[0];
      return p
        ? {
            proposalId: p.proposal_id,
            request: p.desired_request,
            candidate: p.candidate,
            materialHash: p.material_hash,
          }
        : null;
    },
    /** Private comparison input only: this does not authorize new economics or replay signatures. */
    async getLatestOwnedQuote(
      scope: BuyerScope,
      ownerBinding: string,
      now: Date,
    ): Promise<{ quote: AcceptedQuote; request: unknown } | null> {
      validScope(scope);
      const r = (
        await sql<{ quote_value: AcceptedQuote; desired_request: unknown }>`
        SELECT q.quote_value,p.desired_request FROM buyer_quote_ownership o
        JOIN accepted_quotes q ON q.quote_id=o.quote_id AND q.shop_id=o.shop_id AND q.installation_generation=o.installation_generation
        JOIN quote_proposals p ON p.proposal_id=o.proposal_id AND p.shop_id=o.shop_id AND p.installation_generation=o.installation_generation
        JOIN buyer_sessions b ON b.session_id=p.session_id
        JOIN installation_generations i ON i.shop_id=q.shop_id AND i.generation=q.installation_generation
        WHERE o.shop_id=${scope.shopId} AND o.installation_generation=${scope.installationGeneration}::bigint AND o.owner_binding=${ownerBinding}
        AND b.owner_hash=${scope.ownerHash} AND b.created_at<=${now} AND b.expires_at>${now} AND p.retain_private_until>${now} AND ${active}
        AND i.authorization_generation=q.authorization_generation AND i.authorization_epoch=q.authorization_epoch
        ORDER BY q.created_at DESC,o.created_at DESC,q.quote_id DESC LIMIT 1
      `.execute(db)
      ).rows[0];
      return r ? { quote: r.quote_value, request: r.desired_request } : null;
    },
    /** The reviewed request behind one owned accepted quote; renewal re-prices exactly this request. */
    async getOwnedRequest(
      scope: BuyerScope,
      input: { quoteId: string; ownerBinding: string; now: Date },
    ): Promise<{ quote: AcceptedQuote; request: unknown } | null> {
      validScope(scope);
      const r = (
        await sql<{ quote_value: AcceptedQuote; desired_request: unknown }>`
        SELECT q.quote_value,p.desired_request FROM buyer_quote_ownership o
        JOIN accepted_quotes q ON q.quote_id=o.quote_id AND q.shop_id=o.shop_id AND q.installation_generation=o.installation_generation
        JOIN quote_proposals p ON p.proposal_id=o.proposal_id AND p.shop_id=o.shop_id AND p.installation_generation=o.installation_generation
        JOIN buyer_sessions b ON b.session_id=p.session_id
        JOIN installation_generations i ON i.shop_id=q.shop_id AND i.generation=q.installation_generation
        WHERE o.shop_id=${scope.shopId} AND o.installation_generation=${scope.installationGeneration}::bigint AND o.owner_binding=${input.ownerBinding}
        AND o.quote_id=${input.quoteId}::uuid AND b.owner_hash=${scope.ownerHash} AND b.created_at<=${input.now} AND b.expires_at>${input.now} AND p.retain_private_until>${input.now} AND ${active}
        AND i.authorization_generation=q.authorization_generation AND i.authorization_epoch=q.authorization_epoch
      `.execute(db)
      ).rows[0];
      return r ? { quote: r.quote_value, request: r.desired_request } : null;
    },
    /** The signed lines of a set, whoever's it is: only to compare with a line the browser already holds. */
    async getSignedLines(
      scope: BuyerScope,
      input: { quoteId: string; setId: string },
    ): Promise<{ carrier: string; productId: string }[]> {
      validScope(scope);
      const row = (
        await sql<{ quote_value: AcceptedQuote; member_carriers: QuoteAuthorizationSet['members'] }>`
        SELECT q.quote_value,a.member_carriers FROM quote_authorization_sets a
        JOIN accepted_quotes q ON q.quote_id=a.quote_id AND q.shop_id=a.shop_id AND q.installation_generation=a.installation_generation
        WHERE a.shop_id=${scope.shopId} AND a.installation_generation=${scope.installationGeneration}::bigint
        AND a.quote_id=${input.quoteId}::uuid AND a.set_id=${input.setId}::uuid`.execute(db)
      ).rows[0];
      return (row?.member_carriers ?? []).flatMap(({ carrier }, index) => {
        const line = row?.quote_value.economics.lines[index];
        return line ? [{ carrier, productId: line.productId }] : [];
      });
    },
    async getOwnedSet(
      scope: BuyerScope,
      input: { quoteId: string; setId: string; ownerBinding: string; now: Date },
    ): Promise<{ quote: AcceptedQuote; authorization: QuoteAuthorizationSet; request: unknown } | null> {
      validScope(scope);
      // The set records its key's window at signing; retirement later shortens the key's last day, so the
      // key need only still cover the set's valid-through day, not equal the recorded window (#342).
      const r = (
        await sql<{
          quote_value: AcceptedQuote;
          desired_request: unknown;
          set_id: string;
          key_id: string;
          public_key_fingerprint: string;
          first_valid_day: number;
          last_valid_day: number;
          valid_through_day: number;
          envelope_carrier: string;
          member_carriers: QuoteAuthorizationSet['members'];
        }>`
        SELECT q.quote_value,p.desired_request,a.* FROM buyer_quote_ownership o
        JOIN accepted_quotes q ON q.quote_id=o.quote_id AND q.shop_id=o.shop_id AND q.installation_generation=o.installation_generation
        JOIN quote_proposals p ON p.proposal_id=o.proposal_id AND p.shop_id=o.shop_id AND p.installation_generation=o.installation_generation
        JOIN buyer_sessions b ON b.session_id=p.session_id
        JOIN installation_generations i ON i.shop_id=q.shop_id AND i.generation=q.installation_generation
        JOIN quote_authorization_sets a ON a.quote_id=q.quote_id AND a.shop_id=q.shop_id AND a.installation_generation=q.installation_generation
        JOIN signing_keys k ON k.shop_id=a.shop_id AND k.installation_generation=a.installation_generation AND k.authorization_generation=a.authorization_generation AND k.key_id=a.key_id
        WHERE o.shop_id=${scope.shopId} AND o.installation_generation=${scope.installationGeneration}::bigint AND o.owner_binding=${input.ownerBinding}
        AND o.quote_id=${input.quoteId}::uuid AND a.set_id=${input.setId}::uuid AND b.owner_hash=${scope.ownerHash} AND b.created_at<=${input.now} AND b.expires_at>${input.now} AND p.retain_private_until>${input.now} AND ${active}
        AND i.authorization_generation=q.authorization_generation AND i.authorization_epoch=q.authorization_epoch
        AND ${authorizationIsIssued}
        AND a.authorization_generation=i.authorization_generation AND a.authorization_epoch=i.authorization_epoch
        AND k.state IN ('active','retiring') AND k.revoked_at IS NULL AND k.public_key_fingerprint=a.public_key_fingerprint
        AND k.first_valid_day=a.first_valid_day AND k.last_valid_day>=a.valid_through_day
      `.execute(db)
      ).rows[0];
      return r
        ? {
            quote: r.quote_value,
            request: r.desired_request,
            authorization: {
              setId: r.set_id,
              keyId: Number(r.key_id),
              publicKeyFingerprint: r.public_key_fingerprint,
              firstValidDay: r.first_valid_day,
              lastValidDay: r.last_valid_day,
              validThroughDay: r.valid_through_day,
              envelopeCarrier: r.envelope_carrier,
              members: r.member_carriers,
            },
          }
        : null;
    },
    async getApplication(scope: BuyerScope, id: string, now: Date) {
      validScope(scope);
      const r = (
        await sql<{
          quote_id: string;
          expected_fingerprint: string;
          status: 'PENDING' | 'APPLIED' | 'REVIEW_REQUIRED';
        }>`SELECT a.* FROM cart_applications a JOIN buyer_sessions b ON b.session_id=a.session_id WHERE a.application_id=${id}::uuid AND b.shop_id=${scope.shopId} AND b.installation_generation=${scope.installationGeneration}::bigint AND b.owner_hash=${scope.ownerHash} AND b.created_at<=${now} AND b.expires_at>${now} AND ${active}`.execute(
          db,
        )
      ).rows[0];
      return r ? { quoteId: r.quote_id, expectedFingerprint: r.expected_fingerprint, status: r.status } : null;
    },
    async createApplication(
      scope: BuyerScope,
      input: { id: string; quoteId: string; ownerBinding: string; expectedFingerprint: string; now: Date },
    ) {
      return write(
        scope,
        input.now,
        async (tx, row) => {
          const own =
            await sql`SELECT 1 FROM buyer_quote_ownership WHERE shop_id=${scope.shopId} AND installation_generation=${scope.installationGeneration}::bigint AND quote_id=${input.quoteId}::uuid AND owner_binding=${input.ownerBinding}`.execute(
              tx,
            );
          if (!own.rows.length) fail('NOT_FOUND');
          await applicationCapacity(tx, row.session_id);
          const result =
            await sql`INSERT INTO cart_applications(application_id,shop_id,installation_generation,session_id,quote_id,expected_fingerprint,created_at,expires_at) VALUES(${input.id}::uuid,${scope.shopId},${scope.installationGeneration}::bigint,${row.session_id}::uuid,${input.quoteId}::uuid,${input.expectedFingerprint},${input.now},${row.expires_at}) ON CONFLICT DO NOTHING RETURNING application_id`.execute(
              tx,
            );
          if (!result.rows.length) fail('CONFLICT');
          return { id: input.id, status: 'PENDING' as const };
        },
        false,
      );
    },
    /** Fingerprints compare server-normalized complete bucket vectors; UX reconciliation is never payment proof. */
    async confirmApplication(scope: BuyerScope, input: { id: string; observedFingerprint: string; now: Date }) {
      return write(scope, input.now, async (tx, row) => {
        const result = (
          await sql<{
            status: 'APPLIED' | 'REVIEW_REQUIRED';
          }>`UPDATE cart_applications SET observed_fingerprint=${input.observedFingerprint},status=CASE WHEN expected_fingerprint=${input.observedFingerprint} THEN 'APPLIED' ELSE 'REVIEW_REQUIRED' END WHERE application_id=${input.id}::uuid AND session_id=${row.session_id}::uuid RETURNING status`.execute(
            tx,
          )
        ).rows[0];
        if (!result) return fail('NOT_FOUND');
        return { id: input.id, status: result.status };
      });
    },
    /**
     * Production worker uses the database clock through an EXECUTE-only erasure capability. The
     * budget is spent in statements of a few sessions each; every statement also erases as many due
     * drafts and proposals as sessions, so a pass keeps its full budget for each.
     */
    async cleanupDue(limit = 100): Promise<number> {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) fail('INVALID');
      let erased = 0;
      for (let left = limit; left > 0; left -= BUYER_SESSION_POLICY.cleanupSessionsPerStatement) {
        const step = Math.min(left, BUYER_SESSION_POLICY.cleanupSessionsPerStatement);
        const result = await sql<{
          erased: number;
        }>`SELECT public.cleanup_buyer_payloads(${step}) AS erased`.execute(db);
        erased += result.rows[0]?.erased ?? 0;
      }
      return erased;
    },
    /** Visitor windows hold only keyed hashes and are kept until one hour after their latest session. */
    async purgeVisitorAdmission(now: Date, limit = 1000): Promise<number> {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) fail('INVALID');
      const cutoff = new Date(+now - BUYER_SESSION_POLICY.visitorWindowMs);
      const result =
        await sql`DELETE FROM buyer_visitor_admission WHERE (shop_id,installation_generation,visitor_key) IN(SELECT shop_id,installation_generation,visitor_key FROM buyer_visitor_admission WHERE window_at<=${cutoff} ORDER BY window_at LIMIT ${limit} FOR UPDATE SKIP LOCKED) RETURNING 1`.execute(
          db,
        );
      return result.rows.length;
    },
    async cleanupExpired(now: Date, limit = 100): Promise<number> {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) fail('INVALID');
      return db.transaction().execute(async (tx) => {
        await sql`DELETE FROM design_drafts WHERE design_id IN(SELECT design_id FROM design_drafts WHERE expires_at<=${now} ORDER BY expires_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)`.execute(
          tx,
        );
        await sql`DELETE FROM quote_proposals WHERE proposal_id IN(SELECT proposal_id FROM quote_proposals WHERE retain_private_until<=${now} ORDER BY retain_private_until LIMIT ${limit} FOR UPDATE SKIP LOCKED)`.execute(
          tx,
        );
        const result =
          await sql`DELETE FROM buyer_sessions WHERE session_id IN(SELECT b.session_id FROM buyer_sessions b WHERE b.expires_at<=${now} OR NOT(${active}) ORDER BY b.expires_at LIMIT ${limit} FOR UPDATE SKIP LOCKED) RETURNING session_id`.execute(
            tx,
          );
        return result.rows.length;
      });
    },
  };
}
export type BuyerRepository = ReturnType<typeof createBuyerRepository>;
