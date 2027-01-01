import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface AggregateDatabase {
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid private record');
  return Object.fromEntries(Object.entries(value));
}
function string(value: unknown): string {
  if (typeof value !== 'string') throw Error('Invalid private field');
  return value;
}
function date(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  return Date.parse(string(value));
}
const aggregateSql = `WITH clock AS (SELECT statement_timestamp() AS at),
ended AS MATERIALIZED (SELECT shop_id,installation_generation FROM public.order_data_ended),
stalled AS (
 SELECT count(state) AS n FROM public.inbox_messages,clock
 WHERE state='failed' OR (state='leased' AND lease_until<at) OR (state='pending' AND received_at<at-$1*interval '1 second')
 UNION ALL SELECT count(state) FROM public.artwork_assets,clock
 WHERE state IN ('QUEUED','INSPECTING','PROMOTING') AND expires_at>at
 AND coalesce(retry_at,collected_at)<at-$1*interval '1 second' AND (claim_until IS NULL OR claim_until<at)
 UNION ALL SELECT count(state) FROM public.merchant_preview_assets,clock
 WHERE state='WRITING' AND updated_at<at-$1*interval '1 second'
 UNION ALL SELECT count(state) FROM public.customer_artwork_notifications,clock
 WHERE state='UNCERTAIN' OR (state='DISPATCHING' AND claimed_at<at-$1*interval '1 second')
 OR (state IN ('PENDING','NO_EFFECT') AND created_at<at-$1*interval '1 second')
 UNION ALL SELECT (public.uninstall_privacy_status()->>'unrecoveredBlockedReceiptCount')::bigint
 UNION ALL SELECT count(updated_at) FROM public.unfinished_publications,clock WHERE updated_at<at-interval '10 minutes'
), overdue AS (
 SELECT count(state) AS n FROM public.inbox_messages,clock WHERE erasure_state<>'erased' AND purge_after<=at
 UNION ALL SELECT count(state) FROM public.outbox_events,clock WHERE erasure_state<>'erased' AND purge_after<=at
 UNION ALL SELECT count(state) FROM public.artwork_assets a,clock
 WHERE state<>'DELETED' AND (expires_at<=at OR (state='UPLOADING' AND collected_at<=at-interval '24 hours') OR state IN ('REJECTED','DELETING') OR (state='USABLE' AND quarantine_cleaned_at IS NULL AND upload_until<=at) OR (a.shop_id,a.installation_generation) IN (SELECT shop_id,installation_generation FROM ended))
 UNION ALL SELECT count(state) FROM public.merchant_preview_assets a,clock
 WHERE state NOT IN ('WRITING','DELETED') AND (state IN ('RETIRED','DELETING') OR (NOT EXISTS(SELECT 1 FROM public.merchant_preview_draft_references d WHERE d.asset_id=a.asset_id)
 AND ((a.shop_id,a.installation_generation) IN (SELECT shop_id,installation_generation FROM ended) OR (abandon_at<=at AND NOT EXISTS(SELECT 1 FROM public.config_revision_preview_assets r WHERE r.asset_id=a.asset_id)))))
 UNION ALL SELECT count(expires_at) FROM public.purchase_offer_payloads a,clock WHERE erased_at IS NULL AND (expires_at<=at OR (a.shop_id,a.installation_generation) IN (SELECT shop_id,installation_generation FROM ended))
 UNION ALL SELECT count(expires_at) FROM public.purchase_design_payloads a,clock WHERE erased_at IS NULL AND (expires_at<=at OR (a.shop_id,a.installation_generation) IN (SELECT shop_id,installation_generation FROM ended))
 UNION ALL SELECT count(kind) FROM public.purchase_artwork_events a,clock WHERE kind='ATTACH' AND erased_at IS NULL AND (expires_at<=at OR (a.shop_id,a.installation_generation) IN (SELECT shop_id,installation_generation FROM ended))
 UNION ALL SELECT count(expires_at) FROM public.buyer_sessions b,clock WHERE expires_at<=at OR NOT EXISTS(
 SELECT 1 FROM public.shops s JOIN public.installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
 WHERE s.shop_id=b.shop_id AND s.current_generation=b.installation_generation AND i.deactivated_at IS NULL)
 UNION ALL SELECT count(forget_after) FROM public.webhook_obligation_facts,clock WHERE facts_erased_at IS NULL AND forget_after<=at
 UNION ALL SELECT count(expires_at) FROM public.customer_artwork_grants g,clock WHERE expires_at<=at OR NOT EXISTS(
 SELECT 1 FROM public.shops s JOIN public.installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
 WHERE s.shop_id=g.shop_id AND s.current_generation=g.installation_generation AND i.deactivated_at IS NULL)
 UNION ALL SELECT count(expires_at) FROM public.design_drafts,clock WHERE expires_at<=at
 UNION ALL SELECT count(retain_private_until) FROM public.quote_proposals,clock WHERE retain_private_until<=at
)
SELECT (SELECT sum(n)::text FROM stalled) AS stalled_count,
       (SELECT sum(n)::text FROM overdue) AS overdue_count, at AS observed_at FROM clock`;

