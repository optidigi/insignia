import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Pool } from 'pg';
import { createDatabase } from '../../src/client/database.js';
import { PgAcceptedQuoteRepository } from '../../src/repositories/accepted-quote.js';
import { createConfigRepositoryInternal } from '../../src/repositories/config.js';
import { createCustomerPrivacyRepository } from '../../src/repositories/customer-privacy.js';
import { createShopifyWebhookRepository } from '../../src/repositories/shopify-webhooks.js';
import { PgSigningKeyRepository } from '../../src/repositories/signing-keys.js';
import { publishedShop, purchaseFixture } from './purchase-fixture.js';
import { type PublishedShop, purchaseOffer, purchaseQuote } from './purchase-setup.js';
import { uninstallWindowFixture, type WindowShop } from './uninstall-window-fixture.js';

type Order = { purchaseId: string; orderId: string };
type Sale = Awaited<ReturnType<typeof purchaseFixture>>;
export type RestoreState = Awaited<ReturnType<ReturnType<typeof databaseRestoreFixture>['before']>>;

/**
 * Synthetic production around a database copy: `before` is in the copy, `after` happened since. Uses the real
 * repositories where an order of events matters, and needs a superuser on an isolated database.
 */
export function databaseRestoreFixture(owner: Pool) {
  const db = createDatabase(owner);
  const window = uninstallWindowFixture(db);

  const request = (assetId: string) => ({
    groups: [{ group: { design: { placements: [{ artwork: { kind: 'revision', revisionId: assetId } }] } } }],
  });
  async function credential(shopId: string, generation = 1) {
    await owner.query(
      `INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,wrapping_key_id,access_envelope,refresh_envelope)
       VALUES($1,$2,'active',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '90 days','synthetic',$3,$3)`,
      [shopId, generation, { synthetic: randomUUID() }],
    );
  }
  async function order(sale: Sale, assetId?: string): Promise<Order> {
    const purchaseId = randomUUID();
    const orderId = BigInt(`0x1${randomBytes(6).toString('hex')}`).toString();
    await owner.query(
      `INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor)
       VALUES($1,$2,1,$3,clock_timestamp(),'USD',2001)`,
      [purchaseId, sale.shopId, `gid://shopify/Order/${orderId}`],
    );
    await owner.query(`INSERT INTO purchase_bindings VALUES($1,1,$2,$3,$4,'{"immutable":"economics"}')`, [
      sale.shopId,
      purchaseId,
      sale.quote.quoteId,
      sale.authorization.setId,
    ]);
    if (assetId) {
      // Recording the design extends it and its usable artwork to the order's deadline.
      await owner.query(
        `INSERT INTO purchase_design_payloads VALUES($1,1,$2,$3,clock_timestamp(),clock_timestamp()+interval '7 days',$4,NULL)`,
        [sale.shopId, purchaseId, sale.authorization.setId, { request: request(assetId) }],
      );
    }
    return { purchaseId, orderId };
  }
  async function asset(shopId: string) {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO artwork_assets(asset_id,shop_id,installation_generation,owner_hash,owner_kind,declared_mime,declared_bytes,state,manifest,
         quarantine_key,original_key,preview_key,collected_at,upload_until,expires_at)
       VALUES($1,$2,1,$3,'guest','image/svg+xml',10,'USABLE','{"synthetic":true}',$4,$5,$6,statement_timestamp(),
         statement_timestamp()+interval '1 second',statement_timestamp()+interval '7 days')`,
      [id, shopId, 'a'.repeat(64), `${id}/q`, `${id}/o`, `${id}/p`],
    );
    return id;
  }
  async function offer(sale: Sale, assetId: string) {
    await owner.query(
      `INSERT INTO purchase_offer_payloads VALUES($1,1,$2,clock_timestamp(),clock_timestamp()+interval '7 days',$3,NULL)`,
      [sale.shopId, sale.quote.quoteId, request(assetId)],
    );
  }
  async function releaseRecord(shopId: string) {
    const recordId = `synthetic/${randomUUID()}`;
    const scope = { shopId, installationGeneration: '1', appClientId: 'synthetic', appVersionRef: 'version-1' };
    await owner.query(
      `INSERT INTO trusted_release_records(record_id,shop_id,installation_generation,app_client_id,active_app_version_ref,
         expected_build,trusted_record,active_version_observed_at,active_version_evidence_sha256,evidence_digest)
       SELECT $1,$2,1,'synthetic','version-1',$3::jsonb,jsonb_build_object('version','m5-trusted-release-v1','recordId',$1::text,
         'activeAppVersionRef','version-1','attestation',$3::jsonb||jsonb_build_object('evidenceKind','RELEASE_BOUND','observedAt',at)),at,$4,$4
       FROM (SELECT date_trunc('milliseconds',clock_timestamp()-interval '1 second') AS at) t`,
      [recordId, shopId, scope, 'e'.repeat(64)],
    );
  }
  async function pointer(shop: PublishedShop, revisionId: string) {
    await owner.query(
      `INSERT INTO m5_current_publication_pointer VALUES($1,$2,$3,1,1,$4)
       ON CONFLICT(shop_id,config_id) DO UPDATE SET revision_id=excluded.revision_id,idempotency_key=excluded.idempotency_key`,
      [shop.shopId, shop.configId, revisionId, `synthetic-${randomUUID()}`],
    );
  }
  /** A merchant's shop with everything an erasure has to remove. */
  async function installed(): Promise<WindowShop> {
    const shop = await window.createShop();
    await credential(shop.shopId);
    await owner.query("INSERT INTO method_catalog(shop_id,method_id,name) VALUES($1,gen_random_uuid(),'Synthetic')", [
      shop.shopId,
    ]);
    await owner.query(
      `INSERT INTO signing_keys(shop_id,installation_generation,authorization_generation,key_id,public_key,public_key_fingerprint,
         private_envelope,wrapping_key_id,state,first_valid_day,last_valid_day)
       SELECT shop_id,1,authorization_generation,7,$2,$3,'{"v":1}','synthetic','active',20000,21000
       FROM installation_generations WHERE shop_id=$1`,
      [shop.shopId, randomBytes(32), randomBytes(32).toString('hex')],
    );
    return shop;
  }
  async function erase(shop: WindowShop) {
    await window.privateUninstall(shop, 1);
    await window.redact(shop);
  }
  /** A customer who sent artwork through the link of an order. */
  async function customerArtwork(shopId: string) {
    const [purchaseId, eventId, capability] = [randomUUID(), randomUUID(), randomBytes(32).toString('hex')];
    await owner.query(
      `INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor)
       VALUES($1,$2,1,'gid://shopify/Order/1',clock_timestamp(),'USD',2001)`,
      [purchaseId, shopId],
    );
    await owner.query(
      `INSERT INTO purchase_artwork_events(event_id,shop_id,installation_generation,purchase_id,version,kind) VALUES($1,$2,1,$3,1,'LOCK')`,
      [eventId, shopId, purchaseId],
    );
    await owner.query(
      `INSERT INTO customer_artwork_grants(capability_hash,shop_id,installation_generation,purchase_id,request_id,purpose,slots,expires_at)
       VALUES($1,$2,1,$3,gen_random_uuid(),'merchant','[{}]',clock_timestamp()+interval '1 day')`,
      [capability, shopId, purchaseId],
    );
    await owner.query('INSERT INTO customer_artwork_submissions VALUES($1,gen_random_uuid(),$1,$2)', [
      capability,
      eventId,
    ]);
  }
  /** Both webhooks of one uninstall: the one for the whole app names no installation, the private one does. */
  async function uninstall(shop: WindowShop) {
    const generic = await window.receive(shop, 'app/uninstalled');
    await window.privateUninstall(shop, 1);
    return generic;
  }
  /** The worker closes the webhook for the whole app and finishes the erasure. */
  async function eraseAndFinish(shop: WindowShop) {
    await window.redact(shop);
    await owner.query('SELECT cover_generic_uninstall_cleanup(100)');
    await window.drain(shop.shopId, [1]);
  }
  async function queued(inboxId: string) {
    await owner.query("INSERT INTO pgboss.job(id,name,data) VALUES($1,'insignia.shopify-webhook.v1',$2)", [
      inboxId,
      { inboxId },
    ]);
  }

  /** A webhook whose body passes its deadline between the copy and the restore. */
  async function expiringWebhook(shopDomain: string, topic: string) {
    const { id } = await createShopifyWebhookRepository(db).receive({
      shopDomain,
      topic,
      apiVersion: '2026-10',
      deliveryId: randomUUID(),
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(JSON.stringify({ id: 453, myshopify_domain: shopDomain })),
    });
    await owner.query("UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '2 seconds' WHERE id=$1", [id]);
    return id;
  }

  async function before() {
    const sale = await purchaseFixture(db);
    await credential(sale.shopId);
    const oldAsset = await asset(sale.shopId);
    await offer(sale, oldAsset);
    const oldOrder = await order(sale, oldAsset);
    await pointer(sale, sale.revisionId);
    await releaseRecord(sale.shopId);
    // Shopify asks to erase this customer's order after the copy was taken.
    const customer = await purchaseFixture(db);
    await credential(customer.shopId);
    const customerOrder = await order(customer);
    await offer(customer, await asset(customer.shopId));
    // A quote's design and a file whose deadline passes between the copy and the restore.
    const expiring = await purchaseFixture(db);
    await credential(expiring.shopId);
    const expiringAsset = await asset(expiring.shopId);
    await offer(expiring, expiringAsset);
    await db.transaction().execute(async (tx) => {
      await sql`SET LOCAL session_replication_role='replica'`.execute(tx);
      for (const table of ['purchase_offer_payloads', 'artwork_assets'])
        await sql`UPDATE ${sql.table(table)} SET expires_at=clock_timestamp()+interval '2 seconds'
          WHERE shop_id=${expiring.shopId}`.execute(tx);
    });
    const [erasedLater, reinstalled, successor, erasedBefore, uninstalling] = [
      await installed(),
      await installed(),
      await installed(),
      await installed(),
      await installed(),
    ];
    await asset(erasedLater.shopId);
    await erase(erasedBefore);
    await window.drain(erasedBefore.shopId, [1]);
    // Accepted, queued and not yet processed at the moment of the copy.
    const digest = await window.destination(uninstalling, 1);
    const waiting = await window.receive(uninstalling, 'app/uninstalled', { digest });
    await queued(waiting);
    // Uninstalled before the copy and erased after it; the last one is then installed again.
    const [goneClosed, goneOpen, goneAndBack, leftClosed, leftOpen, underWay, underWayAndBack] = [
      await installed(),
      await installed(),
      await installed(),
      await installed(),
      await installed(),
      await installed(),
      await installed(),
    ];
    await customerArtwork(goneAndBack.shopId);
    const generics = [await uninstall(goneClosed), await uninstall(goneOpen), await uninstall(goneAndBack)];
    generics.push(await uninstall(underWay));
    await window.redact(underWay);
    // The same with an order, and installed again after the copy.
    await customerArtwork(underWayAndBack.shopId);
    generics.push(await uninstall(underWayAndBack));
    await window.redact(underWayAndBack);
    // A publication that the operator takes back after the copy.
    const withdrawn = await publishedShop(db);
    await credential(withdrawn.shopId);
    await pointer(withdrawn, withdrawn.revisionId);
    const expiringWebhooks: string[] = []; // An order and an unknown sender, for a live, a returned and an erased shop.
    for (const { shopDomain } of [uninstalling, successor, erasedLater])
      for (const topic of ['orders/create', 'app/uninstalled'])
        expiringWebhooks.push(await expiringWebhook(shopDomain, topic));
    return {
      sale,
      withdrawn: withdrawn.shopId,
      expiringWebhooks,
      oldOrder,
      customer: { shopId: customer.shopId, shopifyShopId: customer.shopifyShopId },
      customerOrder,
      expiring: expiring.shopId,
      erasedLater,
      reinstalled,
      successor,
      erasedBefore,
      uninstalling,
      waiting,
      goneClosed,
      goneOpen,
      goneAndBack,
      leftClosed,
      leftOpen,
      underWay,
      underWayAndBack,
      generics,
    };
  }

  async function after(state: RestoreState) {
    const { sale } = state;
    const { shopId } = sale;
    // A second sale under the same key, then a renewed token, a new key and epoch, and a new published revision.
    const quote = purchaseQuote(sale);
    const { input, authorization } = purchaseOffer(sale, quote);
    await new PgAcceptedQuoteRepository(db).accept(
      { ...input, idempotencyKey: 'second-sale', requestDigest: 'b'.repeat(64) },
      async () => ({ quote, authorization }),
    );
    const later = { ...sale, quote, authorization };
    const newAsset = await asset(shopId);
    await offer(later, newAsset);
    await order(later, newAsset);
    // The merchant adds another file to an order from before the copy.
    const attached = await asset(shopId);
    await owner.query(
      `INSERT INTO purchase_artwork_events(event_id,shop_id,installation_generation,purchase_id,version,kind,group_index,placement_id,asset_id,expires_at)
       SELECT gen_random_uuid(),shop_id,1,$2,1,'ATTACH',0,'front',asset_id,expires_at FROM artwork_assets WHERE asset_id=$1`,
      [attached, state.oldOrder.purchaseId],
    );
    await releaseRecord(shopId);
    await owner.query(
      `UPDATE shop_credentials SET credential_version=credential_version+1,access_envelope=$2,refresh_envelope=$2,
         access_expires_at=clock_timestamp()+interval '1 hour',updated_at=clock_timestamp() WHERE shop_id=$1`,
      [shopId, { synthetic: 'renewed' }],
    );
    await new PgSigningKeyRepository(db).incrementEpoch({
      scope: {
        shopId,
        installationGeneration: '1',
        authorizationGeneration: sale.authorizationGeneration,
        authorizationEpoch: sale.authorizationEpoch,
      },
      commandKey: 'synthetic-epoch',
      requestDigest: 'c'.repeat(64),
    });
    await owner.query(
      `INSERT INTO signing_keys(shop_id,installation_generation,authorization_generation,key_id,public_key,public_key_fingerprint,
         private_envelope,wrapping_key_id,state,first_valid_day,last_valid_day)
       VALUES($1,1,$2,8,$3,$4,'{"v":1}','synthetic','pending',20000,21000)`,
      [shopId, sale.authorizationGeneration, randomBytes(32), randomBytes(32).toString('hex')],
    );
    const revisionId = randomUUID();
    await createConfigRepositoryInternal(db).createRevision({
      shopId,
      configId: sale.configId,
      revisionId,
      schemaVersion: 'm2-published-config-v1',
      publishedValue: {
        version: 'm2-published-config-v1',
        shopId,
        productId: sale.productId,
        revisionId,
        shopCurrency: 'USD',
        methods: [],
        placements: [],
        productionOptions: [],
        pricingRules: [],
      },
    });
    await pointer(sale, revisionId);
    // New shops: one stays, one is uninstalled and erased again.
    const added = await publishedShop(db);
    await credential(added.shopId);
    const addedAndErased = await installed();
    await customerArtwork(addedAndErased.shopId); // Its order stays fenced here until the erasure has finished.
    await erase(addedAndErased);
    await erase(state.erasedLater);
    await window.drain(state.erasedLater.shopId, [1]);
    await window.privateUninstall(state.reinstalled, 1);
    await window.reinstall(state.reinstalled, 2);
    await credential(state.reinstalled.shopId, 2);
    // Erased in its first installation and installed again before that erasure finished.
    await erase(state.successor);
    await window.reinstall(state.successor, 2);
    await credential(state.successor.shopId, 2);
    const request = await createShopifyWebhookRepository(db).receive({
      shopDomain: 'synthetic-customer.myshopify.com',
      topic: 'customers/redact',
      apiVersion: '2026-10',
      deliveryId: randomUUID(),
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(
        `{"shop_id":${state.customer.shopifyShopId},"customer":{"id":1},"orders_to_redact":[${state.customerOrder.orderId}]}`,
      ),
    });
    await createCustomerPrivacyRepository(db).processInbox(request.id);
    await createShopifyWebhookRepository(db).processUninstall(state.waiting);
    await owner.query("UPDATE pgboss.job SET state='completed',completed_on=clock_timestamp() WHERE id=$1", [
      state.waiting,
    ]);
    // Uninstalled and erased since: finished, and (last) not yet started when the worker stopped.
    state.generics.push(await uninstall(state.leftClosed));
    await eraseAndFinish(state.leftClosed);
    await eraseAndFinish(state.goneClosed);
    await window.drain(state.underWay.shopId, [1]);
    await window.reinstall(state.underWayAndBack, 2);
    await credential(state.underWayAndBack.shopId, 2);
    await window.drain(state.underWayAndBack.shopId, [1]);
    await window.redact(state.goneAndBack);
    await window.reinstall(state.goneAndBack, 2);
    await credential(state.goneAndBack.shopId, 2);
    await window.drain(state.goneAndBack.shopId, [1]);
    state.generics.push(await uninstall(state.leftOpen));
    await window.redact(state.leftOpen);
    await window.redact(state.goneOpen);
    // As availability-recovery.ts and publication-abandonment.ts do.
    await owner.query('DELETE FROM m5_current_publication_pointer WHERE shop_id=$1', [state.withdrawn]);
    await sql`SELECT pg_sleep(2)`.execute(db);
    for (const id of state.expiringWebhooks) await owner.query('SELECT expire_shopify_webhook_bytes($1)', [id]);
    await owner.query(
      'UPDATE shopify_webhook_deliveries SET queue_cleanup_pending=false WHERE inbox_id=ANY($1::uuid[])',
      [state.expiringWebhooks],
    );
    await owner.query('SELECT expire_shopify_webhook_routes(100)');
    await owner.query('SELECT public.cleanup_purchase_payloads(1000)');
    await owner.query('SELECT public.release_ended_installation_files(1000)');
    return { added: added.shopId, addedAndErased };
  }
  return { db, window, before, after };
}
