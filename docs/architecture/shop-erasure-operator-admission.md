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

The named PostgreSQL login calls `shop_erasure_operator.request(approval_id)`.
It can submit the immutable request or read its own committed result. Its SQL
transaction cannot stage erasure, even if it defers its commit or changes
session timeouts. Its members still have to pass the login check.

Once the request commits, the detached fixture owner runs
`node scripts/database/run-shop-erasure-rehearsal.mts APPROVAL_UUID` using the
private fixture-owner URL. The runner reads the immutable budgets, opens a
separate connection with those startup timeouts at READ COMMITTED, and sends
one parameterized admission statement in an implicit transaction. The schema
owner holds the mutation privilege. Neither the named login nor runtime roles
can call `admit(uuid)` or write the authority tables. This migration provisions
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
identical across finalizer compaction. The live `approvals` and `requests` tables
and their entry points are outside the replay format. Copying an approval and
its request would recreate an execution capability.

Both version-2 restore directions put schema 88 on HOLD. The explicit
[version-3 rehearsal reader](../../scripts/privacy/restore-exclusions.md#operator-decisions-on-schema-88)
uses the original PostgreSQL fence timestamp and requires a detached schema-88
target with the blocked receipt, original scope, and matching private callback
evidence. The first import requires the source's keyed proof of the original
destination binding, captured before that binding compacts. A repeat import
after target compaction checks the keyed tenant and installation proofs
against the entire committed decision and original fence. The detached
rehearsal covers a backup taken before erasure and after the callback.
Backups from before the callback and cases with missing destination proof or
unqualified historical fan-out stay on HOLD. Production restore and backup
evidence, and any change to the rollout boundary, belong to a separate owner
decision.

## Rehearsal entry point

Build the worker and its dependencies with
`corepack pnpm --workspace-concurrency=1 --filter '@insignia/worker...' build`.
Hold the shared rehearsal lock `flock ~/tmp/insignia-1032-db.lock` across the
database exercise. Launch an owned PostgreSQL 18 fixture with
`node scripts/database/isolated.mts --password-auth --`. The launcher supplies
the private schema-owner URL. The named login gets a different password from
the rehearsal test. Start with schema 87, install queue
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

The existing backup integration rehearsal pins the tested schema-87 ledger
through `20261215000300` and verifies that the generated exclusions use v2.
Run the restore rehearsal in a fresh password-authenticated launcher fixture
with schema 88 and queue 48 installed. Set `SHOP_ERASURE_RESTORE_REHEARSAL=1` and run
`corepack pnpm test:database shop-erasure-restore`. The rehearsal uses an
encrypted PostgreSQL backup and private local object fixture, then replays
expiry and checks the mandatory HOLD marker. The database and staged-file
results provide no external object custody or runtime readiness decision.