// Early enough to help before the 30 days that Shopify gives for an erasure are over.
const usageDeletionSql =
  "SELECT count(requested_at)::text AS late FROM public.analytics_deletions WHERE requested_at<statement_timestamp()-interval '14 days'";
// The deadlines by which the worker deletes them. Not `delete_at`: each attempt moves it.
const visitorDeletionSql = `SELECT count(*)::text AS late FROM public.site_visitors WHERE deleted_at IS NULL
 AND (withdrawn_at<statement_timestamp()-interval '14 days' OR agreed_at<statement_timestamp()-interval '12 months 14 days')`;

// The worker reads each store's changed orders every 5 minutes. `window_until` stays at the first failed reading until one
// succeeds. A store that is no longer read, such as one without a valid login, counts on neither side. One that is frozen or
// locked doesn't fail: Shopify answered. A blocked or closed one does: when many are, the fault can be Insignia's.
const UNREACHABLE_STORES = 3;
const unreachableSql = `SELECT count(*)::text AS stores,
 (count(*) FILTER (WHERE last_error_class IS NOT NULL
  AND last_error_class NOT IN ('STORE_FROZEN','STORE_LOCKED') AND window_until<statement_timestamp()-interval '10 minutes'))::text AS failing
 FROM public.purchase_reconciliation_cursors p
 JOIN public.shops s ON s.shop_id=p.shop_id AND s.current_generation=p.installation_generation
 JOIN public.installation_generations i ON i.shop_id=p.shop_id AND i.generation=p.installation_generation
 WHERE i.deactivated_at IS NULL AND next_attempt_at>statement_timestamp()-interval '30 minutes'`;

const boundedCount = (value: unknown) => {
  if (!/^\d{1,10}$/.test(String(value)) || Number(value) > 1_000_000_000) throw new Error('Invalid aggregate result');
  return Number(value);
};
export async function collectDatabaseSnapshot(client: AggregateDatabase, now = Date.now(), stalledAfterSeconds = 900) {
  if (!Number.isSafeInteger(stalledAfterSeconds) || stalledAfterSeconds < 60 || stalledAfterSeconds > 86400)
    throw new Error('Stalled processing policy required');
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout='5s'");
    // PostgreSQL overestimates many small lookups and would compile them longer than they take.
    await client.query('SET LOCAL jit=off');
    const { rows } = await client.query(aggregateSql, [stalledAfterSeconds]);
    const row = rows[0];
    const observedAt = date(row?.observed_at);
    if (!Number.isSafeInteger(observedAt) || observedAt > now + 5000 || now - observedAt > 120_000)
      throw new Error('Database clock unqualified');
    // Absent before migration 109.
    const found = await client.query("SELECT to_regclass('public.analytics_deletions') IS NOT NULL AS exists");
    const late = found.rows[0]?.exists ? boundedCount((await client.query(usageDeletionSql)).rows[0]?.late) : 0;
    // Not granted before migration 20270101000300.
    const visitors = await client.query(
      "SELECT has_column_privilege(to_regclass('public.site_visitors'),'deleted_at','SELECT') AS granted",
    );
    const lateVisitors = visitors.rows[0]?.granted
      ? boundedCount((await client.query(visitorDeletionSql)).rows[0]?.late)
      : 0;
    // Not granted before migration 20261231000100.
    const readable = await client.query(
      "SELECT has_column_privilege('public.purchase_reconciliation_cursors','last_error_class','SELECT') AS granted",
    );
    let unreachableCount: number | null = null;
    if (readable.rows[0]?.granted) {
      const row = (await client.query(unreachableSql)).rows[0];
      const failing = boundedCount(row?.failing);
      // Many stores at once: a few can fail for a reason of their own.
      unreachableCount = failing >= UNREACHABLE_STORES && failing * 4 >= boundedCount(row?.stores) ? failing : 0;
    }
    const processing = { observedAt, stalledCount: boundedCount(row?.stalled_count) };
    const deletion = { observedAt, overdueCount: boundedCount(row?.overdue_count) + late + lateVisitors };
    await client.query('COMMIT');
    return { processing, deletion, shopify: { observedAt, unreachableCount } };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

/** Reports overdue records only once their count has been above 0 for `graceMs` without a 0 in between. */
export function createOverdueGrace(graceMs: number) {
  let since: number | undefined;
  return ({ observedAt, overdueCount }: { observedAt: number; overdueCount: number }) => {
    since = overdueCount ? (since ?? observedAt) : undefined;
    return { observedAt, overdueCount: since !== undefined && observedAt - since >= graceMs ? overdueCount : 0 };
  };
}

async function privateFile(path: string, maxBytes = 4096) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > maxBytes)
      throw new Error('Private bounded file required');
    const bytes = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead > maxBytes) throw new Error('Oversized private file');
    return record(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')));
  } finally {
    await file.close();
  }
}
async function privateDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw new Error('Private owned directory required');
}
/** The owner's backup job atomically writes {version:1, completedAt:<Unix ms>, target}. Missing, malformed or future
 * markers throw: freshness is never fabricated. */
