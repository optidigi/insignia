# Put a copy of the production database back in service

This replaces the live database with an older copy and then brings that copy up to date with what must not go back in time. The sales app is down for the whole procedure: plan for half an hour, of which the database work is well under a minute ([measured](#rehearsals)).

**The present database stays untouched beside the new one** until you delete it, so every step before [step 9](#9-go-live) can be undone in a second.

## When to use it, and when not

| Situation | Do this |
| --- | --- |
| A release misbehaves | No restore. [Roll the images back](../README.md#rollback-limits) or fix forward |
| Some rows or one table are wrong, and you can name them | No restore. Build the copy with steps 1 and 4 beside the live database (nothing stops), compare, and repair those rows in a reviewed transaction |
| Much of the database is wrong and it can still be read | **This procedure** |
| The database cannot be read at all | **Stop and ask the owner.** This procedure needs to read it: erasures, access tokens and signing keys made after the copy exist nowhere else. Without them, every shop has to open the app again before it sells, and shops or customers erased since the copy would come back. Stores that turned usage statistics off since, and deletions that PostHog still has to do, are lost too: clear `POSTHOG_PROJECT_KEY` in web and worker before starting them, until the owner decides |
| The disk or the LUKS volume is lost | The deploy snapshots are on the same volume, so they are lost too. The [nightly backup](../../../docs/delivery/state.md#the-nightly-backup) is also stored elsewhere, but what the row above says holds here too: **ask the owner first** |

Two limits decide whether to continue:

- **Four hours.** Shopify [retries a failed webhook 8 times over 4 hours](https://shopify.dev/docs/apps/build/webhooks/troubleshoot) and then gives up; it can also delete a subscription that was created through the Admin API, as each shop's uninstall webhook is. Be back well before that, or go back to the present database.
- **The erasures since the copy.** Step 6 must repeat them all, or the copy may not go live. A copy from before migration 88 needs [that migration](../privacy-uninstall-window/README.md) first (step 4). **A copy from before migration `20261123000100` cannot be used**: that migration makes a random key for the erasure records, so the copy gets another key than the present database has, and step 6 refuses it.

### What is lost for good

- Buyers' open designs, drafts, unaccepted prices and sessions from after the copy. A buyer starts again; a cart with a signed quote keeps working.
- The links in e-mails that ask a customer for artwork, from before and after the copy, and which of those e-mails were sent. The merchant has to ask again.
- Whatever went wrong in a group that you skip in [step 5](#5-carry-forward): everything in it since the copy. For orders that is the design of each order that is read again after its quote's design expired (7 days from the buyer's start), and the artwork added to orders by hand.

## 1. Choose the copy

Work as root on the host, in **one shell** for the whole procedure. Write down `T`.

```sh
set -u; umask 077
T=$(date -u +%Y%m%d%H%M%S); echo "$T"
DB=insignia-prod-db-1 COPY=insignia_recovery_$T SAVED=insignia_before_$T
DATA=/srv/data/insignia/prod W=$DATA/_restore-$T SQL=/home/serveradmin/tmp/database-restore
IMG=$(docker inspect -f '{{.Config.Image}}' insignia-prod-heartbeat-1)
mkdir -m 700 "$W"; install -d -m 700 -o 1000 -g 1000 "$W/ops"
echo "Signature: 8a477f597d28d172789f06886806bc55" > "$W/CACHEDIR.TAG"   # keeps this folder out of the nightly backup
sql() { docker exec -i "$DB" psql -X -At -v ON_ERROR_STOP=1 -U insignia "$@"; }
ops() { # ops <database> <script> [arguments]: the operations image, with only the database container's loopback
  local database=$1; shift
  docker run --rm --network "container:$DB" --read-only --cap-drop ALL --security-opt no-new-privileges --memory 1g \
    -v "$W/ops:/work" -e "DATABASE_URL=postgresql://insignia@127.0.0.1/$database" --entrypoint /srv/insignia/bin/node "$IMG" "$@"
}
ls -l --time-style=full-iso "$DATA/_snapshots"; df -h "$DATA"
```

From a checkout of `main` on the operator machine, bring the SQL files: `ssh prod 'rm -rf tmp/database-restore' && scp -r deployment/m5-runtime/database-restore prod:tmp/`. For a copy from [queue 48](../README.md#upgrade-the-queue-schema-from-48-to-49) also print `queue-49.sql` there and copy it into the same folder.

- **Deploy snapshot** (the normal choice): `DUMP=$DATA/_snapshots/db-<UTC time>.dump`. Infra writes one before each production deploy with `pg_dump -Fc` and keeps the newest three, for at most 6 days. Take the newest one from before the damage. Keep a second hold on it, because a later deploy deletes the oldest: `cp -p "$DUMP" "$W/copy.dump"; DUMP=$W/copy.dump`.
- **Nightly backup**, up to about 6 days back. `/srv/stacks/bin/restore insignia prod` lists them. Open one on the encrypted volume, and continue as with a snapshot:
  ```sh
  /srv/stacks/bin/restore insignia prod <date> "$W/backup"
  DUMP=$W/backup/_backup/postgres/db.dump
  ```
  On a new server, first load the roles from `db-roles.sql` beside it. Don't follow infra's own steps to put a backup live: they drop the present database, which steps 5 and 6 need. The artwork is in `_backup/r2/insignia-production/artwork/`. If artwork files have to come back too, never put back one that step 7 lists or whose row is gone or erased.

Check before you stop anything:

```sh
docker exec -i "$DB" pg_restore -l < "$DUMP" | grep -E 'Archive created|Dumped from|Dumped by'  # its time; 18.x twice
docker exec -i "$DB" pg_restore -l < "$DUMP" | grep 'TABLE DATA' | grep -vcE 'queue_stats_[0-9]+ '   # 92 since migration 112, 87 since 111, 86 since 109, 84 since 108, 86 since 106, 90 since 95, 89 before
docker exec "$DB" psql -X -At -w -h 127.0.0.1 -U insignia -d insignia -c 'SELECT 1'           # 1, without a password
sql -d insignia < "$SQL/checks.sql" > "$W/checks-live.txt" && head -2 "$W/checks-live.txt"    # ledger|<rows>|<last version> and queue|49
du -sh "$DATA/postgres"                                                                       # free space: at least 3 times this
```

The second line leaves out the queue's daily `queue_stats_<date>` tables, whose number changes. If the third asks for a password, stop: steps 6 and 7 connect the same way.

## 2. Stop the writers

Deploys first, then web so nothing new comes in, then the worker once it has finished what it already accepted. A webhook that Insignia acknowledged is not sent again.

```sh
systemctl stop infra-sync.timer infra-sync-all.timer tracker.timer
systemctl is-active infra-sync.service infra-sync-all.service tracker.service   # inactive, three times; else wait
docker stop insignia-prod-web-1
docker stop insignia-prod-dashboard-1   # "No such container" where the dashboard isn't on: leave it out here and in step 9
sql -d insignia -c "SELECT state, count(*) FROM inbox_messages WHERE state IN ('pending','leased') GROUP BY state"
```

Repeat the last line until it prints nothing, at most 5 minutes. If the damage keeps the worker from finishing, note the count and continue: step 5 carries those messages and the worker handles them afterwards.

```sh
docker stop insignia-prod-worker-1 insignia-prod-signer-1 insignia-prod-snapshot-1 insignia-prod-heartbeat-1
systemctl --user -M serveradmin@ stop insignia-prod-inspector.service
sql -d postgres -c "SELECT usename, count(*) FROM pg_stat_activity WHERE datname='insignia' GROUP BY 1"   # nothing
```

The host health check and the external monitor will send alerts; that is expected. Containers that were stopped this way stay stopped, also after a reboot.

## 3. Save the present database

```sh
docker exec "$DB" pg_dump -U insignia -d insignia -Fc > "$W/before.dump"
docker exec -i "$DB" pg_restore -l < "$W/before.dump" | grep 'TABLE DATA' | grep -vcE 'queue_stats_[0-9]+ '   # as in step 1, at the same migration
sha256sum "$W/before.dump" | tee "$W/before.sha256"
```

If the dump fails on a damaged table, note which one. The database itself also stays, and that is the real way back: this dump does not restore if the damage left rows without their parent.

## 4. Build the copy beside it

```sh
docker exec "$DB" createdb -U insignia -O insignia -T template0 "$COPY"
docker exec -i "$DB" pg_restore -U insignia -d "$COPY" --exit-on-error < "$DUMP" 2> "$W/restore.log"; echo "exit $?"   # exit 0
sql -d postgres -c "SELECT format('GRANT %s ON DATABASE %I TO %I;', a.privilege_type, '$COPY', a.grantee::regrole)
  FROM pg_database, aclexplode(datacl) a WHERE datname='insignia' AND a.grantee NOT IN (0, datdba)" | sql -d "$COPY"   # GRANT
sql -d "$COPY" -c ANALYZE
sql -d "$COPY" < "$SQL/checks.sql" > "$W/checks-copy.txt"
diff "$W/checks-live.txt" "$W/checks-copy.txt" && echo same
```

`restore.log` can quote a row of data: read it on the host only. A dump does not hold the grants on the database itself, hence the third command.

**`same`**: go to step 5. Otherwise the copy is older than the live schema:

- The `ledger` line differs: apply the missing migrations to the copy, oldest first, one at a time, and follow each migration's own notes for grants.
  ```sh
  docker run --rm --network none --entrypoint /srv/insignia/bin/node "$IMG" scripts/operations/guarded-migration.mts \
    <rows in the copy> <last version in the copy> --allow-manual > "$W/next.sql" && sql -d "$COPY" < "$W/next.sql"
  ```
- The `queue` line shows 48: `sql -d "$COPY" < "$SQL/queue-49.sql"`; the last version shown is 49.

Then run the last two lines again until they print `same`. Any other difference: stop, and find out what it is.

## 5. Carry forward

[carry-forward.sql](carry-forward.sql) copies from the present database into the copy what the outside world already relies on. Where both have a row, the present one wins; a row that only the copy has stays, except for a shop that was erased and installed again. It is one transaction, writes only to the copy, checks every foreign key and prints counts only.

| Group | What | Why |
| --- | --- | --- |
| `authority` | Shops, installations, access tokens, signing keys and epochs, uninstall addresses, features given or taken per store, groups of stores, last known plans, plan changes | Shopify replaces a token about every hour, so the copy's tokens no longer work. The cart Functions at Shopify know only the present keys and epoch |
| `artwork` | Which files are in the bucket | A file without a row would never be deleted |
| `quotes` | Accepted quotes and what they authorize | Carts signed after the copy stay valid for up to 3 days, and their orders need the quote |
| `orders` (can be skipped) | Orders, designs, artwork added to them | Shopify has the order, but not the design: nobody else can tell the merchant what to print |
| `config` (can be skipped) | Product setups, publications, methods, preferences | Shopify and the storefront show the last published setup; an older one here blocks the product with `PUBLICATION_ANCHOR_CONFLICT` |
| `receipts` | Webhook receipts | No webhook is lost. One that still waited in the copy is handled a second time, as when Shopify repeats it; an old uninstall then ends as `stale` |

Dry run first:

```sh
sed 's/^COMMIT;$/ROLLBACK;/' "$SQL/carry-forward.sql" | docker exec -i "$DB" psql -X -v saved=insignia -v skip=none -U insignia -d "$COPY"
```

**Read the report before you continue.** It has one line for each table that differs: rows in the copy, in the present database, only in the present one, only in the copy, and after the carry. This is where the damage shows:

- **`only in copy`** in a carried table: these rows were deleted since the copy, and the copy brings them back. That is the repair if the damage was a deletion. A few are normal where the app itself deletes: expired receipts, and what an erasure removed (step 6 removes it again).
- **`only in saved`** should fit what happened since the copy.
- **`not carried`** tables stay as they are in the copy: step 6 repeats the erasure records, and the rest is what [gets lost](#what-is-lost-for-good).
- **Wrong values instead of missing rows**: the report cannot show them, and the carry copies them too. If the damage is in `config` or `orders`, skip that group: `skip=config`, `skip=orders` or `skip=config,orders`. Skipped setups go back to the copy, and every product published since must be published again. A store that turned usage statistics off stays off. Skipped orders are read again from Shopify ([step 10](#10-after)).
- **Wrong values in another group**: stop and ask the owner. Repairing those rows in the present database is then the better way.

Then run it for real, with the same `skip`:

```sh
sql -v saved=insignia -v skip=none -d "$COPY" < "$SQL/carry-forward.sql" | tee "$W/carry.txt"
```

The last line is `carry forward finished; extensions: plpgsql`. A failure leaves the copy as it was. `another session uses…`: run it again, it was the container's own health check. If it repeats, look for a program you forgot in step 2. `duplicate key value violates unique constraint "…"`: a row was deleted and made again under a new ID. The name of the constraint starts with its table. If that table is in `config` or `orders`, skip that group; otherwise stop and ask the owner.

## 6. Repeat every erasure

The copy knows nothing of shops and customers erased since. Export the erasures from the present database and import them:

```sh
ops insignia scripts/privacy/restore-exclusions.mts export /work/exclusions.json   # {"exportedReceipts":…,"coverageAt":"…"}
ops "$COPY" scripts/privacy/restore-exclusions.mts import /work/exclusions.json    # {"readiness":"HOLD_…","receipts":…}
```

`receipts` must equal `exportedReceipts`. On `Erasure exclusion operation failed` nothing was imported, **and the copy may not go live**. Run it once more, in case the health check or PostgreSQL's autovacuum was connected; otherwise stop and go back (step 9 has the commands). After a successful import, a second one is refused: to repeat this step, drop the copy and start again at step 4. In `finalization`, `drained` is done; `storage_pending` and `dependency_pending` finish by themselves once the worker runs and has deleted the files.

## 7. Repeat every expiry

```sh
ops "$COPY" scripts/operations/backup-expiry.mts /work/expiry.json   # {"databaseExpiryReplayed":true,"readiness":"HOLD_…"}
```

It removes what has passed its deadline since the copy and marks expired files for deletion. `HOLD_STORAGE_AND_AUTHORITY_REQUALIFICATION` is its fixed answer for a backup; steps 5 and 8 are that check here.

On `Expiry replay failed` nothing was changed, **and the copy may not go live**: it still holds data past its deadline. The line ends with PostgreSQL's error code and the constraint, if there is one. Run it once more, in case the health check was connected. If it fails again, do not repair the copy by hand: start the services again on the present database ([go back](#go-back)) and find the cause on the copy, which stays beside it.

## 8. Check the copy

```sh
sql -d "$COPY" < "$SQL/checks.sql" | diff "$W/checks-live.txt" - && echo same
sql -d insignia < "$SQL/ready.sql" > "$W/ready-live.txt"; sql -d "$COPY" < "$SQL/ready.sql" > "$W/ready-copy.txt"
diff <(grep '^same' "$W/ready-live.txt") <(grep '^same' "$W/ready-copy.txt") && echo same
grep '^zero' "$W/ready-copy.txt" | grep -v '|0$' || echo clean
grep '^info' "$W/ready-live.txt" "$W/ready-copy.txt"
```

Expected: `same`, `same`, `clean`. With `skip=config` in step 5 the `publications` line may differ; any other difference, or a `zero` line, means **do not go live**. The `info` lines show how many quotes, orders and webhooks each side has. The copy may have more quotes (expired ones come back); with `skip=orders` it has fewer orders until the worker has read them again.

## 9. Go live

```sh
swap() { # swap <present> <new name for it> <database that becomes insignia>; repeat it if the health check was connected
  sql -d postgres -c 'BEGIN' -c "ALTER DATABASE $1 RENAME TO $2" -c "ALTER DATABASE $3 RENAME TO insignia" -c 'COMMIT'
}
swap insignia "$SAVED" "$COPY"
sql -d postgres -c "SELECT datname FROM pg_database WHERE datname LIKE 'insignia%' ORDER BY 1"   # insignia and insignia_before_<T>
docker start insignia-prod-signer-1
docker ps --filter name=insignia-prod --format '{{.Names}} {{.Status}}'                          # db and signer healthy
```

**Last moment to go back without loss.** The inspector starts deleting files from the bucket at once.

```sh
systemctl --user -M serveradmin@ start insignia-prod-inspector.service
docker start insignia-prod-worker-1; sleep 60
docker logs --since 2m insignia-prod-worker-1 2>&1 | grep -cE '"level":(50|60)'                  # 0
curl -fsS http://127.0.0.1:9464/ready                                                             # succeeds
```

If the count is not 0 or `/ready` fails, **do not start web**, so no buyer or merchant reaches the copy. Read the errors: `docker logs --since 5m insignia-prod-worker-1 2>&1 | grep -E '"level":(50|60)'`. A single failed call to Shopify repeats by itself: wait two minutes and run both checks again. If errors keep coming, stop the worker and the inspector and ask the owner. What was deleted from the bucket is gone, so fixing the cause comes before going back.

```sh
docker start insignia-prod-web-1 insignia-prod-heartbeat-1 insignia-prod-snapshot-1
docker start insignia-prod-dashboard-1
docker ps --filter name=insignia-prod --format '{{.Names}} {{.Status}}'                          # seven, or eight with the dashboard, healthy within 3 minutes
```

Then, before you let deploys run again:

1. Open the app in the test store's admin, and a live product page: the Designer opens and shows a price. Buying is open from the moment web is up.
2. `sql -d insignia -c "SELECT count(*) FROM shops s JOIN shop_credentials c ON c.shop_id=s.shop_id AND c.installation_generation=s.current_generation WHERE c.state='active'"` equals the same count in `$SAVED`.
3. `systemctl start infra-sync.timer infra-sync-all.timer tracker.timer`.

### Go back

**Until you start the inspector** nothing is lost. The swap is refused while a service is connected, so stop what step 9 started:

```sh
docker stop insignia-prod-signer-1
swap insignia "$COPY" "$SAVED"
```

Then start the services in the order of step 9, look at the app and a product page, and let deploys run again: `systemctl start infra-sync.timer infra-sync-all.timer tracker.timer`. If you never swapped, skip the two commands above and do the rest. The copy `$COPY` and the folder `$W` now have the same 7-day deadline as the old data in [step 10](#10-after): `dropdb` `$COPY` instead of `$SAVED`.

**After that**, the old database misses what was written since, new tokens above all, and it may name files that are gone from the bucket. Going back is then a new restore, with the present database as the one to carry from.

If the old database itself was dropped: `createdb` and `pg_restore` as in step 4, with the name `insignia` and `$W/before.dump`, then `GRANT CONNECT ON DATABASE insignia TO insignia_monitor`.

## 10. After

- **Orders.** The copy's reading position is older, so the worker reads every order since then from Shopify again, page by page every 30 seconds, and adds what is missing. It can look back 60 days. After `skip=orders`, compare: `sql -d <database> -c "SELECT count(*) FROM purchase_orders"` on `insignia` must reach the count in `$SAVED`, and tell the merchants in this list that artwork they added by hand must be added again: `sql -d "$SAVED" -c "SELECT DISTINCT shop_id FROM purchase_artwork_events WHERE kind='ATTACH' AND occurred_at > '<time of the copy>'"`.
- **Customer artwork links.** Merchants who were waiting for a customer's artwork have to send a new link.
- **Unfinished publishes.** A publish that ran at the time of the copy can be [continued](../README.md#unfinished-publishes). One that is refused with `PUBLICATION_ANCHOR_CONFLICT` needs its product's fields corrected.
- **Artwork.** The worker deletes expired and erased files from the bucket. `sql -d insignia -c "SELECT count(*) FROM artwork_assets WHERE state='DELETING'"` reaches 0 within a day.
- **Delete the old data within 7 days.** Erasure requests that come in now do not reach it, so this is a privacy deadline, not housekeeping. Record the date in [delivery state](../../../docs/delivery/state.md). As root: `docker exec "$DB" dropdb -U insignia "$SAVED"`, then `rm -rf "$W"` and `/home/serveradmin/tmp/database-restore`.

## Rehearsals

The database work took 6 seconds with a real production snapshot of 1.6 MB, one migration behind (20 December 2026, on the production host, in a container without network), and about 10 seconds with a synthetic database of 42 MB. The rest of the half hour is an estimate: stopping the services, reading the report, starting and looking. The swap and the way back were tried too, and copies up to five migrations and one queue version behind.

CI repeats steps 4 to 8 on every full run (`packages/database/test/database-restore-rehearsal.test.ts`). It also fails when a migration adds a table that [carry-forward.sql](carry-forward.sql) neither carries nor leaves out on purpose.

**Not proven**

- A copy of more than a day old.
- Everything in steps 2, 9 and 10 that needs the real services: stopping and starting them, Shopify accepting the carried tokens and keys, reading orders again, and deleting files from the bucket.
- Steps 5 to 8 on a nightly backup, and putting artwork files back in the bucket. Such a backup [was loaded and compared](../../../docs/delivery/state.md#the-nightly-backup), and its dump is made like a snapshot.
