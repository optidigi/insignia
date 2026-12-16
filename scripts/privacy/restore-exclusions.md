# Privacy exclusions during an isolated restore

This owner-only tool copies committed privacy receipts and actual erased Shopify transport tombstones in the `insignia-privacy-erasure-exclusions-v2` format. Customer erasures, pending merchant data requests, staged shop erasures, and permanently blocked shop requests retain their original distinction. Import reapplies committed authority to the isolated database. Object cleanup and readiness qualification follow import.

1. Stop or detach Insignia web/worker/inspection services from this restored target before import, and keep it isolated from public readiness and external storage writes. The import rejects any other database session at admission; it cannot stop external services or prevent a later connection by itself. Restore the actual database backup into a new database using the supported PostgreSQL version.
2. Export exclusions from the authoritative source with its private schema-owner connection: `node scripts/privacy/restore-exclusions.mjs export /private/new-erasure-exclusions.json`. Supply `DATABASE_URL` privately; the CLI prints only counts and the snapshot's conservative coverage time. Existing files are never overwritten.
3. Keep this mode0600 file separately from the database backup. It contains original inbox tombstone/hash/time metadata and pseudonymous shop/order/quote/artwork exclusions plus pending request IDs/order links and generation fences, never retained webhook bodies, customer contact fields, storage credentials or signed URLs. Retain the latest complete exclusions at least through the restore window of every covered backup; erase retired copies with their no-longer-restorable backups under the approved retention policy. This is not indefinite-retention authority.
4. Against the isolated restored target, run `node scripts/privacy/restore-exclusions.mjs import /private/new-erasure-exclusions.json` using only its private schema-owner `DATABASE_URL`. No worker or public import capability is granted. Actual minimal tombstones and receipts are copied as administrative backup metadata. No Shopify delivery or HMAC verification is manufactured. Under an ACCESS EXCLUSIVE inbox lock, only the exact enabled inbox_collection_guard is disabled for the validated empty tombstone INSERT and reenabled inside the same transaction. This preserves original collection times; all other CHECK/FK/privacy guards remain active. Rollback restores the trigger on failure, and ordinary ingress still assigns collection time.
5. A checksum, schema, tenant, installation UUID/generation/inactivity or existing-receipt conflict fails the transaction and leaves readiness on HOLD. Legitimate installation drift still requires fresh provider-authority reconciliation; the tool never invents or relaxes that identity. Use the authoritative latest exclusion copy; a checksum detects corruption, not independent source authenticity or freshness.
6. Pending data-request receipt/order links remain available for authenticated merchant export. Shop fences use a staged receipt or a separately verified exact-generation recovery. The original blocked receipt keeps its recorded decision. The generation fence replaces order IDs staged solely for shop erasure in the exclusion copy. The offline import removes exact pg-boss webhook jobs for erased inboxes before acknowledging cleanup. Copied compact tombstones remove both raw routing records. A conflicting queued job or compact route rolls back the import.
7. Import runs the same bounded database finalizer as the worker. It revisits the exact fenced generation and checks current inactivity before each batch of shop-wide deletion. The finalization counts report database slices that drained or await storage or a foreign-key dependency. Storage cleaners retain custody until successful object deletion and any required late-write sweep. Import always reports HOLD. Verify private-object cleanup, database dependencies, credentials and roles, provider installation state, and the reviewed runtime before enabling readiness.

Export copies only the transport tombstones that a privacy erasure produced. Every privacy path (customer or shop redact, data request export, uninstall recovery, shop finalization including successor generations) erases the receipt's bytes and obligation facts and marks it processed in one statement. Ordinary seven-day byte expiry does not: it keeps the receipt's state and its minimal obligation facts for 180 days. Those receipts, processed or still pending, are retention rather than erasure. Export leaves them out, and import neither erases their facts nor counts them as missing exclusions. The restore procedure's expiry step (`backup-expiry.mts`) reapplies the same byte and fact deadlines to the restored copy. A privacy receipt whose obligation facts are not erased contradicts its own erasure and puts export on HOLD.

