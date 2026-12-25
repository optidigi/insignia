# Daily encrypted backup and isolated recovery

**Nothing here is installed or scheduled in production.** The owner plans a backup job of their own for all apps ([checklist](../../docs/delivery/state.md#owneroperator-checklist)); it reports to the monitor through an [external marker](../alerts/README.md#owner-run-backups-external-marker). This runbook describes Insignia's own tools: an encrypted snapshot of the database and all artwork, a copy elsewhere, and a restore in isolation.

Live paths and names are in the [infra configuration](https://github.com/Optidigi/infra/tree/main/apps/insignia): data under `/srv/data/insignia/prod`, secrets under `/srv/secrets/insignia/prod`, database and owner `insignia`.

**What the tools guarantee**

- They never start a service, write to the source database or bucket, or restore into a running database.
- A backup never extends a deletion deadline. It expires after 7 days, or sooner when the data in it must go sooner.
- A restore always ends on HOLD. No command here clears it or approves a service for use.
- Any doubt stops the tool. A failed run gives no success receipt and is never repeated by itself.

## Prerequisites and exact snapshot contract

| Need | Details |
| --- | --- |
| Programs | The reviewed runtime package with its own Node, `flock`, PostgreSQL 18 client programs, and an OpenSSL that supports CMS with AES-256-GCM |
| Account | A separate system user; folders 0700, files 0600 |
| Database | Read-only backup access, given through `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE` and `PGPASSFILE`. `PGSERVICE`, `PGSERVICEFILE`, `PGHOSTADDR`, `PGOPTIONS`, `DATABASE_URL`, several hosts and connection strings are refused. Never put a connection string on the command line |
| Artwork bucket | `ARTWORK_R2_ENDPOINT`, `ARTWORK_R2_BUCKET`, `ARTWORK_R2_PREFIX`, and `ARTWORK_STORAGE_PROFILE`: a 0600 file with `accessKeyId` and `secretAccessKey` of a **read-only** credential |
| Recovery key | An RSA certificate made outside the repository. The backup gets the public certificate only; keep the private key elsewhere. Test its expiry, its replacement and a real decryption before you schedule anything |
| Plain-text space | tmpfs, without swap or core dumps. Snapshot, archive and encrypted file are there together: **three times the size of all files** |

### 1. Stop the writers

No Insignia web, worker, inspector, verifier or maintenance job may run from the start of the snapshot until `create` has finished. No script does this for you. Don't let the pause pass a real deletion deadline.

Uploads that are being inspected, moved, refused or deleted, and merchant photos being written or retired, must finish first; the snapshot refuses them otherwise. Write a 0600 file that describes the pause: `{"id": …, "startedAt": …, "until": …}`.

### 2. Take the snapshot

```sh
BACKUP_PROMISED_CLEANUP_AT=none \
node scripts/operations/backup-snapshot.mts EMPTY_PRIVATE_TMPFS_DIRECTORY NEW_MANIFEST PRIVATE_QUIESCENCE_FILE
```

`BACKUP_PROMISED_CLEANUP_AT` is required: the earliest deletion date promised to anyone, in UTC, or `none` after you checked that there is none.

It lists the bucket prefix, compares it with the database and reads each file (at most 20 MiB). A missing file, a file that no row explains or a wrong checksum stops it. The manifest holds:

| Field | Value |
| --- | --- |
| `format`, `quiesced` | `insignia-offline-object-snapshot-v1`, `true` |
| `capturedAt` | UTC, at most 1 hour old when `create` runs, so each backup needs a new snapshot |
| `databaseExpiresAt` | The earliest deadline of private data in the database |
| `absoluteExpiresAt` | Six calendar months after the oldest private data was collected |
| `promisedCleanupAt` | The date above, or `null` |
| `objects` | `[{key, sha256, expiresAt}]`, with each file's existing deadline |
| the pause | Its ID and times |

### 3. Create the backup

```sh
node scripts/operations/backup.mts create --store PRIVATE_STORE --scratch PRIVATE_TMPFS --objects SNAPSHOT_DIR \
  --object-manifest MANIFEST --recipient PUBLIC_CERT
```

Add `--pg-dump` when the PostgreSQL 18 program is not on `PATH`. The command dumps the database, checks every file again, encrypts everything into one archive and writes `UUID.intent.json`, `UUID.cms` and `UUID.json` (the receipt). The answer `BACKUP_CREATED_RESTORE_UNQUALIFIED` is the only sign of success. An archive above 1 GiB is refused: OpenSSL can encrypt up to 2 GiB, but can't decrypt above about 1.5 GiB.

- **Expiry:** 7 days after the start, `absoluteExpiresAt` or `promisedCleanupAt`, whichever comes first. The deadlines of single rows and files stay as they are; inside the encrypted copy they may pass, and the restore applies them.
- **Checksums** find damage, not forgery. Protect receipts and manifests like other administrative files.
- **A killed process** can leave plain text in the scratch folder: delete it before you start again.

### 4. Delete expired backups

Run `prune` every minute, and before each restore, independently of whether backups succeed:

```sh
node scripts/operations/backup.mts prune --store PRIVATE_STORE
```

`insignia-backup-prune.timer` and `insignia-backup-replica-prune.timer` do this for the store and the [copy elsewhere](#off-host-encrypted-archive-replication); you enable them yourself. A lock keeps `create` and `prune` apart. A damaged receipt doesn't stop the deletion of the others, but the command then fails so that you look at it.

Watch for: no completed backup in 24 hours, a command that fails, an unfinished intent, a full disk, and a prune that didn't run. The [monitor](../alerts/README.md#aggregate-sources) reads the store. These files send no mail.

## Isolated restore and mandatory HOLD

To put a database back into service, use the [database restore](../m5-runtime/database-restore/README.md). It takes an encrypted backup through this procedure first.

1. **Isolate.** Start a new PostgreSQL 18 cluster on a private Unix socket, without network and without any web, worker, inspector or storage credential. The command checks the database name and the socket; it can't check the isolation.
2. **Set the target:** `PGHOST` is the absolute socket folder (0700, yours) and `PGDATABASE` a **new** name, `insignia_recovery_` plus 1 to 40 of `a-z 0-9 _`. Unset `DATABASE_URL`, `PGSERVICE`, `PGSERVICEFILE` and `PGHOSTADDR`. The user owns the schema there. The dump holds grants but no roles: keep the role definitions separately and create them first.
3. **Export the erasures** from the authoritative database, after the backup completed and at most **15 minutes** before the restore ([how](../../scripts/privacy/restore-exclusions.md)). Export and backup must have the same migrations: this command applies none, so the import refuses a backup from before a later migration.
4. **Restore:**
   ```sh
   node scripts/operations/backup.mts restore --artifact UUID.cms --receipt UUID.json --identity PRIVATE_KEY \
     --destination EMPTY_PRIVATE_TMPFS --exclusions LATEST_PRIVATE_EXCLUSIONS
   ```
   `--createdb`, `--pg-restore`, `--psql` and `--node` name programs outside `PATH`.

It checks and decrypts the archive, restores it in one transaction (with a small fix for the search path of old validation rows), imports the erasures, applies every expiry and removes the expired and erased files from the destination. Plain-text dumps are deleted after success and failure alike.

- **Success** reports `HOLD_STORAGE_ERASURE_AND_AUTHORITY_REQUALIFICATION`. The files are only in the destination folder: nothing was uploaded.
- **Failure** leaves the database and `HOLD.json` for inspection. Don't retry on the same target: find the cause, then start with a new name and an empty folder.

Before anything may use the restored copy: compare the remaining files with the erasures and expiry dates before you import them into a private bucket, never the active one; finish the storage cleanup; and check roles, secrets, installations at Shopify, the release profile and that schema and images match. Never repeat changes at Shopify or another provider. Purchase facts stay as they were.

## Off-host encrypted archive replication

A backup on the same host doesn't survive losing the host. `backup-replica.mts` copies **only the encrypted archives**, never dumps, artwork or keys, to a separate private bucket or prefix:

```sh
node scripts/operations/backup-replica.mts replicate CONFIG
node scripts/operations/backup-replica.mts prune CONFIG
node scripts/operations/backup-replica.mts download CONFIG UUID NEW_PRIVATE_DIRECTORY
```

**Set up.** Fill in [`backup-replica.example.json`](backup-replica.example.json) as a 0600 file, with its credentials in another 0600 file and a lasting 0700 `journalDirectory`. Source and target may not overlap, and nobody else may write to the target prefix. The credential may list, read, create and delete there and nowhere else. It is not the source's credential.

**Replicate** after the writers run again. It records its intent locally and at the target, with the original expiry, before it sends the archive. Every write uses [`If-None-Match: *`](https://developers.cloudflare.com/r2/api/s3/extensions/), so nothing is overwritten. It then reads the copy back, compares checksum and size, and only then writes `UUID.complete.json`.

**A write without a clear answer is never sent again.** It stays on HOLD (`HOLD_REPLICA_OPERATOR_SETTLEMENT`). A later run may settle it by reading a complete, matching copy. Keep unresolved records for the operator, and don't make a new backup only to get around one.

**Prune** deletes only expired archives that are provably its own, the archive before its records. An unknown, conflicting or half-written copy, or a deletion without a clear answer, stays on HOLD. Each run writes `retention.json`: `overdueCount` is `null` until everything succeeded, then `0`. The monitor treats `null`, a missing file or one older than 2 minutes as unknown.

**Download** checks the copy and writes the archive, its receipt and a HOLD marker to a new folder. It decrypts nothing. Continue with the [isolated restore](#isolated-restore-and-mandatory-hold), with another empty tmpfs folder as the destination.

## Before you rely on it

Not proven: a real provider, a recovery after losing the host, how long both take, interrupted deletions at the provider and the custody of the key. The [checklist](../../docs/delivery/state.md#owneroperator-checklist) says what closes this.

Local tests:

```sh
node --test scripts/operations/backup.test.mts scripts/operations/backup-snapshot.test.mts scripts/operations/backup-replica.test.mts
BACKUP_PG_TOOLS=/path/to/pg18/bin node --test scripts/operations/backup-integration.test.mts
```

The second starts its own private PostgreSQL 18, and does a real dump, encryption, restore, import of erasures and expiry. The replica test uses a simulated provider.
