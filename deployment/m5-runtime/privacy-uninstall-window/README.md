# Migration 88: shop erasure uninstall window

`20261218000100_shop_redact_uninstall_window.sql` lets automatic erasure accept a `shop/redact` collected up to 5 minutes before the exact private uninstall proof ([rule and evidence](../../../docs/architecture/shop-erasure-reinstalled-shops.md#uninstall-window-migration-88), [owner decision](../../../docs/history/shop-erasure-operator-decision-2026-12.md)). It replaces two functions and adds one. It writes no rows and changes no grants.

**The commit itself starts erasure.** The worker runs recovery every 30 seconds. Its first pass after the commit decides every case the rule selects and writes a fence, and the fence deletes rows in that same transaction. Pause first. The file is therefore marked `-- insignia:manual-apply`: the automatic staging deploy refuses it, and `migrate` needs `--allow-manual`.

**Done on both environments on 19 December 2026:** [staging](../../../docs/history/delivery-2026-12-19.md#migration-88-on-staging), [production and its erasure](../../../docs/history/delivery-2026-12-19.md#migration-88-and-the-erasure-on-production). The steps stay for a database that still needs 88, and for the pause and resume. Permission is in the [operating model](../../../docs/delivery/operating-model.md#effective-resource-scope).

The commands use `migrate` from the [guarded schema owner section](../README.md#apply-a-migration-through-the-guarded-schema-owner), with `IMG` set to the merged commit's operations image and `DB=insignia-prod-db-1`, from a checkout of that commit. Use `314856f0` or later; the pause in older commits refuses:

```sh
cd deployment/m5-runtime/privacy-uninstall-window
owner() { ssh -o BatchMode=yes prod "docker exec -i $DB psql -X -At -U insignia -d insignia"; }
```

## 1. Preflight (read-only)

`owner < preflight.sql` prints counts and reason codes, never identifiers. Keep the output with the private evidence. Continue only if all of these hold:

- `ledger|87|20261215000300`, `rule_installed|false`.
- `verdict|SELECTED_BY_NEW_RULE|1` and `selected|shops|1`: the #1032 case and nothing else.
- `verdict|SELECTED_BY_CURRENT_RULE|0`. Otherwise the shipped rule already has work to do: let it finish first.
- `selected|latest_generation|1`, and every `selected|earlier_generation_…` line says `ready` or `drained`. `active` or `without_authority` means the drain could not finish.
- The `rows|…` lines match the reviewed inventory of the case. An unexpected table or count means stop.
- `held_for_now|0`. These cases wait only for their 48 hours, a customer data request that is not processed yet, or the late deactivation job of a proven uninstall, and the worker then erases each one without another check. If it is not `0`, the recorded decision must cover them too.

| `held` reason | Meaning |
| --- | --- |
| `STILL_ACTIVE`, `GRACE_NOT_ELAPSED` | Installed, or uninstalled less than 48 hours ago |
| `REQUEST_BEFORE_INSTALLATION`, `OUTSIDE_FROZEN_SCOPE` | The request cannot be about this installation |
| `PRIVATE_PROOF_MISSING`, `PRIVATE_PROOF_NOT_EXACT`, `PRIVATE_PROOF_TOO_LATE` | No private callback, one for another installation, or more than 5 minutes after the request |
| `GENERIC_UNINSTALL_MISSING` | No verified generic uninstall of this installation before the request |
| `EARLIER_GENERIC_UNINSTALL_MISSING` | An earlier installation has none of its own, so the one counted here could be its late retry |
| `OPEN_DATA_REQUEST`, `OTHER_REQUEST_FENCE` | A customer data request that is not processed yet and can still be read, so for at most 7 days (before migration 93 also any expired unprocessed delivery, and before 92 a processed request, both for ever), or a fence from another request |

If the #1032 case is `HELD`, stop and report the reason. Do not change the rule or the data.

## 2. Backups and dumps

List every copy that contains the shop: encrypted backups, the step 4 checkpoint, older checkpoints, replicas and isolated restores. Give each an expiry or deletion time before the case's deadline in the decision document, and delete it then. Restore exclusions stop a copy from bringing the data back; they do not delete the copy.

**Infra's deploy snapshots count too.** Every production deploy writes one to `/srv/data/insignia/prod/_snapshots` and keeps the newest three. Only root can read that folder, so a search as another user misses it. Every snapshot taken before step 8 contains the shop. Include any leftover `.dump.tmp` file. After step 8, and before the deadline, someone with root lists the folder and deletes every file older than the verification. Three later deploys replace the `.dump` files of the current database service, but never a leftover `.dump.tmp` or a file named after an older service, such as `database-*`.

A backup taken before migration 88 needs 88 applied to the isolated restored copy before the exclusions import ([restore exclusions](../../../scripts/privacy/restore-exclusions.md)). After step 8, take a new backup and export new exclusions with the same image.

## 3. Pause (production write)

`owner < pause.sql`. It revokes the worker's three grants: recovery from `insignia_worker` and `insignia_queue_consume`, and the finalizer from `insignia_queue_consume`. It fails, and changes nothing, if any other role can still reach either function. Repeat its last query until it prints `running_erasure|0`.

Paused, for every shop:

- **Recovery** (`recover_pending_uninstall_privacy`): no held `shop/redact` is decided, under the old rule or the new one. Pausing only the finalizer is not enough, because recovery already deletes rows when it writes the fence.
- **The finalizer** (`finalize_pending_shop_privacy`): no fenced shop is drained further.

Not paused:

- **Direct staging of a new `shop/redact`.** When the worker processes one for a shop that is uninstalled in its first installation and has no unprocessed customer data request, it writes the fences at once, and they delete rows in that transaction. This is the shipped rule, not migration 88. The finalizer drains the rest after the resume.
- Physical cleanup of artwork and previews, customer privacy requests, and webhook intake.

While paused, the worker logs `UNINSTALL_PRIVACY_RECOVERY_UNAVAILABLE` on every pass, and generic uninstall accounting waits too.

## 4. Checkpoint and isolated rehearsal

Take the [checkpoint](../README.md#apply-a-migration-through-the-guarded-schema-owner) as `pre-20261218000100.dump`. It is taken after the pause, so the copy starts paused too. Then practise steps 5 to 8 on a copy, on the host, so the data never leaves it.

**`owner` and `migrate` run on whatever `DB` names.** Do the whole practice in the subshell below, so `DB` cannot stay changed or point at production by accident:

```sh
(
  set -eu
  LIVE=$DB DB=insignia-erasure-practice DUMP='<absolute path of the checkpoint on the host>'
  on_host() { ssh -o BatchMode=yes prod "$@"; }
  trap 'on_host "docker rm -fv $DB"' EXIT
  on_host "docker run -d --name $DB --network none --tmpfs /var/lib/postgresql -e POSTGRES_USER=insignia -e POSTGRES_DB=insignia -e POSTGRES_HOST_AUTH_METHOD=trust \$(docker inspect -f '{{.Config.Image}}' $LIVE) -c insignia.practice_copy=on"
  # During its first start the server answers on the local socket only, so wait for TCP.
  for _ in $(seq 60); do on_host "docker exec $DB pg_isready -q -h 127.0.0.1" && break; sleep 1; done
  # Role names and memberships only, no passwords. One error is expected: role "insignia" already exists.
  on_host "docker exec $LIVE pg_dumpall -U insignia --roles-only --no-role-passwords | docker exec -i $DB psql -X -q -U insignia -d insignia"
  # A restore error can quote a row, so it goes to a file beside the checkpoint, never to this terminal.
  on_host "docker exec -i $DB pg_restore -e -U insignia -d insignia < '$DUMP' 2> '$DUMP.restore.log'"
  migrate 87 20261215000300 --allow-manual
  owner < preflight.sql       # step 6
  owner < resume.sql          # step 7, in the copy
  owner < practice-run.sql    # plays the worker, because none runs here
  owner < verify.sql          # step 8
)
```

`practice-run.sql` runs only on a server started with `insignia.practice_copy=on`, and refuses one that a runtime login is connected to. The copy lives in memory only. Delete `.restore.log` with the checkpoint. The output must match steps 6 and 8. An `artwork_assets` row cannot drain here, because no storage worker runs. The container and its copy of the data are removed at the end; check with `docker ps -a`. On any difference, stop and stay paused.

## 5. Guarded apply (production write)

1. `migrate 87 20261215000300 --allow-manual --dry-run`. The row above `(1 row)` must still show `87 | 20261215000300`.
2. `migrate 87 20261215000300 --allow-manual`. The row above `(1 row)` must show `88 | 20261218000100`. Note the UTC time.

Apply it before the new images start: their restore-exclusions tool refuses schema 87. Running images work with either schema and log the expected `schema_ledger_drift` line.

## 6. Check before erasing

On production, first [release](../README.md#promote-to-production) a commit that contains the fix for [#1138](https://github.com/optidigi/insignia/issues/1138), while still paused. Without it, webhook cleanup can pass over a receipt once more than 100 expired ones exist, and production had 105 on 19 December 2026. Erasure of a generation cannot finish until that cleanup is done, so it could stall. A release does not change the pause. Do not run `scripts/privacy/runtime-grants.sql` or `deployment/lifecycle/runtime-grants.sql` while paused: they grant the paused functions again.

After that release, and right before step 7, run `owner < pause.sql` again and expect `running_erasure|0`. Then run `owner < preflight.sql` again. Expect `ledger|88|20261218000100`, `rule_installed|true`, `rule_agrees|true`, and otherwise the step 1 output. On any difference, stay paused.

## 7. Resume (starts the erasure, irreversible)

`owner < resume.sql`. The next pass decides the case. The finalizer then works in small slices, at most three generations per pass, until both generations have drained. Earlier generations wait for shared rows, and the last slice waits for queue cleanup.

To stop midway, run `pause.sql` again. Deleted rows stay deleted; the rest waits and resumes from the same fence.

## 8. Verify

`owner < verify.sql` until it prints:

- `decided|shops|1`, `generations|drained|2` and no `pending` line, `identity|erased|1`.
- Only these `rows|…` tables, which hold keyed proof and no merchant data: `customer_privacy_receipts`, `generic_uninstall_scopes`, `inbox_messages`, `installation_generations`, `shop_privacy_fences`, `shop_privacy_finalization`, `shop_privacy_identity`, `shop_privacy_successor_decisions`, `shops`, `uninstall_privacy_recoveries`, `uninstall_privacy_scopes`.

Also run `preflight.sql`: `SELECTED_BY_NEW_RULE` is `0` and the `HELD` lines are unchanged. Artwork files are deleted by the storage worker, so confirm separately that none are left if step 1 listed `artwork_assets`.

## Restore the previous rule

Possible only until the first erasure is decided under the new rule. Pause, then, as the schema owner:

```sh
sh previous-rule.sh | owner
```

It runs the migration's down block and returns the ledger to `87 | 20261215000300`. It works only while 88 is the last migration applied. The database refuses with `shop erasure under the uninstall window has started` once a case was decided. Check with `preflight.sql`, then run `resume.sql`. Also revert the merge: later releases expect migration 88, and every staging deploy stops while it is pending.

## What cannot be undone

- Rows deleted by the fence or by a finalizer slice, and the erased shop identity. A pause only stops what has not run yet.
- Restoring the checkpoint over production is not a way back: it would also undo every other shop's later work, and the exclusions import would erase the case again.
- The decision and fence rows stay as proof. After the first decision, going back means a new forward migration.

## Staging

Done on 19 December 2026 ([record](../../../docs/history/delivery-2026-12-19.md#migration-88-on-staging)). These steps stay for a staging database that still needs 88.

The staging worker erases what the rule selects there, so the [standing permission](../../../docs/delivery/operating-model.md#effective-resource-scope) to finish marked migrations on staging does not cover this one: decide it on the step 1 output.

**Every staging deploy waits from the merge until 88 is applied there**, including deploys of later, unrelated commits: the deploy refuses the marked file and the old containers keep serving. So merge only when the staging apply is planned.

1. Before the merge, with `DB=insignia-staging-db-1`, run `owner < preflight.sql` and record the `SELECTED…` and `held_for_now` counts. If a selected shop must stay, do not merge.
2. After the merge, set `IMG` to the merged commit's image and run steps 3 to 8 against staging. The expected counts are those of step 1 on staging, not the production ones.
3. Deploy. If 88 was applied before the tracker's deploy, that deploy runs by itself. If the tracker came first, it refused the file: rerun it as root ([staging steps](../README.md#release-channels)). Either way, confirm that the running images come from the merged commit.

With no selected shop, step 6 shows `ledger|88|20261218000100`, `rule_installed|true`, `rule_agrees|true`, `selected|shops|0` and no `rows|…` line, and step 8 prints only `decided|shops|0`.

## Rehearsal

[The rehearsal test](../../../packages/database/test/shop-privacy-uninstall-window-rehearsal.test.ts) runs these files in this order on synthetic data in CI. Locally, with the PostgreSQL 18 programs in `INSIGNIA_PG_BIN`:

```sh
node scripts/database/isolated.mts -- corepack pnpm --filter @insignia/database exec vitest run test/shop-privacy-uninstall-window-rehearsal.test.ts
```
