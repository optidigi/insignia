import { createHmac, randomBytes, randomUUID, sign } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { ArtworkError, createArtworkUsabilityPort, createMerchantPreviewCapture } from '@insignia/application';
import { encodeHeader, LINE_ATTRIBUTE, verifyLineSetV3, wholeQuoteSignBytes } from '@insignia/cart-authorization';
import type { BuyerDesired } from '@insignia/contracts';
import { verifyShopifyWebhook } from '@insignia/shopify';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { createArtworkGuestAuthority } from '../../../apps/web/src/server/artwork/guest.ts';
import { createBuyerServices } from '../../../apps/web/src/server/buyer/service.ts';
import { createQuoteAuthorityPorts } from '../../../apps/web/src/server/quote-composition.ts';
import { createDurableCore as createWebDurableCore } from '../dist/durable-core.js';
import { createDatabase } from '../src/client/database.js';
import { createDurableCore } from '../src/index.js';
import { purchaseFixture } from './support/purchase-fixture.js';

function qualificationAddress() {
  const address = new URL(process.env.WEB_RUNTIME_GRANTS_TEST_URL ?? '');
  const allocatedLocal =
    address.hostname === '127.0.0.1' &&
    address.port === '58199' &&
    address.username === 'synthetic_m8_owner' &&
    address.pathname === '/postgres';
  const durableCi =
    ['localhost', '127.0.0.1'].includes(address.hostname) &&
    address.port === '5432' &&
    address.username === 'insignia_test' &&
    address.pathname === '/insignia_test';
  if (
    !['postgres:', 'postgresql:'].includes(address.protocol) ||
    !(allocatedLocal || durableCi) ||
    address.hash ||
    address.searchParams.size > 1 ||
    [...address.searchParams.keys()].some((key) => key !== 'sslmode') ||
    (address.searchParams.has('sslmode') && address.searchParams.get('sslmode') !== 'disable')
  )
    throw new Error('Allocated synthetic PostgreSQL qualification required');
  return address;
}

