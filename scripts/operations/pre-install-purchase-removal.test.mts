import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArguments, parseRow, type RemovalRow, removalSql } from './pre-install-purchase-removal.mts';

const script = fileURLToPath(new URL('./pre-install-purchase-removal.mts', import.meta.url));
const shop = '8de0be02-0000-4000-8000-000000000001';
const row = (purchaseId: string, orderNumber: string, exception = 'AUTHORIZATION_HISTORY_UNAVAILABLE', refunds = 0) =>
  ({ purchaseId, orderNumber, exception, observations: 1, refunds }) satisfies RemovalRow;

test('rows are parsed strictly, so no input can reach the SQL as anything but a literal', () => {
  assert.deepEqual(
    parseRow('f37a3f10-e780-4582-9d9d-cbe039c83936,7518816403739,AUTHORIZATION_HISTORY_UNAVAILABLE,1,0'),
    {
      purchaseId: 'f37a3f10-e780-4582-9d9d-cbe039c83936',
      orderNumber: '7518816403739',
      exception: 'AUTHORIZATION_HISTORY_UNAVAILABLE',
      observations: 1,
      refunds: 0,
    },
  );
  for (const [value, error] of [
    ['f37a3f10-e780-4582-9d9d-cbe039c83936,7518816403739,AUTHORIZATION_HISTORY_UNAVAILABLE,1', /5 comma-separated/],
    ["f37a3f10-e780-4582-9d9d-cbe039c83936',1,A,1,0", /Not a purchase id/],
    ['F37A3F10-E780-4582-9D9D-CBE039C83936,1,A,1,0', /Not a purchase id/],
    ['f37a3f10-e780-4582-9d9d-cbe039c83936,0123,A,1,0', /Not an order number/],
    ['f37a3f10-e780-4582-9d9d-cbe039c83936,gid://shopify/Order/1,A,1,0', /Not an order number/],
    ["f37a3f10-e780-4582-9d9d-cbe039c83936,1,A'||x,1,0", /Not an exception code/],
    ['f37a3f10-e780-4582-9d9d-cbe039c83936,1,a,1,0', /Not an exception code/],
    ['f37a3f10-e780-4582-9d9d-cbe039c83936,1,A,0,0', /Observations must be/],
    ['f37a3f10-e780-4582-9d9d-cbe039c83936,1,A,1,-1', /Refunds must be/],
  ] as const)
    assert.throws(() => parseRow(value), error, value);
});

test('the shop, the row count and repeated rows are refused before any SQL', () => {
  const one = row('f37a3f10-e780-4582-9d9d-cbe039c83936', '1');
  assert.throws(() => removalSql({ shop: `${shop}'`, rows: [one] }), /Not a shop id/);
  assert.throws(() => removalSql({ shop, rows: [] }), /between 1 and 50/);
  assert.throws(() => removalSql({ shop, rows: [one, { ...one, orderNumber: '2' }] }), /purchase id is repeated/);
  assert.throws(
    () => removalSql({ shop, rows: [one, { ...one, purchaseId: 'f37a3f10-e780-4582-9d9d-cbe039c83937' }] }),
    /order number is repeated/,
  );
});

test('the removal is one guarded transaction; a dry run rolls the same transaction back', () => {
  const rows = [row('f37a3f10-e780-4582-9d9d-cbe039c83936', '1'), row('cd4be74e-ec95-4551-b8a4-f5c165123dcb', '2')];
  const apply = removalSql({ shop, rows });
  const lines = apply.split('\n');
  assert.deepEqual(lines.slice(0, 3), ['\\set ON_ERROR_STOP 1', 'BEGIN;', "SET LOCAL lock_timeout = '5s';"]);
  assert.equal(apply.match(/^(?:BEGIN|COMMIT|ROLLBACK);$/gm)?.join(), 'BEGIN;,COMMIT;');
  // Rows are named exactly; no delete selects by anything but the named ids and the shop.
  for (const statement of apply.match(/DELETE FROM [^;]+;/g) ?? [])
    assert.match(
      statement,
      new RegExp(
        `WHERE shop_id='${shop}' AND purchase_id=ANY\\(ARRAY\\['${rows[0]?.purchaseId}','${rows[1]?.purchaseId}'\\]::uuid\\[\\]\\);$`,
      ),
    );
  assert.equal(apply.match(/DELETE FROM/g)?.length, 4);
  assert.equal(apply.match(/DISABLE TRIGGER/g)?.length, 3);
  assert.equal(apply.match(/ENABLE TRIGGER/g)?.length, 3);
  assert.equal(removalSql({ shop, rows, dryRun: true }), apply.replace(/^COMMIT;$/m, 'ROLLBACK;'));
});

