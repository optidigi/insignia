# Operator shop erasure admission and restore handoff

The [owner's decision](../delivery/shop-erasure-operator-decision.md) defines the
case. The [migration](../../packages/database/migrations/20261216000100_shop_erasure_operator.sql)
is for detached synthetic rehearsal on PostgreSQL 18, application schema 88
and pg-boss schema 48. Its fixture check requires the project launcher's
`insignia_local` database over a Unix socket with TCP disabled. Database name and
connection settings are additional checks inside the detached rehearsal.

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

Only the named PostgreSQL login calls `shop_erasure_operator.admit(approval_id)`.
Use a dedicated connection with the approved lock, statement and transaction
timeouts set before one autocommitted call at READ COMMITTED. The rehearsal
caps are 100 ms, 3 s and 5 s. A successful call returns a stable approval ID,
decision time and `GENERATION_ERASURE_STAGED`. An identical retry can read
the result after expiry. This migration provisions zero operator or runtime
grants. A fixture owner can grant schema USAGE and EXECUTE on `admit(uuid)`
to the synthetic login. Its members still have to pass the login check.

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
| `privacy_inbox_id`, `scope_observed_at`, `uninstall_inbox_id` | The original immutable blocked receipt, exact frozen scope observation and original private callback references. Validate receipt provenance and scope and keep original collection/deadline values. A compacted callback may lack its transport or destination; the exported decision is committed evidence. A contradictory surviving callback or destination fails. |
| `operator_name`, `approved_by`, `evidence_digest`, `review_digest`, `counts`, `reason`, `approved_at`, `decided_at`, `expires_at` | Immutable audit. Preserve the fixed reason `EARLY_BLOCKED_SHOP_REDACT`, bigint/UUID identities and full timestamp precision. The execution expiry is historical after a decision commits. |

The restore reader needs a new, explicit schema and bundle identity covering the
operator table and the unchanged proof key. In the existing offline owner's
transaction, validate the owned source, freshness, predecessor authority,
matching receipt and scope, and exact target before replay. Insert the verified
decision **before** its matching `public.shop_privacy_fences` row and preserve
the fence's original `created_at` transport cutoff. Then use existing exact
queue cleanup and bounded finalization. A pre-erasure backup can contain more
quote/asset fan-out than the source had at admission. Prove the restored
staging effects stay inside the approved shop and generation before invoking
helpers that follow historical payload references. A duplicate replay must
match the entire decision and fence. The decision's installation token stays
identical across finalizer compaction. The live `approvals` table and the
`approve` and `admit` procedures are outside the replay format. Copying an
approval would recreate an execution capability.

Both version-2 restore directions put schema 88 on HOLD. Qualify the new
reader with an actual pre-erasure backup on the detached target, including
expiry replay, object custody and readiness checks, before replacing that
guard. The production restore/backup evidence and any change to the rollout
boundary belong to a separate owner decision.

## Rehearsal entry point

Build the worker and its dependencies with
`corepack pnpm --workspace-concurrency=1 --filter '@insignia/worker...' build`.
Run the entire database exercise inside `node scripts/database/isolated.mts --`
with the installed PostgreSQL 18 tools. Start with schema 87, install queue
48 using `INSIGNIA_QUEUE_OWNER_INSTALL=explicit-reviewed-owner-operation node
scripts/database/install-queue.mts`, and run the existing
`shop-privacy-successor` and `shop-privacy-finalizer` tests. The rehearsal can
reach schema 87 by rolling back just the new migration before any decision
exists.

In that disposable cluster, create fixture roles `insignia_runtime` and
`insignia_queue_consume`. Before migrating to 88, give those roles schema
USAGE, table privileges and function EXECUTE through the migration owner's
default privileges to exercise the migration's revocation. Run
`SHOP_ERASURE_REHEARSAL=1 corepack pnpm test:database shop-erasure-operator`
against the launcher's socket. This suite provisions the named synthetic
login and checks admission with real role sessions. After it commits a
decision, the isolated down migration must refuse.
