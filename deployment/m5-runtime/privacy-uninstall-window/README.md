# Migration 88: shop erasure uninstall window

`20261218000100_shop_redact_uninstall_window.sql` lets automatic erasure accept a `shop/redact` collected up to 5 minutes before the exact private uninstall proof ([rule and evidence](../../../docs/architecture/shop-erasure-reinstalled-shops.md#uninstall-window-migration-88), [owner decision](../../../docs/delivery/shop-erasure-operator-decision.md)). It replaces two functions and adds one. It writes no rows and changes no grants.

**The commit itself starts erasure.** The worker runs recovery every 30 seconds. Its first pass after the commit decides every case the rule selects and writes a fence, and the fence deletes rows in that same transaction. Pause first.

**Owner's go is needed four times:** pause (step 3), migration (step 5), erasure (step 7), and deleting or keeping each backup copy (step 2). Nothing here has been run on staging or production.

The commands use `migrate` from the [guarded schema owner section](../README.md#apply-a-migration-through-the-guarded-schema-owner), with `IMG` set to the merged commit's operations image and `DB=insignia-prod-db-1`, from a checkout of that commit:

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

| `held` reason | Meaning |
| --- | --- |
| `STILL_ACTIVE`, `GRACE_NOT_ELAPSED` | Installed, or uninstalled less than 48 hours ago |
| `REQUEST_BEFORE_INSTALLATION`, `OUTSIDE_FROZEN_SCOPE` | The request cannot be about this installation |
| `PRIVATE_PROOF_MISSING`, `PRIVATE_PROOF_NOT_EXACT`, `PRIVATE_PROOF_TOO_LATE` | No private callback, one for another installation, or more than 5 minutes after the request |
| `GENERIC_UNINSTALL_MISSING` | No verified generic uninstall of this installation before the request |
| `EARLIER_GENERIC_UNINSTALL_MISSING` | An earlier installation has none of its own, so the one counted here could be its late retry |
| `OPEN_DATA_REQUEST`, `OTHER_REQUEST_FENCE` | An open customer data request, or a fence from another request |

If the #1032 case is `HELD`, stop and report the reason. Do not change the rule or the data.

## 2. Backups and dumps

List every copy that contains the shop: encrypted backups, the step 4 checkpoint, older checkpoints, replicas and isolated restores. Give each an expiry or deletion time before the case's deadline in the decision document, and delete it then. Restore exclusions stop a copy from bringing the data back; they do not delete the copy.

A backup taken before migration 88 needs 88 applied to the isolated restored copy before the exclusions import ([restore exclusions](../../../scripts/privacy/restore-exclusions.md)). After step 8, take a new backup and export new exclusions with the same image.

## 3. Pause (production write)

`owner < pause.sql`. It revokes the worker's two grants and fails if any other role can still reach either function. Repeat its last query until it prints `running_erasure|0`.

Pausing only the finalizer is not enough, because recovery already deletes rows when it writes the fence. While paused:

- All automatic shop erasure waits, for every shop. Customer requests and webhook intake continue.
- The worker logs `UNINSTALL_PRIVACY_RECOVERY_UNAVAILABLE` on every pass, and generic uninstall accounting waits too.

## 4. Checkpoint and isolated rehearsal

Take the [checkpoint](../README.md#apply-a-migration-through-the-guarded-schema-owner) as `pre-20261218000100.dump`. Restore it into an isolated PostgreSQL 18 without network access, run steps 5 to 8 there, and compare the counts with step 1.

## 5. Guarded apply (production write)

1. `migrate 87 20261215000300 --dry-run`. The row above `(1 row)` must still show `87 | 20261215000300`.
2. `migrate 87 20261215000300`. The row above `(1 row)` must show `88 | 20261218000100`. Note the UTC time.

Apply it before the new images start: their restore-exclusions tool refuses schema 87. Running images work with either schema and log the expected `schema_ledger_drift` line.

## 6. Check before erasing

`owner < preflight.sql` again. Expect `ledger|88|20261218000100`, `rule_installed|true`, `rule_agrees|true`, and otherwise the step 1 output. On any difference, stay paused.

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

It runs the migration's down block and returns the ledger to `87 | 20261215000300`. The database refuses with `shop erasure under the uninstall window has started` once a case was decided. Check with `preflight.sql`, then run `resume.sql`. Also revert the merge: later releases expect migration 88, and the next staging deploy would apply it again.

## What cannot be undone

- Rows deleted by the fence or by a finalizer slice, and the erased shop identity. A pause only stops what has not run yet.
- Restoring the checkpoint over production is not a way back: it would also undo every other shop's later work, and the exclusions import would erase the case again.
- The decision and fence rows stay as proof. After the first decision, going back means a new forward migration.

## Staging

The first staging deploy after the merge applies the migration and starts erasure of any case it selects there. Run `preflight.sql` on staging before merging. If it selects a shop that must stay, pause staging first.

## Rehearsal

[The rehearsal test](../../../packages/database/test/shop-privacy-uninstall-window-rehearsal.test.ts) runs these files in this order on synthetic data in CI. Locally, with the PostgreSQL 18 programs in `INSIGNIA_PG_BIN`:

```sh
node scripts/database/isolated.mts -- corepack pnpm --filter @insignia/database exec vitest run test/shop-privacy-uninstall-window-rehearsal.test.ts
```
