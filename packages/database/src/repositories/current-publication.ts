import { sql } from 'kysely';
import type { DatabaseExecutor } from '../client/database.js';
import { UNPREPARED_PUBLICATION_LAPSE } from './publication.js';

/** #1161: a publish request starts steps for at most one minute (web's PUBLICATION_REQUEST_DEADLINE_MS) and records
 * each one, so a publish without a new step for that long has almost certainly stopped. A last slow step can still be
 * running; continuing is safe then too, because activation steps take turns (createProductionActivation). */
const QUIET_PUBLICATION = '1 minute';
export type CurrentPublication = {
  operationId: string;
  revisionId: string;
  phase: string;
  sourceDraftVersion: string | null;
  requestKey: string | null;
  mode: 'required' | 'optional';
  priorMode: 'required' | 'optional' | null;
  status: string;
  activationKind: string | null;
  reconciliationKind?: string | null;
  /** The activation row still carries an availability hold (#466: support copy only then). */
  holdPresent?: boolean;
  /** The pointer's request never prepared an operation and is older than
   * UNPREPARED_PUBLICATION_LAPSE, by the database clock (never for a historical operation). */
  unpreparedLapsed?: boolean;
  /** The pointer's request recorded no step for QUIET_PUBLICATION, by the database clock. */
  quiet?: boolean;
};

