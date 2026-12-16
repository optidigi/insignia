/** One detached synthetic erasure case. This entry point stays outside the operations package. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import { WEBHOOK_QUEUE } from '../../apps/worker/dist/queue-contract.js';
import { clearRestoredWebhookJobs } from '../../scripts/privacy/restore-webhook-queue.mts';
import {
  bundleProof,
  checkOperatorEvidence,
  checkOperatorFanOut,
  checkOperatorObligations,
  checkOperatorTransport,
  checkOperatorWindow,
  hold,
  OPERATOR_FORMAT,
  operatorSchema,
  requireOperatorFixture,
} from './restore-evidence.mts';

type Decision = {
  approval_id: string;
  shop_id: string;
  installation_generation: string;
  privacy_inbox_id: string;
  uninstall_inbox_id: string;
  destination_proof: string;
  review_digest: string;
};
type Fence = { shop_id: string; installation_generation: string; source_inbox_id: string; created_at: string };
type Callback = {
  id: string;
  destination_proof: string;
  payload_sha256: string;
  collected_at: string;
  purge_after: string;
};
type Identity = { shop_id: string; domain_digest: string; provider_digest: string };
type Data = {
  exportedAt: string;
  schemaIdentity: string;
  proofKeyId: string;
  operatorDecisions: Decision[];
  operatorCallbacks: Callback[];
  shopFences: Fence[];
  shopIdentities: Identity[];
  installations: unknown;
  receipt: unknown;
  scope: unknown;
};
export type FixtureEnvelope = { format: typeof OPERATOR_FORMAT; data: Data; sha256: string; sourceProof: string };
const limit = 1024 * 1024;
const digest = /^[a-f0-9]{64}$/;
function hash(data: unknown) {
  return createHash('sha256')
    .update(
      JSON.stringify(data, (_key, value: unknown) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
          : value,
      ),
    )
    .digest('hex');
}
async function value<T>(client: PoolClient, expression: string, values: unknown[] = []) {
  return (await client.query<{ value: T }>(expression, values)).rows[0]?.value;
}
const installations = `SELECT coalesce(jsonb_agg(jsonb_build_array(generation::text,authorization_generation::text,
    CASE WHEN external_installation_id LIKE 'erased:%' THEN external_installation_id
      ELSE public.shop_privacy_installation_token(shop_id,external_installation_id) END,
    activated_at,deactivated_at) ORDER BY generation),'[]') AS value
  FROM public.installation_generations WHERE shop_id=$1`;
const fences = `SELECT coalesce(jsonb_agg(to_jsonb(f)||jsonb_build_object('installation_generation',f.installation_generation::text)
  ORDER BY f.installation_generation),'[]') AS value FROM public.shop_privacy_fences f WHERE f.shop_id=$1`;

async function withFixture<T>(
  pool: Pick<Pool, 'connect'>,
  direction: 'export' | 'import',
  operation: (client: PoolClient) => Promise<T>,
) {
  const client = await pool.connect();
  try {
    await client.query(direction === 'export' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    await client.query("SET LOCAL search_path=pg_catalog,public,pg_temp; SET LOCAL TIME ZONE 'UTC'");
    await requireOperatorFixture(client, direction);
    if (
      direction === 'import' &&
      (
        await client.query(
          'SELECT 1 FROM pg_catalog.pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() LIMIT 1',
        )
      ).rowCount
    )
      hold('target is not offline');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function caseFrom(data: Data) {
  const decision = data.operatorDecisions?.[0];
  const callback = data.operatorCallbacks?.[0];
  const identity = data.shopIdentities?.[0];
  const fence = data.shopFences?.find((row) => row.installation_generation === decision?.installation_generation);
  if (
    !decision ||
    data.operatorDecisions.length !== 1 ||
    !callback ||
    data.operatorCallbacks.length !== 1 ||
    !identity ||
    data.shopIdentities.length !== 1 ||
    !fence ||
    identity.shop_id !== decision.shop_id ||
    !digest.test(identity.domain_digest) ||
    !digest.test(identity.provider_digest) ||
    !digest.test(decision.destination_proof) ||
    callback.destination_proof !== decision.destination_proof ||
    callback.id !== decision.uninstall_inbox_id ||
    fence.shop_id !== decision.shop_id ||
    fence.source_inbox_id !== decision.privacy_inbox_id
  )
    hold('unbound committed operator evidence');
  return { decision, callback, identity, fence };
}

export async function exportFixtureExclusions(pool: Pick<Pool, 'connect'>): Promise<FixtureEnvelope> {
  return withFixture(pool, 'export', async (client) => {
    const operatorDecisions = (
      await client.query<{ value: Decision }>(`SELECT
       to_jsonb(d)||jsonb_build_object('installation_generation',d.installation_generation::text) AS value
       FROM shop_erasure_operator.decisions d LIMIT 2`)
    ).rows.map((row) => row.value);
    const decision = operatorDecisions[0];
    if (!decision || operatorDecisions.length !== 1) hold('one committed synthetic operator decision required');
    const callback = await value<Callback>(
      client,
      `SELECT jsonb_build_object('id',e.id,'payload_sha256',e.payload_sha256,'collected_at',e.collected_at,
        'purge_after',e.purge_after,'destination_proof',$2::text) AS value FROM public.inbox_messages e WHERE id=$1`,
      [decision.uninstall_inbox_id, decision.destination_proof],
    );
    const identity = await value<Identity>(
      client,
      `SELECT jsonb_build_object('shop_id',s.shop_id,
        'domain_digest',CASE WHEN s.shop_domain=s.shop_id||'.erased.invalid' THEN i.domain_digest
          ELSE public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain)) END,
        'provider_digest',CASE WHEN s.shopify_shop_id IS NULL THEN i.provider_digest
          ELSE public.shop_privacy_digest(jsonb_build_array('shop-provider',s.shopify_shop_id)) END) AS value
       FROM public.shops s LEFT JOIN public.shop_privacy_identity i USING(shop_id) WHERE s.shop_id=$1`,
      [decision.shop_id],
    );
    const exportedAt = await value<string>(client, 'SELECT transaction_timestamp()::text AS value');
    if (!exportedAt || !callback || !identity) hold('missing source identity or callback');
    const data: Data = {
      exportedAt,
      schemaIdentity: hash(await operatorSchema(client)),
      proofKeyId: await bundleProof(client, 'proof-key'),
      operatorDecisions,
      operatorCallbacks: [callback],
      shopIdentities: [identity],
      shopFences: (await value<Fence[]>(client, fences, [decision.shop_id])) ?? [],
      installations: await value(client, installations, [decision.shop_id]),
      receipt: await value(
        client,
        'SELECT to_jsonb(r) AS value FROM public.customer_privacy_receipts r WHERE inbox_id=$1',
        [decision.privacy_inbox_id],
      ),
      scope: await value(
        client,
        'SELECT to_jsonb(s) AS value FROM public.uninstall_privacy_scopes s WHERE privacy_inbox_id=$1',
        [decision.privacy_inbox_id],
      ),
    };
    const { fence } = caseFrom(data);
    await checkOperatorEvidence(client, decision, callback, fence, exportedAt);
    const sha256 = hash(data);
    return { format: OPERATOR_FORMAT, data, sha256, sourceProof: await bundleProof(client, sha256) };
  });
}

export async function importFixtureExclusions(
  pool: Pick<Pool, 'connect'>,
  input: unknown,
  { backupCompletedAt }: { backupCompletedAt: string },
) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) hold('fixture exclusion format or checksum');
  const envelope = input as Partial<FixtureEnvelope>;
  if (
    envelope.format !== OPERATOR_FORMAT ||
    typeof envelope.sourceProof !== 'string' ||
    !digest.test(envelope.sourceProof) ||
    !envelope.data ||
    envelope.sha256 !== hash(envelope.data)
  )
    hold('fixture exclusion format or checksum');
  const { data, sha256, sourceProof } = envelope;
  return withFixture(pool, 'import', async (client) => {
    await checkOperatorWindow(client, data.exportedAt, backupCompletedAt);
    if (hash(await operatorSchema(client)) !== data.schemaIdentity) hold('schema mismatch');
    if ((await bundleProof(client, 'proof-key')) !== data.proofKeyId) hold('proof key drift');
    if ((await bundleProof(client, sha256)) !== sourceProof) hold('operator exclusions source proof mismatch');
    const { decision, callback, identity, fence } = caseFrom(data);
    const shop = decision.shop_id;
    await client.query('SELECT 1 FROM public.shops WHERE shop_id=$1 FOR UPDATE', [shop]);
    if (hash(await value(client, installations, [shop])) !== hash(data.installations))
      hold('installation identity drift');
    const matchesTenant = await value<boolean>(
      client,
      `SELECT current_generation=$4 AND (
        (s.shop_domain=s.shop_id||'.erased.invalid' AND s.shopify_shop_id IS NULL
          AND i.domain_digest=$2 AND i.provider_digest=$3)
        OR (s.shopify_shop_id IS NOT NULL AND public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain))=$2
          AND public.shop_privacy_digest(jsonb_build_array('shop-provider',s.shopify_shop_id))=$3)) AS value
        FROM public.shops s LEFT JOIN public.shop_privacy_identity i USING(shop_id) WHERE s.shop_id=$1`,
      [shop, identity.domain_digest, identity.provider_digest, decision.installation_generation],
    );
    if (!matchesTenant) hold('compact tenant identity drift');
    if (
      (
        await client.query('SELECT 1 FROM shop_erasure_operator.decisions WHERE approval_id<>$1 LIMIT 1', [
          decision.approval_id,
        ])
      ).rowCount
    )
      hold('target has an additional operator decision');
    await checkOperatorEvidence(client, decision, callback, fence, data.exportedAt, backupCompletedAt);
    const matchesReceipt = await value<boolean>(
      client,
      `SELECT to_jsonb(r)=$2::jsonb AND to_jsonb(s)=$3::jsonb AS value
        FROM public.customer_privacy_receipts r JOIN public.uninstall_privacy_scopes s ON s.privacy_inbox_id=r.inbox_id
        WHERE r.inbox_id=$1`,
      [decision.privacy_inbox_id, JSON.stringify(data.receipt), JSON.stringify(data.scope)],
    );
    if (!matchesReceipt) hold('original receipt or scope drift');
    const restoredFences = (await value<Fence[]>(client, fences, [shop])) ?? [];
    const predecessors = (items: Fence[]) =>
      items.filter((row) => row.installation_generation !== fence.installation_generation);
    if (hash(predecessors(restoredFences)) !== hash(predecessors(data.shopFences)))
      hold('restored operator predecessor authority required');
    const uncovered = await client.query(
      `SELECT 1 FROM public.installation_generations i WHERE i.shop_id=$1 AND i.generation<$2
        AND (i.deactivated_at IS NULL OR NOT EXISTS(
          SELECT 1 FROM public.shop_privacy_finalization_targets t
          WHERE t.shop_id=i.shop_id AND t.installation_generation=i.generation)) LIMIT 1`,
      [shop, fence.installation_generation],
    );
    if (uncovered.rowCount) hold('restored operator predecessor authority required');
    await checkOperatorObligations(client, shop);
    if (
      await value<boolean>(
        client,
        `SELECT public.shop_privacy_has_open_data_request($1)
      OR EXISTS(SELECT 1 FROM public.customer_order_erasure_fences WHERE shop_id=$1)
      OR EXISTS(SELECT 1 FROM public.customer_privacy_receipts WHERE shop_id=$1 AND request_id IS NOT NULL) AS value`,
        [shop],
      )
    )
      hold('restored operator shop has overlapping customer obligations');
    for (const scoped of data.shopFences) await checkOperatorFanOut(client, shop, scoped.installation_generation);
    await client.query(
      `INSERT INTO shop_erasure_operator.decisions
       SELECT * FROM jsonb_populate_record(NULL::shop_erasure_operator.decisions,$1::jsonb) ON CONFLICT(approval_id) DO NOTHING`,
      [JSON.stringify(decision)],
    );
    await client.query(
      `INSERT INTO public.shop_privacy_fences
       SELECT * FROM jsonb_populate_record(NULL::public.shop_privacy_fences,$1::jsonb) ON CONFLICT(shop_id,installation_generation) DO NOTHING`,
      [JSON.stringify(fence)],
    );

    await stageGeneration(client, fence);
    const finalization: Record<string, number> = {};
    for (const scoped of data.shopFences) {
      await checkOperatorTransport(client, shop, scoped.installation_generation, scoped.source_inbox_id);
      const outcome = await drainGeneration(client, scoped);
      finalization[outcome] = (finalization[outcome] ?? 0) + 1;
    }
    return { readiness: 'HOLD_STORAGE_AND_AUTHORITY_REQUALIFICATION', finalization };
  });
}

async function stageGeneration(client: PoolClient, fence: Fence) {
  const ids = [fence.shop_id, fence.installation_generation];
  for (const [table, column, routine] of [
    ['accepted_quotes', 'quote_id', 'customer_privacy_fence_quote'],
    ['artwork_assets', 'asset_id', 'customer_privacy_fence_asset'],
  ]) {
    const rows = await client.query<{ id: string }>(
      `SELECT ${column} AS id FROM public.${table} WHERE shop_id=$1 AND installation_generation=$2 ORDER BY ${column}`,
      ids,
    );
    for (const row of rows.rows)
      await client.query(`SELECT public.${routine}($1,$2,$3)`, [fence.shop_id, row.id, fence.source_inbox_id]);
  }
  for (const table of ['purchase_design_payloads', 'purchase_offer_payloads'])
    await client.query(
      `UPDATE public.${table} SET payload=NULL,erased_at=clock_timestamp()
      WHERE shop_id=$1 AND installation_generation=$2 AND erased_at IS NULL`,
      ids,
    );
  await client.query(
    `UPDATE public.purchase_artwork_events SET asset_id=NULL,placement_id=NULL,group_index=NULL,
    erased_at=clock_timestamp() WHERE shop_id=$1 AND installation_generation=$2 AND kind='ATTACH' AND erased_at IS NULL`,
    ids,
  );
}

async function drainGeneration(client: PoolClient, fence: Fence) {
  const ids = [fence.shop_id, fence.installation_generation];
  for (let slice = 0; slice < 100; slice++) {
    const erased = await client.query<{ id: string }>(
      `SELECT e.id FROM public.shop_privacy_transport_scope t JOIN public.inbox_messages e ON e.id=t.inbox_id
       LEFT JOIN public.shopify_webhook_deliveries d ON d.inbox_id=e.id
       WHERE t.shop_id=$1 AND t.installation_generation=$2 AND e.erasure_state='erased'
        AND (d.queue_cleanup_pending OR EXISTS(SELECT 1 FROM pgboss.job j WHERE j.name=$3 AND j.id=e.id))
       ORDER BY e.id LIMIT 100`,
      [...ids, WEBHOOK_QUEUE],
    );
    await clearRestoredWebhookJobs(
      client,
      erased.rows.map(({ id }) => id),
    );
    const outcome = await value<string>(
      client,
      'SELECT public.finalize_shop_privacy_generation($1,$2,100) AS value',
      ids,
    );
    if (!outcome || outcome === 'no_authority') hold('unqualified shop finalization target');
    if (outcome !== 'progress' && !(outcome === 'dependency_pending' && erased.rows.length === 100)) return outcome;
  }
  hold('fixture finalization budget exceeded');
}

export async function writeFixtureExclusions(path: string, envelope: FixtureEnvelope) {
  const file = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(JSON.stringify(envelope));
    await file.sync();
  } finally {
    await file.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [action, path] = process.argv.slice(2);
  const completed = process.env.INSIGNIA_FIXTURE_BACKUP_COMPLETED_AT;
  try {
    if (!path || !process.env.DATABASE_URL || (action !== 'export' && (action !== 'import' || !completed)))
      hold('explicit fixture owner, private bundle and backup receipt required');
    const address = new URL(process.env.DATABASE_URL);
    if (!address.searchParams.get('host')?.match(/^\/[^,]*\/insignia-isolated-pg-[a-zA-Z0-9]+\/socket$/))
      hold('isolated fixture socket required');
    const pool = new Pool({ connectionString: address.href, max: 1 });
    try {
      if (action === 'export') await writeFixtureExclusions(path, await exportFixtureExclusions(pool));
      else {
        if (!completed) hold('backup receipt completion time required');
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const info = await file.stat();
          if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > limit)
            hold('private fixture bundle required');
          console.log(
            JSON.stringify(
              await importFixtureExclusions(pool, JSON.parse(await file.readFile('utf8')), {
                backupCompletedAt: completed,
              }),
            ),
          );
        } finally {
          await file.close();
        }
      }
    } finally {
      await pool.end();
    }
  } catch {
    console.error('Fixture exclusion operation failed; restore readiness remains HOLD.');
    process.exitCode = 1;
  }
}
