/**
 * Prints the SQL that removes purchase rows first discovery stored for orders created before the shop's first
 * installation (#818 follow-up). The repository now skips such an order whenever it has no binding (§6.5), so the
 * rows it stored earlier are removed to match. Run it once, as the schema owner, through psql in the database
 * container, after the fix is deployed.
 *
 * Usage: pre-install-purchase-removal.mts --shop <shop id> --row <purchase id>,<order number>,<exception>,<observations>,<refunds> [--row …] [--dry-run]
 *
 * Each --row names one purchase exactly and states what it must still look like: the exception on every
 * observation, and how many observations and Shopify refund facts it has. Inside one transaction, under each
 * order's reconciliation lock and a 5 s lock_timeout, the SQL refuses unless every named row
 * - belongs to the shop and order, was created before the shop's first installation and has no binding, lines,
 *   design payload, paid fact, artwork event, usage, customer artwork grant or notification;
 * - has exactly the stated observations (all with the stated exception) and refund facts;
 * - is not named by a customer privacy request or order erasure fence, on a shop without a privacy fence.
 * It then deletes the order's label, observations, refund facts and order row. The three immutability triggers
 * involved are disabled only inside that transaction, and the deleted counts are checked before COMMIT.
 * Foreign keys stay enforced, so a reference the guard missed aborts the delete. The summary lines show the
 * shop's purchase count and the named rows' counts before, inside and after the transaction.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type RemovalRow = {
  purchaseId: string;
  orderNumber: string;
  exception: string;
  observations: number;
  refunds: number;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseRow(value: string): RemovalRow {
  const parts = value.split(',');
  const [purchaseId = '', orderNumber = '', exception = '', observations = '', refunds = ''] = parts;
  if (parts.length !== 5) throw new Error(`--row needs 5 comma-separated fields: ${value}`);
  if (!uuid.test(purchaseId)) throw new Error(`Not a purchase id: ${purchaseId}`);
  if (!/^[1-9][0-9]{0,19}$/.test(orderNumber)) throw new Error(`Not an order number: ${orderNumber}`);
  if (!/^[A-Z][A-Z_]{0,63}$/.test(exception)) throw new Error(`Not an exception code: ${exception}`);
  if (!/^[1-9][0-9]{0,2}$/.test(observations)) throw new Error(`Observations must be 1-999: ${observations}`);
  if (!/^(0|[1-9][0-9]{0,2})$/.test(refunds)) throw new Error(`Refunds must be 0-999: ${refunds}`);
  return { purchaseId, orderNumber, exception, observations: Number(observations), refunds: Number(refunds) };
}

const TRIGGERS = [
  ['purchase_observations', 'purchase_observations_immutable'],
  ['purchase_refund_facts', 'purchase_refunds_immutable'],
  ['purchase_orders', 'purchase_orders_immutable'],
] as const;

// Tables that must hold nothing for a named purchase: the purchase was never bound or used.
const UNREFERENCED = [
  'purchase_bindings',
  'purchase_lines',
  'purchase_design_payloads',
  'purchase_paid_facts',
  'purchase_artwork_events',
  'm9_order_usage',
  'm9_usage_delivery_intents',
  'customer_artwork_grants',
  'customer_artwork_notifications',
] as const;

export function removalSql({ shop, rows, dryRun = false }: { shop: string; rows: RemovalRow[]; dryRun?: boolean }) {
  if (!uuid.test(shop)) throw new Error(`Not a shop id: ${shop}`);
  if (rows.length < 1 || rows.length > 50) throw new Error('Name between 1 and 50 rows');
  if (new Set(rows.map((row) => row.purchaseId)).size !== rows.length) throw new Error('A purchase id is repeated');
  if (new Set(rows.map((row) => row.orderNumber)).size !== rows.length) throw new Error('An order number is repeated');
  // Every value below passed the patterns above, so it is a literal with no quote or backslash.
  const ids = `ARRAY[${rows.map((row) => `'${row.purchaseId}'`).join(',')}]::uuid[]`;
  const targets = rows
    .map(
      (row) =>
        `('${row.purchaseId}'::uuid,'gid://shopify/Order/${row.orderNumber}','${row.exception}',${row.observations},${row.refunds})`,
    )
    .join(',\n    ');
  const triggerRows = `(tgrelid::regclass::text,tgname) IN (${TRIGGERS.map(([table, trigger]) => `('${table}','${trigger}')`).join(',')})`;
  const total = (field: 'observations' | 'refunds') => rows.reduce((sum, row) => sum + row[field], 0);
  const summary = (phase: string) =>
    `SELECT format('${phase}|shop_purchase_orders=%s|orders=%s|observations=%s|refund_facts=%s|labels=%s',
  (SELECT count(*) FROM public.purchase_orders WHERE shop_id='${shop}'),
  (SELECT count(*) FROM public.purchase_orders WHERE purchase_id=ANY(${ids})),
  (SELECT count(*) FROM public.purchase_observations WHERE purchase_id=ANY(${ids})),
  (SELECT count(*) FROM public.purchase_refund_facts WHERE purchase_id=ANY(${ids})),
  (SELECT count(*) FROM public.purchase_order_labels WHERE purchase_id=ANY(${ids})));`;
  const guard = `DO $removal$
DECLARE
  target record;
  stored public.purchase_orders%ROWTYPE;
  first_activation timestamptz;
  n bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM public.shop_privacy_fences WHERE shop_id='${shop}') THEN
    RAISE EXCEPTION 'removal guard: shop % has a privacy fence', '${shop}';
  END IF;
  SELECT min(activated_at) INTO first_activation FROM public.installation_generations WHERE shop_id='${shop}';
  IF first_activation IS NULL THEN RAISE EXCEPTION 'removal guard: shop % has no installation', '${shop}'; END IF;
  FOR target IN SELECT * FROM (VALUES
    ${targets}
  ) AS t(purchase_id, order_id, exception, observations, refunds) ORDER BY order_id LOOP
    -- The lock reconcile() takes for this order, so no re-read interleaves.
    PERFORM pg_advisory_xact_lock(hashtextextended('${shop}:' || target.order_id, 0));
    SELECT * INTO stored FROM public.purchase_orders WHERE purchase_id=target.purchase_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'removal guard: % is not stored', target.purchase_id; END IF;
    IF stored.shop_id<>'${shop}' OR stored.order_id<>target.order_id THEN
      RAISE EXCEPTION 'removal guard: % is not that shop and order', target.purchase_id;
    END IF;
    IF stored.order_created_at>=first_activation THEN
      RAISE EXCEPTION 'removal guard: % was created after the first installation', target.purchase_id;
    END IF;
    ${UNREFERENCED.map(
      (table) => `IF EXISTS (SELECT 1 FROM public.${table} WHERE purchase_id=target.purchase_id) THEN
      RAISE EXCEPTION 'removal guard: % has ${table}', target.purchase_id;
    END IF;`,
    ).join('\n    ')}
    IF EXISTS (SELECT 1 FROM public.customer_privacy_order_links WHERE order_id=target.order_id)
      OR EXISTS (SELECT 1 FROM public.customer_order_erasure_fences WHERE shop_id='${shop}' AND order_id=target.order_id) THEN
      RAISE EXCEPTION 'removal guard: % is named by a customer privacy request', target.purchase_id;
    END IF;
    SELECT count(*) INTO n FROM public.purchase_observations WHERE purchase_id=target.purchase_id;
    IF n<>target.observations THEN
      RAISE EXCEPTION 'removal guard: % has % observations, expected %', target.purchase_id, n, target.observations;
    END IF;
    IF EXISTS (SELECT 1 FROM public.purchase_observations WHERE purchase_id=target.purchase_id
      AND exception IS DISTINCT FROM target.exception) THEN
      RAISE EXCEPTION 'removal guard: % has an observation without %', target.purchase_id, target.exception;
    END IF;
    SELECT count(*) INTO n FROM public.purchase_refund_facts WHERE purchase_id=target.purchase_id;
    IF n<>target.refunds THEN
      RAISE EXCEPTION 'removal guard: % has % refund facts, expected %', target.purchase_id, n, target.refunds;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_trigger WHERE ${triggerRows} AND tgenabled='O')<>${TRIGGERS.length} THEN
    RAISE EXCEPTION 'removal guard: an immutability trigger is not in its normal state';
  END IF;

  -- Owner-only, transactional: other sessions never see the triggers disabled.
  ${TRIGGERS.map(([table, trigger]) => `ALTER TABLE public.${table} DISABLE TRIGGER ${trigger};`).join('\n  ')}
  DELETE FROM public.purchase_order_labels WHERE shop_id='${shop}' AND purchase_id=ANY(${ids});
  DELETE FROM public.purchase_observations WHERE shop_id='${shop}' AND purchase_id=ANY(${ids});
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n<>${total('observations')} THEN RAISE EXCEPTION 'removal post-guard: deleted % observations', n; END IF;
  DELETE FROM public.purchase_refund_facts WHERE shop_id='${shop}' AND purchase_id=ANY(${ids});
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n<>${total('refunds')} THEN RAISE EXCEPTION 'removal post-guard: deleted % refund facts', n; END IF;
  DELETE FROM public.purchase_orders WHERE shop_id='${shop}' AND purchase_id=ANY(${ids});
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n<>${rows.length} THEN RAISE EXCEPTION 'removal post-guard: deleted % orders', n; END IF;
  ${TRIGGERS.map(([table, trigger]) => `ALTER TABLE public.${table} ENABLE TRIGGER ${trigger};`).join('\n  ')}
  IF (SELECT count(*) FROM pg_trigger WHERE ${triggerRows} AND tgenabled='O')<>${TRIGGERS.length} THEN
    RAISE EXCEPTION 'removal post-guard: an immutability trigger was not restored';
  END IF;
END $removal$;`;
  return [
    '\\set ON_ERROR_STOP 1',
    'BEGIN;',
    "SET LOCAL lock_timeout = '5s';",
    summary('before'),
    guard,
    summary('inside'),
    dryRun ? 'ROLLBACK;' : 'COMMIT;',
    summary('after'),
    '',
  ].join('\n');
}

const USAGE =
  'Usage: pre-install-purchase-removal.mts --shop <shop id> --row <purchase id>,<order number>,<exception>,<observations>,<refunds> [--row …] [--dry-run]';

export function parseArguments(args: string[]) {
  let shop: string | undefined;
  const rows: RemovalRow[] = [];
  let dryRun = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--shop' && value && !value.startsWith('-') && shop === undefined) {
      shop = value;
      index++;
    } else if (arg === '--row' && value && !value.startsWith('-')) {
      rows.push(parseRow(value));
      index++;
    } else throw new Error(USAGE);
  }
  if (!shop || !rows.length) throw new Error(USAGE);
  return { shop, rows, dryRun };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const input = parseArguments(process.argv.slice(2));
    process.stdout.write(removalSql(input));
    console.error(
      `${input.dryRun ? 'SQL for a dry run removing' : 'SQL to remove'} ${input.rows.length} pre-install purchases of shop ${input.shop}`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(error instanceof Error && error.message === USAGE ? 2 : 1);
  }
}
