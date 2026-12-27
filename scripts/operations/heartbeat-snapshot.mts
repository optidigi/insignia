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
/** Empty: no outbox dispatcher exists, and `publication.*` rows are intents nothing claims. A type added here needs
 * `event_type` granted in monitor-grants.sql. */
export const DISPATCHED_OUTBOX_EVENT_TYPES: readonly string[] = [];
const outboxStalled = (dispatched: boolean) =>
  dispatched
    ? `event_type=ANY($2::text[]) AND (state='failed' OR (state='leased' AND lease_until<at) OR (state='pending' AND available_at<at-$1*interval '1 second'))`
    : 'false';
const aggregateSql = (dispatched: boolean) => `WITH clock AS (SELECT statement_timestamp() AS at),
ended AS MATERIALIZED (SELECT shop_id,installation_generation FROM public.order_data_ended),
stalled AS (
 SELECT count(state) AS n FROM public.outbox_events,clock
 WHERE ${outboxStalled(dispatched)}
 UNION ALL SELECT count(state) FROM public.inbox_messages,clock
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

const boundedCount = (value: unknown) => {
  if (!/^\d{1,10}$/.test(String(value)) || Number(value) > 1_000_000_000) throw new Error('Invalid aggregate result');
  return Number(value);
};
export async function collectDatabaseSnapshot(
  client: AggregateDatabase,
  now = Date.now(),
  stalledAfterSeconds = 900,
  dispatchedOutboxEventTypes: readonly string[] = DISPATCHED_OUTBOX_EVENT_TYPES,
) {
  if (!Number.isSafeInteger(stalledAfterSeconds) || stalledAfterSeconds < 60 || stalledAfterSeconds > 86400)
    throw new Error('Stalled processing policy required');
  if (dispatchedOutboxEventTypes.some((type) => typeof type !== 'string' || !type))
    throw new Error('Invalid dispatched outbox event type');
  const dispatched = dispatchedOutboxEventTypes.length > 0;
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout='5s'");
    // PostgreSQL overestimates many small lookups and would compile them longer than they take.
    await client.query('SET LOCAL jit=off');
    const { rows } = await client.query(
      aggregateSql(dispatched),
      dispatched ? [stalledAfterSeconds, [...dispatchedOutboxEventTypes]] : [stalledAfterSeconds],
    );
    const row = rows[0];
    const observedAt = date(row?.observed_at);
    if (!Number.isSafeInteger(observedAt) || observedAt > now + 5000 || now - observedAt > 120_000)
      throw new Error('Database clock unqualified');
    const processing = { observedAt, stalledCount: boundedCount(row?.stalled_count) };
    const deletion = { observedAt, overdueCount: boundedCount(row?.overdue_count) };
    await client.query('COMMIT');
    return { processing, deletion };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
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
      database?.deletion ?? { observedAt: now, overdueCount: null },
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