export async function readBackupMarker(path: string, now = Date.now()) {
  const marker = await privateFile(path, 512);
  if (
    Object.keys(marker).sort().join(',') !== 'completedAt,target,version' ||
    marker.version !== 1 ||
    typeof marker.completedAt !== 'number' ||
    !Number.isSafeInteger(marker.completedAt) ||
    marker.completedAt <= 0 ||
    marker.completedAt > now ||
    typeof marker.target !== 'string' ||
    !/^[A-Za-z0-9._-]{1,64}$/.test(marker.target)
  )
    throw new Error('Invalid backup marker');
  return marker.completedAt;
}

async function writeSnapshot(directory: string, kind: string, snapshot: unknown) {
  const temporary = join(directory, `.heartbeat-${randomUUID()}.tmp`);
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(JSON.stringify(snapshot));
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, join(directory, `${kind}.json`));
}
async function run() {
  const rawConfig = await privateFile(
    process.env.INSIGNIA_HEARTBEAT_SNAPSHOT_CONFIG ?? '/run/insignia/heartbeat-snapshot.json',
  );
  if (rawConfig.stalledAfterSeconds !== undefined && typeof rawConfig.stalledAfterSeconds !== 'number')
    throw Error('Stalled processing policy required');
  const backupSource = record(rawConfig.backupSource);
  if (Object.keys(backupSource).sort().join(',') !== 'kind,markerFile' || backupSource.kind !== 'external-marker')
    throw Error('Backup source required');
  const config = {
    outputDirectory: string(rawConfig.outputDirectory),
    databaseStartupFile: string(rawConfig.databaseStartupFile),
    markerFile: string(backupSource.markerFile),
    stalledAfterSeconds: rawConfig.stalledAfterSeconds ?? 900,
  };
  await privateDirectory(config.outputDirectory);
  const credentials = await privateFile(config.databaseStartupFile);
  const { Pool }: typeof import('pg') = createRequire(new URL('../../apps/worker/package.json', import.meta.url))('pg');
  // A dedicated SELECT-only database role; no app credential inheritance.
  const pool = new Pool({
    connectionString: string(credentials.databaseUrl),
    max: 1,
    connectionTimeoutMillis: 5000,
    query_timeout: 6000,
  });
  // The worker deletes a record shortly after its deadline, so a brief count is normal.
  const lasting = createOverdueGrace(process.argv.includes('--loop') ? 900_000 : 0);
  const once = async () => {
    const now = Date.now();
    const backupCompletedAt = await readBackupMarker(config.markerFile, now).catch(() => null);
    let database: Awaited<ReturnType<typeof collectDatabaseSnapshot>> | null;
    try {
      const client = await pool.connect();
      try {
        database = await collectDatabaseSnapshot(client, now, config.stalledAfterSeconds);
      } finally {
        client.release();
      }
    } catch {
      database = null;
    }
    // A failed collection replaces old healthy observations with unknown.
    await writeSnapshot(config.outputDirectory, 'backup', { completedAt: backupCompletedAt });
    await writeSnapshot(
      config.outputDirectory,
      'processing',
      database?.processing ?? { observedAt: now, stalledCount: null },
    );
    await writeSnapshot(
      config.outputDirectory,
      'deletion',
      database ? lasting(database.deletion) : { observedAt: now, overdueCount: null },
    );
    await writeSnapshot(
      config.outputDirectory,
      'shopify',
      database?.shopify ?? { observedAt: now, unreachableCount: null },
    );
    process.stdout.write(
      database && backupCompletedAt !== null ? 'heartbeat_snapshot_collected\n' : 'heartbeat_snapshot_incomplete\n',
    );
  };
  try {
    do {
      await once();
      if (!process.argv.includes('--loop')) break;
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    } while (process.argv.includes('--loop'));
  } finally {
    await pool.end();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  run().catch(() => {
    process.stderr.write('heartbeat_snapshot_failed\n');
    process.exitCode = 1;
  });
