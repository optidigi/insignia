import type { PoolClient } from 'pg';

export const OPERATOR_FORMAT = 'insignia-privacy-erasure-exclusions-v3';
export const operatorSocketPolicy = `current_setting('server_version_num')::int/10000=18
  AND current_setting('listen_addresses')='' AND inet_server_addr() IS NULL
  AND current_setting('unix_socket_directories') ~ '^/[^,]*/insignia-isolated-pg-[a-zA-Z0-9]+/socket$'
  AND EXISTS(SELECT 1 FROM pg_catalog.pg_hba_file_rules WHERE type='local' AND auth_method='scram-sha-256')
  AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_hba_file_rules
    WHERE error IS NOT NULL OR (type='local' AND auth_method<>'scram-sha-256'))`;
export const operatorTable = 'shop_erasure_operator.decisions';
export const operatorDecisionTypes = {
  approval_id: 'text',
  case_ref: 'text',
  shop_id: 'text',
  installation_generation: 'text',
  installation_token: 'text',
  privacy_inbox_id: 'text',
  uninstall_inbox_id: 'text',
  scope_observed_at: 'text',
  operator_name: 'text',
  approved_by: 'text',
  evidence_digest: 'text',
  review_digest: 'text',
  counts: 'counts',
  reason: 'text',
  approved_at: 'text',
  decided_at: 'text',
  expires_at: 'text',
} as const;
export const operatorCallbackTypes = {
  id: 'text',
  payload_sha256: 'text',
  collected_at: 'text',
  purge_after: 'text',
  destination_proof: 'nullableText',
} as const;

export const operatorTables = [
  'accepted_quotes',
  'generic_uninstall_scopes',
  'merchant_preview_assets',
  'uninstall_delivery_authority',
  'uninstall_destinations',
];
export const operatorFunctions = ['shop_privacy_has_open_data_request'];

function hold(reason: string): never {
  throw new Error(`Erasure restore HOLD: ${reason}`);
}

export async function requireOperatorFixture(client: PoolClient, direction: 'export' | 'import') {
  const identity = await client.query<{ allowed: boolean }>(
    `SELECT current_user=session_user AND ${operatorSocketPolicy}
      AND CASE WHEN $1='export' THEN current_database()='insignia_local'
        ELSE current_database() ~ '^insignia_recovery_[a-z0-9_]{1,40}$' END
      AND (SELECT count(*)=88 AND max(version)='20261216000100' FROM public.schema_migrations)
      AND EXISTS(SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname='shop_erasure_operator'
        AND n.nspowner=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=current_user))
      AND (SELECT count(*)=3 AND bool_and(c.relowner=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=current_user))
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='shop_erasure_operator' AND c.relname IN ('decisions','approvals','requests') AND c.relkind='r')
      AS allowed`,
    [direction],
  );
  if (!identity.rows[0]?.allowed) hold('isolated schema-88 operator rehearsal required');
  if (await client.query("SELECT to_regclass('pgboss.version') AS name").then((r) => !r.rows[0]?.name))
    hold('reviewed queue schema required');
  const queue = await client.query('SELECT version FROM pgboss.version');
  if (queue.rows.length !== 1 || queue.rows[0]?.version !== 48) hold('reviewed queue schema required');
  if (
    direction === 'import' &&
    (
      await client.query(
        'SELECT 1 FROM shop_erasure_operator.approvals UNION ALL SELECT 1 FROM shop_erasure_operator.requests LIMIT 1',
      )
    ).rowCount
  )
    hold('restore target contains operator execution state');
}