test('the command prints only SQL on stdout and refuses unknown or incomplete arguments', () => {
  const rowArg = 'f37a3f10-e780-4582-9d9d-cbe039c83936,1,AUTHORIZATION_HISTORY_UNAVAILABLE,1,0';
  const ok = spawnSync(process.execPath, [script, '--shop', shop, '--row', rowArg, '--dry-run'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, removalSql(parseArguments(['--shop', shop, '--row', rowArg, '--dry-run'])));
  assert.match(ok.stderr, /dry run removing 1 pre-install purchases/);
  for (const args of [
    [],
    ['--shop', shop],
    ['--row', rowArg],
    ['--shop', shop, '--row'],
    ['--shop', shop, '--shop', shop, '--row', rowArg],
    ['--shop', shop, '--row', rowArg, '--commit'],
    ['--shop', '--row', rowArg],
  ]) {
    const refused = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(refused.status, 2, JSON.stringify(args));
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, /Usage: /);
  }
  const invalid = spawnSync(process.execPath, [script, '--shop', shop, '--row', 'x,1,A,1,0'], { encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /Not a purchase id/);
});

// Real PostgreSQL rehearsal with made-up rows shaped like the production ones: nine unbound orders with one
// AUTHORIZATION_HISTORY_UNAVAILABLE observation and one with UNSUPPORTED_ORDER_EDIT and two refund facts, all
// created before the shop's first installation and labelled; plus rows that must stay.
const database = process.env.DATABASE_URL;
const pgBin = (name: string) => (process.env.INSIGNIA_PG_BIN ? join(process.env.INSIGNIA_PG_BIN, name) : name);
test('on PostgreSQL the removal deletes exactly the named rows and refuses any mismatch', {
  skip: !database && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 120_000,
}, () => {
  assert.ok(database, 'DATABASE_URL is required');
  const psql = (input: string) =>
    spawnSync(pgBin('psql'), ['-X', '-At', '-v', 'ON_ERROR_STOP=1', '-d', database], { input, encoding: 'utf8' });
  const run = (input: string) => {
    const result = psql(input);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const activation = '2026-11-23T18:06:06.431Z';
  const created = [
    '2026-10-14T20:03:04Z',
    '2026-10-15T10:31:01Z',
    '2026-10-17T10:11:40Z',
    '2026-11-07T19:35:34Z',
    '2026-11-09T18:03:37Z',
    '2026-11-10T20:49:41Z',
    '2026-11-11T09:35:22Z',
    '2026-11-11T23:49:09Z',
    '2026-11-13T20:11:21Z',
  ];
  let orderSeed = 9_100_000_000_000 + Math.floor(Math.random() * 1_000_000) * 1000;
  /** One shop shaped like production: returns the ten removal rows and the rows that must stay. */
  const seed = () => {
    const shopId = randomUUID();
    const purchase = (orderCreatedAt: string, exception: string, refunds = 0, label = true) => {
      const purchaseId = randomUUID();
      const orderNumber = String(++orderSeed);
      const order = `gid://shopify/Order/${orderNumber}`;
      run(`INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor,is_test)
          VALUES('${purchaseId}','${shopId}',1,'${order}','${orderCreatedAt}','EUR',2500,true);
        INSERT INTO purchase_observations VALUES('${randomUUID()}','${shopId}',1,'${purchaseId}','${orderCreatedAt}','2026-11-23T18:06:23Z','${'a'.repeat(64)}','PAID',NULL,'${exception}');
        ${Array.from(
          { length: refunds },
          (_, index) =>
            `INSERT INTO purchase_refund_facts VALUES('${shopId}',1,'${purchaseId}','gid://shopify/Refund/${orderNumber}${index}','2026-10-01T00:00:00Z','EUR',100,'[]');`,
        ).join('\n')}
        ${label ? `INSERT INTO purchase_order_labels(shop_id,purchase_id,order_name) VALUES('${shopId}','${purchaseId}','#T${orderNumber}');` : ''}`);
      return { purchaseId, orderNumber, exception, observations: 1, refunds } satisfies RemovalRow;
    };
    run(`BEGIN;
      INSERT INTO shops(shop_id,shop_domain,current_generation) VALUES('${shopId}','${shopId}.example.test',1);
      INSERT INTO installation_generations(shop_id,generation,activated_at) VALUES('${shopId}',1,'${activation}');
      COMMIT;`);
    const rows = [
      ...created.map((at) => purchase(at, 'AUTHORIZATION_HISTORY_UNAVAILABLE')),
      purchase('2026-09-29T01:18:25Z', 'UNSUPPORTED_ORDER_EDIT', 2),
    ];
    // Stays: an unknown quote on an order the installation saw created, and an unlabelled later order.
    const kept = [
      purchase('2026-11-24T09:00:00Z', 'AUTHORIZATION_HISTORY_UNAVAILABLE'),
      purchase('2026-11-25T09:00:00Z', 'CHECKOUT_ENFORCEMENT_UNVERIFIED', 1, false),
    ];
    return { shopId, rows, kept };
  };
  const summary = (output: string) => output.split('\n').filter((line) => line.includes('|shop_purchase_orders='));
  const state = (shopId: string) =>
    run(`SELECT format('%s|%s|%s|%s', (SELECT count(*) FROM purchase_orders WHERE shop_id='${shopId}'),
      (SELECT count(*) FROM purchase_observations WHERE shop_id='${shopId}'),
      (SELECT count(*) FROM purchase_refund_facts WHERE shop_id='${shopId}'),
      (SELECT count(*) FROM purchase_order_labels WHERE shop_id='${shopId}'));`);
  const triggersEnabled = () =>
    run(`SELECT count(*) FROM pg_trigger WHERE tgenabled='O' AND (tgrelid::regclass::text,tgname) IN
      (('purchase_orders','purchase_orders_immutable'),('purchase_observations','purchase_observations_immutable'),
       ('purchase_refund_facts','purchase_refunds_immutable'));`);
  const refused = (shopId: string, rows: RemovalRow[], error: RegExp) => {
    const before = state(shopId);
    const result = psql(removalSql({ shop: shopId, rows }));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
    assert.equal(state(shopId), before, 'a refused removal changes nothing');
    assert.equal(triggersEnabled(), '3');
  };
  // Fixture-only shortcut: privacy and payment rows whose real producers need a whole receipt chain.
  const unchecked = (statement: string) =>
    run(`BEGIN; SET LOCAL session_replication_role = replica; ${statement} COMMIT;`);

  const { shopId, rows, kept } = seed();
  const other = seed();
  const [first, , , , , , , , last, parked] = rows as [RemovalRow, ...RemovalRow[]] & { 9: RemovalRow };
  assert.ok(first && last && parked && kept[0]);
  // Each mismatch aborts the whole removal, even when only the last named row is wrong.
  refused(
    shopId,
    [...rows.slice(0, 9), { ...parked, exception: 'AUTHORIZATION_HISTORY_UNAVAILABLE' }],
    /has an observation without AUTHORIZATION_HISTORY_UNAVAILABLE/,
  );
  refused(shopId, [...rows.slice(0, 9), { ...parked, refunds: 1 }], /has 2 refund facts, expected 1/);
  refused(shopId, [...rows, kept[0]], /was created after the first installation/);
  refused(shopId, [{ ...first, purchaseId: randomUUID() }], /is not stored/);
  refused(
    shopId,
    [
      { ...first, orderNumber: parked.orderNumber },
      { ...parked, orderNumber: first.orderNumber },
    ],
    /is not that shop and order/,
  );
  refused(shopId, [other.rows[0]!], /is not that shop and order/);
  // State that changed since the rows were read: a new observation, a paid fact, a privacy request or fence.
  const changed = seed();
  run(
    `INSERT INTO purchase_observations VALUES('${randomUUID()}','${changed.shopId}',1,'${changed.rows[0]!.purchaseId}','2026-12-12T00:00:00Z','2026-12-12T00:00:00Z','${'b'.repeat(64)}','PAID',NULL,'AUTHORIZATION_HISTORY_UNAVAILABLE');`,
  );
  refused(changed.shopId, changed.rows, /has 2 observations, expected 1/);
  const paid = seed();
  unchecked(
    `INSERT INTO purchase_paid_facts(purchase_id,shop_id,installation_generation,occurred_at) VALUES('${paid.rows[3]!.purchaseId}','${paid.shopId}',1,'2026-11-01T00:00:00Z');`,
  );
  refused(paid.shopId, paid.rows, /has purchase_paid_facts/);
  const linked = seed();
  unchecked(
    `INSERT INTO customer_privacy_order_links VALUES('${randomUUID()}','gid://shopify/Order/${linked.rows[9]!.orderNumber}');`,
  );
  refused(linked.shopId, linked.rows, /is named by a customer privacy request/);
  const fenced = seed();
  unchecked(
    `INSERT INTO shop_privacy_fences(shop_id,installation_generation,source_inbox_id) VALUES('${fenced.shopId}',1,'${randomUUID()}');`,
  );
  refused(fenced.shopId, fenced.rows, /has a privacy fence/);

  // Dry run: the summary shows the removal inside the transaction, and nothing after it.
  const before = 'shop_purchase_orders=12|orders=10|observations=10|refund_facts=2|labels=10';
  const dry = run(removalSql({ shop: shopId, rows, dryRun: true }));
  assert.deepEqual(summary(dry), [
    `before|${before}`,
    'inside|shop_purchase_orders=2|orders=0|observations=0|refund_facts=0|labels=0',
    `after|${before}`,
  ]);
  assert.match(dry, /^ROLLBACK$/m);
  assert.equal(state(shopId), '12|12|3|11');
  assert.equal(triggersEnabled(), '3');

  const applied = run(removalSql({ shop: shopId, rows }));
  assert.deepEqual(summary(applied), [
    `before|${before}`,
    'inside|shop_purchase_orders=2|orders=0|observations=0|refund_facts=0|labels=0',
    'after|shop_purchase_orders=2|orders=0|observations=0|refund_facts=0|labels=0',
  ]);
  assert.match(applied, /^COMMIT$/m);
  assert.equal(
    run(`SELECT string_agg(purchase_id::text, ',' ORDER BY order_id) FROM purchase_orders WHERE shop_id='${shopId}';`),
    kept.map((purchase) => purchase.purchaseId).join(','),
  );
  assert.equal(state(shopId), '2|2|1|1');
  assert.equal(state(other.shopId), '12|12|3|11', 'another shop is untouched');
  // Immutability is back for every other row, and a second run finds nothing to remove.
  assert.equal(triggersEnabled(), '3');
  const mutate = psql(`DELETE FROM purchase_orders WHERE purchase_id='${kept[0].purchaseId}';`);
  assert.notEqual(mutate.status, 0);
  assert.match(mutate.stderr, /immutable/);
  refused(shopId, rows, /is not stored/);
});
