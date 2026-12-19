# Production apply: three database-only privacy migrations (December 2026)

**Historical record.** Completed on 10 December 2026. Moved from `deployment/m5-runtime/privacy-apply-2026-12/README.md` on 19 December; the SQL files it names stay in that directory.

This runbook applies migrations 77–79 to the production database before shop `9931aca5` reaches its erasure deadline (19 December 2026, 02:12Z). The owner chose this path (P2) on 8 December 2026. The apply must finish by **17 December 2026, 12:00Z**. The [current state](../delivery/state.md#active-assignment) owns the schedule and the gates.

- **Scope:** database only. The production images stay on `7dc2d982`. Its worker already calls every function these migrations replace, with unchanged signatures.
- **Writes:** this is a production database write. It needs the owner's explicit go under the [operating model](../delivery/operating-model.md#effective-resource-scope); run it only after that go for this window.
- **Not included:** migration 80 (`20261208000300`, [#814](https://github.com/Optidigi/insignia/pull/814)) and the alert change in [#815](https://github.com/Optidigi/insignia/pull/815). They ship with the next full production release. The alert expectations below are for the `7dc2d982` worker.
- **Evidence:** rehearsed twice on an isolated restore of a production checkpoint on 8 December 2026 (76 → 78, then 76 → 79). Staging has run schema 79 since 12:14:45Z on 8 December and schema 80 since 12:35:49Z. The rehearsal records stay with the operator, outside the repository.

| # | File | sha256 | Guard (rows, last) | Expect after |
|---|---|---|---|---|
| 1 | `20261207000200_generic_uninstall_resolution.sql` ([#787](https://github.com/Optidigi/insignia/pull/787)) | `51e92c84…43a6` | `76 20261128000100` | `77 \| 20261207000200` |
| 2 | `20261208000100_shop_privacy_successor_erasure.sql` ([#785](https://github.com/Optidigi/insignia/pull/785)) | `8b3735a0…7908` | `77 20261207000200` | `78 \| 20261208000100` |
| 3 | `20261208000200_compacted_receipt_topic.sql` ([#810](https://github.com/Optidigi/insignia/pull/810)) | `523e4f61…221a` | `78 20261208000100` | `79 \| 20261208000200` |

## Setup

Operator machine: a checkout of `origin/main` at or after `37269fba` (#810). Check the three sha256 values above with `sha256sum packages/database/migrations/2026120*`.

Load `guarded` and `psql_owner` from the runtime README's [guarded schema owner section](../../deployment/m5-runtime/README.md#apply-a-migration-through-the-guarded-schema-owner), with `DB=insignia-prod-db-1`. `psql_owner` sets `lock_timeout=5s`. Note the UTC time of every step.

Shorthands used below (`R` is the directory of the SQL files):

```sh
M=packages/database/migrations
R=deployment/m5-runtime/privacy-apply-2026-12
RO() { ssh -o BatchMode=yes prod "docker exec -i insignia-prod-db-1 psql -X -At -U insignia -d insignia"; }   # feed only read-only SQL
```

The three SQL files are read-only. Each starts with `SET default_transaction_read_only=on`:

- [`state.sql`](../../deployment/m5-runtime/privacy-apply-2026-12/state.sql): ledger, per-shop and total row counts, shop and generation identity flags, uninstall and privacy receipts, finalizer state, ACL digests and privileges.
- [`readback.sql`](../../deployment/m5-runtime/privacy-apply-2026-12/readback.sql): ledger, the compaction function, ACL digests, privileges, expired-transport rows and the facts gap check `gap_i`.
- [`six.sql`](../../deployment/m5-runtime/privacy-apply-2026-12/six.sql): erasure state of the six shops the drain erases.

## 0. Preconditions (read-only)

```sh
ssh -o BatchMode=yes prod 'docker ps --format "{{.Names}} {{.Image}} {{.Status}}" | grep insignia-prod'   # images unchanged since 7dc2d982
RO < $R/state.sql > prod-before.txt
RO < $R/readback.sql > prod-readback-before.txt
```

Expected values (production, 8 December 12:15Z):
- `ledger|76|20261128000100`.
- `generic|pending|…` totals 7, `finalization|…|drained=false` 6, status `unrecoveredBlockedReceiptCount: 3`.
- `facts_total|109`, `gap_i|0`, transport `app/uninstalled|digest=false|3` and `|digest=true|2`.
- `digest|relations` is `c475932006018a317b4d4487731f0353`. A restore shows `822421560a21…` instead, because live production keeps an explicit owner-only ACL on 7 privacy relations and `pg_dump` drops it. The two are equivalent.
- `digest|schemas` varies with live sessions (temporary schemas). Use the temp-free form in step 4.

If production has moved on (new installs, uninstalls or redacts), stop and compare per shop with the 8 December baseline in the rehearsal records before going on.

## 1. Checkpoint

Take the checkpoint as in step 2 of the [guarded schema owner section](../../deployment/m5-runtime/README.md#apply-a-migration-through-the-guarded-schema-owner):

```sh
ssh -o BatchMode=yes prod 'umask 077; d=$HOME/tmp/insignia-prod-checkpoint-<date>; mkdir -p -m 0700 "$d"
  docker exec insignia-prod-db-1 pg_dump -U insignia -d insignia -Fc > "$d/pre-20261207000200.dump"
  sha256sum "$d/pre-20261207000200.dump"; docker exec -i insignia-prod-db-1 pg_restore -l < "$d/pre-20261207000200.dump" | grep -c "TABLE DATA"'
```

Expect about 1.34 MB and 88 TABLE DATA entries. An isolated restore of an identical-shape checkpoint was verified twice on 8 December: all 90 table counts equalled production and `pg_restore` returned 0. Repeat the restore only if the shape of production changed.

## 2–3. Dry run, then apply, one file at a time

Run each dry run immediately before its apply, because each guard expects the previous apply. Every dry run must end with the **old** ledger line, and every apply with the **new** one. Any other output means stop.

```sh
# file 1
guarded $M/20261207000200_generic_uninstall_resolution.sql 76 20261128000100 | sed 's/^COMMIT;$/ROLLBACK;/' | psql_owner   # last line 76 | 20261128000100
guarded $M/20261207000200_generic_uninstall_resolution.sql 76 20261128000100 | psql_owner                                  # last line 77 | 20261207000200
# file 2
guarded $M/20261208000100_shop_privacy_successor_erasure.sql 77 20261207000200 | sed 's/^COMMIT;$/ROLLBACK;/' | psql_owner # 77 | 20261207000200
guarded $M/20261208000100_shop_privacy_successor_erasure.sql 77 20261207000200 | psql_owner                                # 78 | 20261208000100
# file 3
guarded $M/20261208000200_compacted_receipt_topic.sql 78 20261208000100 | sed 's/^COMMIT;$/ROLLBACK;/' | psql_owner         # 78 | 20261208000100
guarded $M/20261208000200_compacted_receipt_topic.sql 78 20261208000100 | psql_owner                                        # 79 | 20261208000200
```

- **File 3 output.** Before the drain, file 3 prints `INSERT 0 0` for the backfill, then `INSERT 0 1` for the ledger row.
- **Timing.** All six runs fit in one minute. Rehearsed server-side statement times were 2.7, 9.6 and 4.4 ms; each `docker exec` round trip took 84–91 ms.
- **Order.** Apply all three files in the same minute, so that no successor compaction runs under the old body of `compact_erased_shopify_delivery`. Compaction starts only after passes 1–3, so even a pause of several minutes is harmless (see check 3 in step 5).
- **Retry.** A `lock_timeout` or guard abort leaves nothing applied: re-run the same line.

Locks held at commit (from the rehearsal dry runs):
- **File 1:** `RowExclusiveLock` on `schema_migrations` only.
- **File 2:** `ShareRowExclusiveLock` on `installation_generations` and `customer_privacy_receipts`, which blocks their writes for about 10 ms. `AccessExclusiveLock` on the view `shop_privacy_finalization_targets` and the new table `shop_privacy_successor_decisions`. Plus catalog toast locks.
- **File 3:** no table lock stronger than `RowExclusiveLock` (on `shopify_expired_transport`). Its backfill takes only `AccessShareLock` reads on facts, inbox, deliveries and the evidence tables. `CREATE OR REPLACE FUNCTION` takes no table lock.

## 4. Immediate readback (read-only)

```sh
RO < $R/readback.sql > prod-readback-after.txt
RO < $R/state.sql > prod-after.txt
RO <<'SQL'
SET default_transaction_read_only=on;
SELECT 'digest|schemas_notemp|'||md5(string_agg(nspname||':'||coalesce(nspacl::text,''),'|' ORDER BY nspname)) FROM pg_namespace WHERE nspname !~ '^pg_(toast_)?temp_';
SQL
```

Expect:

| Line | Value after 79 |
|---|---|
| `ledger` | `79\|20261208000200` |
| `fn\|compact` (body md5) | `14d9e48225f9413976082ffef13dc681`, `secdef=false`, `cfg={search_path=pg_catalog}`, `acl={insignia=X/insignia}`. It was `13065a3a…a8a7` before |
| `fn\|records_topic` | `true` |
| `digest\|functions` | `f9d175573b108a85abd54d8a6c00f79e` |
| `digest\|relations` (live production) | `30c39122fcc98906740f41468778c2d0`, computed on a restore with the explicit production ACLs re-created; that restore equalled live production's before-value `c4759320…` at 76. Do **not** expect `49d55a1f…`: that is the restore and staging value |
| `digest\|columns`, `digest\|memberships` | unchanged: `fb26a05f…5981`, `bfb08b35…634b` |
| `digest\|schemas_notemp` | `4675c1fbc2b242766c738a62173e6170` |
| `priv\|…` lines | identical to `prod-before.txt`. Only `insignia` can execute `compact_erased_shopify_delivery`; `insignia_worker` and `insignia_queue_consume` keep `obligations=true` |
| `successor\|…` | none yet. Status `unrecoveredBlockedReceiptCount: 6` before pass 1 |
| `gap_i` | `0` |

Logs, after two passes (1 minute):

```sh
ssh -o BatchMode=yes prod 'docker logs --since <apply time> insignia-prod-worker-1 2>&1 | grep -E "UNINSTALL_PRIVACY_RECOVERY_UNAVAILABLE|SHOP_PRIVACY_FINALIZATION_UNAVAILABLE|CUSTOMER_PRIVACY_CLEANUP_UNAVAILABLE|WEBHOOK_RETENTION_UNAVAILABLE"'
```

Expect 0 lines. Any line means a function call failed: pause (below), then read the database log (`docker logs insignia-prod-db-1 --since <apply time> | grep ERROR`).

## 5. Drain watch (read-only)

- **Duration.** The drain took 54 passes in both rehearsals. At one pass every 30 s that is about 27 minutes; allow 60.
- **Per pass.** `finalize_pending_shop_privacy(3)` advances 3 of the 12 targets by one table slice per pass, and generation 1 waits on generation 2. The finalizer returns progress, `dependency_pending` or `drained`, about 3 rows per pass. A pass takes a few milliseconds of database time.
- **Rehearsed sequence:** pass 1: recover 4, cover 7, queue cleanup 2. Pass 2: recover 2, cover 2. Passes 3–50: `progress` and `dependency_pending` alternate. Passes 51–54: `drained: 3`. From pass 55: `{}`.

Check about every 10 minutes:

```sh
RO < $R/six.sql
RO <<'SQL'
SET default_transaction_read_only=on;
SELECT count(*) FILTER (WHERE drained_at IS NULL) undrained, count(*) total FROM shop_privacy_finalization;   -- 6/12 → 12/18 after passes 1-2 → 0/18
SELECT count(*) FROM generic_uninstall_scopes g JOIN inbox_messages e ON e.id=g.inbox_id WHERE e.state<>'processed';   -- 7 → 0 within 2 passes
SQL
```

Done when all of these hold:
1. **Six shops.** All six `six.sql` rows read `t|0|0|0|1|0` (identity erased; 0 credentials, configs and idempotency rows; 1 successor decision; 0 undrained). Undrained is 0 of 18.
2. **Other shops.** `pershop|` lines for every other shop and for `<null>` differ from `prod-before.txt` only where live traffic explains it. In the rehearsals they were identical.
3. **Readback.** Re-run `readback.sql`:
   - `transport|app/uninstalled|digest=false|8` (3 plus the 5 compacted generation-2 receipts `25f532b9`, `587787c5`, `78312615`, `e39e1d0d`, `f8effc83`), and `|digest=true|2` unchanged.
   - `gap_i|0`: facts rows with neither a delivery row nor an expired-transport row. If it is not 0, a compaction under the old body slipped past the backfill (file 3 was not applied in time). Re-running file 3's backfill `INSERT` as the schema owner repairs it; that is a production write and needs the owner's go.
4. **Steady state.** The finalizer returns `{}`. The worker logged the alert transitions in step 6.

To check erasure, use `six.sql`, not a `shop_domain IS NOT NULL` query. The finalizer rewrites the domain to `<shop_id>.erased.invalid`, so that query returns 1 even after a correct erasure.

Then shred the checkpoint, unless the owner keeps it as the only pre-erasure copy (see Rollback).

## 6. Alert expectations (worker `7dc2d982`, `queue_job_rejected`, level 50)

The worker logs a class when it appears or its count changes, and otherwise at most once an hour. When a class clears it logs `queue_job_rejection_cleared` once at level 30.

| Class | Now (hourly) | During the drain | After the drain |
|---|---|---|---|
| `ShopPrivacyAuthorityRequired` | 3 | pass 1: count 2; pass 2: cleared (info) in the rehearsal | **none** for the authorized drain targets. Expected permanent scope holds can keep this alert active |
| `SHOP_PRIVACY_DEPENDENCY_PENDING` | 3 | changes with the round-robin: about 12 error lines (count 3) and 12 cleared lines over the drain | **none**; it ends with `cleared` |
| `TransientPayloadExpiredUnresolved` | 6 | pass 1: count 1 | **1 hourly** until step 7 closes `aaf547ed` |
| `UninstallPayloadRetentionBlocked` | 14 | unchanged, no extra line | **14 hourly, permanent and growing** |
| `PrivacyRetentionBlocked` | 2 | unchanged | **2 hourly** on the baseline, including processed receipts after step 7 while they remain in the category (`3add0252`, `af095ad4`) |
| `UnknownPayloadRetentionBlocked` | 0 | 0 | **0** (fixed by #810) |
| `UnsupportedPayloadRetentionBlocked` | 0 | 0 | 0 |
| `UninstallRecoveryUnresolved` | 0 | 0 | 0 |

On `7dc2d982`, `TransientPayloadExpiredUnresolved` uses `unresolved_count`. The uninstall and privacy retention alerts use `category_count`, which includes processed receipts whose payloads have been erased. In the later release, [#815](https://github.com/Optidigi/insignia/pull/815) makes `PrivacyRetentionBlocked` and `UnknownPayloadRetentionBlocked` use `unresolved_count` and removes the duplicate `UninstallPayloadRetentionBlocked` class. Privacy alerts on that release reflect the receipts still unresolved at the time.

Check `ShopPrivacyAuthorityRequired` against per-shop evidence. A redact without qualifying uninstall proof can remain on an expected permanent scope hold and keep the aggregate alert active. Track that hold separately. Use the authorized targets' progress and completion checks in step 5 to identify a stalled drain.

Unexpected: a new class, `SHOP_PRIVACY_DEPENDENCY_PENDING` still changing 60 minutes after the apply, or `UnknownPayloadRetentionBlocked` above 0. In each case run `readback.sql` and check `gap_i`.

## 7. Close the three shop-less receipts (owner go, 8 December 2026)

After the drain is done, the owner approved one guarded write that closes the pending receipts `aaf547ed` (`app/uninstalled`), `3add0252` (`shop/redact`, same shop) and `af095ad4` (`shop/redact`). They arrived on 18–19 November, their bytes are erased, and this database never held data for their shops.

The write sets `state='processed'` only on those three `inbox_messages` rows, and only where `shop_id IS NULL`, `state='pending'`, `erasure_state='erased'` and the topic is `shop/redact` or `app/uninstalled`. Immediately before it, re-check in the same transaction that no `shops` row matches the shop by domain or by signed shop id and that no erased identity digest matches. This runbook does not contain the statement: write it before the window, have it reviewed, and include it in the owner's go. Run it first as a dry run that ends in `ROLLBACK`, with an expected affected row count of exactly 3, and record it in the deploy receipt.

After commit, read back the exact three receipt IDs from the reviewed statement. Accept the close only when all three rows have `state='processed'`, `erasure_state='erased'` and `shop_id IS NULL`.

On the next worker pass, `TransientPayloadExpiredUnresolved` should clear if `aaf547ed` was the last unresolved expired uninstall receipt. Closing the two redacts reduces unresolved privacy coverage by two. `PrivacyRetentionBlocked` can still report both on `7dc2d982` because it counts the whole category. Use the committed row states as the acceptance check.

## Pause switch

To stop shop erasure without a restore, revoke the finalizer's rollout grant. This is a production write; the [operating model](../delivery/operating-model.md#effective-resource-scope) says who may do it:

```sql
REVOKE EXECUTE ON FUNCTION public.finalize_pending_shop_privacy(integer) FROM insignia_queue_consume;
```

- **Why this pauses erasure.** On production the function ACL is `{insignia=X/insignia,insignia_queue_consume=X/insignia}`. `insignia_worker` gets EXECUTE only through `insignia_queue_consume`.
- **What the `7dc2d982` worker does.** It checks `has_function_privilege` first. Once the grant is revoked it returns `{}` without calling the finalizer.
- **What keeps running.** Recover, cover and generic resolution (file 1) still run, and compaction already committed in finished slices stays.
- **Resume:** `GRANT EXECUTE ON FUNCTION public.finalize_pending_shop_privacy(integer) TO insignia_queue_consume;`.
- **Check:** `SELECT proacl FROM pg_proc WHERE oid='public.finalize_pending_shop_privacy(integer)'::regprocedure;`.

## Rollback: forward only

- **Failed apply.** A failed apply rolls itself back: single transaction, ledger guard, `lock_timeout`.
- **No down migrations after the apply.**
  - The `20261208000100` down drops `shop_privacy_successor_decisions`, and the successor proof with it.
  - The `20261208000200` down only restores the old compaction body. It brings back the `UnknownPayloadRetentionBlocked` noise for future compactions; the topic rows it wrote stay.
  - The `20261123000100` down guard refuses once transport or finalization rows exist.
- **Restore point.** The pre-apply checkpoint is the only one. Restoring it after the drain brings back the six shops' erased data and discards every other production write since the checkpoint.
- **Exclusions tool.** On the `7dc2d982` tree, [`restore-exclusions`](../../scripts/privacy/restore-exclusions.md) holds on the 109 retained facts rows, so it cannot protect such a restore. [#812](https://github.com/Optidigi/insignia/pull/812) narrows the export on `main`; check that it exports from production before relying on it.
- **After any restore:** re-apply all three files and let the worker drain again before the 19 December 02:12Z deadline.
