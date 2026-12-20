import {
  type AbandonedHold,
  type AbandonmentDecision,
  type AbandonmentFlagReason,
  type AbandonmentObservation,
  type ActivationStateKind,
  AvailabilityProviderUnavailableError,
  type AvailabilityRestorationReceiptV3,
  type AvailabilityScope,
  abandonmentRearmable,
  abandonmentReceiptReason,
  activationDigest,
  CREDENTIAL_MARGIN_MS,
  decideAbandonment,
  type ProductAvailabilityHoldV3Port,
  RESTORATION_PENDING_FLAG_MS,
  restorationClaimStale,
  type StoredAvailabilityHold,
  settleAbandonmentReceipt,
  stoppedHoldReason,
} from '@insignia/application';
import { type Kysely, sql, type Transaction } from 'kysely';
import type { Database } from '../client/database.js';

/** #466 B: one row's outcome, for the worker's log line and counter. */
export type PublicationAbandonmentEvent = Readonly<{
  shopId: string;
  configId: string;
  operationId: string;
  outcome: 'restored' | 'flagged' | 'not_dispatched' | 'ambiguous' | 'conflict' | 'skipped' | 'finalized';
  reasons: readonly string[];
}>;
export type OfflineToken =
  | { kind: 'usable'; shopDomain: string; accessToken: string; accessExpiresAt: Date }
  | { kind: 'inactive' | 'missing' | 'reauth_required' | 'temporarily_unavailable' };
export type PublicationAbandonmentOptions = {
  appClientId: string;
  mode: 'off' | 'flag' | 'restore';
  abandonAfterMs: number;
  releaseWaitFlagMs: number;
  claimStaleMs: number;
  /** Acquires the shop's offline token. Called only outside every lock (the facade forbids
   * re-entering credential acquisition under the shop lock). */
  acquireToken(input: { shopId: string; installationGeneration: string }): Promise<OfflineToken>;
  /** A fresh availability port for one row only, bound to that row's prebound token. Only
   * observe and restore are used. */
  availability(input: {
    credentials: { acquire(input: { shopId: string; installationGeneration: string }): Promise<OfflineToken> };
    isCurrent(scope: AvailabilityScope): Promise<boolean>;
  }): Pick<ProductAvailabilityHoldV3Port, 'observe' | 'restore'>;
  onEvent?(event: PublicationAbandonmentEvent): void;
  /** One row's database or provider failure; the pass continues with the next row. */
  onRowError?(error: unknown): void;
  now?: () => number;
};
const ABANDONMENT_PASS_LIMITS = { claims: 2, finalizes: 10, flags: 10, budgetMs: 20_000, scan: 50 } as const;

type Identity = { shopId: string; configId: string; operationId: string };
type Locked = Identity & {
  kind: ActivationStateKind;
  hold: StoredAvailabilityHold | null;
  evidenceDigest: string | null;
  resolutionDigest: string | null;
  activationUpdatedAt: Date;
  phase: string;
  status: string;
  revisionId: string;
  operationGeneration: string;
  operationSequence: string;
  configSequence: string;
  installationCurrent: boolean;
  installationReplaced: boolean;
  quietSince: Date;
  now: Date;
};

/**
 * Locks shops, the current installation, the config, the operation, its progress and its
 * activation row FOR UPDATE, in that canonical order (design §3.4), then reads every fact the
 * decisions need. The database clock supplies `now`.
 */
