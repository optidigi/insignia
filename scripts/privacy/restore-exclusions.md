# Privacy exclusions during an isolated restore

This owner-only tool copies committed privacy receipts and actual erased Shopify transport tombstones in the `insignia-privacy-erasure-exclusions-v2` format. Customer erasures, pending merchant data requests, staged shop erasures, and permanently blocked shop requests retain their original distinction. Import reapplies committed authority to the isolated database. Object cleanup and readiness qualification follow import.

1. Stop or detach Insignia web/worker/inspection services from this restored target before import, and keep it isolated from public readiness and external storage writes. The import rejects any other database session at admission; it cannot stop external services or prevent a later connection by itself. Restore the actual database backup into a new database using the supported PostgreSQL version.
2. Export exclusions from the authoritative source with its private schema-owner connection: `node scripts/privacy/restore-exclusions.mts export /private/new-erasure-exclusions.json`. Supply `DATABASE_URL` privately; the CLI prints only counts and the snapshot's conservative coverage time. Existing files are never overwritten.
3. Keep this mode0600 file separately from the database backup. It contains original inbox tombstone/hash/time metadata and pseudonymous shop/order/quote/artwork exclusions plus pending request IDs/order links and generation fences, never retained webhook bodies, customer contact fields, storage credentials or signed URLs. Retain the latest complete exclusions at least through the restore window of every covered backup; erase retired copies with their no-longer-restorable backups under the approved retention policy. This is not indefinite-retention authority.
4. Against the isolated restored target, run `node scripts/privacy/restore-exclusions.mts import /private/new-erasure-exclusions.json` using only its private schema-owner `DATABASE_URL`. No worker or public import capability is granted. Actual minimal tombstones and receipts are copied as administrative backup metadata. No Shopify delivery or HMAC verification is manufactured. Under an ACCESS EXCLUSIVE inbox lock, only the exact enabled inbox_collection_guard is disabled for the validated empty tombstone INSERT and reenabled inside the same transaction. This preserves original collection times; all other CHECK/FK/privacy guards remain active. Rollback restores the trigger on failure, and ordinary ingress still assigns collection time.
5. A checksum, schema, tenant, installation UUID/generation/inactivity or existing-receipt conflict fails the transaction and leaves readiness on HOLD. Legitimate installation drift still requires fresh provider-authority reconciliation; the tool never invents or relaxes that identity. Use the authoritative latest exclusion copy; a checksum detects corruption, not independent source authenticity or freshness.
6. Pending data-request receipt/order links remain available for authenticated merchant export. Shop erasure deletes the links of a request that can no longer be exported, and, once the shop has no orders left, the links and order fences of a customer erasure. The bundle may lack some or all of them only for a shop with a shop fence, for a customer erasure the fences of every installation it could cover. An order that a shop erasure had already fenced gets no order fence of its own from a later customer erasure. Export and import accept such a link only when a shop fence is older than the customer erasure and no stored order with that ID belongs to an installation without a shop fence; otherwise they refuse with `unbound order exclusion`. The import's finalizer deletes them from the restored copy too, and a repeated import does not copy them into a shop it already finished. A customer data request that is still unprocessed and not expired stops the import of its shop's fence. Shop fences use a staged receipt or a separately verified exact-generation recovery. The original blocked receipt keeps its recorded decision. The generation fence replaces order IDs staged solely for shop erasure in the exclusion copy. The offline import removes exact pg-boss webhook jobs for erased inboxes before acknowledging cleanup. Copied compact tombstones remove both raw routing records. A conflicting queued job or compact route rolls back the import.
7. Import runs the same bounded database finalizer as the worker. It revisits the exact fenced generation and checks current inactivity before each batch of shop-wide deletion. The finalization counts report database slices that drained or await storage or a foreign-key dependency. Storage cleaners retain custody until successful object deletion and any required late-write sweep. Import always reports HOLD. Verify private-object cleanup, database dependencies, credentials and roles, provider installation state, and the reviewed runtime before enabling readiness.

Export copies only the transport tombstones that a privacy erasure produced. Every privacy path (customer or shop redact, data request export, uninstall recovery, shop finalization including successor generations) erases the receipt's bytes and obligation facts and marks it processed in one statement. Ordinary seven-day byte expiry does not: it keeps the receipt's state and its minimal obligation facts for 180 days. Those receipts, processed or still pending, are retention rather than erasure. Export leaves them out, and import neither erases their facts nor counts them as missing exclusions. The restore procedure's expiry step (`backup-expiry.mts`) reapplies the same byte and fact deadlines to the restored copy. A privacy receipt whose obligation facts are not erased contradicts its own erasure and puts export on HOLD.

