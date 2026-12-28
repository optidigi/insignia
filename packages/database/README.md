# PostgreSQL adapter

Permanent staging still uses the guarded deploy path. Use the [exact release images](../../deployment/m5-runtime/README.md#release-channels) for rehearsals. Production migrations remain manual.

`migrations/` is the application's schema, applied in order with dbmate. pg-boss installs its own schema. Kysely gives typed queries; other packages use the database through `createDurableCore`.

- **An applied migration never changes**, not even a comment. Correct it with a new one. A down migration drops data and is for disposable databases only.
- **The database guards what must hold under concurrent writers**: shop and installation keys, draft versions, publication states, accepted quotes, purchase facts and erasure fences. Keep those guards in SQL. A check in the application alone does not see another process.
- **Roles are created separately** from the migrations, by the files in `scripts/database`, `scripts/worker`, `scripts/privacy`, `deployment/lifecycle` and `deployment/m8-journey`.

## Run the database tests

You need PostgreSQL 18's programs (`initdb`, `pg_ctl`, `createdb`, `psql`, `pg_dump`, `pg_restore`) and a user that is not root. Set `INSIGNIA_PG_BIN` to their folder if they are not on `PATH`, and `INSIGNIA_PG_SHARE` if the share folder is elsewhere.

```sh
corepack pnpm build
node scripts/database/isolated.mts
```

This starts a temporary server on a private socket, runs `check:database` (all migrations twice, then the tests) and removes the server. It ignores `DATABASE_URL` and every other database setting in your shell, so it cannot reach a real database. If the shutdown fails, it prints the folder it left behind.

Put another command after `--` to run it in the same kind of server. That server is empty, so migrate first if the command needs the schema:

```sh
node scripts/database/isolated.mts -- corepack pnpm check:database
```

For a disposable database of your own, use `DATABASE_URL=… corepack pnpm check:database`. Never point it at staging or production.

The ordinary run skips tests that need roles, a worker process or a dump and restore; a skip is not a pass. CI's `postgres-tools` job runs the privacy-restore, uninstall-window and database-restore rehearsals and the launcher's own test, and fails when one cannot run.

## Writing a migration

Staging applies new migrations automatically on deploy, one file at a time, while the previous release still serves ([runtime README](../../deployment/m5-runtime/README.md#release-channels)). Write each migration for that:

- **Keep the previous release working (expand/contract).** Add the tables, columns, functions and grants that the new code needs, and leave what the running release uses. Drop or tighten the old shape in a later merge, after the release that stops using it is deployed everywhere.
- **Put the grants it needs inside the migration**, each guarded by the role's existence:
  ```sql
  DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insignia_queue_consume') THEN
      GRANT SELECT ON public.example TO insignia_queue_consume;
    END IF;
  END $$;
  ```
  In the same PR, add the grant to that role's file for fresh installations (`scripts/database/*-grants.sql`, `scripts/worker/queue-roles.sql`, [`deployment/m8-journey/web-runtime-grants.sql`](../../deployment/m8-journey/README.md) or `deployment/m5-runtime/signer-runtime-grants.sql`). A fresh installation runs the migrations before those files create the roles, so the guarded grant is skipped there. Do not add a separate grants file for existing installations.
- **Decide what an erasure does with new shop data.** A table that belongs to a shop needs a place in the shop erasure ([how it works](../../docs/architecture/shop-erasure-reinstalled-shops.md)).
- **Mark everything else `-- insignia:manual-apply`**, on its own line at the top with the reason after it: SQL that needs psql variables or private roles, a separate grants file, or a step after the new images start. Any spelling of "manual apply" anywhere in the file, even in another comment, refuses it. Describe the extra steps in the runtime README. The migrator always refuses `transaction:false`.

A marked migration merges normally. The staging deploy then refuses it before the new images start, and the previous release keeps serving. Run the file by hand after the merge, with `--allow-manual` and the merged commit's image, then any separate grants file, then the deploy again. Only a step for after the images comes last ([staging steps](../../deployment/m5-runtime/README.md#release-channels)).