async function lockSix(tx: Transaction<Database>, id: Identity): Promise<Locked | null> {
  const shop = await sql<{ generation: string }>`SELECT current_generation::text AS generation FROM shops
    WHERE shop_id=${id.shopId} FOR UPDATE`.execute(tx);
  const generation = shop.rows[0]?.generation;
  if (!generation) return null;
  const installation = await sql<{
    active: boolean;
  }>`SELECT deactivated_at IS NULL AS active FROM installation_generations
    WHERE shop_id=${id.shopId} AND generation=${generation}::bigint FOR UPDATE`.execute(tx);
  const config = await sql<{ sequence: string }>`SELECT publication_sequence::text AS sequence FROM product_configs
    WHERE shop_id=${id.shopId} AND config_id=${id.configId} FOR UPDATE`.execute(tx);
  const operation = await sql<{
    status: string;
    revision_id: string;
    generation: string;
    sequence: string;
    requested_at: Date;
  }>`SELECT status, revision_id, installation_generation::text AS generation, operation_sequence::text AS sequence,
      requested_at FROM publication_operations
    WHERE shop_id=${id.shopId} AND config_id=${id.configId} AND operation_id=${id.operationId} FOR UPDATE`.execute(tx);
  const progress = await sql<{ phase: string }>`SELECT phase FROM m4_publication_progress
    WHERE shop_id=${id.shopId} AND config_id=${id.configId} AND operation_id=${id.operationId} FOR UPDATE`.execute(tx);
  const activation = await sql<{
    kind: ActivationStateKind;
    hold: StoredAvailabilityHold | null;
    evidence_digest: string | null;
    resolution_digest: string | null;
    updated_at: Date;
    quiet_since: Date;
    now: Date;
  }>`SELECT a.kind, a.hold, a.evidence_digest, a.resolution_digest, a.updated_at,
      greatest(o.requested_at, p.updated_at, a.updated_at) AS quiet_since, clock_timestamp() AS now
    FROM m5_activation_state a JOIN publication_operations o USING (shop_id, config_id, operation_id)
    JOIN m4_publication_progress p USING (shop_id, config_id, operation_id)
    WHERE a.shop_id=${id.shopId} AND a.config_id=${id.configId} AND a.operation_id=${id.operationId}
    FOR UPDATE OF a`.execute(tx);
  const o = operation.rows[0],
    p = progress.rows[0],
    a = activation.rows[0],
    c = config.rows[0];
  if (!o || !p || !a || !c) return null;
  return {
    ...id,
    kind: a.kind,
    hold: a.hold,
    evidenceDigest: a.evidence_digest,
    resolutionDigest: a.resolution_digest,
    activationUpdatedAt: a.updated_at,
    phase: p.phase,
    status: o.status,
    revisionId: o.revision_id,
    operationGeneration: o.generation,
    operationSequence: o.sequence,
    configSequence: c.sequence,
    installationCurrent: o.generation === generation && installation.rows[0]?.active === true,
    installationReplaced: BigInt(o.generation) < BigInt(generation) && installation.rows[0]?.active === true,
    quietSince: a.quiet_since,
    now: a.now,
  };
}

async function setKind(
  tx: Transaction<Database>,
  id: Identity,
  kind: ActivationStateKind,
  hold?: StoredAvailabilityHold,
  reasons?: readonly AbandonmentFlagReason[],
) {
  // Diagnostic reason codes for the audit trigger; transaction-local, never authority.
  if (reasons)
    await sql`SELECT set_config('insignia.publication_abandonment_detail', ${JSON.stringify({ reasons })}, true)`.execute(
      tx,
    );
  await sql`UPDATE m5_activation_state SET kind=${kind}, version=version+1
      ${hold ? sql`, hold=${JSON.stringify(hold)}::jsonb` : sql``}
    WHERE shop_id=${id.shopId} AND config_id=${id.configId} AND operation_id=${id.operationId}`.execute(tx);
}

/** Worker pass of the reconciliation loop (design §6). Never exported beyond the facade. */
export function createPublicationAbandonment(database: Kysely<Database>, options: PublicationAbandonmentOptions) {
  const { runPass } = createAbandonmentFence(database, options);
  return { runPass };
}

/** B's fence. The worker gets only `runPass`; part A's operator command also gets
 * `settleOperatorClaim` (publication-hold-operator.ts). */
