# Operator shop erasure admission and restore handoff

The [owner's decision](../history/shop-erasure-operator-decision-2026-12.md) authorizes
implementation and detached synthetic rehearsal. The
[fixture SQL](../../test-fixtures/shop-erasure-operator/authority.sql)
overlays the ordinary 90-entry application ledger on PostgreSQL 18 with
pg-boss schema 49. It runs outside dbmate and requires the rehearsal's
SCRAM-authenticated private Unix socket, TCP disabled, and the fixture
identity `shop_erasure_operator.fixture_version() =
'insignia-shop-erasure-rehearsal-v1'`. Shipped migrations and operation
packages use the ordinary schema and v2 backup and restore path.

## Owner and named operator

The schema owner runs `shop_erasure_operator.preflight(privacy_inbox_id,
uninstall_inbox_id)` in a read-only transaction. It returns an opaque keyed
`digest` and per-category `counts`. Refusals report the condition without
returning shop identifiers or webhook content.

The owner calls `shop_erasure_operator.approve(approval_id, case_ref,
operator_name, privacy_inbox_id, uninstall_inbox_id, evidence_digest,
review_digest, attestation, ceilings, expires_at, lock_ms, statement_ms,
transaction_ms)`. Use fresh UUIDs for the approval and the opaque private
case reference. The private review identified by `review_digest` binds the
environment, app and release, object inventory, disposition of every copy,
legal-hold clearance and the isolated restore preflight. The fixture
attestation requires `backupDisposition: DISPOSABLE`, `objectCustody:
DISPOSABLE`, `legalHold: CLEAR` and `restorePreflight: ISOLATED_PASSED`.
The database verifies the shape and the positive attestation. The owner
verifies the facts behind it. The ceilings object covers every preflight
category, each capped at 100. Approval expires within 15 minutes.

The named PostgreSQL login calls `shop_erasure_operator.request(approval_id)`.
It can submit the immutable request or read its own committed result. Its SQL
transaction cannot stage erasure, even if it defers its commit or changes
session timeouts. Its members still have to pass the login check.

Once the request commits, the detached fixture owner runs
`node test-fixtures/shop-erasure-operator/admit.mts APPROVAL_UUID` using the
private fixture-owner URL. The runner reads the immutable budgets, opens a
separate connection with those startup timeouts at READ COMMITTED, and sends
one parameterized admission statement in an implicit transaction. The schema
owner holds the mutation privilege. Neither the named login nor runtime roles
can call `admit(uuid)` or write the authority tables. The fixture SQL provisions
zero grants. A fixture owner can grant schema USAGE and EXECUTE on
`request(uuid)` to the distinct synthetic login.

The private fixture uses SCRAM for local connections with separate owner and
operator credentials. Keep the fixture-owner credential in the trusted
runner's custody. The caps are 100 ms for lock waits, 3 s for the statement
and 5 s for the transaction. PostgreSQL applies those timers on the owner
connection. Admission checks expiry before staging and again after the
immediate fence effects inside the same statement. A timeout or an expiry
detected there rolls back the transaction. The final check precedes the
server's commit and does not guarantee the wall-clock time at which WAL
becomes durable. After an ambiguous reply, the named login can read the
stable approval ID, decision time and `GENERATION_ERASURE_STAGED` through
`request(uuid)`, even after expiry.

The admission locks the shop and exact current installation first and takes
short NOWAIT relation locks on collection, routing, queue and staging tables.
The locks exclude concurrent writes by other shops for the duration of
admission and refuse any already-writing transaction. An unfinished
collection that starts after those locks waits until admission ends, so its
collection time remains later than the fence. This lock footprint has only
been assessed for a detached rehearsal. Quote and artwork cases with
draft/proposal fan-out, and quotes alongside purchase payload inventory, remain on hold. The existing helpers can follow payload references
outside the initial row budget. An elapsed deadline, changed evidence,
unassigned transport or open customer obligation refuses the whole admission.

## Exact restore interface

The private source table is `shop_erasure_operator.decisions`. Export one
minimal record per committed decision with these columns.

| Columns | Restore rule |
| --- | --- |
| `approval_id`, `case_ref` | UUID keys for idempotent import. A duplicate must match the full existing record. A conflicting UUID or target fails. |
| `shop_id`, `installation_generation`, `installation_token` | Internal shop ID, generation as decimal text and the existing keyed installation token. On the isolated target, lock the shop then its installation row. Require exact current inactive identity and a matching token derived with `public.shop_privacy_installation_token(shop_id, external_installation_id)`. An already tokenised installation must match verbatim. |
| `privacy_inbox_id`, `scope_observed_at`, `uninstall_inbox_id` | The original immutable blocked receipt, exact frozen scope observation and original private callback references. Validate receipt provenance and scope and preserve original collection and deadline values. |
| `destination_proof` | A required 64-character lowercase hex digest of the original destination. Carry this exact committed value into fresh authenticated exclusions after source compaction. Check any surviving authority against it. |
| `operator_name`, `approved_by`, `evidence_digest`, `review_digest`, `counts`, `reason`, `approved_at`, `decided_at`, `expires_at` | Immutable audit. Preserve the fixed reason `EARLY_BLOCKED_SHOP_REDACT`, bigint/UUID identities and full timestamp precision. The execution expiry is historical after a decision commits. |

Admission writes `destination_proof` in the same commit as the decision and
fence. The exact formula is
`public.shop_privacy_digest(jsonb_build_array('operator-restore-callback', authority.capability_digest))`,
where `authority` is the locked `public.uninstall_delivery_authority` row for
`uninstall_inbox_id`. The admitted case binds that inbox to its verified
destination and installation. The existing proof key stays in the database
and its encrypted backup. The digest carries the original destination
attestation after finalization deletes the raw binding.

The restore reader needs a new, explicit fixture and bundle identity covering
the operator table and the unchanged proof key. In the existing offline owner's
transaction, validate the owned source, freshness, predecessor authority,
matching receipt and scope, and exact target before replay. Insert the verified
decision **before** its matching `public.shop_privacy_fences` row and preserve
the fence's original `created_at` transport cutoff. Then use existing exact
queue cleanup and bounded finalization. A pre-erasure backup can contain more
quote/asset fan-out than the source had at admission. Prove the restored
staging effects stay inside the approved shop and generation before invoking
helpers that follow historical payload references. A duplicate replay must
match the entire decision and fence. The decision's installation token stays
identical across finalizer compaction. The live `approvals` and `requests` tables
and their entry points are outside the replay format. Copying an approval and
its request would recreate an execution capability.

Ordinary v2 handles the shipped schema and refuses an operator-only
successor fence because the envelope lacks normal successor authority.
The [dedicated v3 rehearsal](../../scripts/privacy/restore-exclusions.md#operator-decisions-in-the-isolated-fixture)
checks authenticated replay against an actual pre-erasure backup.
Production restore and backup
evidence and any change to the rollout boundary require a separate owner
decision.

## Rehearsal entry point

With the pinned Node and pnpm dependencies installed and PostgreSQL 18 tools
on PATH or in `INSIGNIA_PG_BIN`, run:

```sh
node test-fixtures/shop-erasure-operator/rehearse.mts
```

The runner builds the worker dependency closure, holds
`~/tmp/insignia-1032-db.lock`, and starts a fresh private SCRAM cluster. It
installs the ordinary schema and queue 49, checks the exact
[reviewed migration ledger](../../test-fixtures/shop-erasure-operator/reviewed-ledger.mts)
before and after applying the fixture, and fails if any operator test is
skipped. A failed operation or expiry rolls back inside the transaction. The
launcher removes the disposable cluster when the rehearsal ends.

Run `node test-fixtures/shop-erasure-operator/rehearse.mts --restore-only`
for a fresh restore fixture under the same lock. It verifies repeat replay
after full drain and first import from a fresh post-compaction export. A
backup from before the private callback or a conflicting destination stays
on HOLD.

The outer restore rehearsal owns one private mode-0700 directory on tmpfs
for the synthetic keys, dumps and staged objects. On completion or
`SIGINT`/`SIGTERM`, it waits for the isolated child to stop its test
process group and shut down PostgreSQL before removing the exact tmpfs
directory. A failed PostgreSQL shutdown retains the separate cluster
directory for inspection. `SIGKILL` of the outer launcher prevents its
cleanup handler from running.

Run `node --test test-fixtures/shop-erasure-operator/rehearse.test.mts`
with `INSIGNIA_PG_BIN` to verify normal cleanup and cancellation after
the fixture has written a private key, dump and objects.