When import compacts a copied tombstone's raw routing, it keeps the receipt's fixed-vocabulary topic in `shopify_expired_transport` if the receipt has obligation facts, as the finalizer does. Otherwise the restored copy would report that receipt as an unknown retained obligation.

After the original deadline and confirmed queue cleanup, generationless deliveries linked by routing to a fenced shop lose their raw delivery routing. Reconciliation keeps the minimal obligation fields and status for unresolved receipts. The retained topic and keyed shop correlation are used only for diagnostics.

Version1 bundles are rejected by this reader; export a fresh version2 bundle from the qualified authoritative schema. The schema fingerprint includes privacy staging/export/cleanup functions and shop fences. It recognizes only the two known equivalent pg_dump renderings of the existing webhook-domain AND check; other schema drift still fails.

The focused test uses a fresh private PostgreSQL18 cluster and an actual pre-request `pg_dump` restored into a different disposable database. Enable only with identical explicit `PRIVACY_RESTORE_TEST_URL` and `DATABASE_URL` pointing to that owned Unix socket, plus `PRIVACY_PG_TOOLS` pointing to the existing matching `pg_dump`/`pg_restore` tools. Ordinary/native database settings never opt this test in.

Compacted shop receipts carry keyed replay digests and detached tenant identity
digests. The exclusion file includes a key fingerprint. Its key stays in the
encrypted database backup and under schema-owner custody. Use a same-schema
backup with the same key. A mismatched key, generation or provider identity
leaves the restore on HOLD. Exact retries reuse the compact receipt through
its original expiry. Reinstall and storage authority must be requalified
before public readiness.

## Operator decisions on schema 88

Use v3 only in the detached PostgreSQL 18 rehearsal. From the private fixture
schema owner's connection, run `node scripts/privacy/restore-exclusions.mts
export /private/new-erasure-exclusions.json --operator-rehearsal`. The bundle
contains committed decisions, their exact generation fences, keyed shop-domain
and provider-identity proofs, and minimal callback hash and time metadata.
When the callback's original destination binding survives, the export includes
its keyed proof. The bundle carries a keyed proof over its complete content and
the database schema fingerprint. The source and restored target must share the
original proof key.

The backup operator passes the archive receipt's completion time to the v3
reader. For a direct rehearsal import, add
`--backup-completed-at BACKUP_COMPLETED_AT` to the import command and use the
time from the actual backup receipt. Use a fresh exclusions export collected
after that backup completed and within 15 minutes of import. A committed
decision remains replayable after its original execution approval expires.
Backup dumps omit execution approval and request rows, and restore refuses
dumps containing operator execution state.

For a first import, keep the rehearsal source detached and export after the
decision commits, before finalization removes the original callback binding and
destination. In private custody, check that each decision's
`uninstall_inbox_id` has an `operatorCallbacks` record with a non-null
`destination_proof`. Keep that complete export and qualify it against the actual
pre-erasure backup within the 15-minute freshness window. The reader recomputes
the proof from the backup's surviving destination, so a different destination
for the same installation still fails. A later export made after the source
loses the binding can support a verified repeat import into an already-erased
target. A first import from that export stays on HOLD. The rehearsal provides
no way to renew first-import proof once the source has compacted the binding.

A newly replayed decision requires a backup taken before erasure with the
original blocked receipt, frozen scope, and independently matching private
callback and destination already present. The reader verifies the exact
inactive current installation and predecessor authority before applying its
generation fence. It refuses overlapping authority, conflicting historical
transport or object identity, and ambiguous quote or artwork references. A
repeat import using the original export can succeed after both generations
drain and the target compacts the provider identity. It checks the keyed
domain, provider and installation identities and requires the entire saved
decision and fence to match. The original timestamp remains the cutoff for
unassigned transport.

The restore remains on HOLD after database replay and local staged-object
cleanup. A backup from before the callback remains on HOLD. The local
late-write rehearsal verifies repeat removal from private staging.
Provider object custody, off-host recovery and runtime readiness require
separate evidence.