When import compacts a copied tombstone's raw routing, it keeps the receipt's fixed-vocabulary topic in `shopify_expired_transport` if the receipt has obligation facts, as the finalizer does. Otherwise the restored copy would report that receipt as an unknown retained obligation.

After the original deadline and confirmed queue cleanup, generationless deliveries linked by routing to a fenced shop lose their raw delivery routing. Reconciliation keeps the minimal obligation fields and status for unresolved receipts. Once every installation of that shop is fenced, the worker's next pass marks such a receipt processed and erases its fields and shop correlation; until that pass has run on a restored copy, the import can report the shop as `dependency_pending`.

Version1 bundles are rejected by this reader; export a fresh version2 bundle from the qualified authoritative schema. The schema fingerprint includes privacy staging/export/cleanup functions and shop fences. It recognizes only the two known equivalent pg_dump renderings of the existing webhook-domain AND check; other schema drift still fails.

From migration 88 the fingerprint includes `shop_redact_follows_uninstall`; the version2 format is unchanged. A schema without that function is refused with `schema owner required`. To restore a backup taken before migration 88, apply 88 to the isolated copy with the [guarded migrator](../../deployment/m5-runtime/README.md#apply-a-migration-through-the-guarded-schema-owner) and `--allow-manual`, then import a bundle exported from schema 88. A backup on schema 88 needs [89](../../docs/history/delivery-2026-12-20.md#migration-89-on-staging-and-production) the same way, without the flag, before a bundle from schema 89, and one on schema 89 needs [90](../../docs/history/delivery-2026-12-20.md#migration-90-on-staging-and-production) before a bundle from schema 90. Migrations 91, 92 and 93 follow the same rule. Import never evaluates the erasure rule: it replays committed decisions only.

Import accepts a backup on queue schema 48 or 49 and does not change it. A copy on 48 needs [`queue-49.sql`](../../deployment/m5-runtime/README.md#restore-an-archive-taken-on-queue-48) before the new web and worker start.

The focused test uses a fresh private PostgreSQL18 cluster and an actual pre-request `pg_dump` restored into a different disposable database. Enable only with identical explicit `PRIVACY_RESTORE_TEST_URL` and `DATABASE_URL` pointing to that owned Unix socket, plus `PRIVACY_PG_TOOLS` pointing to the existing matching `pg_dump`/`pg_restore` tools. Ordinary/native database settings never opt this test in.

Compacted shop receipts carry keyed replay digests and detached tenant identity
digests. The exclusion file includes a key fingerprint. Its key stays in the
encrypted database backup and under schema-owner custody. Use a same-schema
backup with the same key. A mismatched key, generation or provider identity
leaves the restore on HOLD. Exact retries reuse the compact receipt through
its original expiry. Reinstall and storage authority must be requalified
before public readiness.

## Operator decisions in the isolated fixture

The normal backup and v2 restore use application schema 102. The detached
PostgreSQL 18 operator fixture also uses that ledger, through
`20261224000400`. Its private namespace identifies
`insignia-shop-erasure-rehearsal-v1`. The [v3 adapter](../../test-fixtures/shop-erasure-operator/restore-exclusions.mts)
requires the fixture's private SCRAM socket, schema-owner login and queue 49.
It stays outside the shipped operations package.

The v3 bundle covers the one synthetic operator case. It authenticates the
full committed decision, generation fences, original receipt and scope,
keyed shop and installation identities, and minimal callback metadata. The
decision records the original keyed destination proof at admission. A fresh
export after routing and identity compact retains that proof. A first import
recomputes the proof from the backup's surviving destination binding. An
exact repeat after full drain compares the entire saved decision and fence
with the bundle and verifies the compacted identity.

The fixture uses the normal encrypted backup and recovery commands with
explicit fixture-only PostgreSQL tool adapters and an explicit v3 exclusions
reader. The dump adapter omits approvals and requests. The restore tool
adapter checks the archive list before SQL is replayed. Keep the fixture
bundle private and use the actual archive receipt's completion time. The
existing freshness limit is 15 minutes. A valid replay preserves the
original fence timestamp and uses the existing bounded finalizer, queue
cleanup and expiry steps.

The first-import backup must already contain the blocked receipt, frozen
scope, all predecessor authority and the original private callback and
destination. An earlier backup or contradictory evidence stays on HOLD.
This fixture adapter covers the named synthetic operator case. It does not
replace v2 coverage for ordinary erasures or qualify production recovery.
Provider object custody, off-host recovery and runtime readiness require
separate evidence.