/** The product's hold that still waits, of any installation. */
export async function availabilityRecovery(executor: DatabaseExecutor, shopId: string, configId: string) {
  // An owned hold survives reinstall/supersession; never hide it behind the new generation's pointer.
  const rows = await sql<{ operation_id: string; kind: string; installation_generation: string }>`
        SELECT state.operation_id, state.kind, operation.installation_generation::text
        FROM m5_activation_state state JOIN publication_operations operation USING (shop_id, config_id, operation_id)
        WHERE state.shop_id=${shopId} AND state.config_id=${configId}
          AND state.hold IS NOT NULL AND state.kind NOT IN ('RESTORED','RESOLVED','ABANDON_RESTORED') LIMIT 1`.execute(
    executor,
  );
  const row = rows.rows[0];
  return row
    ? { operationId: row.operation_id, kind: row.kind, installationGeneration: row.installation_generation }
    : null;
}
/** The product's newest publish or take-off of the current installation. */
export async function currentPublication(
  executor: DatabaseExecutor,
  shopId: string,
  configId: string,
): Promise<CurrentPublication | null> {
  const pointer = await sql<{
    revision_id: string;
    source_draft_version: string;
    idempotency_key: string;
    mode: 'required' | 'optional';
    operation_id: string | null;
    phase: string | null;
    prior_mode: 'required' | 'optional' | null;
    status: string | null;
    activation_kind: string | null;
    reconciliation_kind: string | null;
    hold_present: boolean | null;
    unprepared_lapsed: boolean;
    quiet: boolean;
  }>`SELECT pointer.revision_id, pointer.source_draft_version::text,
      operation.operation_id IS NULL
        AND clock_timestamp() - pointer.updated_at >= ${UNPREPARED_PUBLICATION_LAPSE}::interval AS unprepared_lapsed,
      clock_timestamp() - greatest(pointer.updated_at, progress.updated_at, activation.updated_at)
        >= ${QUIET_PUBLICATION}::interval AS quiet,
      pointer.idempotency_key, geometry.mode, operation.operation_id,
      progress.phase, progress.prior_mode, operation.status, activation.kind AS activation_kind,
      activation.hold IS NOT NULL AS hold_present,
      CASE WHEN progress.last_observed->'adminReconciliation'->>'version'='m5-admin-reconciliation-v1'
        THEN progress.last_observed->'adminReconciliation'->>'kind' END AS reconciliation_kind
    FROM m5_current_publication_pointer pointer
    JOIN shops shop ON shop.shop_id=pointer.shop_id
      AND shop.current_generation=pointer.installation_generation
    JOIN config_revision_geometry geometry
      ON geometry.shop_id=pointer.shop_id AND geometry.config_id=pointer.config_id
      AND geometry.revision_id=pointer.revision_id
    LEFT JOIN publication_operations operation
      ON operation.shop_id=pointer.shop_id AND operation.config_id=pointer.config_id
      AND operation.operation_id=pointer.revision_id AND operation.revision_id=pointer.revision_id
    LEFT JOIN m4_publication_progress progress
      ON progress.shop_id=operation.shop_id AND progress.config_id=operation.config_id
      AND progress.operation_id=operation.operation_id
    LEFT JOIN m5_activation_state activation
      ON activation.shop_id=operation.shop_id AND activation.config_id=operation.config_id
      AND activation.operation_id=operation.operation_id
    WHERE pointer.shop_id=${shopId} AND pointer.config_id=${configId}`.execute(executor);
  const selected = pointer.rows[0];
  if (selected) {
    if (selected.operation_id && !selected.phase) throw new Error('Publication progress missing');
    return {
      operationId: selected.revision_id,
      revisionId: selected.revision_id,
      phase: selected.phase ?? 'intent',
      sourceDraftVersion: selected.source_draft_version,
      requestKey: selected.idempotency_key,
      mode: selected.mode,
      priorMode: selected.prior_mode,
      status: selected.status ?? 'intent',
      activationKind: selected.activation_kind,
      reconciliationKind: selected.reconciliation_kind,
      holdPresent: selected.hold_present === true,
      unpreparedLapsed: selected.unprepared_lapsed === true,
      quiet: selected.quiet,
    };
  }
  const historical = await sql<{
    operation_id: string;
    revision_id: string;
    phase: string;
    mode: 'required' | 'optional';
    prior_mode: 'required' | 'optional' | null;
    status: string;
    activation_kind: string | null;
    reconciliation_kind: string | null;
    source_draft_version: string | null;
    hold_present: boolean | null;
  }>`SELECT operation.operation_id, operation.revision_id,
      progress.phase, progress.mode, progress.prior_mode, operation.status, activation.kind AS activation_kind,
      activation.hold IS NOT NULL AS hold_present,
      CASE WHEN progress.last_observed->'adminReconciliation'->>'version'='m5-admin-reconciliation-v1'
        THEN progress.last_observed->'adminReconciliation'->>'kind' END AS reconciliation_kind,
      presentation.source_draft_version::text
    FROM publication_operations operation
    JOIN m4_publication_progress progress
      ON progress.shop_id=operation.shop_id AND progress.config_id=operation.config_id
      AND progress.operation_id=operation.operation_id
    LEFT JOIN config_revision_presentation presentation
      ON presentation.shop_id=operation.shop_id AND presentation.config_id=operation.config_id
      AND presentation.revision_id=operation.revision_id
    LEFT JOIN m5_activation_state activation
      ON activation.shop_id=operation.shop_id AND activation.config_id=operation.config_id
      AND activation.operation_id=operation.operation_id
    WHERE operation.shop_id=${shopId} AND operation.config_id=${configId}
      AND operation.installation_generation=(
        SELECT current_generation FROM shops WHERE shop_id=${shopId})
    AND (operation.availability_resolved_at IS NULL OR operation.status='activated')
    ORDER BY operation.operation_sequence DESC LIMIT 1`.execute(executor);
  const row = historical.rows[0];
  return row
    ? {
        operationId: row.operation_id,
        revisionId: row.revision_id,
        phase: row.phase,
        sourceDraftVersion: row.source_draft_version,
        requestKey: null,
        mode: row.mode,
        priorMode: row.prior_mode,
        status: row.status,
        activationKind: row.activation_kind,
        reconciliationKind: row.reconciliation_kind,
        holdPresent: row.hold_present === true,
      }
    : null;
}

/** Nothing of this publish or take-off is running or on hold anymore. */
export function publicationSettled(progress: CurrentPublication | null): boolean {
  return (
    !progress ||
    progress.unpreparedLapsed === true ||
    (progress.phase === 'active' &&
      progress.reconciliationKind !== 'OPERATOR_HOLD' &&
      (progress.activationKind === null || progress.activationKind === 'RESTORED'))
  );
}

/** Whether an earlier publish or take-off of this product still has work or a hold. */
export async function publicationOpen(executor: DatabaseExecutor, shopId: string, configId: string): Promise<boolean> {
  return (
    !publicationSettled(await currentPublication(executor, shopId, configId)) ||
    (await availabilityRecovery(executor, shopId, configId)) !== null
  );
}