const migrations = new URL('../migrations/', import.meta.url);
const issuanceMigration = '20261210000100_quote_issuance_confirmation.sql';
const migrationNames = async () => (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort();
const runtimeSql = (path: string) => readFile(new URL(`../../../deployment/${path}`, import.meta.url), 'utf8');
const renewalInsertColumns = [
  'set_id',
  'quote_id',
  'shop_id',
  'installation_generation',
  'owner_binding',
  'idempotency_key',
  'request_digest',
  'material_hash',
  'issued_at',
  'issued_date',
  'issued_day',
  'shop_timezone',
  'valid_through_day',
];

async function applyMigrations(owner: Pool, names: string[]) {
  for (const file of names) {
    const [up] = (await readFile(new URL(file, migrations), 'utf8')).split('-- migrate:down');
    if (!up) throw new Error(`Missing up SQL in ${file}`);
    await owner.query(up);
  }
}

async function ownedUsdQuote(owner: Pool, web: Pool) {
  const fixture = await purchaseFixture(createDatabase(owner), {
    productId: '42',
    logoLaterAllowed: true,
    pricingRules: [
      {
        id: 'lean-unit',
        scope: { kind: 'step', placementId: 'front', methodId: 'method', stepId: 'step' },
        role: 'unit',
        rate: { kind: 'fixed', amount: { shopDecimal: '1.00', presentmentOverrides: [] } },
      },
    ],
  });
  const { shopId, productId, revisionId, generation, contentHash } = fixture;
  const scope = { shopId, installationGeneration: generation, ownerHash: 'b'.repeat(64) };
  let now = new Date('2026-09-29T12:00:00.000Z');
  const clock = () => now;
  const body: BuyerDesired = {
    country: 'US',
    marketId: '42',
    groups: [
      {
        productId,
        configRevisionId: revisionId,
        revisionContentHash: contentHash,
        design: {
          placements: [
            {
              placementId: 'front',
              methodId: 'method',
              stepId: 'step',
              artwork: { kind: 'deferred', intentId: randomUUID() },
            },
          ],
          options: [],
        },
        variants: [{ variantId: '1', quantity: 2 }],
      },
    ],
    capacity: { ordinaryLineCount: 0, inputBytes: 0 },
  };
  const unusedProvider = async () => {
    throw new Error('Unconfigured fixture provider');
  };
  const services = (pool: Pool) => {
    const core = createWebDurableCore(pool);
    return createBuyerServices({
      core,
      clock,
      guest: createArtworkGuestAuthority({ core, verifyProxy: unusedProvider, secret: 'synthetic' }),
      storeConversions: async () => [],
      catalog: async () => ({ variants: [{ id: '1', label: 'Fixture garment', available: true }], imageUrls: {} }),
      ports(authority) {
        const ports = createQuoteAuthorityPorts({
          maxLineFlags: 0,
          core,
          clock,
          appId: 'gid://shopify/App/7',
          entitlementPolicy: { policyVersion: 'test', maxAgeMs: 60000, plans: [] },
          readSubscription: unusedProvider,
          credentials: { acquire: unusedProvider },
          catalogTransport: { execute: unusedProvider },
          storeConversions: async () => [],
          artwork: createArtworkUsabilityPort(core.artwork, clock, authority),
          readiness: { assertReady: async () => {} },
          signing: {
            keyId: 7,
            signer: {
              async signWholeQuote(input) {
                return {
                  keyId: 7,
                  publicKeyFingerprint: fixture.publicKeyFingerprint,
                  firstValidDay: 20000,
                  lastValidDay: 21000,
                  signature: sign(null, input.message, fixture.keys.privateKey),
                };
              },
            },
          },
        });
        return {
          ...ports,
          shop: { getContext: async (tenant) => ({ ...tenant, currency: 'USD', timezone: 'America/New_York' }) },
          entitlement: {
            getFresh: async () => ({
              active: true,
              freshness: 'fresh',
              recognizedPolicyId: 'synthetic',
              policyVersion: 'test',
              trial: false,
              allowsDeferredArtwork: true,
              qualifyingUsageDisposition: 'NOT_METERED',
            }),
          },
          catalog: {
            resolveStoreConversions: ports.catalog.resolveStoreConversions,
            resolveVariantContext: async ({ variantIds, ...target }) =>
              variantIds.map((variantId) => ({
                ...target,
                variantId,
                productIdVerified: true,
                amount: '10.00',
                currencyCode: 'USD',
                sourceApiVersion: '2026-07',
                observedAt: now.toISOString(),
                freshUntil: new Date(+now + 60000).toISOString(),
                correlation: { requestId: null },
              })),
          },
        };
      },
    });
  };

  const buyer = services(web);
  await buyer.store.issueSession({
    scope,
    sessionId: randomUUID(),
    expiresAt: new Date(+now + 4 * 86400000),
    now,
  });
  // A saved design extends the active session to its existing grant before the quote expires.
  await buyer.store.saveDesign(scope, { id: randomUUID(), expectedVersion: 0, value: body.groups[0], now });
  const proposal = await buyer.propose(scope, body);
  expect(proposal).toMatchObject({ currency: 'USD', totalMinor: '2200' });
  const accepted = await buyer.accept(scope, proposal.proposalId, {
    hash: proposal.hash,
    idempotencyKey: randomUUID(),
  });
  now = new Date('2026-10-02T12:00:00.000Z');
  const renewalBody = { ...body, idempotencyKey: randomUUID() };
  const publicKey = fixture.keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { accepted, publicKey, renew: (pool: Pool) => services(pool).renew(scope, accepted.quoteId, renewalBody) };
}

async function renewalInsertPrivileges(web: Pool) {
  const { rows } = await web.query<{ attname: string }>(`SELECT attname FROM pg_attribute
    WHERE attrelid='public.quote_authorization_renewals'::regclass AND attnum>0 AND NOT attisdropped
      AND has_column_privilege(attrelid,attnum,'INSERT') ORDER BY attnum`);
  return rows.map(({ attname }) => attname);
}

async function stagingRenewalGrant(owner: Pool, web: Pool, webAddress: URL, names: string[], worker: string) {
  // Model the already-provisioned staging database before the renewal grant, including lifecycle authority.
  await owner.query(`REVOKE INSERT(${renewalInsertColumns.join(',')})
    ON public.quote_authorization_renewals FROM insignia_runtime`);
  await owner.query(
    (await runtimeSql('lifecycle/runtime-grants.sql'))
      .replaceAll(':"web_role"', 'insignia_runtime')
      .replaceAll(':"worker_role"', worker),
  );
  await owner.query('CREATE TABLE public.schema_migrations(version varchar(255) PRIMARY KEY)');
  await owner.query('INSERT INTO public.schema_migrations SELECT unnest($1::text[])', [
    names.map((name) => name.split('_')[0]),
  ]);
  expect(await renewalInsertPrivileges(web)).toEqual([]);

  const { accepted, publicKey, renew } = await ownedUsdQuote(owner, web);
  const quoteRows = async () =>
    (await owner.query('SELECT * FROM public.accepted_quotes WHERE quote_id=$1', [accepted.quoteId])).rows;
  const setRows = async () =>
    (
      await owner.query('SELECT set_id FROM public.quote_authorization_sets WHERE quote_id=$1 ORDER BY set_id', [
        accepted.quoteId,
      ])
    ).rows.map(({ set_id }) => set_id);
  const renewalRows = async () =>
    (
      await owner.query('SELECT set_id,created_at FROM public.quote_authorization_renewals WHERE quote_id=$1', [
        accepted.quoteId,
      ])
    ).rows;
  const original = await quoteRows();
  expect(original).toHaveLength(1);
  await expect(renew(web)).rejects.toMatchObject({
    code: '42501',
    message: 'permission denied for table quote_authorization_renewals',
  });
  expect(await renewalRows()).toEqual([]);
  expect(await setRows()).toEqual([accepted.setId]);

  // The only catalog entries allowed to change are the 13 target column ACLs.
  const authority = async () =>
    (
      await owner.query(
        `SELECT jsonb_build_object(
          'ledger',(SELECT jsonb_agg(version ORDER BY version) FROM public.schema_migrations),
          'memberships',(SELECT jsonb_agg(to_jsonb(m) ORDER BY oid) FROM pg_auth_members m),
          'schemas',(SELECT jsonb_agg(jsonb_build_array(oid,nspowner,nspacl) ORDER BY oid) FROM pg_namespace),
          'relations',(SELECT jsonb_agg(jsonb_build_array(oid,relowner,relacl,relrowsecurity) ORDER BY oid)
            FROM pg_class WHERE relnamespace='public'::regnamespace),
          'functions',(SELECT jsonb_agg(jsonb_build_array(oid,proowner,proacl) ORDER BY oid)
            FROM pg_proc WHERE pronamespace='public'::regnamespace),
          'policies',(SELECT jsonb_agg(to_jsonb(p) ORDER BY oid) FROM pg_policy p),
          'columns',(SELECT jsonb_agg(jsonb_build_array(a.attrelid,a.attnum,a.attacl) ORDER BY a.attrelid,a.attnum)
            FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid WHERE c.relnamespace='public'::regnamespace
              AND NOT (a.attrelid='public.quote_authorization_renewals'::regclass AND a.attname=ANY($1::name[])))
        ) AS value`,
        [renewalInsertColumns],
      )
    ).rows[0].value;
  const before = await authority();
  const delta = await runtimeSql('m8-journey/staging-quote-renewal-grant.sql');
  await owner.query('DELETE FROM public.schema_migrations WHERE version=$1', [issuanceMigration.split('_')[0]]);
  await expect(owner.query(delta)).rejects.toThrow('quote_renewal_schema_81_required');
  await owner.query('ROLLBACK');
  await owner.query('INSERT INTO public.schema_migrations VALUES ($1)', [issuanceMigration.split('_')[0]]);
  await owner.query('GRANT INSERT ON public.quote_authorization_renewals TO insignia_runtime');
  await expect(owner.query(delta)).rejects.toThrow('unqualified_web_quote_renewal_authority');
  await owner.query('ROLLBACK');
  await owner.query('REVOKE INSERT ON public.quote_authorization_renewals FROM insignia_runtime');
  await owner.query(delta.replace('COMMIT;', 'ROLLBACK;'));
  expect(await renewalInsertPrivileges(web)).toEqual([]);
  expect(await authority()).toEqual(before);
  await owner.query(delta);
  await owner.query(delta);
  expect(await authority()).toEqual(before);
  expect(await renewalInsertPrivileges(web)).toEqual(renewalInsertColumns);
  expect(
    (
      await web.query(`SELECT has_table_privilege('public.quote_authorization_renewals','INSERT') AS table_insert,
        has_any_column_privilege('public.quote_authorization_renewals','INSERT WITH GRANT OPTION') AS grant_option`)
    ).rows,
  ).toEqual([{ table_insert: false, grant_option: false }]);

  const renewed = await renew(web);
  expect(renewed.quoteId).toBe(accepted.quoteId);
  expect(renewed.setId).not.toBe(accepted.setId);
  expect(renewed.validThroughDay).toBe(accepted.validThroughDay + 3);
  expect(renewed.buckets).toMatchObject([{ variantId: '1', quantity: 2 }]);
  const signed = verifyLineSetV3(
    renewed.buckets.map(({ properties }) => properties[LINE_ATTRIBUTE] ?? ''),
    publicKey,
  );
  expect(signed.header).toMatchObject({
    quoteHex: accepted.quoteId.replaceAll('-', ''),
    setHex: renewed.setId.replaceAll('-', ''),
    currency: 'USD',
    validThroughDay: renewed.validThroughDay,
  });
  expect(signed.records).toEqual([{ index: 0, variantId: '1', unitMinor: '1100' }]);

  const fresh = new Pool({ connectionString: webAddress.href, max: 1, connectionTimeoutMillis: 5000 });
  try {
    expect(await renew(fresh)).toEqual(renewed);
  } finally {
    await fresh.end();
  }
  expect(await renewalRows()).toEqual([{ set_id: renewed.setId, created_at: expect.any(Date) }]);
  expect(await setRows()).toEqual([accepted.setId, renewed.setId].sort());
  expect(await quoteRows()).toEqual(original);
  for (const statement of [
    'INSERT INTO public.quote_authorization_renewals(created_at) VALUES (DEFAULT)',
    'UPDATE public.quote_authorization_renewals SET material_hash=material_hash WHERE false',
    'DELETE FROM public.quote_authorization_renewals WHERE false',
    'TRUNCATE public.quote_authorization_renewals',
  ]) {
    await expect(web.query(statement)).rejects.toMatchObject({ code: '42501' });
  }
  if (process.env.CREDENTIAL_RECONNECT_TEST === '1') {
    const wrongPassword = new URL(webAddress);
    wrongPassword.password = randomBytes(32).toString('hex');
    const wrong = new Pool({ connectionString: wrongPassword.href, connectionTimeoutMillis: 1500 });
    try {
      await expect(wrong.query('SELECT current_user')).rejects.toMatchObject({ code: '28P01' });
    } finally {
      await wrong.end();
    }
  }
}

it.runIf(Boolean(process.env.WEB_RUNTIME_GRANTS_TEST_URL))(
  'qualifies canonical and staging renewal grants with the restricted web LOGIN on schema 81',
  async () => {
    const address = qualificationAddress();
    const suffix = randomUUID().replaceAll('-', '');
    const name = `synthetic_canonical_web_${suffix}`;
    const worker = `synthetic_web_worker_${suffix}`;
    const password = randomBytes(32).toString('hex');
    const admin = new Pool({ connectionString: address.href, max: 1, connectionTimeoutMillis: 5000 });
    address.pathname = `/${name}`;
    const owner = new Pool({ connectionString: address.href, max: 1, connectionTimeoutMillis: 5000 });
    address.username = 'insignia_runtime';
    address.password = password;
    const web = new Pool({ connectionString: address.href, max: 1, connectionTimeoutMillis: 5000 });
    let databaseCreated = false;
    let rolesCreated = false;
    try {
      await admin.query(`CREATE DATABASE ${name}`);
      databaseCreated = true;
      await admin.query(`CREATE ROLE insignia_runtime LOGIN PASSWORD '${password}';
        CREATE ROLE ${worker} NOLOGIN;
        CREATE ROLE insignia_signer LOGIN;
        CREATE ROLE insignia_queue_enqueue NOLOGIN;
        GRANT insignia_queue_enqueue TO insignia_runtime`);
      rolesCreated = true;
      const names = await migrationNames();
      const trustedRelease = names.indexOf('20261008000100_m5_trusted_release.sql');
      const issuance = names.indexOf(issuanceMigration);
      expect(trustedRelease).toBeGreaterThan(0);
      expect(issuance).toBeGreaterThan(trustedRelease);
      await applyMigrations(owner, names.slice(0, trustedRelease));
      await owner.query((await runtimeSql('m8-journey/web-base-runtime-grants.sql')).replace('insignia_rewrite', name));
      await applyMigrations(owner, names.slice(trustedRelease, issuance));
      for (const file of [
        'signing-key-runtime-grants.sql',
        'signer-runtime-grants.sql',
        'web-signing-envelope-revoke.sql',
      ])
        await owner.query((await runtimeSql(`m5-runtime/${file}`)).replaceAll('insignia_worker', worker));
      expect((await web.query('SELECT current_user')).rows).toEqual([{ current_user: 'insignia_runtime' }]);
      expect((await web.query("SELECT * FROM public.signing_key_scope('missing-shop',1,false)")).rows).toEqual([]);
      await expect(web.query('SELECT private_envelope FROM public.signing_keys')).rejects.toMatchObject({
        code: '42501',
      });

      await applyMigrations(owner, [issuanceMigration]);
      await web.query('SELECT set_id FROM public.quote_issuance_confirmations LIMIT 0');
      await owner.query('REVOKE SELECT ON public.quote_issuance_confirmations FROM insignia_runtime');
      await expect(web.query('SELECT set_id FROM public.quote_issuance_confirmations LIMIT 0')).rejects.toMatchObject({
        code: '42501',
      });
      const script = await runtimeSql('m8-journey/web-runtime-grants.sql');
      await owner.query(script);
      await owner.query(script);
      await web.query('SELECT set_id FROM public.quote_issuance_confirmations LIMIT 0');
      expect(await renewalInsertPrivileges(web)).toEqual(renewalInsertColumns);
      // The current code reads the current schema.
      await applyMigrations(owner, names.slice(issuance + 1));
      const { accepted, renew } = await ownedUsdQuote(owner, web);
      const renewed = await renew(web);
      expect(renewed.quoteId).toBe(accepted.quoteId);
      expect(renewed.setId).not.toBe(accepted.setId);
      await owner.query(`CREATE FUNCTION public.signing_key_scope(text) RETURNS integer
        LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';
        REVOKE ALL ON FUNCTION public.signing_key_scope(text) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.signing_key_scope(text) TO insignia_runtime`);
      await expect(owner.query(script)).rejects.toThrow('unqualified_web_security_definer');
      await owner.query('ROLLBACK');
      await owner.query('DROP FUNCTION public.signing_key_scope(text)');
      // The staging grant requires the exact schema-81 ledger this fixture applied, not later migrations.
      await stagingRenewalGrant(owner, web, address, names.slice(0, issuance + 1), worker);
    } finally {
      await web.end();
      await owner.end();
      if (databaseCreated) await admin.query(`DROP DATABASE ${name}`);
      if (rolesCreated)
        await admin.query(`DROP ROLE insignia_runtime, ${worker}, insignia_signer, insignia_queue_enqueue`);
      await admin.end();
    }
  },
  30000,
);

// Models later provisioning in a disposable DB with unique roles on the allocated PG18 cluster.
it.runIf(Boolean(process.env.WEB_RUNTIME_GRANTS_TEST_URL))(
  'qualifies real web LOGIN artwork/buyer/purchase access without release or worker authority',
  async () => {
    const address = qualificationAddress();
    const webPassword = randomBytes(32).toString('hex'),
      workerPassword = randomBytes(32).toString('hex'),
      inspectorPassword = randomBytes(32).toString('hex');
    const suffix = randomUUID().replaceAll('-', '');
    const name = `synthetic_web_acl_${suffix}`,
      login = `synthetic_web_${suffix}`,
      queue = `synthetic_queue_${suffix}`,
      inspector = `synthetic_inspect_${suffix}`,
      inspectorLogin = `synthetic_inspect_login_${suffix}`,
      extra = `synthetic_extra_${suffix}`,
      worker = `synthetic_purchase_${suffix}`,
      enqueue = `synthetic_enqueue_${suffix}`;
    const admin = new Pool({ connectionString: address.href, max: 1, connectionTimeoutMillis: 5000 });
    const target = new URL(address);
    target.pathname = `/${name}`;
    let owner: Pool | undefined,
      web: Pool | undefined,
      purchaseWorker: Pool | undefined,
      inspectionWorker: Pool | undefined;
    let ownerDb: ReturnType<typeof createDatabase> | undefined;
    let created = false;
    try {
      expect(Number((await admin.query('show server_version_num')).rows[0].server_version_num)).toBeGreaterThanOrEqual(
        180000,
      );
      await admin.query(`CREATE DATABASE ${name}`);
      created = true;
      owner = new Pool({ connectionString: target.href, connectionTimeoutMillis: 5000 });
      await owner.query(
        `CREATE ROLE ${login} LOGIN PASSWORD '${webPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; CREATE ROLE ${queue} NOLOGIN; CREATE ROLE ${extra} NOLOGIN; CREATE ROLE ${enqueue} NOLOGIN; GRANT ${enqueue} TO ${login}`,
      );
      const names = await migrationNames();
      expect(names).toHaveLength(100);
      expect(names.slice(-41)).toEqual([
        '20261112000400_buyer_visitor_issued_optional.sql',
        '20261112000500_buyer_visitor_drop_issued.sql',
        '20261112000600_buyer_session_quota_indexes.sql',
        '20261113000100_batched_buyer_session_erasure.sql',
        '20261113000200_signing_key_envelope_writer.sql',
        '20261114000100_publication_abandonment.sql',
        '20261115000100_operator_command_key.sql',
        '20261116000100_artwork_cleanup_backoff.sql',
        '20261117000100_webhook_obligation_discovery_closure.sql',
        '20261118000100_order_receipt_retry_backoff.sql',
        '20261119000100_merchant_customer_artwork_email.sql',
        '20261120000100_deactivated_installation_signing_keys.sql',
        '20261121000100_purchased_artwork_retention.sql',
        '20261123000100_shop_privacy_finalizer.sql',
        '20261123000200_shop_privacy_release_custody.sql',
        '20261126000100_bound_buyer_payload_cleanup.sql',
        '20261128000100_free_plan_product.sql',
        '20261207000200_generic_uninstall_resolution.sql',
        '20261208000100_shop_privacy_successor_erasure.sql',
        '20261208000200_compacted_receipt_topic.sql',
        '20261208000300_order_facts_without_customer.sql',
        issuanceMigration,
        '20261211000100_purchase_discovery_skips.sql',
        '20261213000100_shop_credential_forced_refresh.sql',
        '20261214000100_product_shopify_presence.sql',
        '20261215000100_outbox_payload_expiry.sql',
        '20261215000200_shop_volume_indexes.sql',
        '20261215000300_shop_credential_storefront_token.sql',
        '20261218000100_shop_redact_uninstall_window.sql',
        '20261220000100_operator_hold_view.sql',
        '20261220000200_deleted_product_resolution.sql',
        '20261221000100_split_purchase_lines.sql',
        '20261221000200_data_request_erasure_hold.sql',
        '20261221000300_shop_erasure_late_deliveries.sql',
        '20261222000200_method_price_any_currency.sql',
        '20261222000300_leftover_product_fields.sql',
        '20261222000400_keep_orders_after_uninstall.sql',
        '20261222000500_keep_setup_photos_after_uninstall.sql',
        '20261223000100_copied_product_fields.sql',
        '20261224000100_included_products.sql',
        '20261224000300_edited_order_quantities.sql',
      ]);
      await applyMigrations(owner, names.slice(0, 20));
      await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
      await owner.query(`GRANT USAGE ON SCHEMA public TO ${login}`);
      // Model historical M5 grants explicitly before new tables exist; never apply broad grants after migration20.
      const oldTables = (
        await owner.query(
          "SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND relkind='r' AND relname NOT IN ('trusted_release_records','webhook_obligation_facts')",
        )
      ).rows;
      for (const { relname } of oldTables)
        await owner.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON public."${relname}" TO ${login}`);
      await owner.query(`GRANT SELECT ON trusted_release_records TO ${login}`);
      // No canonical web LOGIN exists when schema 86 is installed in this fixture.
      // Its role-specific policy and ACL are provisioned by the canonical script below.
      await applyMigrations(owner, names.slice(20));
      const webAddress = new URL(target);
      webAddress.username = login;
      webAddress.password = webPassword;
      web = new Pool({ connectionString: webAddress.href, connectionTimeoutMillis: 5000 });
      const core = createDurableCore(web);
      ownerDb = createDatabase(owner);
      const fixture = await purchaseFixture(ownerDb);
      const { shopId, generation } = fixture;
      // New tables are denied until an explicit narrowly scoped web-only grant.
      await expect(web.query('SELECT * FROM method_catalog')).rejects.toMatchObject({ code: '42501' });
      const methodGrant = (
        await readFile(new URL('../../../scripts/admin-methods/runtime-grants.sql', import.meta.url), 'utf8')
      ).replaceAll('insignia_runtime', login);
      await owner.query(methodGrant);
      const templateId = randomUUID();
      const template = await core.transactions.run((tx) =>
        core.methodCatalog.create(tx, shopId, templateId, 'Embroidery'),
      );
      expect(template).toEqual({ id: templateId, name: 'Embroidery', version: '1' });
      expect(
        await core.transactions.run((tx) =>
          core.methodCatalog.rename(tx, shopId, templateId, '1', 'Thread embroidery'),
        ),
      ).toEqual({ id: templateId, name: 'Thread embroidery', version: '2' });
      expect(await core.transactions.run((tx) => core.methodCatalog.delete(tx, shopId, templateId, '1'))).toBe(false);
      expect(await core.transactions.run((tx) => core.methodCatalog.delete(tx, shopId, templateId, '2'))).toBe(true);
      await expect(web.query('TRUNCATE method_catalog')).rejects.toMatchObject({ code: '42501' });

      const now = new Date(),
        assetId = randomUUID(),
        ownerHash = 'a'.repeat(64);
      const authority = { shopId, installationGeneration: generation, kind: 'merchant' as const };
      const asset = {
        assetId,
        shopId,
        installationGeneration: generation,
        ownerHash,
        ownerKind: 'merchant' as const,
        declaredMime: 'image/png' as const,
        declaredBytes: 10,
        state: 'UPLOADING' as const,
        quarantineKey: `quarantine/${assetId}`,
        originalKey: `original/${assetId}`,
        previewKey: `preview/${assetId}`,
        collectedAt: now,
        uploadUntil: new Date(+now + 60000),
        expiresAt: new Date(+now + 86400000),
        claimId: null,
        manifest: null,
        rejection: null,
      };
      // Existing installation privileges fail on the real new repositories, not a SQL double.
      await expect(core.artwork.create(asset)).rejects.toMatchObject({ code: '42501' });
      const buyerScope = { shopId, installationGeneration: generation, ownerHash };
      await expect(
        core.buyers.issueSession({
          scope: buyerScope,
          sessionId: randomUUID(),
          now,
          expiresAt: new Date(+now + 86400000),
        }),
      ).rejects.toMatchObject({ code: '42501' });
      const script = (await runtimeSql('m8-journey/web-runtime-grants.sql'))
        .replaceAll('insignia_runtime', login)
        .replaceAll('insignia_queue_enqueue', enqueue);
      await expect(web.query('SELECT set_id FROM quote_issuance_confirmations')).rejects.toMatchObject({
        code: '42501',
      });
      await owner.query(script);
      await owner.query(script); // Reapplication must retain the same bounded authority.
      expect((await web.query('SELECT current_user')).rows[0].current_user).toBe(login);
      // New store preferences/labels remain mutable projections, not owner-wide table powers.
      await web.query(
        'SELECT guidance,overlays,free_product_id,free_product_generation FROM merchant_preferences LIMIT 0',
      );
      await web.query('UPDATE merchant_preferences SET free_product_id=free_product_id WHERE false');
      await web.query('UPDATE merchant_preferences SET updated_at=updated_at WHERE false');
      await web.query('SELECT order_name FROM purchase_order_labels LIMIT 0');
      await web.query('UPDATE purchase_order_labels SET observed_at=observed_at WHERE false');
      await expect(web.query('DELETE FROM merchant_preferences WHERE false')).rejects.toMatchObject({ code: '42501' });
      await expect(web.query('DELETE FROM purchase_order_labels WHERE false')).rejects.toMatchObject({ code: '42501' });
      // Initial authorization inserts execute the renewal-aware trigger even when
      // no renewal exists. Exercise it as the real restricted LOGIN, not the owner.
      const initialSetId = randomUUID();
      const initialHeader = {
        keyId: fixture.authorization.keyId,
        generationHex: fixture.authorizationGeneration.replaceAll('-', ''),
        epoch: fixture.authorizationEpoch,
        quoteHex: fixture.quote.quoteId.replaceAll('-', ''),
        setHex: initialSetId.replaceAll('-', ''),
        count: fixture.quote.economics.lines.length,
        currency: fixture.quote.presentmentCurrency,
        exponent: fixture.quote.presentmentExponent,
        country: fixture.quote.country,
        marketId: fixture.quote.marketId,
        validThroughDay: fixture.quote.validThroughDay,
        totalQuantity: fixture.quote.economics.customizedQuantity,
        totalMinor: fixture.quote.economics.totalMinor,
      };
      const initialMembers = fixture.quote.economics.lines.map((line) => ({
        index: line.lineIndex,
        variantId: line.variantId,
        quantity: line.quantity,
        unitMinor: line.unitPriceMinor,
      }));
      const initialEnvelope = Buffer.concat([
        encodeHeader(initialHeader),
        sign(null, wholeQuoteSignBytes(initialHeader, initialMembers), fixture.keys.privateKey),
      ]).toString('base64url');
      expect(
        (
          await web.query(
            `INSERT INTO quote_authorization_sets(set_id,quote_id,shop_id,installation_generation,
              authorization_generation,authorization_epoch,key_id,public_key_fingerprint,first_valid_day,
              last_valid_day,valid_through_day,envelope_carrier,member_carriers)
            SELECT $1,quote_id,shop_id,installation_generation,authorization_generation,authorization_epoch,
              key_id,public_key_fingerprint,first_valid_day,last_valid_day,valid_through_day,$2,member_carriers
            FROM quote_authorization_sets WHERE set_id=$3 RETURNING set_id,envelope_carrier,member_carriers`,
            [initialSetId, initialEnvelope, fixture.authorization.setId],
          )
        ).rows,
      ).toEqual([
        { set_id: initialSetId, envelope_carrier: initialEnvelope, member_carriers: fixture.authorization.members },
      ]);
      expect(
        (await web.query('SELECT * FROM quote_authorization_renewals WHERE set_id=$1', [initialSetId])).rows,
      ).toEqual([]);
      const webRole = web;
      const seedTimedSetSql = `INSERT INTO quote_authorization_sets(set_id,quote_id,shop_id,installation_generation,
        authorization_generation,authorization_epoch,key_id,public_key_fingerprint,first_valid_day,
        last_valid_day,valid_through_day,envelope_carrier,member_carriers,provisional_issuance_expires_at)
        SELECT $1,quote_id,shop_id,installation_generation,authorization_generation,authorization_epoch,
          key_id,public_key_fingerprint,first_valid_day,last_valid_day,valid_through_day,envelope_carrier,member_carriers,$3
        FROM quote_authorization_sets WHERE set_id=$2`;
      const seedTimedSet = (setId: string, expiresAt: Date) =>
        webRole.query(seedTimedSetSql, [setId, initialSetId, expiresAt]);

      const [, issuanceDown] = (await readFile(new URL(issuanceMigration, migrations), 'utf8')).split(
        '-- migrate:down',
      );
      if (!issuanceDown) throw new Error(`Missing down SQL in ${issuanceMigration}`);
      await owner.query(`BEGIN; ${issuanceDown} COMMIT;`);
      expect((await owner.query("SELECT to_regclass('public.quote_issuance_confirmations') AS witness")).rows).toEqual([
        { witness: null },
      ]);
      expect(
        (await web.query('SELECT set_id FROM quote_authorization_sets WHERE set_id=$1', [initialSetId])).rows,
      ).toEqual([{ set_id: initialSetId }]);
      await applyMigrations(owner, [issuanceMigration]);
      await owner.query(script);

      const expiredSetId = randomUUID();
      const rollback = await owner.connect();
      const writer = await web.connect().catch((error: unknown) => {
        rollback.release();
        throw error;
      });
      try {
        const writerPid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
        const rollbackPid = (await rollback.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
        await writer.query('BEGIN');
        await writer.query(seedTimedSetSql, [expiredSetId, initialSetId, new Date(+now - 1000)]);
        const outcome = rollback.query(`BEGIN; SET LOCAL statement_timeout='5s'; ${issuanceDown} COMMIT;`).then(
          () => 'schema rollback committed',
          (error: unknown) => error,
        );
        try {
          let waiting = false;
          for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
            waiting =
              (
                await owner.query<{ waiting: boolean }>('SELECT $1::integer=ANY(pg_blocking_pids($2)) AS waiting', [
                  writerPid,
                  rollbackPid,
                ])
              ).rows[0]?.waiting ?? false;
            if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
          }
          expect(waiting).toBe(true);
          await writer.query('COMMIT');
          expect(await outcome).toMatchObject({
            code: 'P0001',
            message: 'cannot remove quote issuance guards while unconfirmed sets exist',
          });
        } finally {
          await writer.query('ROLLBACK');
          await outcome;
        }
      } finally {
        rollback.release(true);
        writer.release(true);
      }
      expect(
        (await owner.query('SELECT set_id FROM quote_authorization_sets WHERE set_id=$1', [expiredSetId])).rows,
      ).toEqual([{ set_id: expiredSetId }]);
      expect(
        (await web.query('SELECT set_id FROM quote_authorization_sets WHERE set_id=$1', [expiredSetId])).rows,
      ).toEqual([]);
      expect(
        (
          await web.query('INSERT INTO quote_issuance_confirmations(set_id) VALUES ($1) RETURNING set_id', [
            expiredSetId,
          ])
        ).rows,
      ).toEqual([]);

      const future = new Date(+now + 60000);
      const uncommitted = randomUUID();
      const client = await web.connect();
      try {
        await client.query('BEGIN');
        await client.query('SAVEPOINT before_candidate');
        await client.query(seedTimedSetSql, [uncommitted, initialSetId, future]);
        expect(
          (
            await client.query('INSERT INTO quote_issuance_confirmations(set_id) VALUES ($1) RETURNING set_id', [
              uncommitted,
            ])
          ).rows,
        ).toEqual([]);
      } finally {
        await client.query('ROLLBACK').finally(() => client.release());
      }
      const liveSetId = randomUUID();
      await seedTimedSet(liveSetId, future);
      expect(
        (await web.query('SELECT set_id FROM quote_authorization_sets WHERE set_id=$1', [liveSetId])).rows,
      ).toEqual([]);
      const confirmation = await web.query(
        'INSERT INTO quote_issuance_confirmations(set_id) VALUES ($1) RETURNING set_id,expires_at,commit_observed_at',
        [liveSetId],
      );
      expect(confirmation.rows[0]).toMatchObject({ set_id: liveSetId, expires_at: future });
      expect(+confirmation.rows[0].commit_observed_at).toBeLessThan(+future);
      expect(
        (await web.query('SELECT set_id FROM quote_authorization_sets WHERE set_id=$1', [liveSetId])).rows,
      ).toEqual([{ set_id: liveSetId }]);
      await expect(
        web.query('INSERT INTO quote_issuance_confirmations(set_id,expires_at) VALUES ($1,$2)', [expiredSetId, future]),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        web.query('DELETE FROM quote_issuance_confirmations WHERE set_id=$1', [liveSetId]),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(web.query('SELECT public.configure_quote_issuance_web_role(current_user)')).rejects.toMatchObject({
        code: '42501',
      });
      expect((await core.artwork.create(asset)).assetId).toBe(assetId);
      expect((await core.artwork.complete(authority, assetId, now)).state).toBe('QUEUED');
      expect((await core.artwork.get(authority, assetId))?.originalKey).toBe(asset.originalKey);
      expect(await core.artwork.get({ ...authority, shopId: randomUUID() }, assetId)).toBeNull();
      expect(await core.artwork.get({ ...authority, kind: 'guest', ownerHash: 'b'.repeat(64) }, assetId)).toBeNull();
      const session = await core.buyers.issueSession({
        scope: buyerScope,
        sessionId: randomUUID(),
        now,
        expiresAt: new Date(+now + 2 * 86400000),
        // The web role maintains per-visitor windows (insert, counter update, hourly purge).
        visitorKey: Buffer.alloc(32, 7),
      });
      await core.buyers.issueSession({
        scope: { ...buyerScope, ownerHash: 'c'.repeat(64) },
        sessionId: randomUUID(),
        now,
        expiresAt: new Date(+now + 2 * 86400000),
        visitorKey: Buffer.alloc(32, 7),
      });
      expect(await core.buyers.purgeVisitorAdmission(new Date(+now + 3600000))).toBe(1);
      const design = randomUUID();
      // The first design extends the unused 24-hour session to its grant through UPDATE(expires_at).
      await core.buyers.saveDesign(buyerScope, { id: design, expectedVersion: 0, value: { placements: [] }, now });
      expect((await core.buyers.getDesign(buyerScope, design, now))?.expiresAt).toEqual(new Date(+now + 2 * 86400000));
      // The web login cannot choose any other session deadline.
      await expect(
        web.query("UPDATE buyer_sessions SET expires_at=expires_at+interval '1 day' WHERE session_id=$1", [
          session.sessionId,
        ]),
      ).rejects.toMatchObject({ code: '23514' });
      await core.buyers.saveDesign(buyerScope, {
        id: design,
        expectedVersion: 1,
        value: { placements: ['updated'] },
        now,
      });
      expect((await core.buyers.getDesign(buyerScope, design, now))?.version).toBe(2);
      expect(await core.buyers.getSession({ ...buyerScope, ownerHash: 'b'.repeat(64) }, now)).toBeNull();
      const proposalId = randomUUID();
      await core.buyers.putProposal(buyerScope, {
        id: proposalId,
        requestDigest: 'b'.repeat(64),
        materialHash: 'c'.repeat(64),
        request: { groups: [] },
        candidate: {},
        expiresAt: new Date(+now + 60000),
        now,
      });
      expect((await core.buyers.getProposal(buyerScope, proposalId, now))?.id).toBe(proposalId);
      await core.buyers.reserveCommand(buyerScope, { kind: 'accept', key: 'one', requestDigest: 'a'.repeat(64), now });
      await core.buyers.linkQuote(buyerScope, {
        quoteId: fixture.quote.quoteId,
        proposalId,
        ownerBinding: ownerHash,
        requestDigest: 'a'.repeat(64),
        now,
      });
      const applicationId = randomUUID();
      await core.buyers.finishApplication(buyerScope, {
        kind: 'accept',
        key: 'one',
        requestDigest: 'a'.repeat(64),
        id: applicationId,
        quoteId: fixture.quote.quoteId,
        ownerBinding: ownerHash,
        expectedFingerprint: 'd'.repeat(64),
        now,
      });
      expect(
        (
          await core.buyers.confirmApplication(buyerScope, {
            id: applicationId,
            observedFingerprint: 'd'.repeat(64),
            now,
          })
        ).status,
      ).toBe('APPLIED');
      expect(
        (await web.query('SELECT payload FROM purchase_offer_payloads WHERE quote_id=$1', [fixture.quote.quoteId]))
          .rows[0].payload,
      ).toEqual({ groups: [] });
      // Terminal acceptance authority is writable through the restricted LOGIN,
      // while identity and terminal-state rewrites remain forbidden.
      const declineCommand = { kind: 'accept' as const, key: 'q1-runtime-decline', requestDigest: '2'.repeat(64), now };
      await core.buyers.reserveCommand(buyerScope, declineCommand);
      const declineInput = {
        shopId,
        installationGeneration: generation,
        authorizationGeneration: fixture.quote.authorizationGeneration,
        authorizationEpoch: fixture.quote.authorizationEpoch,
        idempotencyKey: declineCommand.key,
        requestDigest: '3'.repeat(64),
        buyerCommand: { ownerHash, requestDigest: declineCommand.requestDigest, now },
      };
      expect(await core.acceptedQuotes.resolveBuyerAcceptance(declineInput)).toEqual({ outcome: 'declined' });
      for (const [statement, values] of [
        [
          'UPDATE buyer_commands SET declined_at=NULL WHERE session_id=$1 AND idempotency_key=$2',
          [session.sessionId, declineCommand.key],
        ],
        [
          "UPDATE buyer_commands SET declined_at=declined_at+interval '1 second' WHERE session_id=$1 AND idempotency_key=$2",
          [session.sessionId, declineCommand.key],
        ],
        [
          'UPDATE buyer_commands SET application_id=$3 WHERE session_id=$1 AND idempotency_key=$2',
          [session.sessionId, declineCommand.key, applicationId],
        ],
      ] as const)
        await expect(web.query(statement, [...values])).rejects.toMatchObject({ code: '23514' });
      await expect(
        web.query('UPDATE buyer_commands SET idempotency_key=$3 WHERE session_id=$1 AND idempotency_key=$2', [
          session.sessionId,
          declineCommand.key,
          'rewritten',
        ]),
      ).rejects.toMatchObject({ code: '42501' });
      for (const bad of [
        { ...declineInput, buyerCommand: { ...declineInput.buyerCommand, ownerHash: 'b'.repeat(64) } },
        { ...declineInput, buyerCommand: { ...declineInput.buyerCommand, requestDigest: '4'.repeat(64) } },
        { ...declineInput, buyerCommand: { ...declineInput.buyerCommand, now: new Date(+now + 2 * 86400000) } },
        { ...declineInput, shopId: randomUUID() },
      ])
        await expect(core.acceptedQuotes.resolveBuyerAcceptance(bad)).rejects.toThrow();
      expect(await core.acceptedQuotes.resolveBuyerAcceptance(declineInput)).toEqual({ outcome: 'declined' });
      // Seed economic facts only as owner; web can read and append merchant artwork events, never reconcile.
      const purchaseId = randomUUID();
      await owner.query(
        'INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor,is_test) VALUES($1,$2,1,$3,$4,$5,100,true)',
        [purchaseId, shopId, 'gid://shopify/Order/123', now, 'USD'],
      );
      expect((await core.purchases.get(authority, purchaseId))?.originalTotalMinor).toBe('100');
      // Reproduce an already deployed installation missing the new projection's
      // identifier-only reads; use the additive delta rather than rerunning bootstrap grants.
      await owner.query(`REVOKE SELECT(shop_id,order_id) ON customer_order_erasure_fences FROM ${login},${queue}`);
      await owner.query(`REVOKE SELECT(shop_id,installation_generation) ON shop_privacy_fences FROM ${login},${queue}`);
      await expect(core.purchases.missingOrderNames(authority)).rejects.toMatchObject({ code: '42501' });
      const labelGrants = (
        await readFile(
          new URL('../../../deployment/m5-runtime/order-label-runtime-grants.sql', import.meta.url),
          'utf8',
        )
      )
        .replaceAll(':"web_role"', login)
        .replaceAll(':"worker_role"', queue);
      await owner.query(labelGrants);
      await owner.query(labelGrants);
      expect(await core.purchases.missingOrderNames(authority)).toEqual(['gid://shopify/Order/123']);
      await core.purchases.rememberOrderNames(authority, { 'gid://shopify/Order/123': '#123' });
      expect(await core.purchases.missingOrderNames(authority)).toEqual([]);
      const manifest = {
        version: 'm6-inspection-v1',
        mimeType: 'image/png',
        byteLength: 10,
        sha256: 'a'.repeat(64),
        width: 2,
        height: 2,
        previewSha256: 'b'.repeat(64),
        previewByteLength: 15,
      };
      await owner.query("UPDATE artwork_assets SET state='USABLE',manifest=$2 WHERE asset_id=$1", [assetId, manifest]);
      await owner.query('INSERT INTO purchase_bindings VALUES($1,1,$2,$3,$4,$5)', [
        shopId,
        purchaseId,
        fixture.quote.quoteId,
        fixture.authorization.setId,
        {},
      ]);
      await owner.query('INSERT INTO purchase_design_payloads VALUES($1,1,$2,$3,$4,$5,$6,NULL)', [
        shopId,
        purchaseId,
        fixture.authorization.setId,
        now,
        new Date(+now + 86400000),
        {
          version: 'm8-purchase-design-v1',
          collectedAt: now.toISOString(),
          request: {
            groups: [
              {
                group: {
                  design: {
                    placements: [{ placementId: 'front', artwork: { kind: 'revision', revisionId: assetId } }],
                  },
                },
              },
            ],
          },
          revisions: [],
        },
      ]);
      expect((await core.purchases.getAuthorizedArtwork(authority, { purchaseId, assetId }))?.originalKey).toBe(
        asset.originalKey,
      );
      expect(await core.purchases.getAuthorizedArtwork(authority, { purchaseId, assetId: randomUUID() })).toBeNull();
      await core.purchases.appendArtwork(authority, {
        purchaseId,
        expectedVersion: 0,
        groupIndex: 0,
        placementId: 'front',
        assetId,
        ownerHash,
      });
      await core.purchases.lockArtwork(authority, { purchaseId, expectedVersion: 1 });
      expect((await core.purchases.get(authority, purchaseId))?.artworkState).toBe('ARTWORK_LOCKED');

      expect(await core.purchases.list(authority, { limit: 10 })).toHaveLength(1);
      const claimToken = randomUUID();
      await owner.query(
        `INSERT INTO purchase_reconciliation_cursors(shop_id,installation_generation,watermark,window_since,window_until,page_cursor,claim_token,claim_until,next_attempt_at,last_error_class) VALUES($1,1,clock_timestamp()-interval '1 day',clock_timestamp()-interval '2 days',clock_timestamp()-interval '1 day','owned-page',$2,clock_timestamp()+interval '5 minutes',clock_timestamp()+interval '1 day','preserved')`,
        [shopId, claimToken],
      );
      const beforeCursor = (
        await owner.query('SELECT * FROM purchase_reconciliation_cursors WHERE shop_id=$1', [shopId])
      ).rows[0];
      expect(await core.purchases.reconciliationPending(authority)).toBe(false);
      await core.purchases.requestReconciliation(authority, purchaseId);
      expect(await core.purchases.reconciliationPending(authority)).toBe(true);
      expect(typeof (await core.purchases.firstOrderReadPending(authority))).toBe('boolean');
      const afterCursor = (
        await owner.query('SELECT * FROM purchase_reconciliation_cursors WHERE shop_id=$1', [shopId])
      ).rows[0];
      expect(+afterCursor.next_attempt_at).toBeLessThan(+beforeCursor.next_attempt_at);
      delete beforeCursor.next_attempt_at;
      delete afterCursor.next_attempt_at;
      expect(afterCursor).toEqual(beforeCursor);
      await expect(core.purchases.requestReconciliation(authority, randomUUID())).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(
        core.purchases.requestReconciliation({ ...authority, shopId: randomUUID() }, purchaseId),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await owner.query('UPDATE installation_generations SET deactivated_at=clock_timestamp() WHERE shop_id=$1', [
        shopId,
      ]);
      await expect(core.purchases.requestReconciliation(authority, purchaseId)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await owner.query('UPDATE installation_generations SET deactivated_at=NULL WHERE shop_id=$1', [shopId]);

      await expect(core.purchases.get({ ...authority, shopId: randomUUID() }, purchaseId)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await web.query('SELECT * FROM purchase_orders WHERE purchase_id=$1 FOR UPDATE', [purchaseId]);
      const denied = [
        'INSERT INTO quote_authorization_renewals(created_at) VALUES (DEFAULT)',
        'UPDATE quote_authorization_renewals SET material_hash=material_hash',
        'DELETE FROM quote_authorization_renewals',
        'TRUNCATE quote_authorization_renewals',
        'INSERT INTO trusted_release_records DEFAULT VALUES',
        'UPDATE trusted_release_records SET created_at=created_at',
        'DELETE FROM trusted_release_records',
        'TRUNCATE trusted_release_records',
        'INSERT INTO purchase_orders DEFAULT VALUES',
        'DELETE FROM purchase_orders',
        'UPDATE purchase_orders SET currency=currency',
        'TRUNCATE purchase_paid_facts',
        'INSERT INTO purchase_paid_facts DEFAULT VALUES',
        'UPDATE purchase_design_payloads SET payload=NULL',
        'DELETE FROM purchase_offer_payloads',
        'UPDATE buyer_sessions SET owner_hash=owner_hash',
        'UPDATE purchase_reconciliation_cursors SET claim_token=claim_token',
        'UPDATE purchase_reconciliation_cursors SET watermark=watermark',
        'SELECT claim_token FROM purchase_reconciliation_cursors',
        'INSERT INTO purchase_reconciliation_cursors DEFAULT VALUES',
        'UPDATE artwork_assets SET original_key=original_key',
        'UPDATE artwork_assets SET manifest=manifest',
        'DELETE FROM artwork_assets',
        'SELECT public.cleanup_buyer_payloads(1)',
        'SELECT public.cleanup_purchase_payloads(1)',
        `SELECT public.process_customer_privacy_inbox('${randomUUID()}')`,
        'SELECT * FROM customer_privacy_receipts',
        'DELETE FROM customer_order_erasure_fences',
        `SELECT public.read_purchase_offer_history('${shopId}',1,'${randomUUID()}','${randomUUID()}')`,
      ];
      for (const query of denied) await expect(web.query(query)).rejects.toMatchObject({ code: '42501' });
      await expect(
        web.query('UPDATE purchase_orders SET purchase_id=purchase_id WHERE purchase_id=$1', [purchaseId]),
      ).rejects.toMatchObject({ code: '23000' });
      // Installation rejects unexpected inherited/definer/economic mutation authority rather than laundering it.
      await owner.query(`GRANT ${extra} TO ${login}`);
      await expect(owner.query(script)).rejects.toThrow('unqualified_web_membership');
      await owner.query('ROLLBACK');
      await owner.query(`REVOKE ${extra} FROM ${login}`);
      await owner.query(`GRANT EXECUTE ON FUNCTION cleanup_purchase_payloads(integer) TO ${login}`);
      await expect(owner.query(script)).rejects.toThrow('unqualified_web_security_definer');
      await owner.query('ROLLBACK');
      await owner.query(`REVOKE EXECUTE ON FUNCTION cleanup_purchase_payloads(integer) FROM ${login}`);
      await owner.query(`GRANT INSERT ON purchase_paid_facts TO ${login}`);
      await expect(owner.query(script)).rejects.toThrow('unqualified_web_purchase_mutation');
      await owner.query('ROLLBACK');
      await owner.query(`REVOKE INSERT ON purchase_paid_facts FROM ${login}`);
      await owner.query(`GRANT SELECT(claim_token) ON purchase_reconciliation_cursors TO ${login}`);
      await expect(owner.query(script)).rejects.toThrow('unqualified_web_cursor_access');
      await owner.query('ROLLBACK');
      await owner.query(`REVOKE SELECT(claim_token) ON purchase_reconciliation_cursors FROM ${login}`);
      const payloadHazards = [
        {
          grant: `GRANT TRUNCATE ON purchase_artwork_events,customer_artwork_submissions TO PUBLIC`,
          revoke: `REVOKE TRUNCATE ON purchase_artwork_events,customer_artwork_submissions FROM PUBLIC`,
          probe: 'TRUNCATE purchase_artwork_events,customer_artwork_submissions',
        },
        {
          grant: `GRANT DELETE ON purchase_offer_payloads TO ${login}`,
          revoke: `REVOKE DELETE ON purchase_offer_payloads FROM ${login}`,
          probe: 'DELETE FROM purchase_offer_payloads WHERE false',
        },
        {
          grant: `GRANT UPDATE(erased_at) ON purchase_artwork_events TO ${login}`,
          revoke: `REVOKE UPDATE(erased_at) ON purchase_artwork_events FROM ${login}`,
          probe: 'UPDATE purchase_artwork_events SET erased_at=clock_timestamp() WHERE false',
        },
        {
          grant: `GRANT UPDATE(payload) ON purchase_offer_payloads TO ${login}`,
          revoke: `REVOKE UPDATE(payload) ON purchase_offer_payloads FROM ${login}`,
          probe: 'UPDATE purchase_offer_payloads SET payload=NULL WHERE false',
        },
        {
          grant: `GRANT INSERT(erased_at) ON purchase_artwork_events TO ${login}`,
          revoke: `REVOKE INSERT(erased_at) ON purchase_artwork_events FROM ${login}`,
          probe: 'INSERT INTO purchase_artwork_events(erased_at) SELECT clock_timestamp() WHERE false',
        },
        {
          grant: `GRANT INSERT(erased_at) ON purchase_offer_payloads TO ${login}`,
          revoke: `REVOKE INSERT(erased_at) ON purchase_offer_payloads FROM ${login}`,
          probe: 'INSERT INTO purchase_offer_payloads(erased_at) SELECT clock_timestamp() WHERE false',
        },
      ];
      for (const hazard of payloadHazards) {
        await owner.query(hazard.grant);
        const actualLogin = await web.connect();
        try {
          await actualLogin.query('BEGIN');
          await actualLogin.query(hazard.probe);
        } finally {
          await actualLogin.query('ROLLBACK');
          actualLogin.release();
        }
        await expect.soft(owner.query(script)).rejects.toThrow('unqualified_web_payload_mutation');
        await owner.query('ROLLBACK');
        await owner.query(hazard.revoke);
        await expect.soft(web.query(hazard.probe)).rejects.toMatchObject({ code: '42501' });
      }
      await owner.query(`ALTER ROLE ${enqueue} CREATEROLE`);
      await expect.soft(owner.query(script)).rejects.toThrow('unqualified_web_enqueue_capability');
      await owner.query('ROLLBACK');
      await owner.query(`ALTER ROLE ${enqueue} NOCREATEROLE`);
      for (const path of [
        '../../../scripts/database/artwork-runtime-grants.sql',
        '../../../scripts/database/buyer-cleanup-grants.sql',
        '../../../scripts/database/purchase-runtime-grants.sql',
      ]) {
        const other = (await readFile(new URL(path, import.meta.url), 'utf8'))
          .replaceAll('insignia_queue_consume', queue)
          .replaceAll('insignia_artwork_inspect', inspector);
        await owner.query(other);
      }
      // Merchant preview permissions are additive only after qualified existing capabilities.
      const previewScript = (
        await readFile(
          new URL('../../../deployment/m8-journey/merchant-preview-runtime-grants.sql', import.meta.url),
          'utf8',
        )
      )
        .replaceAll('insignia_runtime', login)
        .replaceAll('insignia_queue_enqueue', enqueue)
        .replaceAll('insignia_artwork_inspect', inspector);
      await expect(web.query('SELECT * FROM merchant_preview_assets')).rejects.toMatchObject({ code: '42501' });
      await owner.query(
        `CREATE ROLE ${inspectorLogin} LOGIN PASSWORD '${inspectorPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; GRANT ${inspector} TO ${inspectorLogin}`,
      );
      const inspectorAddress = new URL(target);
      inspectorAddress.username = inspectorLogin;
      inspectorAddress.password = inspectorPassword;
      inspectionWorker = new Pool({ connectionString: inspectorAddress.href, connectionTimeoutMillis: 5000 });
      await expect(inspectionWorker.query('SELECT * FROM merchant_preview_assets')).rejects.toMatchObject({
        code: '42501',
      });
      await owner.query(previewScript);
      await owner.query(previewScript);
      expect((await inspectionWorker.query('SELECT current_user')).rows[0].current_user).toBe(inspectorLogin);
      const previewId = randomUUID(),
        previewConfigId = randomUUID(),
        previewRevisionId = randomUUID();
      await core.transactions.run((tx) =>
        core.configs.createConfig(tx, {
          shopId,
          configId: previewConfigId,
          externalProductId: '42',
          draftSchemaVersion: 'm3-config-draft-v1',
          draftValue: {},
        }),
      );
      const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const objects = new Map<string, Uint8Array>();
      // Only provider storage/decoding are doubles; capture, LOGIN, triggers and revision binding are real.
      const capture = createMerchantPreviewCapture({
        store: core.merchantPreviews,
        clock: () => now,
        readImage: async () => png,
        inspect: async () => ({
          version: 'm6-inspection-v1',
          mimeType: 'image/png',
          width: 100,
          height: 100,
          originalSha256: '4c4b6a3be1314ab86138bef4314dde022e600960d8689a2c8f8631802d20dab6',
          preview: png,
          previewMimeType: 'image/png',
        }),
        storage: {
          async read({ key }) {
            const bytes = objects.get(key);
            if (!bytes) throw new ArtworkError('NOT_FOUND');
            return bytes;
          },
          async putImmutable({ key, bytes }) {
            if (objects.has(key)) throw new ArtworkError('CONFLICT');
            objects.set(key, Uint8Array.from(bytes));
          },
          async remove({ key }) {
            objects.delete(key);
          },
        },
      });
      expect(
        (await capture.capture(authority, { assetId: previewId, productId: '42', imageRevisionId: 'product_42' }))
          ?.state,
      ).toBe('USABLE');
      expect(objects.size).toBe(2);
      await core.transactions.run((tx) =>
        core.configs.createValidatedRevision(tx, {
          shopId,
          configId: previewConfigId,
          revisionId: previewRevisionId,
          mode: 'optional',
          sourceDraftVersion: '1',
          sourceInstallationGeneration: generation,
          createdByRef: 'synthetic',
          publishedValue: {
            version: 'm2-published-config-v1',
            shopId,
            productId: '42',
            revisionId: previewRevisionId,
            shopCurrency: 'USD',
            methods: [],
            placements: [],
            productionOptions: [],
            pricingRules: [],
          },
          geometry: {
            version: 'm5-geometry-v1',
            value: {
              version: 'm5-geometry-v1',
              views: [
                {
                  id: 'front',
                  image: { revisionId: 'product_42', width: 100, height: 100 },
                  variantImages: [],
                  placements: [],
                },
              ],
              steps: [],
            },
          },
          presentation: { version: 'm5-presentation-v1', labels: {} },
          previewAssets: [{ imageRevisionId: 'product_42', assetId: previewId }],
        }),
      );
      expect(
        (
          await web.query('SELECT asset_id FROM config_revision_preview_assets WHERE revision_id=$1', [
            previewRevisionId,
          ])
        ).rows,
      ).toEqual([{ asset_id: previewId }]);
      const cleanup = createDurableCore(inspectionWorker).merchantPreviews;
      const later = new Date(+now + 8 * 86400000);
      expect(await cleanup.markDeleting(previewId, later)).toBeNull(); // Referenced current assets do not expire.
      const abandonedId = randomUUID();
      await capture.capture(authority, { assetId: abandonedId, productId: '42', imageRevisionId: 'product_42' });
      expect((await cleanup.markDeleting(abandonedId, later))?.state).toBe('DELETING');
      await cleanup.finishDeleting(abandonedId, later);
      expect(
        (
          await inspectionWorker.query('SELECT state,manifest FROM merchant_preview_assets WHERE asset_id=$1', [
            abandonedId,
          ])
        ).rows,
      ).toEqual([{ state: 'DELETED', manifest: null }]);
      for (const query of [
        'UPDATE merchant_preview_assets SET manifest=manifest WHERE false',
        'UPDATE merchant_preview_assets SET collected_at=collected_at WHERE false',
        'UPDATE merchant_preview_assets SET abandon_at=abandon_at WHERE false',
        'UPDATE merchant_preview_assets SET original_key=original_key WHERE false',
        'INSERT INTO merchant_preview_assets(claim_id) SELECT NULL WHERE false',
        'DELETE FROM merchant_preview_assets WHERE false',
        'TRUNCATE merchant_preview_assets',
        'UPDATE config_revision_preview_assets SET asset_id=asset_id WHERE false',
        'DELETE FROM config_revision_preview_assets WHERE false',
      ])
        await expect(web.query(query)).rejects.toMatchObject({ code: '42501' });
      for (const query of [
        'INSERT INTO merchant_preview_assets DEFAULT VALUES',
        'UPDATE merchant_preview_assets SET claim_id=claim_id WHERE false',
        'UPDATE merchant_preview_assets SET original_key=original_key WHERE false',
        'UPDATE merchant_preview_assets SET abandon_at=abandon_at WHERE false',
        'DELETE FROM merchant_preview_assets WHERE false',
        'TRUNCATE merchant_preview_assets',
        'INSERT INTO config_revision_preview_assets DEFAULT VALUES',
        'UPDATE config_revision_preview_assets SET asset_id=asset_id WHERE false',
        'DELETE FROM config_revision_preview_assets WHERE false',
      ])
        await expect(inspectionWorker.query(query)).rejects.toMatchObject({ code: '42501' });
      // Unexpected effective privileges abort the entire additive grant transaction; none are silently revoked.
      for (const hazard of [
        {
          grant: 'GRANT SELECT ON merchant_preview_assets TO PUBLIC',
          revoke: 'REVOKE SELECT ON merchant_preview_assets FROM PUBLIC',
          error: 'unqualified_preview_public_access',
        },
        {
          grant: `GRANT UPDATE(manifest) ON merchant_preview_assets TO ${login}`,
          revoke: `REVOKE UPDATE(manifest) ON merchant_preview_assets FROM ${login}`,
          error: 'unqualified_preview_column_access',
        },
        {
          grant: `GRANT INSERT(claim_id) ON merchant_preview_assets TO ${login}`,
          revoke: `REVOKE INSERT(claim_id) ON merchant_preview_assets FROM ${login}`,
          error: 'unqualified_preview_column_access',
        },
        {
          grant: `GRANT UPDATE(claim_id) ON merchant_preview_assets TO ${inspector}`,
          revoke: `REVOKE UPDATE(claim_id) ON merchant_preview_assets FROM ${inspector}`,
          error: 'unqualified_preview_column_access',
        },
        {
          grant: `GRANT INSERT ON config_revision_preview_assets TO ${inspector}`,
          revoke: `REVOKE INSERT ON config_revision_preview_assets FROM ${inspector}`,
          error: 'unqualified_preview_column_access',
        },
        {
          grant: `GRANT TRUNCATE ON merchant_preview_assets TO ${login}`,
          revoke: `REVOKE TRUNCATE ON merchant_preview_assets FROM ${login}`,
          error: 'unqualified_preview_column_access',
        },
      ]) {
        await owner.query(hazard.grant);
        await expect(owner.query(previewScript)).rejects.toThrow(hazard.error);
        await owner.query('ROLLBACK');
        await owner.query(hazard.revoke);
      }
      await owner.query(
        `CREATE ROLE ${worker} LOGIN PASSWORD '${workerPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; GRANT ${queue} TO ${worker}`,
      );
      // Model the M5 worker baseline used by the usage ledger's installation read/row lock.
      // Existing production grants: scripts/worker/queue-roles.sql; this fixture grants only the needed subset.
      await owner.query(`GRANT SELECT ON public.shops,public.installation_generations TO ${queue}`);
      await owner.query(`GRANT UPDATE(updated_at) ON public.shops TO ${queue}`);
      await owner.query(`GRANT UPDATE(deactivated_at) ON public.installation_generations TO ${queue}`);
      const workerAddress = new URL(target);
      workerAddress.username = worker;
      workerAddress.password = workerPassword;
      purchaseWorker = new Pool({ connectionString: workerAddress.href, connectionTimeoutMillis: 5000 });
      const labelWorker = createDurableCore(new Pool({ connectionString: workerAddress.href }));
      try {
        expect(await labelWorker.purchases.missingOrderNames(authority)).toEqual([]);
        await labelWorker.purchases.rememberOrderNames(authority, { 'gid://shopify/Order/123': '#123 worker' });
        expect(
          (await owner.query('SELECT order_name FROM purchase_order_labels WHERE purchase_id=$1', [purchaseId])).rows[0]
            ?.order_name,
        ).toBe('#123 worker');
      } finally {
        await labelWorker.close();
      }
      await owner.query(script); // Requalify baseline before the separately additive lifecycle grant.
      // Qualify the additive lifecycle grant on actual LOGINs. Keep the
      // intentionally narrow worker baseline; these definers need no raw PII grants.
      const lifecycleShopId = randomUUID(),
        lifecycleDomain = `l${suffix}.myshopify.com`;
      const lifecycleProviderShopId = (BigInt(`0x${suffix.slice(0, 12)}`) + 1n).toString();
      const lifecycleInstallationId = 'gid://shopify/AppInstallation/771';
      await core.transactions.run((tx) =>
        core.tenants.createShop(tx, {
          shopId: lifecycleShopId,
          shopDomain: lifecycleDomain,
          shopifyShopId: lifecycleProviderShopId,
          externalInstallationId: lifecycleInstallationId,
        }),
      );
      const lifecycleScope = {
        shopId: lifecycleShopId,
        installationGeneration: '1',
        externalInstallationId: lifecycleInstallationId,
        capabilityDigest: randomBytes(32).toString('hex'),
      };
      await expect(core.uninstallLifecycle.reserve(lifecycleScope)).rejects.toMatchObject({ code: '42501' });
      await expect(purchaseWorker.query('SELECT * FROM uninstall_destinations')).rejects.toMatchObject({
        code: '42501',
      });
      const lifecycleGrant = (
        await readFile(new URL('../../../deployment/lifecycle/runtime-grants.sql', import.meta.url), 'utf8')
      )
        .replaceAll(':"web_role"', login)
        .replaceAll(':"worker_role"', worker);
      await owner.query(lifecycleGrant);
      expect(await core.uninstallLifecycle.reserve(lifecycleScope)).toEqual({
        state: 'prepared',
        subscriptionId: null,
      });
      expect(await core.uninstallLifecycle.dispatch(lifecycleScope)).toBe(true);
      await core.uninstallLifecycle.settle(lifecycleScope, 'gid://shopify/WebhookSubscription/772');
      expect(
        (
          await owner.query(
            'SELECT previous_state,next_state FROM uninstall_destination_events WHERE capability_digest=$1 ORDER BY event_id',
            [lifecycleScope.capabilityDigest],
          )
        ).rows,
      ).toEqual([
        { previous_state: 'prepared', next_state: 'dispatched' },
        { previous_state: 'dispatched', next_state: 'registered' },
      ]);
      const lifecycleBody = Buffer.from(
        JSON.stringify({ id: lifecycleProviderShopId, myshopify_domain: lifecycleDomain }),
      );
      const lifecycleSecret = 'synthetic-lifecycle-acl-secret';
      const lifecycleDelivery = verifyShopifyWebhook(
        lifecycleBody,
        {
          'x-shopify-topic': 'app/uninstalled',
          'x-shopify-shop-domain': lifecycleDomain,
          'x-shopify-api-version': '2026-07',
          'x-shopify-webhook-id': randomUUID(),
          'x-shopify-triggered-at': new Date().toISOString(),
          'x-shopify-hmac-sha256': createHmac('sha256', lifecycleSecret).update(lifecycleBody).digest('base64'),
        },
        [lifecycleSecret],
      );
      const lifecycleReceipt = await core.webhooks.receive({
        ...lifecycleDelivery,
        uninstallCapabilityDigest: lifecycleScope.capabilityDigest,
      });
      expect(
        (
          await owner.query('SELECT capability_digest FROM uninstall_delivery_authority WHERE inbox_id=$1', [
            lifecycleReceipt.id,
          ])
        ).rows,
      ).toEqual([{ capability_digest: lifecycleScope.capabilityDigest }]);
      const lifecycleWorkerCore = createDurableCore(purchaseWorker);
      expect(await lifecycleWorkerCore.uninstallPrivacy.status()).toMatchObject({
        blockedReceiptCount: 0,
        recoveryDecisionCount: 0,
      });
      expect(await lifecycleWorkerCore.uninstallPrivacy.recoverPending(1)).toBe(0);
      expect(await lifecycleWorkerCore.uninstallLifecycle.coverGenericCleanup(1)).toBe(0);
      for (const query of [
        'SELECT public.uninstall_privacy_status()',
        'SELECT public.recover_pending_uninstall_privacy(1)',
        'SELECT public.cover_generic_uninstall_cleanup(1)',
      ])
        await expect(web.query(query)).rejects.toMatchObject({ code: '42501' });
      // Successor decisions are reached only through recover_pending_uninstall_privacy.
      for (const runtime of [web, purchaseWorker])
        for (const query of [
          'SELECT * FROM shop_privacy_successor_decisions',
          'INSERT INTO shop_privacy_successor_decisions DEFAULT VALUES',
          "SELECT public.recover_successor_shop_privacy('00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-000000000000')",
          "SELECT public.shop_redact_follows_uninstall('00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-000000000000','missing',2)",
        ])
          await expect(runtime.query(query)).rejects.toMatchObject({ code: '42501' });
      // Migration 88 counts these rows before it erases a shop. Only the intake's own function may add one.
      for (const runtime of [web, purchaseWorker, inspectionWorker])
        for (const query of [
          'INSERT INTO generic_uninstall_scopes DEFAULT VALUES',
          'UPDATE generic_uninstall_scopes SET generation_ceiling=generation_ceiling WHERE false',
          'DELETE FROM generic_uninstall_scopes WHERE false',
          'TRUNCATE generic_uninstall_scopes CASCADE',
        ])
          await expect(runtime.query(query)).rejects.toMatchObject({ code: '42501' });
      for (const runtime of [purchaseWorker, inspectionWorker])
        await expect(
          runtime.query("SELECT public.snapshot_generic_uninstall_scope('00000000-0000-0000-0000-000000000000')"),
        ).rejects.toMatchObject({ code: '42501' });
      expect(
        (
          await owner.query(`SELECT r.rolname,has_function_privilege(r.oid,f.oid,'EXECUTE') AS snapshot,
              has_table_privilege(r.oid,t.oid,'INSERT,UPDATE,DELETE,TRUNCATE')
                OR has_any_column_privilege(r.oid,t.oid,'INSERT,UPDATE') AS writes
            FROM pg_roles r, pg_class t, pg_proc f
            WHERE t.oid='public.generic_uninstall_scopes'::regclass
              AND f.oid='public.snapshot_generic_uninstall_scope(uuid)'::regprocedure
              AND NOT r.rolsuper AND r.rolname !~ '^pg_' AND r.oid<>t.relowner
              AND (has_function_privilege(r.oid,f.oid,'EXECUTE')
                OR has_table_privilege(r.oid,t.oid,'INSERT,UPDATE,DELETE,TRUNCATE')
                OR has_any_column_privilege(r.oid,t.oid,'INSERT,UPDATE'))`)
        ).rows,
      ).toEqual([{ rolname: login, snapshot: true, writes: false }]);
      for (const runtime of [web, purchaseWorker])
        for (const query of [
          'UPDATE uninstall_destinations SET shop_id=shop_id WHERE false',
          'UPDATE uninstall_destinations SET capability_digest=capability_digest WHERE false',
          'DELETE FROM uninstall_destinations WHERE false',
          'INSERT INTO uninstall_destination_events DEFAULT VALUES',
          'UPDATE uninstall_destination_events SET next_state=next_state WHERE false',
          'DELETE FROM uninstall_destination_events WHERE false',
          'UPDATE uninstall_delivery_authority SET capability_digest=capability_digest WHERE false',
          'DELETE FROM uninstall_delivery_authority WHERE false',
          'INSERT INTO uninstall_privacy_scopes DEFAULT VALUES',
          'UPDATE uninstall_privacy_scopes SET generation_ceiling=generation_ceiling WHERE false',
          'INSERT INTO uninstall_privacy_recoveries DEFAULT VALUES',
        ])
          await expect(runtime.query(query)).rejects.toMatchObject({ code: '42501' });
      await expect(
        purchaseWorker.query('INSERT INTO uninstall_delivery_authority DEFAULT VALUES'),
      ).rejects.toMatchObject({ code: '42501' });

      for (const query of [
        'SELECT original_key FROM artwork_assets',
        'SELECT * FROM buyer_sessions',
        'SELECT private_envelope FROM signing_keys',
      ])
        await expect(purchaseWorker.query(query)).rejects.toMatchObject({ code: '42501' });
      expect(
        (await owner.query("SELECT to_regclass('public.m9_usage_delivery_attempts') AS relation")).rows[0].relation,
      ).toBeNull();
      // The local ledger is not activated for any deployed runtime role.
      for (const runtime of [web, purchaseWorker, inspectionWorker])
        for (const query of [
          'SELECT * FROM customer_order_erasure_fences',
          'SELECT source_inbox_id FROM customer_order_erasure_fences',
          'SELECT * FROM shop_privacy_fences',
          'SELECT source_inbox_id FROM shop_privacy_fences',
          'INSERT INTO customer_order_erasure_fences DEFAULT VALUES',
          'DELETE FROM shop_privacy_fences WHERE false',
          'SELECT * FROM m5_restoration_no_dispatch_consumptions',
          'INSERT INTO m5_restoration_no_dispatch_consumptions DEFAULT VALUES',
          'UPDATE m5_restoration_no_dispatch_consumptions SET receipt_digest=receipt_digest WHERE false',
          'DELETE FROM m5_restoration_no_dispatch_consumptions WHERE false',
          'TRUNCATE m5_restoration_no_dispatch_consumptions',
          'SELECT * FROM m9_usage_delivery_intents',
          'INSERT INTO m9_usage_delivery_intents DEFAULT VALUES',
          'UPDATE m9_usage_delivery_intents SET idempotency_key=idempotency_key WHERE false',
          'DELETE FROM m9_usage_delivery_intents WHERE false',
          'TRUNCATE m9_usage_delivery_intents',
          'SELECT * FROM m9_order_usage',
          'INSERT INTO m9_order_usage DEFAULT VALUES',
          'UPDATE m9_order_usage SET history_policy_hash=history_policy_hash WHERE false',
          'DELETE FROM m9_order_usage WHERE false',
          'TRUNCATE m9_order_usage',
        ])
          await expect(runtime.query(query)).rejects.toMatchObject({ code: '42501' });
      expect(
        (
          await owner.query(
            "SELECT has_column_privilege($1,'artwork_assets','original_key','SELECT') AS original,has_table_privilege($1,'buyer_sessions','SELECT') AS buyer,has_column_privilege($1,'signing_keys','private_envelope','SELECT') AS signing",
            [queue],
          )
        ).rows[0],
      ).toEqual({ original: false, buyer: false, signing: false });
      expect(session.sessionId).toBeTruthy();
      // Explicit extra qualification on an owned SCRAM fixture, never a native
      // rotation command. Wrong-password rejection prevents trust-auth false proof.
      if (process.env.CREDENTIAL_RECONNECT_TEST === '1') {
        const credentialOwner = owner;
        const authority = async () =>
          (
            await credentialOwner.query(`SELECT jsonb_build_object(
              'roles',(SELECT jsonb_agg(to_jsonb(r) ORDER BY rolname) FROM pg_roles r),
              'memberships',(SELECT jsonb_agg(to_jsonb(m) ORDER BY roleid,member) FROM pg_auth_members m),
              'tables',(SELECT jsonb_agg(jsonb_build_array(oid,relowner,relacl) ORDER BY oid) FROM pg_class WHERE relnamespace='public'::regnamespace),
              'columns',(SELECT jsonb_agg(jsonb_build_array(attrelid,attnum,attacl) ORDER BY attrelid,attnum) FROM pg_attribute WHERE attrelid IN (SELECT oid FROM pg_class WHERE relnamespace='public'::regnamespace)),
              'functions',(SELECT jsonb_agg(jsonb_build_array(oid,proowner,proacl,proconfig) ORDER BY oid) FROM pg_proc WHERE pronamespace='public'::regnamespace)
            ) AS value`)
          ).rows[0].value;
        const retained = async () => {
          const values: unknown[] = [];
          for (const table of [
            'shops',
            'installation_generations',
            'accepted_quotes',
            'config_revisions',
            'purchase_orders',
            'purchase_bindings',
            'purchase_lines',
            'purchase_paid_facts',
            'uninstall_destinations',
            'uninstall_delivery_authority',
          ])
            values.push(
              (
                await credentialOwner.query(
                  `SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) AS value FROM public.${table} t`,
                )
              ).rows[0].value,
            );
          return values;
        };
        const beforeRights = await authority(),
          beforeFacts = await retained();
        for (const consumer of [
          {
            role: login,
            password: webPassword,
            runtime: web,
            drained: () => {
              web = undefined;
            },
            read: async (pool: Pool) => {
              const fresh = createDurableCore(pool);
              return fresh.transactions.run((tx) => fresh.methodCatalog.list(tx, shopId));
            },
          },
          {
            role: worker,
            password: workerPassword,
            runtime: purchaseWorker,
            drained: () => {
              purchaseWorker = undefined;
            },
            read: (pool: Pool) => createDurableCore(pool).uninstallPrivacy.status(),
          },
          {
            role: inspectorLogin,
            password: inspectorPassword,
            runtime: inspectionWorker,
            drained: () => {
              inspectionWorker = undefined;
            },
            read: (pool: Pool) => createDurableCore(pool).artwork.selectPending(1, now),
          },
        ]) {
          const addressFor = (password: string) => {
            const address = new URL(target);
            address.username = consumer.role;
            address.password = password;
            return address.href;
          };
          const rejected = async (password: string) => {
            const fresh = new Pool({ connectionString: addressFor(password), connectionTimeoutMillis: 1500 });
            try {
              await expect(fresh.query('SELECT current_user')).rejects.toMatchObject({ code: '28P01' });
            } finally {
              await fresh.end();
            }
          };
          await rejected(randomBytes(32).toString('hex'));
          const originalRead = await consumer.read(consumer.runtime);
          const established = await consumer.runtime.connect();
          const originalPid = (await established.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
          const replacement = randomBytes(32).toString('hex');
          let held = true;
          try {
            await owner.query(`ALTER ROLE ${consumer.role} PASSWORD '${replacement}'`);
            // Password replacement does not revoke already authenticated sessions:
            // a real cutover must drain/restart them, not infer revocation.
            expect((await established.query('SELECT pg_backend_pid() AS pid')).rows[0].pid).toBe(originalPid);
            await rejected(consumer.password);
            established.release(true);
            held = false;
            await consumer.runtime.end(); // Drain every old-auth connection before replacement.
            consumer.drained();
            const fresh = new Pool({ connectionString: addressFor(replacement), connectionTimeoutMillis: 1500 });
            try {
              expect((await fresh.query('SELECT current_user')).rows[0].current_user).toBe(consumer.role);
              expect(await consumer.read(fresh)).toEqual(originalRead);
              await expect(fresh.query('TRUNCATE public.trusted_release_records')).rejects.toMatchObject({
                code: '42501',
              });
            } finally {
              await fresh.end();
            }
          } finally {
            if (held) established.release(true);
            await owner.query(`ALTER ROLE ${consumer.role} PASSWORD '${consumer.password}'`);
          }
          await rejected(replacement);
          const rollback = new Pool({ connectionString: addressFor(consumer.password), connectionTimeoutMillis: 1500 });
          try {
            expect(await consumer.read(rollback)).toEqual(originalRead);
          } finally {
            await rollback.end();
          }
          expect(await authority()).toEqual(beforeRights);
          expect(await retained()).toEqual(beforeFacts);
        }
      }
    } finally {
      await inspectionWorker?.end();
      await purchaseWorker?.end();
      await web?.end();
      if (ownerDb) await ownerDb.destroy();
      else await owner?.end();
      if (created) await admin.query(`DROP DATABASE ${name}`);
      for (const role of [worker, inspectorLogin, login, queue, inspector, extra, enqueue])
        await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    }
  },
  30000,
);
