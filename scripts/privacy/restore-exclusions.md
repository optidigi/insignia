# Privacy exclusions during an isolated restore

An older copy of the database brings back customers and shops that were erased since. This tool exports the erasures from the present database and repeats them in the restored copy. The steps of a real restore are in the [database restore](../../deployment/m5-runtime/database-restore/README.md); the [backup restore](../../deployment/backup/README.md#isolated-restore-and-mandatory-hold) runs the import itself.

```sh
node scripts/privacy/restore-exclusions.mts export /private/new-erasure-exclusions.json   # DATABASE_URL: the present database
node scripts/privacy/restore-exclusions.mts import /private/new-erasure-exclusions.json   # DATABASE_URL: the restored copy
```

Both need the schema owner's connection, given privately in `DATABASE_URL`, and print counts only. A failure prints only `Erasure exclusion operation failed; restore readiness remains HOLD.`, never the reason: go through the points below.

## Before the import

- **Isolate the copy.** No web, worker or inspector, no public access, no writing to storage. The import refuses when any other session is connected, but can't stop one that comes later.
- **Same migrations.** The copy must have exactly the migrations of the database that you exported from. Apply missing ones to the copy first, one at a time and oldest first, with the [guarded migrator](../../deployment/m5-runtime/README.md#apply-a-migration-through-the-guarded-schema-owner); [migration 88](../../deployment/m5-runtime/privacy-uninstall-window/README.md) and others that are marked for manual use need `--allow-manual`. Neither command accepts a schema from before 88.
- **Same key.** The copy must hold the same `shop_privacy_proof_key` as the present database. The key travels in the database itself.
- **Queue schema 48 or 49** is accepted and not changed. A copy on 48 needs [`queue-49.sql`](../../deployment/m5-runtime/README.md#restore-an-archive-taken-on-queue-48) before the web and worker start.
- **A fresh export**, from the authoritative database. Its checksum finds damage; it doesn't prove origin or age. Only format `insignia-privacy-erasure-exclusions-v2` is read.

## The file

The export never overwrites a file and writes it 0600. It holds IDs, hashes, times and fences of erased shops, orders, quotes and artwork, and the IDs of open data requests. It holds no webhook content, contact details, credentials or signed links.

Keep it apart from the backups. Keep the newest complete one as long as any backup it covers can be restored, and delete older ones together with their backups.

## What the import does

It is one transaction: a conflict in checksum, schema, shop, installation or receipt changes nothing. It copies the erasure receipts with their original times, repeats the erasures in the same steps as the worker, and removes the queued webhook jobs of what was erased. It never decides anew whether something should be erased, contacts Shopify or changes purchase facts. It also removes the links and e-mails that asked customers for artwork: old ones must not work again. To repeat an import, start from a new copy.

- **Always HOLD.** Success ends with a `HOLD_…` answer. Files in storage, credentials, roles, the installations at Shopify and the running version still need their own checks.
- **`finalization`** shows each shop: `drained` is done. `storage_pending` waits for the deletion of files, `dependency_pending` for other rows; the worker finishes both once it runs.
- **An erased order without its links** is accepted only when an earlier erasure of the whole shop explains it (`unbound order exclusion` in the code). Otherwise export and import refuse. Don't edit the file; find the cause in the present database.
- **An open customer data request** in the copy, not processed and not expired, stops the import of its shop's erasure. Finished and pending requests stay available for the merchant's export.
- **Ordinary expiry is not erasure.** Webhook receipts that only passed their 7 days are left out; the expiry step (`backup-expiry.mts`) handles them. A privacy receipt that still has facts that should be gone stops the export.

## Test

The test makes its own dump and restore. It runs only with `PRIVACY_RESTORE_TEST_URL` and `DATABASE_URL` set to the same private socket of a disposable PostgreSQL 18, and `PRIVACY_PG_TOOLS` set to the folder of its `pg_dump` and `pg_restore`.