export function createAbandonmentFence(database: Kysely<Database>, options: PublicationAbandonmentOptions) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(options.appClientId)) throw new Error('Invalid trusted app client identity');
  const clock = options.now ?? (() => Date.now());
  const emit = (row: Identity, outcome: PublicationAbandonmentEvent['outcome'], reasons: readonly string[] = []) => {
    try {
      options.onEvent?.({ ...row, outcome, reasons });
    } catch {}
  };
  const flag = async (tx: Transaction<Database>, row: Identity, reasons: readonly AbandonmentFlagReason[]) => {
    await setKind(tx, row, 'OPERATOR_HOLD', undefined, reasons);
    emit(row, 'flagged', reasons);
  };

  /** A per-row port that sees only this token and this scope (design §4.4, §5). */
  function portFor(row: Identity & { operationGeneration: string }, token: OfflineToken & { kind: 'usable' }) {
    const credentials = {
      acquire: async (input: { shopId: string; installationGeneration: string }): Promise<OfflineToken> =>
        input.shopId === row.shopId && input.installationGeneration === row.operationGeneration
          ? token
          : { kind: 'inactive' },
    };
    return options.availability({
      credentials,
      isCurrent: async (scope) =>
        scope.shopId === row.shopId &&
        scope.installationGeneration === row.operationGeneration &&
        scope.appClientId === options.appClientId,
    });
  }
  const token = async (row: Identity & { operationGeneration: string }) => {
    try {
      const acquired = await options.acquireToken({
        shopId: row.shopId,
        installationGeneration: row.operationGeneration,
      });
      return acquired.kind === 'usable' && acquired.accessExpiresAt.getTime() > clock() + CREDENTIAL_MARGIN_MS
        ? acquired
        : null;
    } catch {
      return null;
    }
  };

  /** T1: recheck under the lock, observe read-only (E8), then FLAG or commit the one-use claim. */
  async function claim(id: Identity & { operationGeneration: string }, kind: ActivationStateKind, allowClaim: boolean) {
    const prebound = allowClaim && options.mode === 'restore' && kind === 'HELD' ? await token(id) : null;
    return database.transaction().execute(async (tx) => {
      const row = await lockSix(tx, id);
      if (!row) return { claimed: false, flagged: false, token: null };
      const decide = (observation?: AbandonmentObservation): AbandonmentDecision =>
        decideAbandonment({
          candidate: row,
          observation,
          abandonAfterMs: options.abandonAfterMs,
          releaseWaitFlagMs: options.releaseWaitFlagMs,
        });
      let decision = decide();
      if (decision.kind === 'OBSERVE') {
        // Flag mode, the pass's claim limit or no usable offline token: no Shopify read, no claim.
        if (!prebound) {
          if (allowClaim && options.mode === 'restore') emit(row, 'skipped', ['credential_unavailable']);
          return { claimed: false, flagged: false, token: null };
        }
        const hold = row.hold as AbandonedHold;
        let observation: AbandonmentObservation;
        try {
          observation = await portFor(row, prebound).observe(hold.before.scope, hold);
        } catch (error) {
          if (!(error instanceof AvailabilityProviderUnavailableError)) throw error;
          observation = { kind: 'UNAVAILABLE' };
        }
        decision = decide(observation);
      }
      if (decision.kind === 'FLAG') {
        await flag(tx, row, decision.reasons);
        return { claimed: false, flagged: true, token: null };
      }
      if (decision.kind !== 'CLAIM') {
        if (decision.kind === 'SKIP' && decision.reason.startsWith('observation'))
          emit(row, 'skipped', [decision.reason]);
        return { claimed: false, flagged: false, token: null };
      }
      const hold = row.hold as AbandonedHold;
      await setKind(tx, row, 'ABANDON_CLAIMED', {
        ...hold,
        abandonmentClaim: decision.abandonmentClaim,
        restorationClaim: decision.restorationClaim,
      } as AbandonedHold);
      return { claimed: true, flagged: false, token: prebound };
    });
  }

  /** T2 recheck: the claim, phase, status, sequence and installation are still the claimed ones. */
  const claimFenced = (row: Locked, hold: AbandonedHold) =>
    hold?.version !== 'm5-availability-hold-v3' ||
    !hold.abandonmentClaim ||
    !hold.held ||
    row.phase !== 'prepared' ||
    row.status !== 'requested' ||
    row.operationSequence !== row.configSequence ||
    !row.installationCurrent;

  /**
   * T2a, its own transaction: settle a claim this invocation did not make. An unconsumed
   * NOT_DISPATCHED receipt is rearmed by committing its digest into the claim (the migration-51
   * rule, once per digest) before anything is sent; then a crash at any later point leaves
   * "consumed and nothing newer", which the stale rule sends to the operator, never to a second
   * write. No receipt, or a consumed one, waits for the stale bound.
   */
  async function rearm(id: Identity & { operationGeneration: string }, canDispatch: boolean) {
    return database.transaction().execute(async (tx) => {
      const row = await lockSix(tx, id);
      if (!row || row.kind !== 'ABANDON_CLAIMED') return 'skipped' as const;
      const hold = row.hold as AbandonedHold;
      if (claimFenced(row, hold)) {
        await flag(tx, row, ['claim_fenced']);
        return 'flagged' as const;
      }
      const receipt = hold.restorationReceipt;
      if (!receipt || !abandonmentRearmable(hold)) {
        const next = settleAbandonmentReceipt({
          hold,
          receipt,
          claimUpdatedAt: row.activationUpdatedAt,
          now: row.now,
          staleMs: options.claimStaleMs,
        });
        if (next === 'OPERATOR_HOLD') {
          // A crash after T1 or after a consumption may have dispatched: never restore again.
          await flag(tx, row, ['claim_unsettled']);
          return 'flagged' as const;
        }
        if (next === 'ABANDON_RESTORED') {
          await setKind(tx, row, 'ABANDON_RESTORED');
          return 'restored' as const;
        }
        emit(row, 'skipped', ['claim_in_flight']);
        return 'skipped' as const;
      }
      if (!canDispatch) return 'skipped' as const;
      const consumed: AbandonedHold = {
        ...hold,
        restorationClaim: { ...hold.restorationClaim!, settledNoDispatchReceiptDigest: activationDigest(receipt) },
      };
      await sql`UPDATE m5_activation_state SET hold=${JSON.stringify(consumed)}::jsonb, version=version+1
        WHERE shop_id=${row.shopId} AND config_id=${row.configId} AND operation_id=${row.operationId}`.execute(tx);
      return 'rearmed' as const;
    });
  }

  /**
   * T2: recheck the claim, then the unchanged v3 restore with the per-row port. The receipt and
   * the resulting kind commit together. Only the invocation that committed the authority for this
   * attempt dispatches: its T1 claim (no receipt yet), or its T2a consumption (the claim's
   * consumed digest equals the stored receipt's, so no newer receipt exists).
   */
  async function restore(
    id: Identity & { operationGeneration: string },
    claimedHere: boolean,
    prebound: (OfflineToken & { kind: 'usable' }) | null,
  ) {
    const bound = prebound ?? (options.mode === 'restore' ? await token(id) : null);
    if (!claimedHere) {
      const authority = await rearm(id, options.mode === 'restore' && bound !== null);
      if (authority !== 'rearmed') return authority;
    }
    return database.transaction().execute(async (tx) => {
      const row = await lockSix(tx, id);
      if (!row || row.kind !== 'ABANDON_CLAIMED') return 'skipped' as const;
      const hold = row.hold as AbandonedHold;
      if (claimFenced(row, hold)) {
        await flag(tx, row, ['claim_fenced']);
        return 'flagged' as const;
      }
      const stored = hold.restorationReceipt;
      const authorized = claimedHere
        ? stored === undefined
        : stored?.kind === 'NOT_DISPATCHED' &&
          hold.restorationClaim?.settledNoDispatchReceiptDigest === activationDigest(stored);
      if (!authorized || !bound) {
        emit(row, 'skipped', ['claim_in_flight']);
        return 'skipped' as const;
      }
      let open = true;
      const scope = hold.before.scope;
      const beforeSend = () =>
        open &&
        scope.shopId === row.shopId &&
        scope.installationGeneration === row.operationGeneration &&
        bound.accessExpiresAt.getTime() > clock() + CREDENTIAL_MARGIN_MS;
      let outcome: Awaited<ReturnType<ProductAvailabilityHoldV3Port['restore']>>;
      try {
        outcome = await portFor(row, bound).restore(scope, hold, hold.held!, beforeSend);
      } catch {
        // No receipt: a write may have been dispatched. Stop here; nothing can replay it.
        await setKind(tx, row, 'OPERATOR_HOLD', undefined, ['restore_ambiguous']);
        emit(row, 'ambiguous', ['restore_ambiguous']);
        return 'flagged' as const;
      } finally {
        open = false;
      }
      const receipt: AvailabilityRestorationReceiptV3 = {
        version: 'm5-availability-restoration-receipt-v3',
        kind: outcome.kind,
        acknowledgement: outcome.acknowledgement ?? null,
        current: outcome.current,
        ...(outcome.compensation ? { compensation: outcome.compensation } : {}),
      };
      const next: AbandonedHold = { ...hold, restorationReceipt: receipt };
      // Receipt first (audit RECEIPT), then the kind it settles to, in this same transaction.
      await sql`UPDATE m5_activation_state SET hold=${JSON.stringify(next)}::jsonb, version=version+1
        WHERE shop_id=${row.shopId} AND config_id=${row.configId} AND operation_id=${row.operationId}`.execute(tx);
      const settled = settleAbandonmentReceipt({
        hold: next,
        receipt,
        claimUpdatedAt: row.now,
        now: row.now,
        staleMs: options.claimStaleMs,
      });
      if (settled === 'ABANDON_RESTORED') {
        await setKind(tx, row, 'ABANDON_RESTORED');
        emit(row, 'restored');
        return 'restored' as const;
      }
      if (settled === 'ABANDON_CLAIMED') {
        emit(row, 'not_dispatched');
        return 'not_dispatched' as const;
      }
      const reason = receipt.kind === 'RESTORED' ? 'restore_conflict' : abandonmentReceiptReason(receipt);
      await setKind(tx, row, 'OPERATOR_HOLD', undefined, [reason]);
      emit(row, reason === 'restore_ambiguous' ? 'ambiguous' : 'conflict', [reason]);
      return 'flagged' as const;
    });
  }

  /** T3, idempotent: phase abandoned, operation failed with its disposition, pointer cleared. */
  async function finalize(id: Identity) {
    return database.transaction().execute(async (tx) => {
      const row = await lockSix(tx, id);
      if (!row || row.kind !== 'ABANDON_RESTORED' || row.phase !== 'prepared') return false;
      const observedAt = (row.hold as AbandonedHold).restorationReceipt?.current?.observedAt;
      if (!observedAt) throw new Error('Restored abandonment receipt lacks its readback');
      await sql`UPDATE m4_publication_progress SET phase='abandoned', version=version+1
        WHERE shop_id=${row.shopId} AND config_id=${row.configId} AND operation_id=${row.operationId}`.execute(tx);
      await sql`UPDATE publication_operations SET status='failed', failed_at=clock_timestamp(),
          failure_class='publication-abandoned', availability_resolved_at=${observedAt}::timestamptz
        WHERE shop_id=${row.shopId} AND config_id=${row.configId} AND operation_id=${row.operationId}`.execute(tx);
      // Exactly as an operator resolution (availability-recovery.ts): only this request's pointer.
      await sql`DELETE FROM m5_current_publication_pointer WHERE shop_id=${row.shopId} AND config_id=${row.configId}
        AND revision_id=${row.revisionId} AND ${row.operationId}=${row.revisionId}
        AND installation_generation=${row.operationGeneration}::bigint`.execute(tx);
      emit(row, 'finalized');
      return true;
    });
  }

  /** Activated path (§4.4): a stale RESTORATION_CLAIMED goes to the operator; never restored here. */
  async function staleActivated(id: Identity) {
    return database.transaction().execute(async (tx) => {
      const row = await lockSix(tx, id);
      const hold = row?.hold;
      if (!row || row.kind !== 'RESTORATION_CLAIMED' || hold?.version !== 'm5-availability-hold-v3') return false;
      if (
        !restorationClaimStale({
          hold,
          claimUpdatedAt: row.activationUpdatedAt,
          now: row.now,
          staleMs: options.claimStaleMs,
        })
      )
        return false;
      await flag(tx, row, ['claim_unsettled']);
      return true;
    });
  }

  /** #1161 C: a hold nothing will finish goes to the operator; never read, claimed or restored here. */
  async function flagStopped(id: Identity) {
    return database.transaction().execute(async (tx) => {
      const row = await lockSix(tx, id);
      const reason = row && stoppedHoldReason(row);
      if (!reason) return false;
      await flag(tx, row, [reason]);
      return true;
    });
  }

  /**
   * #466 A, the worker's part in an operator claim: only B's stale rule, never a rearm or a
   * dispatch (those stay with the command). A claim the command left without a settled receipt
   * past the bound may have dispatched, so it goes to the operator (`claim_unsettled`); a fenced
   * claim goes there at once (`claim_fenced`). T3 of a restored operator claim runs as for B.
   */
  async function staleOperatorClaim(id: Identity) {
    return database.transaction().execute(async (tx) => {
      const row = await lockSix(tx, id);
      const hold = row?.hold as AbandonedHold | null | undefined;
      if (!row || row.kind !== 'ABANDON_CLAIMED' || hold?.abandonmentClaim?.authority !== 'SETTLED_BY_TRUSTED_OPERATOR')
        return false;
      if (claimFenced(row, hold)) {
        await flag(tx, row, ['claim_fenced']);
        return true;
      }
      if (row.now.getTime() - row.activationUpdatedAt.getTime() < options.claimStaleMs) return false;
      await flag(tx, row, ['claim_unsettled']);
      return true;
    });
  }

  type Cursor = { at: string; shopId: string; configId: string; operationId: string };
  // Rotation across passes (review M2): a row that stays unchanged (not quiet enough to flag, no
  // usable offline token, flag mode, a receipt waiting for the merchant) keeps its updated_at, so a
  // fixed "oldest first" window could starve every newer row. Each pass resumes after the last
  // row it visited and wraps around at the end, so every candidate is visited in turn.
  let cursor: Cursor | null = null;
  return {
    /**
     * #466 A: B's T2 and T3, unchanged, for one row claimed on operator authority. `claimedHere`
     * when this invocation's operator claim just committed (no receipt yet); otherwise it resumes
     * an earlier claim by B's rules (one rearm of an unconsumed NOT_DISPATCHED receipt, or the
     * stale rule). A NOT_DISPATCHED outcome gets its one rearm at once. Never claims.
     */
    async settleOperatorClaim(
      id: Identity & { operationGeneration: string },
      claimedHere: boolean,
      prebound: (OfflineToken & { kind: 'usable' }) | null,
    ) {
      let outcome = await restore(id, claimedHere, prebound);
      if (outcome === 'not_dispatched') outcome = await restore(id, false, prebound);
      const finalized = await finalize(id);
      return { outcome, finalized };
    },
    /** One bounded pass: at most 2 restores, 10 finalizes and 10 flags within 20 s. `scope`
     * limits it to given shops (the operator command and tests); the worker passes none. */
    async runPass(
      scope: { shopIds: readonly string[] } | null = null,
    ): Promise<{ restored: number; finalized: number; flagged: number; flaggedHolds: number }> {
      const result = { restored: 0, finalized: 0, flagged: 0, flaggedHolds: 0 };
      let claims = 0;
      if (options.mode === 'off') return result;
      const started = clock();
      const limits = ABANDONMENT_PASS_LIMITS;
      const replaced = sql`(s.current_generation > o.installation_generation AND i.deactivated_at IS NULL)`;
      const scan = (after: Cursor | null) =>
        sql<
          Identity & {
            kind: ActivationStateKind;
            operationGeneration: string;
            cursorAt: string;
            operator: boolean;
            replaced: boolean;
          }
        >`
        SELECT a.shop_id AS "shopId", a.config_id AS "configId", a.operation_id AS "operationId", a.kind,
          o.installation_generation::text AS "operationGeneration", a.updated_at::text AS "cursorAt",
          a.hold#>>'{abandonmentClaim,authority}' IS NOT DISTINCT FROM 'SETTLED_BY_TRUSTED_OPERATOR' AS operator,
          ${replaced} AS replaced
        FROM m5_activation_state a
        JOIN publication_operations o USING (shop_id, config_id, operation_id)
        JOIN m4_publication_progress p USING (shop_id, config_id, operation_id)
        JOIN shops s ON s.shop_id=a.shop_id
        JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
        WHERE a.hold IS NOT NULL AND a.kind NOT IN ('RESTORED','RESOLVED')
          -- #466 A: an operator claim is the command's until B's stale bound; then only the stale rule.
          AND NOT (a.kind='ABANDON_CLAIMED' AND a.hold#>>'{abandonmentClaim,authority}'='SETTLED_BY_TRUSTED_OPERATOR'
            AND a.updated_at > clock_timestamp() - ${options.claimStaleMs} * interval '1 millisecond')
          ${scope ? sql`AND a.shop_id = ANY(${[...scope.shopIds]}::text[])` : sql``}
          ${
            after
              ? sql`AND (a.updated_at, a.shop_id, a.config_id, a.operation_id)
                  > (${after.at}::timestamptz, ${after.shopId}, ${after.configId}, ${after.operationId})`
              : sql``
          } AND (
          (a.kind IN ('HELD','ACQUISITION_PENDING') AND s.current_generation=o.installation_generation
            AND greatest(o.requested_at,p.updated_at,a.updated_at) <= clock_timestamp() - ${options.abandonAfterMs} * interval '1 millisecond')
          OR (a.kind='WAITING_RELEASE' AND s.current_generation=o.installation_generation
            AND greatest(o.requested_at,p.updated_at,a.updated_at) <= clock_timestamp() - ${options.releaseWaitFlagMs} * interval '1 millisecond')
          OR (a.kind='RESTORATION_PENDING' AND s.current_generation=o.installation_generation AND i.deactivated_at IS NULL
            AND greatest(o.requested_at,p.updated_at,a.updated_at) <= clock_timestamp() - ${RESTORATION_PENDING_FLAG_MS} * interval '1 millisecond')
          OR (${replaced} AND a.kind NOT IN ('OPERATOR_HOLD','ABANDON_RESTORED'))
          OR a.kind='ABANDON_CLAIMED'
          OR (a.kind='ABANDON_RESTORED' AND p.phase='prepared')
          OR (a.kind='RESTORATION_CLAIMED'
            AND a.updated_at <= clock_timestamp() - ${options.claimStaleMs} * interval '1 millisecond'))
        ORDER BY a.updated_at, a.shop_id, a.config_id, a.operation_id LIMIT ${limits.scan}`.execute(database);
      let rows = await scan(cursor);
      if (rows.rows.length === 0 && cursor) {
        cursor = null; // wrap around
        rows = await scan(null);
      }
      let visited = 0;
      for (const row of rows.rows) {
        if (clock() - started >= limits.budgetMs) break;
        cursor = { at: row.cursorAt, shopId: row.shopId, configId: row.configId, operationId: row.operationId };
        visited++;
        try {
          if (row.kind === 'ABANDON_RESTORED') {
            if (result.finalized < limits.finalizes && (await finalize(row))) result.finalized++;
          } else if (row.kind === 'ABANDON_CLAIMED' && row.operator) {
            if (result.flagged < limits.flags && (await staleOperatorClaim(row))) result.flagged++;
          } else if (row.kind === 'ABANDON_CLAIMED') {
            if (claims >= limits.claims || result.flagged >= limits.flags) continue;
            claims++;
            const outcome = await restore(row, false, null);
            if (outcome === 'restored') {
              result.restored++;
              if (await finalize(row)) result.finalized++;
            } else if (outcome === 'flagged') result.flagged++;
          } else if (row.replaced || row.kind === 'RESTORATION_PENDING') {
            if (result.flagged < limits.flags && (await flagStopped(row))) result.flagged++;
          } else if (row.kind === 'RESTORATION_CLAIMED') {
            if (result.flagged < limits.flags && (await staleActivated(row))) result.flagged++;
          } else {
            if (result.flagged >= limits.flags) continue;
            const t1 = await claim(row, row.kind, claims < limits.claims);
            if (t1.flagged) result.flagged++;
            if (!t1.claimed) continue;
            claims++;
            const outcome = await restore(row, true, t1.token);
            if (outcome === 'restored') {
              result.restored++;
              if (await finalize(row)) result.finalized++;
            } else if (outcome === 'flagged') result.flagged++;
          }
        } catch (error) {
          // One row's database or provider failure changes nothing for the others (next pass).
          try {
            options.onRowError?.(error);
          } catch {}
        }
      }
      // A short page visited to its end is the end of the rotation: start over next pass.
      if (rows.rows.length < limits.scan && visited === rows.rows.length) cursor = null;
      const flagged = await sql<{ count: string }>`SELECT count(*)::text AS count FROM m5_activation_state
        WHERE kind='OPERATOR_HOLD' AND hold IS NOT NULL
          ${scope ? sql`AND shop_id = ANY(${[...scope.shopIds]}::text[])` : sql``}`.execute(database);
      result.flaggedHolds = Number(flagged.rows[0]?.count ?? 0);
      return result;
    },
  };
}
