import { sql } from 'kysely';
import type { DatabaseExecutor } from '../client/database.js';
import { UNPREPARED_PUBLICATION_LAPSE } from './publication.js';

/** #1161: a publish records a step every second or two, so one without a new step for this long has very likely stopped.
 * Continuing one that still runs is safe too: every step takes the shop's lock and reads before it writes. */
const QUIET_PUBLICATION = '20 seconds';
export type CurrentPublication = {
  operationId: string;
  revisionId: string;
  phase: string;
  sourceDraftVersion: string | null;
  requestKey: string | null;
  mode: 'required' | 'optional';
  status: string;
  /** The pointer's request never prepared an operation and is older than
   * UNPREPARED_PUBLICATION_LAPSE, by the database clock (never for a historical operation). */
  unpreparedLapsed?: boolean;
  /** The pointer's request recorded no step for QUIET_PUBLICATION, by the database clock. */
  quiet?: boolean;
};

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
    status: string | null;
    unprepared_lapsed: boolean;
    quiet: boolean;
  }>`SELECT pointer.revision_id, pointer.source_draft_version::text,
      operation.operation_id IS NULL
        AND clock_timestamp() - pointer.updated_at >= ${UNPREPARED_PUBLICATION_LAPSE}::interval AS unprepared_lapsed,
      clock_timestamp() - greatest(pointer.updated_at, progress.updated_at)
        >= ${QUIET_PUBLICATION}::interval AS quiet,
      pointer.idempotency_key, geometry.mode, operation.operation_id,
      progress.phase, operation.status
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
      status: selected.status ?? 'intent',
      unpreparedLapsed: selected.unprepared_lapsed === true,
      quiet: selected.quiet,
    };
  }
  const historical = await sql<{
    operation_id: string;
    revision_id: string;
    phase: string;
    mode: 'required' | 'optional';
    status: string;
    source_draft_version: string | null;
  }>`SELECT operation.operation_id, operation.revision_id,
      progress.phase, progress.mode, operation.status,
      presentation.source_draft_version::text
    FROM publication_operations operation
    JOIN m4_publication_progress progress
      ON progress.shop_id=operation.shop_id AND progress.config_id=operation.config_id
      AND progress.operation_id=operation.operation_id
    LEFT JOIN config_revision_presentation presentation
      ON presentation.shop_id=operation.shop_id AND presentation.config_id=operation.config_id
      AND presentation.revision_id=operation.revision_id
    WHERE operation.shop_id=${shopId} AND operation.config_id=${configId}
      AND operation.installation_generation=(
        SELECT current_generation FROM shops WHERE shop_id=${shopId})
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
        status: row.status,
      }
    : null;
}

type Progress = Pick<CurrentPublication, 'unpreparedLapsed' | 'status' | 'phase'>;
/** Ended without going live, so the merchant can publish again. */
export const publicationEnded = (progress: Progress | null): boolean =>
  !!progress && (progress.unpreparedLapsed === true || ['failed', 'superseded'].includes(progress.status));
/** Not live and not lapsed before it began: the product's fields may be half-written, also after it ended. */
export const publicationOpen = (progress: Progress | null): boolean =>
  !!progress && progress.phase !== 'active' && progress.unpreparedLapsed !== true;
/** Can still go live, so no other publish or take-off starts. */
export const publicationRunning = (progress: Progress | null): boolean =>
  publicationOpen(progress) && !publicationEnded(progress);