export async function operatorSchema(client: PoolClient) {
  // Include relation identities and the bound trigger functions. The ordinary
  // public-schema fingerprint also covers the modified fences and authority view.
  return (
    await client.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.relname,d.attnum) FROM (
        SELECT c.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
        WHERE c.relnamespace='shop_erasure_operator'::regnamespace AND c.relname IN ('approvals','requests','decisions')
          AND a.attnum>0 AND NOT a.attisdropped) d) AS columns,
      (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.relname,d.conname) FROM (
        SELECT c.relname,con.conname,pg_get_constraintdef(con.oid) AS definition
        FROM pg_catalog.pg_constraint con JOIN pg_catalog.pg_class c ON c.oid=con.conrelid
        WHERE c.relnamespace='shop_erasure_operator'::regnamespace AND c.relname IN ('approvals','requests','decisions')) d) AS constraints,
      (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.relname,d.tgname) FROM (
        SELECT c.relname,t.tgname,t.tgenabled,pg_get_triggerdef(t.oid),pg_get_functiondef(t.tgfoid)
        FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
        WHERE c.relnamespace='shop_erasure_operator'::regnamespace AND c.relname IN ('approvals','requests','decisions')
          AND NOT t.tgisinternal) d) AS triggers`)
  ).rows[0];
}

export async function bundleProof(client: PoolClient, checksum: string) {
  const proof = await client.query<{ value: string }>(
    'SELECT public.shop_privacy_digest(jsonb_build_array($1::text,$2::text)) AS value',
    [OPERATOR_FORMAT, checksum],
  );
  return proof.rows[0]?.value ?? hold('missing operator bundle proof key');
}

export const operatorCallbackExport = `SELECT e.id,e.payload_sha256,e.collected_at,e.purge_after,
  CASE WHEN a.capability_digest IS NOT NULL THEN
    public.shop_privacy_digest(jsonb_build_array('operator-restore-callback',a.capability_digest)) END AS destination_proof
  FROM public.inbox_messages e
  LEFT JOIN public.uninstall_delivery_authority a ON a.inbox_id=e.id
  WHERE EXISTS (SELECT 1 FROM shop_erasure_operator.decisions d WHERE d.uninstall_inbox_id=e.id)
  ORDER BY e.id`;

export async function checkOperatorWindow(
  client: PoolClient,
  exportedAt: string,
  backupCompletedAt: string | undefined,
) {
  if (!backupCompletedAt) hold('explicit backup completion time required');
  const result = await client.query(
    `SELECT 1 WHERE $2::timestamptz < $1::timestamptz
      AND $1::timestamptz <= statement_timestamp()
      AND $1::timestamptz >= statement_timestamp()-interval '15 minutes'`,
    [exportedAt, backupCompletedAt],
  );
  if (!result.rowCount) hold('fresh post-backup operator exclusions required');
}

const token = (alias: string) => `CASE WHEN ${alias}.external_installation_id LIKE 'erased:%'
  THEN ${alias}.external_installation_id
  ELSE public.shop_privacy_installation_token(${alias}.shop_id,${alias}.external_installation_id) END`;

/** Check the backup's own evidence before tombstones or fence triggers can change it. */
export async function checkOperatorEvidence(
  client: PoolClient,
  decision: unknown,
  callback: unknown,
  fence: unknown,
  exportedAt: string,
  backupCompletedAt?: string,
) {
  const parameters = [
    JSON.stringify(decision),
    JSON.stringify(callback),
    JSON.stringify(fence),
    exportedAt,
    backupCompletedAt ?? null,
  ];
  if (backupCompletedAt !== undefined)
    await client.query(
      `SELECT i.generation FROM jsonb_populate_record(NULL::shop_erasure_operator.decisions,$1::jsonb) d
       JOIN public.installation_generations i ON i.shop_id=d.shop_id AND i.generation=d.installation_generation FOR UPDATE OF i`,
      parameters.slice(0, 1),
    );
  const result = await client.query(
    `SELECT 1 FROM jsonb_populate_record(NULL::shop_erasure_operator.decisions,$1::jsonb) d
      JOIN public.shops s ON s.shop_id=d.shop_id AND s.current_generation=d.installation_generation
      JOIN public.installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
      JOIN public.customer_privacy_receipts r ON r.inbox_id=d.privacy_inbox_id AND r.shop_id=d.shop_id
      JOIN public.inbox_messages p ON p.id=r.inbox_id
      JOIN public.uninstall_privacy_scopes u ON u.privacy_inbox_id=r.inbox_id AND u.shop_id=d.shop_id
      JOIN jsonb_to_record($2::jsonb) c(id uuid,payload_sha256 text,collected_at timestamptz,purge_after timestamptz,destination_proof text)
        ON c.id=d.uninstall_inbox_id
      JOIN public.inbox_messages e ON e.id=c.id AND e.payload_sha256=c.payload_sha256
        AND e.collected_at=c.collected_at AND e.purge_after=c.purge_after
      LEFT JOIN public.uninstall_delivery_authority a ON a.inbox_id=e.id
      LEFT JOIN public.uninstall_destinations dst ON dst.capability_digest=a.capability_digest
      LEFT JOIN public.shop_privacy_identity identity ON identity.shop_id=s.shop_id
      LEFT JOIN public.shopify_webhook_deliveries route ON route.inbox_id=e.id
      LEFT JOIN public.shopify_webhook_deliveries privacy_route ON privacy_route.inbox_id=p.id
      LEFT JOIN public.shopify_expired_transport expired ON expired.inbox_id=e.id
      LEFT JOIN public.shopify_expired_transport privacy_expired ON privacy_expired.inbox_id=p.id
      LEFT JOIN public.shop_privacy_fences existing ON existing.shop_id=d.shop_id
        AND existing.installation_generation=d.installation_generation
      LEFT JOIN shop_erasure_operator.decisions saved ON saved.approval_id=d.approval_id
      CROSS JOIN jsonb_populate_record(NULL::public.shop_privacy_fences,$3::jsonb) f
      WHERE i.deactivated_at IS NOT NULL AND d.installation_token=${token('i')}
        AND r.operation='SHOP_ERASURE_BLOCKED' AND r.raw_body_sha256=p.payload_sha256
        AND p.source='shopify' AND p.retention_class='shopify-webhook' AND p.state='processed'
        AND p.erasure_state='erased' AND p.payload=''::bytea AND (p.shop_id IS NULL OR p.shop_id=d.shop_id)
        AND u.observation_kind='original_processing' AND u.generation_ceiling=d.installation_generation
        AND u.observed_at=d.scope_observed_at AND u.observed_at>=p.collected_at
        AND p.collected_at>=i.activated_at AND i.deactivated_at<=d.decided_at-interval '48 hours'
        AND d.approved_at>=u.observed_at AND e.collected_at>p.collected_at AND e.collected_at<=d.approved_at
        AND d.decided_at>=d.approved_at AND d.decided_at<d.expires_at
        AND d.expires_at<=d.approved_at+interval '15 minutes'
        AND (f.shop_id,f.installation_generation,f.source_inbox_id)=(d.shop_id,d.installation_generation,d.privacy_inbox_id)
        AND f.created_at>=d.decided_at AND f.created_at<=$4::timestamptz
        AND e.source='shopify' AND e.retention_class='shopify-webhook' AND e.state='processed'
        AND e.shop_id=d.shop_id AND e.installation_generation=d.installation_generation
        AND (expired.inbox_id IS NULL OR expired.topic='app/uninstalled'
          AND (expired.domain_digest IS NULL OR expired.domain_digest=coalesce(identity.domain_digest,
            public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain)))))
        AND (privacy_expired.inbox_id IS NULL OR privacy_expired.topic='shop/redact'
          AND (privacy_expired.domain_digest IS NULL OR privacy_expired.domain_digest=coalesce(identity.domain_digest,
            public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain)))))
        AND (route.inbox_id IS NULL OR route.topic='app/uninstalled' AND
          e.external_delivery_id=route.shop_domain||':'||route.delivery_id AND
          public.shop_privacy_digest(jsonb_build_array('shop-domain',route.shop_domain))=coalesce(identity.domain_digest,
            public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain))))
        AND (privacy_route.inbox_id IS NULL OR privacy_route.topic='shop/redact' AND
          p.external_delivery_id=privacy_route.shop_domain||':'||privacy_route.delivery_id AND
          public.shop_privacy_digest(jsonb_build_array('shop-domain',privacy_route.shop_domain))=coalesce(identity.domain_digest,
            public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain))))
        AND (a.inbox_id IS NULL OR dst.shop_id=d.shop_id AND dst.installation_generation=d.installation_generation
          AND d.installation_token=${token('dst')} AND dst.state IN ('dispatched','registered','retired')
          AND e.collected_at>=dst.dispatched_at
          AND c.destination_proof=
            public.shop_privacy_digest(jsonb_build_array('operator-restore-callback',dst.capability_digest)))
        AND (
          (saved.approval_id IS NOT NULL AND to_jsonb(saved)=to_jsonb(d) AND to_jsonb(existing)=to_jsonb(f)
            AND (a.inbox_id IS NOT NULL OR e.erasure_state='erased' AND e.payload=''::bytea AND route.inbox_id IS NULL))
          OR (saved.approval_id IS NULL AND existing.shop_id IS NULL AND a.inbox_id IS NOT NULL
            AND s.shop_domain<>s.shop_id||'.erased.invalid' AND s.shopify_shop_id IS NOT NULL
            AND (route.inbox_id IS NOT NULL OR expired.inbox_id IS NOT NULL)
            AND $5::timestamptz<d.decided_at))
        AND NOT EXISTS (SELECT 1 FROM shop_erasure_operator.decisions other WHERE other.approval_id<>d.approval_id
          AND (other.case_ref=d.case_ref OR (other.shop_id,other.installation_generation)=(d.shop_id,d.installation_generation)))
        AND NOT EXISTS (SELECT 1 FROM public.shop_privacy_successor_decisions other
          WHERE (other.shop_id,other.installation_generation)=(d.shop_id,d.installation_generation))
        AND NOT EXISTS (SELECT 1 FROM public.uninstall_privacy_recoveries other
          WHERE (other.shop_id,other.installation_generation)=(d.shop_id,d.installation_generation))`,
    parameters,
  );
  if (!result.rowCount) hold('missing or contradictory committed operator evidence');
}

export async function checkOperatorFanOut(client: PoolClient, shopId: string, generation: string) {
  const result = await client.query(
    `SELECT 1 WHERE
      ((EXISTS (SELECT 1 FROM public.accepted_quotes WHERE shop_id=$1 AND installation_generation=$2)
        OR EXISTS (SELECT 1 FROM public.artwork_assets WHERE shop_id=$1 AND installation_generation=$2))
        AND (EXISTS (SELECT 1 FROM public.quote_proposals WHERE shop_id=$1)
          OR EXISTS (SELECT 1 FROM public.design_drafts WHERE shop_id=$1)))
      OR (EXISTS (SELECT 1 FROM public.accepted_quotes WHERE shop_id=$1 AND installation_generation=$2)
        AND (EXISTS (SELECT 1 FROM public.purchase_design_payloads WHERE shop_id=$1)
          OR EXISTS (SELECT 1 FROM public.purchase_offer_payloads WHERE shop_id=$1)))`,
    [shopId, generation],
  );
  if (result.rowCount) hold('restored quote or artwork staging fan-out requires review');
  const sharedKeys = await client.query(
    `WITH scoped_keys AS (
       SELECT unnest(ARRAY[original_key,preview_key,quarantine_key]) AS key FROM public.artwork_assets
       WHERE shop_id=$1 AND installation_generation=$2
       UNION SELECT unnest(ARRAY[original_key,preview_key]) FROM public.merchant_preview_assets
       WHERE shop_id=$1 AND installation_generation=$2
     )
     SELECT 1 FROM scoped_keys k WHERE
       EXISTS (SELECT 1 FROM public.artwork_assets a WHERE (a.shop_id,a.installation_generation)<>($1,$2)
         AND k.key IN (a.original_key,a.preview_key,a.quarantine_key))
       OR EXISTS (SELECT 1 FROM public.merchant_preview_assets a WHERE (a.shop_id,a.installation_generation)<>($1,$2)
         AND k.key IN (a.original_key,a.preview_key))
     LIMIT 1`,
    [shopId, generation],
  );
  if (sharedKeys.rowCount) hold('restored operator object identity overlaps another installation');
}

export async function checkOperatorObligations(client: PoolClient, shopId: string) {
  const result = await client.query(
    `SELECT 1 FROM public.shops s JOIN public.inbox_messages e ON e.source='shopify'
     LEFT JOIN public.shopify_webhook_deliveries route ON route.inbox_id=e.id
     LEFT JOIN public.shopify_expired_transport expired ON expired.inbox_id=e.id
     LEFT JOIN public.webhook_obligation_facts facts ON facts.inbox_id=e.id
     LEFT JOIN public.shop_privacy_identity identity ON identity.shop_id=s.shop_id
     CROSS JOIN LATERAL (SELECT coalesce(facts.captured_fields->>'shop_id',
       public.privacy_webhook_identity(e.payload)->>'shop') AS id) signed_shop
     WHERE s.shop_id=$1 AND e.state<>'processed'
       AND coalesce(route.topic,expired.topic,'unsupported') IN
         ('customers/data_request','customers/redact','shop/redact','unsupported')
       AND (e.shop_id=s.shop_id OR route.shop_domain=s.shop_domain OR expired.domain_digest=coalesce(identity.domain_digest,
         public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain)))
         OR signed_shop.id=s.shopify_shop_id OR signed_shop.id IS NULL
         OR (s.shopify_shop_id IS NULL AND identity.provider_digest IS NOT NULL AND identity.provider_digest=
           public.shop_privacy_digest(jsonb_build_array('shop-provider',signed_shop.id))))
     LIMIT 1`,
    [shopId],
  );
  if (result.rowCount) hold('unresolved restored operator privacy obligation');
}

export async function checkOperatorTransport(
  client: PoolClient,
  shopId: string,
  generation: string,
  sourceInbox: string,
) {
  const result = await client.query(
    `SELECT 1 FROM public.shop_privacy_transport_scope t
     JOIN public.inbox_messages e ON e.id=t.inbox_id
     JOIN public.shops s ON s.shop_id=t.shop_id
     LEFT JOIN public.shop_privacy_identity identity ON identity.shop_id=s.shop_id
     LEFT JOIN public.shopify_webhook_deliveries route ON route.inbox_id=e.id
     LEFT JOIN public.shopify_expired_transport expired ON expired.inbox_id=e.id
     WHERE t.shop_id=$1 AND t.installation_generation=$2 AND (
       e.source<>'shopify' OR e.retention_class<>'shopify-webhook'
       OR (e.shop_id IS NOT NULL AND e.shop_id<>t.shop_id)
       OR (e.id<>$3::uuid AND e.installation_generation IS NOT NULL AND e.installation_generation<>t.installation_generation)
       OR (route.inbox_id IS NOT NULL AND
         public.shop_privacy_digest(jsonb_build_array('shop-domain',route.shop_domain))<>coalesce(identity.domain_digest,
           public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain))))
       OR (expired.domain_digest IS NOT NULL AND expired.domain_digest<>coalesce(identity.domain_digest,
         public.shop_privacy_digest(jsonb_build_array('shop-domain',s.shop_domain))))
       OR (e.state<>'processed' AND coalesce(route.topic,expired.topic,'unsupported') IN
         ('customers/data_request','customers/redact','shop/redact','unsupported'))
     ) LIMIT 1`,
    [shopId, generation, sourceInbox],
  );
  if (result.rowCount) hold('conflicting restored operator transport scope');
}
