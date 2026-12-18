# PostgreSQL adapter

`migrations/` is the ordered application schema source, applied only through dbmate. Kysely provides typed queries and transactions. Applied migration identities and bytes are immutable; corrections use forward migrations. pg-boss owns its separately installed schema. Migration rollback drops data and is qualified only in disposable environments, never as a production recovery procedure.

Tenant and installation-generation keys, concurrent draft-version checks, publication/effective-state guards, immutable accepted quotes/revisions/purchase facts and erasure fences are database responsibilities. The domain and application define the product decisions; the PostgreSQL adapter enforces their durable integrity under concurrent writers and restricted runtime roles. Keep necessary SQL/PLpgSQL rather than replacing cross-row guards with application-only checks.

Production composition uses `createDurableCore` through the package export. Repositories retain current historical readers and narrow privileged cleanup routines; they do not grant callers arbitrary table access. Fresh-install role provisioning and grants are separate reviewed owner operations under `scripts/database`, `scripts/worker`, `scripts/privacy`, `deployment/lifecycle` and `deployment/m8-journey`. Applying schema migrations does not provision deployment credentials; a grant a new migration needs goes in the migration as described in [Writing a migration](#writing-a-migration).

Schema51 permits a single recovery capability from each exact, settled no-dispatch restoration receipt. The activation trigger archives the original claim/receipt before allowing its digest to be consumed; runtime roles receive no direct access to `m5_restoration_no_dispatch_consumptions`. The trigger pins its namespace and actual source relation. Existing audit fields remain immutable outside that narrow transition; ambiguous provider outcomes never qualify. Used evidence requires forward-compatible retention, so a down migration refuses both archived consumptions and digest-bearing activation rows. Apply this append migration through the schema owner before deploying the compatible publication controller. The populated recovery rehearsal retains complete original states and retry evidence through dump/restore. Privacy schema comparison recognizes only the exact equivalent nested/flat order-label constraint forms emitted by PostgreSQL; other changes still hold recovery.

For the secret-free local loop, install PostgreSQL18 server/client tools (`initdb`, `pg_ctl`, `createdb`, `psql`, `pg_dump`, `pg_restore`) and use the pinned Node/pnpm prerequisites in the root README. Run as a non-root local user:

```sh
corepack pnpm build
node scripts/database/isolated.mts
```

The launcher ignores ambient libpq selectors, `DATABASE_URL`, auxiliary role/restore targets, opt-in fixture controls and fixture-output paths, creates an owned temporary cluster with a private Unix socket and TCP disabled, runs `corepack pnpm check:database` (migration twice plus database regression), then stops and removes that cluster. It never selects a native database. On a system where binaries are outside PATH, set `INSIGNIA_PG_BIN` to their installed directory. `INSIGNIA_PG_SHARE` optionally selects that installation's PostgreSQL18 share directory; no private server-specific path is required. Normal dynamic-library prerequisites remain those of the installation. Shutdown failure retains the fixture and prints its path for diagnosis.

A focused command may run inside the same isolated fixture; migrate first if it needs the schema:

```sh
node scripts/database/isolated.mts -- corepack pnpm check:database
```

For an already owned disposable target, `DATABASE_URL=... corepack pnpm check:database` remains available. Never reuse a native/production endpoint. PostgreSQL-role, real queue/process, and populated dump/restore controls have additional explicit fixture admissions; their skips in the ordinary suite are not passes. The CI `postgres-tools` job runs the backup, privacy restore and operator erasure controls and fails if they cannot run. The local SQL fixture and object-store doubles do not prove production object recovery, real uninstall/privacy delivery or rollout eligibility.

The real launcher isolation regression is `node --test scripts/database/isolated.test.mts` with `INSIGNIA_PG_BIN` set to installed PostgreSQL18 tools. It poisons the ambient endpoint and every auxiliary target/output selector, then checks from inside a fixture command that none arrives, that the server listens only on its private socket, and that the cluster is removed after a passing and a failing command. The optional SCRAM reconnect rehearsal in `web-runtime-grants.test.ts` uses its existing explicitly admitted disposable fixture plus `CREDENTIAL_RECONNECT_TEST=1`; it is never enabled implicitly by the isolated default command.

## Writing a migration

Staging applies new migrations automatically on deploy, one file at a time, while the previous release still serves ([runtime README](../../deployment/m5-runtime/README.md#release-channels)). Write each migration for that:

- **Keep the previous release working (expand/contract).** Add tables, columns, functions and grants the new code needs; leave what the running release uses. Drop or tighten the old shape (the contract step) in a later merge, after the release that stops using it is deployed everywhere.
- **Put the grants it needs inside the migration**, each guarded by role existence, as `20261009000200`, `20261014000100` and `20261112000200` do:
  ```sql
  DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
      GRANT SELECT ON public.example TO insignia_queue_consume;
    END IF;
  END $$;
  ```
  In the same PR, add the same grant to that role's fresh-install provisioning file (`scripts/database/*-grants.sql`, `scripts/worker/queue-roles.sql`, `deployment/m8-journey/web-runtime-grants.sql` or `deployment/m5-runtime/signer-runtime-grants.sql`). A fresh installation runs the migrations before those files create the roles, so the guarded grant is skipped there. Do not add a separate `deployment/*-grants.sql` delta for existing installations.
- **Review the shop erasure fixture.** It is pinned to the exact migration ledger, so CI's `postgres-tools` job fails on every new migration until someone checks it for shop data and updates the pin; the failure lists the steps.
- **Mark everything else `-- insignia:manual-apply`**, on its own line at the top of the file with the reason after it: SQL that needs psql variables or roles from private custody, a separate grants file, or a step that must run after the new images start. The check compares letters only, with case folded and everything else (spaces, punctuation, dashes, invisible characters, line breaks) removed, so any spelling of "manual apply" anywhere in the file, even in a comment that is not the marker, refuses it. Describe the extra steps in the runtime README. The migrator always refuses `transaction:false`; avoid it.

A marked migration merges normally. The staging deploy then refuses it before the new images start, and the previous release keeps serving. The migration file runs first, by hand after the merge, with `--allow-manual` and the merged commit's image; any separate grants file follows; then the deploy is rerun, and only an "after the images" step runs once the new images are up ([staging steps](../../deployment/m5-runtime/README.md#release-channels)).
