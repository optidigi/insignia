# Runbook steps through 19 December 2026

Moved unchanged from the [runbook](../../deployment/m5-runtime/README.md) on 19 December 2026, when the runbook was rewritten for the live infra layout. Headings were added. These steps are done; paths such as `/srv/saas/infra/stacks/insignia` and `/srv/data/saas/insignia`, and the Compose files under `deployment/production`, `deployment/m5-019` and `deployment/m5-019r`, no longer exist. The runbook keeps every rollback limit, switch and triage step that still applies.

Come here for one reason only: a database restored from an older backup still needs one of these migrations, and you want its read-back values.

## Runtime layouts until the move to infra

**Live layout (Optidigi/infra, since 30 November 2026).** The private infra repository is the source of truth; this summary only says where things are.
- **Configuration:** [apps/insignia/compose.yaml](https://github.com/Optidigi/infra/tree/main/apps/insignia/compose.yaml) with `prod.env` and `staging.env` beside it. Images follow [release channels](../../deployment/m5-runtime/README.md#release-channels): staging runs the `:main` images, which [images.yml](../../.github/workflows/images.yml) tags after each green CI run on main; production runs `:stable`, which [release.yml](../../.github/workflows/release.yml) moves to the images CI built for one commit (git tag `stable`; an older commit rolls back). The marketing site (`apps/site`, infra app `insignia-site`) shares the release tags; see [Deployed identities](../delivery/state.md#deployed-identities) for what production's site runs. Infra's `bin/deploy` deploys the app as Compose project `insignia-<env>` (`insignia-prod`, `insignia-staging`). Production services are `db`, `signer`, `web`, `worker`, `verifier`, `heartbeat` and `snapshot`; staging has no `heartbeat` or `snapshot`. Containers are named `insignia-<env>-<service>-1`.
- **Data:** `/srv/data/insignia/<env>` (production: the LUKS2 volume `/dev/mapper/insignia`). Same subfolders as before: `postgres/`, `runtime-state/`, `monitor/` and `artwork-inspector/`.
- **Secrets:** `/srv/secrets/insignia/<env>`: `app.env` for interpolated secrets and `files/` for secret files (R2 and email profiles, verifier startup file, monitor database file, relay secret, signing wrapping key, publication-hold database URL). Infra keeps them encrypted under `secrets/insignia/<env>.files/`.
- **Database:** database and owner role `insignia` (renamed from `insignia_rewrite`). The address `10.0.7.250` and the alias `insignia-rewrite-m5-019-database` are kept for the verifier and the host inspector.
- **Artwork inspector:** infra's `bin/insignia-inspector <env>` installs the CI-built inspector package from GHCR and runs it as the user unit `insignia-<env>-inspector.service`. It replaced the hand-installed `insignia-artwork-inspection.service` on production.
- **Commands:** run Compose through infra's `bin/deploy` or with the same project name and env files, for example `docker exec -it insignia-prod-db-1 psql -U insignia -d insignia`. Never print `docker compose config` without `-q`: it renders the secrets.
- **Manual Shopify Admin API calls:** Shopify enforces an IP allowlist of `65.109.22.104/32` for both the production and staging apps. The host prefers IPv6, so a manual Admin API call from the host must force IPv4 (for example `curl -4`), or Shopify refuses it. The app's own traffic is unaffected.

The rest of this README was written for the layout below. When a procedure names `/srv/saas/infra/stacks/insignia`, `$STACK/secrets/`, `/srv/data/saas/insignia`, the `insignia-database` container or the `insignia_rewrite` database or owner role, use the live equivalents above.

**Previous layout (deploy AC, 18 November 2026, until the move to infra).**
- **Stack:** `STACK=/srv/saas/infra/stacks/insignia`, project `insignia`. `$STACK/compose.yaml` (0640, no secrets) is installed from [deployment/production/compose.yaml](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/production/compose.yaml), the single source of the runtime shape; its render control is [production-compose.test.mts](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/scripts/runtime/production-compose.test.mts). `$STACK/.env` (0600) holds the nine interpolated secrets (`${NAME:?}` fails closed); `$STACK/secrets/` (0700) holds the secret files (R2 profiles, email profiles, verifier startup file, monitor database file, relay secret, and the signer's wrapping key owned by uid 10101, 0400). Never print `docker compose config` without `-q`: it renders `.env`.
- **Containers:** `insignia-database`, `insignia-signer`, `insignia-web`, `insignia-worker`, `insignia-verifier`, `insignia-heartbeat`, `insignia-heartbeat-snapshot`. Networks `insignia_private` (10.0.7.0/24, internal), `insignia_worker-egress`, `insignia_verifier-egress`, external `proxy`. The database keeps 10.0.7.250 (the host inspector connects by IP) and the alias `insignia-rewrite-m5-019-database` (pinned in `deployment/release-verifier/artifact.mts` and `scripts/release/collector-native.mts`; removal is [server-refactor input](../backlog/README.md#server-refactor-input-insignia)). Traefik routers `insignia-web` and `insignia-uninstall-private` share the service `insignia-web` (renamed from `insignia-canonical-m5-019r`/`insignia-rewrite-m5-019` in deploy AH, 19 Nov 2026).
- **Data:** `DATA=/srv/data/saas/insignia` is the LUKS2 volume (`/dev/mapper/insignia`, fstab; the docker drop-in `insignia-volume.conf` orders Docker after `srv-data-saas-insignia.mount`; the bare mountpoint is `chattr +i`). It holds `postgres/`, `runtime-state/{signer-socket,artwork-readiness,m5-verify,verifier-state,verifier-auth}`, `monitor/{heartbeat.json,heartbeat-snapshot.json,aggregates,backup-marker}`, and `artwork-inspector/{releases/<tree>,inspection.env}`. Every bind is long syntax with `create_host_path: false`, so an unmounted volume fails container creation instead of creating empty sources.
- **Commands:** `docker compose --project-directory $STACK ps|up -d --no-deps --pull never <service>|logs <service>`; `docker exec insignia-database psql …`. Recreate one service at a time with `--no-deps --force-recreate --pull never`.
- **Before deploy AC** the services ran in projects `insignia-production`, `insignia-rewrite-m5-019`, `insignia-uninstall-m5-024`, `insignia-release-verifier` and `insignia-heartbeat` from `%h/.local/share/insignia/runtime/*.private.json` with data on `/srv/insignia`. The historical overlays in this directory document those retired layouts.

## Runtime settings as of 19 December

[Delivery state](../delivery/state.md#deployed-identities) owns the live Shopify version, release profile, Function pins, image digests and schema versions. The settings and limits below still apply.

- **Release binding.** For each release, read the asset URL from a live Shopify product page and compare the CDN bytes with the qualified build. Shopify's manifest declares the production R2 origin.
- **Production database.** Started fresh on 16 November 2026 on the LUKS2 volume ([cutover record](delivery-2026-11-12-to-2026-12-09.md#production-cutover-16-november-2026)). The database keeps `10.0.7.250` and the aliases `database` and `insignia-rewrite-m5-019-database`; the verifier uses the pinned old alias. Artwork bucket `insignia-production` (EU), prefix `artwork`.
- **Queue.** [Delivery state](../delivery/state.md#deployed-identities) records the deployed queue schema for each environment. pg-boss 12.42.1 requires schema 49, applied [by hand right before the new images](../../deployment/m5-runtime/README.md#upgrade-the-queue-schema-from-48-to-49). The [43 to 48 runbook](pg-boss-48.md) records the 26 November transition.
- **`INSIGNIA_M7_EXPECTED_FUNCTIONS_JSON`** in web is `{"appKey":…}` only since 13 November 2026 ([Expected Function configuration](../../deployment/m5-runtime/README.md#expected-function-configuration)). Worker and verifier never carried it.
- **Web grants on `buyer_visitor_admission`:** `SELECT, INSERT, DELETE` and `UPDATE(window_at,issued_at)`, as in [web-runtime-grants.sql](../../deployment/m8-journey/web-runtime-grants.sql). The worker has no access.
- **Rollback limits:**
  - Web images up to `bf512171` are not rollback targets (#374): they cannot start a session for a visitor with a trusted address on schema 61 and later.
  - Do not roll back the worker alone to an image from before #371 while sessions above the old quotas exist.
  - Web and worker images accept exactly one queue schema: 49 with pg-boss 12.42.1, 48 with 12.41.0 and earlier (from 12.40.0), 43 before that. Change the schema with the images: [48 and 49](../../deployment/m5-runtime/README.md#upgrade-the-queue-schema-from-48-to-49), [43 and 48](pg-boss-48.md#recovery-decisions).
  - Database restores and down migrations are never an automatic rollback.
- **Any installed store (#520):** nothing is pinned to rewrite-dev. The verifier verifies the store a request names, reading it with that store's own offline token (its startup file carries the credential wrapping key; see the [verifier README](../../deployment/release-verifier/README.md)). The worker admits orders from any store with its own release record and Functions.
- **`INSIGNIA_STORE_SETUP_ENABLED=1`** in web (#520, changed by #956): for a store with no cart transform or validation, web creates both without blocking at the first staff draft create or save (the first publish is the fallback) and turns blocking on at a later publish ([spec §6.2](../architecture/implementation-plan.md#62-function-installation-and-projections)). A first publish also creates the store's first non-expiring signing key, with the publishing staff member's verified session. Foreign or other partial Function deployments, revoked or retired keys and an owner's pending rotation are left to the owner. Unset (or any other value), web does none of this; remove it to stop automatic setup.
- **`INSIGNIA_PUBLICATION_RELEASE_REFRESH`** in web (owner decision 3): unset, a publish in progress keeps its shop's trusted release record fresh in the background; `0` switches that off, and each publication step collects on its own when its record is stale, as before.
- **Worker health host:** the worker serves `/live`, `/ready` and `/metrics` on port 4301 on its own loopback. `INSIGNIA_WORKER_HEALTH_HOST=0.0.0.0` (the only other accepted value besides the default `127.0.0.1`; anything else is a startup error) lets the container listen on all interfaces so the deployment can publish `127.0.0.1:9464:4301` on the host loopback only, for the heartbeat producer's availability probe ([alerts README](../../deployment/alerts/README.md#vps-producer-and-aggregate-sources)). Never publish it on a public interface.
- **Owner signing runs:** rotation and the one-step emergency revoke (#375) are in [Signing wrapping-key (KEK) custody](../../deployment/m5-runtime/README.md#signing-wrapping-key-kek-custody).

## Production artifact custody until infra

Production keeps the current pinned images, installed Compose and runtime configuration, and
the data and packages used by running services. Docker image storage holds the loaded service
images. The encrypted data mount holds PostgreSQL and runtime state.

The repository owns Compose, operator tools, deployment procedures, release bindings and the
deployed-version record. Keep CI downloads, build tools, Shopify staging, archive tarballs,
deployment receipts and recovery material off-host. [Release image custody](../../.github/workflows/images.yml)
publishes qualified images to private GHCR by digest. Retain compatible rollback artifacts in
verified off-host custody for the required recovery window.

From the operator machine, verify the archive checksum and its source and tree receipt, then
stream the verified archive with `ssh prod docker image load < "$verified_archive"`. Check the
loaded manifest digest before assigning the Compose tag. Install the repo's Compose file and
retain the runtime secrets separately. Keep any unavoidable temporary file until its operation
has been reconciled, then remove it. After health, data and release checks pass, verify the
rollback artifacts off-host and remove superseded Insignia tags and packages from production.
Use explicit tags and paths. Leave image namespaces and services outside the Insignia stack alone.

To recover, stream the exact compatible image from off-host custody and verify it against the
deployed-version record and live Shopify binding before recreating the service.

## Server deploys until infra

The 13 November standing approval for rewrite-dev deploys is superseded; production and rewrite-dev follow the [operating model](../delivery/operating-model.md#effective-resource-scope). The deploys of 12–13 November followed these steps; their exact records are in the [runtime transitions history](rewrite-dev-through-2026-11-15.md) and the [deploy history](delivery-2026-11-10-to-2026-11-13.md).

**Server images (web, worker, verifier)** follow the [bounded deployment and recovery sequence](../../deployment/m5-runtime/README.md#bounded-deployment-and-recovery-sequence):
1. Freeze the baseline: applied migration ledger, ACL digests, protected facts, prior images and configurations. Check available space for the running images and live data. Use the streamed image load from [Production artifact custody](../../deployment/m5-runtime/README.md#production-artifact-custody).
2. Take a DB-only checkpoint (no configuration, so no wrapping key) and restore-verify it in isolated PostgreSQL, with a dry run of each new migration and grant. Shred its encrypted copies once the deploy is read back.
3. Apply each new migration on its own through the guarded schema owner with an explicit expected ledger ([exact commands](../../deployment/m5-runtime/README.md#apply-a-migration-through-the-guarded-schema-owner)). Order migrations against images as each migration's section says.
4. Replace the verifier (re-pinning its code manifest), then web (`--no-deps`), then the worker, under the current profile. Leave the signer and inspector alone unless their code changed.
5. Read back: no error-level lines, fresh web and quiesced worker reads of the same release record, expected ACL digests and unchanged protected facts.

**Historical single-plan policy.** [`entitlement-policy.json`](../../deployment/m5-runtime/entitlement-policy.json) is a historical single-plan policy (Standard only). It is not the current plan mapping. The current mapping is [monthly-plan-entitlement-policy-candidate.json](../../deployment/m8-journey/monthly-plan-entitlement-policy-candidate.json).

**Shopify plan changes.** Follow the [monthly plan rollout](../../deployment/m8-journey/monthly-plan-rollout.md)
for plan handles, listing pricing, legacy annual contracts and downgrade behavior. Verify effective
pricing and access on the authorized test store. The
[resubmission checklist](shopify-review-through-2026-12-16.md#deploy-bd-native-validation)
records the latest no-charge Shopify test approvals and storefront checks.

## Applied migrations

Newest rollouts are not first: the order is the one of the runbook. "The migration 83 steps" are in [Migration 83](#migration-83); the general procedure they use is in the [runbook](../../deployment/m5-runtime/README.md#apply-a-migration-through-the-guarded-schema-owner).

### Migration 65

**Migration 65: abandoned publication hold release (#466 part B).** Deployed 14 November 2026 (deploy D). The [design record](../architecture/design-466-abandoned-hold-release.md) holds the states and the fence.
1. Apply `20261114000100_publication_abandonment.sql` through the schema owner (schema 64 to 65) before any image. It adds the progress phase `abandoned`, the activation kinds `ABANDON_CLAIMED`/`ABANDON_RESTORED`, their triggers, the owner-only append-only `m5_publication_abandonment_audit`, and `m5_operator_claim_abandoned_hold(...)` for part A's command (EXECUTE revoked from PUBLIC; granted only if the operator role already exists). It creates no role. Running images never produce the new states, so it can go first.
2. Run [publication-operator-role.sql](../../scripts/database/publication-operator-role.sql) as the schema owner, after the migration. It is idempotent: it creates the `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS` role `insignia_publication_operator` if absent, refuses if a runtime role holds it, and grants it EXECUTE on the operator function. Part A grants it to the command identity (below).
3. Apply [publication-abandonment-grants.sql](../../deployment/m5-runtime/publication-abandonment-grants.sql) as the schema owner with `-v worker_role=insignia_queue_consume`. The worker gains `SELECT` and `UPDATE(kind, version, hold)` on `m5_activation_state`, `SELECT` and `UPDATE(phase, version)` on `m4_publication_progress`, `UPDATE(status, failed_at, failure_class, availability_resolved_at)` on `publication_operations`, `SELECT, DELETE` on `m5_current_publication_pointer`, and `SELECT` on `m5_availability_resolutions` and `m5_activation_evidence` (read by the transition triggers). It must not reach the audit table, the restoration consumptions or the operator function; the file checks that.
   Expected digests after steps 1–3, computed read-only on rewrite-dev from its current rows: function ACL `d4d878c2f0c78cb6208ba0bd8fe7dcf7`, column ACL `d87c8eeab55a3b187a4cfd3b059a2f7b`, relation ACL `4672e9ca992737d0f83f7ed00d29b22b`; schema ACL unchanged; the role list gains `insignia_publication_operator`. The membership digest stays `ecaa139dcbfa0804e836860644b9d830` because the role has no members and the schema owner `insignia_rewrite` is a superuser. A non-superuser owner with `CREATEROLE` would get an implicit admin membership on PostgreSQL 16 and later, which would change it.
4. Deploy web (ABANDONED short-circuits, projection, editor states), then the worker with `INSIGNIA_PUBLICATION_ABANDONMENT=off` (the default). Publish one test product to Active and confirm nothing else changed.
5. Set the worker to `flag`: it flags nothing on a healthy store and leaves `OPERATOR_HOLD` rows (such as `QA cover B – Tee`) untouched.
6. Set it to `restore` and run the native check with `INSIGNIA_PUBLICATION_ABANDON_AFTER_MS=300000`: stop a test publish after the hold (close the tab); the product returns to Active, the editor shows "Publishing didn't finish, so your product is back as it was", and Publish works again. Then remove the override (default 10 minutes).
7. While the worker is `off` (the default), nothing is flagged either: a post-activation `RESTORATION_CLAIMED` whose one no-dispatch retry (the N2 fix) is used up stays `ACTIVATED_RESTORATION_PENDING` until `flag` or `restore` applies the stale-claim rule.
8. Rollback: set the worker to `off` first; that stops every worker effect. A web rollback is possible while no `ABANDON_*` row exists; after the first one, recovery is fix-forward. The down migration refuses once abandonment evidence exists.

Bounds (startup errors when out of range): `INSIGNIA_PUBLICATION_ABANDON_AFTER_MS` 300000–86400000 (default 600000), `INSIGNIA_PUBLICATION_RELEASE_WAIT_FLAG_MS` (default 86400000), `ABANDON_CLAIM_STALE_MS` (default 120000). Log event `publication_abandonment` (info for restored/finalized, warn otherwise), counter `insignia_publication_abandonment_total{outcome}`, gauge `insignia_publication_holds_flagged`.

### Publication hold command

**#466 part A: publication hold operator command (owner-run, server only).** Deployed 14 November 2026 (deploy E). It handles a held product that B leaves alone (`OPERATOR_HOLD`), one shop and config per run, over SSH on the host, by the owner or by the lead or agents on the owner's instruction. There is no admin UI. It is `dist/publication-hold-main.js` in the worker image, run in a one-off container of the deployed worker by the infra command `/srv/stacks/bin/insignia-publication-hold` ([Optidigi/infra](https://github.com/Optidigi/infra) `bin/insignia-publication-hold`; [publication-hold.sh](../../deployment/m5-runtime/publication-hold.sh) is only a pointer to it now). The [design record](../architecture/design-466-abandoned-hold-release.md#9-part-a-operator-command-built-after-b) holds the rules.

*Install (once, after a worker image that contains the command is deployed).* Migration 65 and `publication-operator-role.sql` must already be applied. Apply migration 66, `20261115000100_operator_command_key.sql` (schema 65 to 66), through the schema owner first: a unique index that makes an operator claim's command key single-use per shop in the database. It is index-only; running images are unaffected, and down drops it.
1. Create the command's own LOGIN identity from private custody, as the schema owner (the password is typed at the prompt, never on a command line or in history):
   ```
   docker exec -it insignia-prod-db-1 psql -U insignia -d insignia
   CREATE ROLE insignia_publication_hold LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2;
   \password insignia_publication_hold
   ```
2. Apply [publication-hold-command-grants.sql](../../deployment/m5-runtime/publication-hold-command-grants.sql) as the schema owner:
   ```
   docker exec -i insignia-prod-db-1 psql -U insignia -d insignia -v ON_ERROR_STOP=1 -v command_role=insignia_publication_hold < deployment/m5-runtime/publication-hold-command-grants.sql
   ```
   It grants the identity `insignia_publication_operator` (the only route to `m5_operator_claim_abandoned_hold`), `CONNECT`, `USAGE` on schema `public` (review note A3), and only what the command reads and writes:
   - `SELECT` on `shops`, `installation_generations`, `product_configs`, `publication_operations`, `m4_publication_progress`, `m5_activation_state`, `m5_current_publication_pointer`, `m5_availability_resolutions` and `m5_activation_evidence`;
   - row-lock columns, needed because B's T2/T3 and the existing resolution run unchanged with `FOR UPDATE`: `UPDATE(updated_at)` on `shops` and `product_configs`, and `UPDATE(created_at)` on `installation_generations`. These are provenance timestamps nothing reads as authority; `activated_at` and `deactivated_at` are excluded. A security-definer lock function would fork B's restore path, so it is not used;
   - B's T2/T3 and the resolution: `UPDATE(kind, version, hold, resolution_digest)` on `m5_activation_state`, `UPDATE(phase, version)` on `m4_publication_progress`, `UPDATE(status, failed_at, failure_class, availability_resolved_at)` on `publication_operations`, `DELETE` on `m5_current_publication_pointer`, `INSERT` on `m5_availability_resolutions`;
   - the offline token (as the worker): `SELECT, UPDATE` on `shop_credentials`, `SELECT` on `shop_credential_acquisitions`.

   It refuses a superuser, a runtime role or an identity that holds another role, and checks that the identity cannot reach the abandonment audit, the restoration consumptions, signing keys, `deactivated_at` or `shops.current_generation`. The role list gains `insignia_publication_hold`; the membership, relation-ACL and column-ACL digests change. Read them back with the deploy baseline's formulas and record them in [delivery state](../delivery/state.md).
3. Store the identity's URL as a private file (same host and database as the worker's `DATABASE_URL`). Infra owns it: `secrets/insignia/prod.files/publication-hold-database-url.sops`, installed as `/srv/secrets/insignia/prod/files/publication-hold-database-url`. Its content is one line:
   ```
   postgresql://insignia_publication_hold:<password>@database:5432/insignia
   ```
   The infra command runs as root. It refuses (exit 2) unless that file is a regular file with mode 0600 owned as infra renders it (uid 1000, from `secrets/insignia/prod.files/owners`), `/srv/secrets/insignia/prod/app.env` is a regular root-owned file with mode 0600, `/srv/stacks/apps/insignia/compose.yaml` and `prod.env` are regular root-owned files only root can write, and the URL names `insignia_publication_hold`. It passes the URL as an environment variable (never an argument), blanks the worker's `DATABASE_URL`, and the command itself refuses to run unless its identity is a member of the operator role and is no superuser or runtime role. The `worker` service of project `insignia-prod` (invoked like infra's `bin/deploy`: `docker compose -p insignia-prod --project-directory /srv/stacks/apps/insignia --env-file prod.env --env-file /srv/secrets/insignia/prod/app.env run … worker`) supplies the image, networks, credential wrapping key and `SHOPIFY_CLIENT_ID`/`SECRET`/`INSIGNIA_SHOPIFY_APP_ID` for the offline token. Nothing else is stored. The command's own refusals are audited as well (`by: wrapper`).
   - **Token access:** like the worker, the command holds the credential wrapping key and grants on `shop_credentials`, so it can decrypt (and refresh) any installed shop's offline token. It uses only the scoped shop's token, for the reads and the one status-only restore, through a port bound to that token.
   - **Visible while it runs:** the one-off container's environment, including `INSIGNIA_PUBLICATION_HOLD_DATABASE_URL` (and, as for the worker, the wrapping key and app secret), is visible to `docker inspect` and to root while the container runs. It is removed with the container (`--rm`). Run the command only from the owner's login, and do not leave it waiting.

*Run.* From the operator's Bash, as root on the host through sudo (the arguments are quoted for the remote shell):

```bash
H() { ssh -t prod "sudo /srv/stacks/bin/insignia-publication-hold prod $(printf '%q ' "$@")"; }
```
1. Inspect (read only): `H inspect --shop <shopId> --config <configId>`. For each unresolved hold of that config it prints the operation, `activation.kind`/`version`, `hold.heldSince`, the `before`/`held` states, the committed phase and status, the installation, and the live Shopify state: the product (`state`, `equalsHeld`, `equalsBefore`) and `registration`, `policy` and `public_config` (present, `matchesPrior`; `public_config` is shop-wide and for information only). Then `safeToRestore` and `reasons`. "Safe" means all of: `OPERATOR_HOLD` with Insignia's owned held receipt and no restoration yet; committed phase `prepared` of the current `requested` operation; the store was not reinstalled since the hold; the live product equals the held snapshot exactly; live `registration` and `policy` equal their pre-publish values. Only then it prints `inspectDigest` (`<inspected-at ms>.<sha256>`), bound to the activation version, the hold, the installation, the live product and fields, and the inspection time.
2. Restore, within 10 minutes of that inspection: `H restore --shop <shopId> --config <configId> --operation <operationId> --inspect-digest <inspectDigest> --command-key <key> --confirm`. Choose a new key per command, for example `owner-20261114-qa-cover-b`; a key is single-use per shop. Before claiming, it re-reads the product and fields and recomputes the digest; any difference refuses with nothing claimed. Then it claims `OPERATOR_HOLD → ABANDON_CLAIMED` (`SETTLED_BY_TRUSTED_OPERATOR`, with the key and digest) through the operator function and runs B's restore and finalize unchanged: one status-only write, receipts, one retry of a no-dispatch read. `outcome: restored` ends with `ABANDON_RESTORED`, phase `abandoned`, the request failed `publication-abandoned`; the merchant sees "your product is back as it was" and can publish again. B's worker never rearms or dispatches an operator claim. If the command dies, the worker only applies B's stale rule after 2 minutes (`OPERATOR_HOLD`, `claim_unsettled`, never a write) and runs a missing finalize, so the merchant is never left on "restoring".
3. Resolve: `H resolve --shop <shopId> --config <configId> --operation <operationId> --command-key <key> --confirm`. The existing observation-only resolution: it never writes to Shopify, and it succeeds only when Shopify already shows the original (`before`) state. The confirmed command is its authority (`SETTLED_BY_TRUSTED_OPERATOR`). It records the resolution row, `RESOLVED` (or `RESTORED` for an activated operation), and fails the request `availability-resolved`.

*When restore refuses or stops* (exit 1; `outcome` and `reasons` in the line):
- `product_changed`, `registration_changed`, `policy_changed`, `fields_written` (a later-phase hold), `installation_changed` (reinstalled store), `restoration_started`, `hold_not_owned`, `superseded`: restore the product by hand in Shopify admin to its `before` state (the status inspect shows), confirm with `inspect` that `equalsBefore` is true, then run `resolve`.
- `inspection_stale`, `inspection_mismatch`, `claim_refused`: something moved since the inspection; inspect again and decide again.
- `credential_unavailable`, `observation_unavailable`, `fields_unavailable`: Shopify or the offline token could not be read; nothing was claimed. Retry later.
- `outcome: skipped`, `claim_in_flight`: an earlier run of this same command claimed and did not finish. `inspect` shows that claim's `commandKey` and `resumeInspectDigest`. Re-run the command with them after 2 minutes (or let the worker apply the stale rule): B's rules continue it (one rearm of a no-dispatch receipt, a finalize), or hand it to `OPERATOR_HOLD` (`claim_unsettled`) because a crash may have dispatched; it never writes twice.
- `outcome: flagged` (`restore_conflict`, `restore_ambiguous`, `claim_unsettled`, `claim_fenced`): back at `OPERATOR_HOLD` with a receipt. Check the product in Shopify admin, restore it by hand if needed, then `resolve` with a new key.

*Audit.* Every run, including `inspect` and refusals, prints one JSON line (`event: publication_hold_command`: identities, key, digest, outcome, reasons, findings; never a token or provider body), and the infra command appends it to `/srv/data/insignia/prod/runtime-state/publication-hold-audit.jsonl` (mode 0600, owned by root or by the earlier login owner; before infra `/srv/data/saas/insignia/runtime-state/`, before deploy AC `~/.local/share/insignia/runtime/publication-hold-audit.jsonl`). `restore` is also in `m5_publication_abandonment_audit` (`CLAIMED` from `OPERATOR_HOLD`, with the key and digest in the hold) and `resolve` in `m5_availability_resolutions`.

*First use:* `QA cover B – Tee` (operation `43db577d-…`): `OPERATOR_HOLD`, committed `prepared`, owned held receipt, a first publication (prior field digests null). If `inspect` shows `registration` and `policy` absent, it is safe and the owner can confirm `restore`.

### Migration 67

**Migration 67: artwork cleanup backoff and review (#474).** Deployed 14 November 2026 (deploy F). Only the host inspector runs this code; web, worker and verifier images are unaffected.
1. Apply `20261116000100_artwork_cleanup_backoff.sql` through the schema owner (schema 66 to 67) before the new inspector. It adds six columns with constant defaults (no table rewrite): per kind, deletion (`cleanup_*`) and a USABLE row's quarantine key (`quarantine_cleanup_*`), `*_attempts`, `*_failure` (`STORAGE_UNAVAILABLE` or `STATE_UNAVAILABLE`) and `*_review_at`, plus the partial index `artwork_cleanup_review`. The running inspector ignores the columns. Down drops them.
2. Apply the delta [artwork-cleanup-backoff-grants.sql](../../deployment/m5-runtime/artwork-cleanup-backoff-grants.sql) as the schema owner (`psql -v ON_ERROR_STOP=1 -f deployment/m5-runtime/artwork-cleanup-backoff-grants.sql`). `insignia_artwork_inspect` gains `UPDATE` on exactly those six columns; nothing else changes (it already reads the whole table, web has table-level `SELECT`, the monitor's column list is unchanged). Do not re-apply [artwork-runtime-grants.sql](../../scripts/database/artwork-runtime-grants.sql) on an existing installation: its access check refuses the merchant-preview grants the inspector also holds, and it aborts (deploy F dry run, 14 Nov 2026). The delta is idempotent; a fresh installation gets the same columns from the full file. The column-ACL digest changes by those six columns; function, membership and schema digests stay unchanged, and the relation digest moves only if its formula lists the new index. Read them back with the deploy baseline's formulas and record them in [delivery state](../delivery/state.md).
3. Hand over to the new immutable inspector package from CI per the [inspector README](../../deployment/artwork-inspector/README.md). `qualifyArtworkRuntimeRole` runs only at startup and requires the exact update set: the new package refuses before step 2, and the old one refuses if it restarts after step 2. The running old inspector is unaffected, so do not restart it between step 2 and the handover.

*Rollback after step 2* (the old package refuses to start once the grant is applied). Either revoke the six columns as the schema owner, which keeps migration 67 and is enough for the old package:
```
REVOKE UPDATE(cleanup_attempts, cleanup_failure, cleanup_review_at,
  quarantine_cleanup_attempts, quarantine_cleanup_failure, quarantine_cleanup_review_at)
  ON public.artwork_assets FROM insignia_artwork_inspect;
```
or migrate 67 down through the guarded schema owner (dropping the columns drops their grants). Then start the old package and confirm readiness. Read back and record the column-ACL digest: after a down migration it should equal the pre-migration value; after a revoke the columns remain with an emptied ACL, so the digest may differ from it. The bookkeeping is lost with a down migration and is unused by the old package with a revoke; neither affects retention.

After handover, a failed cleanup attempt waits 5 s, doubling to 15 minutes. Each failure logs `queue_job_rejected` at warn with `errorClass` and `attempt` only. At the 12th consecutive failure the row gets `*_review_at` and later failures log `ARTWORK_CLEANUP_NEEDS_REVIEW`. A deletion keeps retrying every 15 minutes; a USABLE row's quarantine cleanup stops, and retention deletion removes that key with the asset. A success clears all three columns. The heartbeat's existing overdue check already counts a stuck deletion (`REJECTED`/`DELETING`, expired rows), but not a DELETED tombstone whose re-sweep needs review: the monitor role's column grants ([monitor-grants.sql](../../deployment/alerts/monitor-grants.sql)) do not include `cleanup_review_at`, so adding it is a separate monitor-grant change, not part of this deploy. The gauge `insignia_artwork_cleanup_review_rows` is set after each sweep in the inspector's registry; the inspector serves no metrics endpoint, so read the rows directly: `SELECT asset_id,state,cleanup_attempts,cleanup_failure,cleanup_review_at,quarantine_cleanup_attempts,quarantine_cleanup_failure,quarantine_cleanup_review_at FROM artwork_assets WHERE cleanup_review_at IS NOT NULL OR quarantine_cleanup_review_at IS NOT NULL`. After fixing the cause, resume a stopped quarantine row as the schema owner with `UPDATE artwork_assets SET quarantine_cleanup_attempts=0,quarantine_cleanup_failure=NULL,quarantine_cleanup_review_at=NULL WHERE asset_id=...`.

### Migration 68

**Migration 68: settled order receipts leave the retention alert (#488).** Deployed 14 November 2026 (deploy G). Apply `20261117000100_webhook_obligation_discovery_closure.sql` through the schema owner (schema 67 to 68), in any order relative to images: it only replaces the body of `pending_shopify_webhook_obligations(integer)`, which the running worker calls. `CREATE OR REPLACE` keeps the function's owner, `SECURITY DEFINER` and its EXECUTE grant, so no grant delta and no ACL digest changes; no worker, web, verifier or inspector image change. From the next 30-second retention pass, an erased receipt no longer counts toward `UnsupportedPayloadRetentionBlocked` when it was processed, or when the evidence of its own effect is recorded for its order (the captured `id`) under the same shop generation: `orders/create` when the order is in `purchase_orders`; `orders/paid` when that purchase has its `purchase_paid_facts` row; `orders/updated` when that purchase has a `purchase_observations` row observed at or after the receipt arrived. A discovery watermark alone never closes one (Shopify returns only orders created in the 60 days before the query, so a stalled discovery can pass a change it no longer reads). A failed `refunds/create` keeps alerting (its facts carry no order ID; capturing `order_id` is a possible later improvement). After the 180-day fact erasure empties the captured `id`, an unprocessed receipt counts again. No row is written: such a receipt keeps its `failed` state, attempts and failure class. The three 7 November receipts of order #1005 stop alerting on their own: discovery recorded the order, its paid fact and an observation at `21:09:15Z` that day, after all three arrived (checked read-only on rewrite-dev). No owner step is needed. Read back: the line stops, and `SELECT category_count FROM pending_shopify_webhook_obligations(100) WHERE topic LIKE 'orders/%' OR topic='refunds/create'` returns no rows. Any other unprocessed receipt keeps alerting at error. Down restores the previous body (every fact counted).

### Migration 69

**Migration 69: order receipt retry backoff (#491).** Deployed 15 November 2026 (deploy H). Only the worker image runs this code; web, verifier, signer and inspector are unaffected.
1. Apply `20261118000100_order_receipt_retry_backoff.sql` through the schema owner (schema 68 to 69). It adds the nullable column `inbox_messages.next_attempt_at` (no default, no table rewrite). The running worker ignores it.
2. Apply the delta [order-receipt-backoff-grants.sql](../../deployment/m5-runtime/order-receipt-backoff-grants.sql) as the schema owner (`psql -v ON_ERROR_STOP=1 -f deployment/m5-runtime/order-receipt-backoff-grants.sql`). `insignia_queue_consume` gains `UPDATE(next_attempt_at)` on `inbox_messages`; nothing else changes (it already reads the whole table; web and monitor are unchanged). The delta is idempotent; a fresh installation gets the same grant from [purchase-runtime-grants.sql](../../scripts/database/purchase-runtime-grants.sql). The column-ACL digest changes by that one column; relation, function, membership and schema digests stay unchanged.
3. Replace the worker with the binding-head image. Steps 1 and 2 must come first: the new worker writes the column when an attempt fails, and without the grant that write is refused and the receipt stays leased until its one-minute lease expires.

After the worker change, a failed `orders/create`, `orders/paid`, `orders/updated` or `refunds/create` attempt waits 5 s, doubling to a 15-minute cap (5, 10, 20, 40, 80, 160, 320, 640, 900, 900, 900 s; the 30-second recovery pass rounds the short ones up), for 12 attempts in all instead of 5 back-to-back ones. A pg-boss retry that arrives before the receipt is due completes as `deferred`. Since #794 each webhook job is sent with a 5-second `retryDelay` (the receipt's base), so pg-boss's own backoff (`retryDelay · 2^retryCount`, plus up to that again in jitter) never starts a retry before the receipt is due; the queue row keeps its reviewed 2-second policy, jobs queued before the change keep 2 seconds, and the 30-second recovery pass still takes any receipt a retry missed. When the job's sixth and last queue attempt fails while the receipt has attempts left, the job completes (a warning, not an error) and the recovery pass makes the remaining attempts; a failed job would have marked the receipt's handoff exhausted on the next duplicate delivery. After the 12th failure the receipt stays `failed` with its attempts and failure class and is not retried; recurring discovery reconciles the order and the migration-68 rule decides whether it alerts after payload erasure. Receipts already failed with 5 attempts and still retained get their remaining 7 attempts; on rewrite-dev the only such receipts are the three erased 7 November ones, which are never reselected (checked read-only, 15 Nov 2026). Rollback: the old worker ignores the column; migrate 69 down only after the old worker is back (dropping the column drops its grant).

### Migration 88

**Migration 88: shop erasure uninstall window (#1032).** Follow its own [runbook](../../deployment/m5-runtime/privacy-uninstall-window/README.md), not the migration 83 steps: the worker's first pass after the commit starts irreversible erasures unless recovery is paused first. It is marked `-- insignia:manual-apply`. Applied on staging and production on 19 December 2026.

### Migration 87

**Migration 87: Storefront access token (#962).** Staging applies it automatically on the first deploy after the merge. Applied on production on 15 December 2026. On a database that still needs it, apply it by hand before `:stable` moves to a commit that contains it, and only after migration 86 below (the guarded migrator applies the next file only). Follow the migration 83 steps below with these values:
- Step 2 baseline: expect `86|20261215000200` and `0`.
- Step 3 checkpoint file: `pre-20261215000300.dump`.
- Step 4 dry run: `migrate 86 20261215000200 --dry-run`; the row above `(1 row)` must still show `86 | 20261215000200`.
- Step 5 apply: `migrate 86 20261215000200`; the row above `(1 row)` must show `87 | 20261215000300`.
- Step 6 read back: use the queries below. The expected `schema_ledger_drift` line names `20261215000300`.
- Step 7: gate the release on the new ledger as described. Web and worker run this code (web stores and reads the token and takes the creation lease; both clear the token on uninstall and reinstall); the release verifier and inspector only need the columns to exist.

The migration adds three columns to `shop_credentials`: nullable `jsonb` `storefront_envelope`, nullable `timestamptz` `storefront_attempted_at` and `smallint` `storefront_attempts NOT NULL DEFAULT 0`. A constant default is stored in the catalog, so there is no table rewrite, no backfill and no constraint, and no row is touched (a brief `ACCESS EXCLUSIVE` lock on that small table). `storefront_envelope` holds the installation's Storefront API token sealed like the Admin pair (AES-256-GCM envelope with the wrapping key id, bound to shop, generation and kind `storefront`); never plaintext. The other two lease token creation across web processes: one per installation at most every 10 minutes, at most 5 per UTC day. Grants are table-level as for migration 83, so there is no grant delta and the ACL digests stay unchanged. Running images never read or write them. New images need them: the uninstall and new-generation revocations write the envelope, so apply the migration before the new images start. Read back, as the schema owner (never select the envelope itself). Expect `storefront_attempted_at|timestamp with time zone|YES|`, `storefront_attempts|smallint|NO|0`, `storefront_envelope|jsonb|YES|`, then `0`, `0` and no role rows:
```sql
SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
  WHERE table_schema='public' AND table_name='shop_credentials' AND column_name LIKE 'storefront\_%' ORDER BY 1;
SELECT count(*) FROM shop_credentials WHERE storefront_envelope IS NOT NULL OR storefront_attempts<>0;
SELECT count(*) FROM pg_attribute WHERE attrelid='public.shop_credentials'::regclass AND attacl IS NOT NULL;
SELECT rolname FROM pg_roles WHERE has_table_privilege(oid,'public.shop_credentials','UPDATE')
  AND NOT has_column_privilege(oid,'public.shop_credentials','storefront_envelope','UPDATE');
```

After the new web image starts, a shop stores a token only once its staff have approved app version 10's `unauthenticated_read_product_listings` and a credential exchange or refresh (at most an hour) has recorded the new scope; until then every proposal keeps the shop-wide Admin check, as before. Count shops with a stored token, granted shops still without one, and shops that used up the day's creation leases, as the schema owner:
```sql
SELECT count(*) FILTER (WHERE storefront_envelope IS NOT NULL) AS stored,
  count(*) FILTER (WHERE storefront_envelope IS NULL
    AND 'unauthenticated_read_product_listings'=ANY(string_to_array(replace(coalesce(scopes,''),' ',''),','))) AS granted_without,
  count(*) FILTER (WHERE storefront_attempts>=5
    AND storefront_attempted_at>=date_trunc('day', now(), 'UTC')) AS capped_today
FROM shop_credentials WHERE state<>'revoked';
```
Whether reads answer or fall back is in the web logs: each proposal, acceptance and renewal `buyer_request_timing` line carries `market` (for example `answered`, `outside_market`, `not_visible`, `channel_locked`, `throttled`, `provider_unavailable`, `budget`) and `token` (`stored`, `reused`, `created`, `create_failed`, `blocked`, ...). The line of the request that created or reused a token also carries `seesProducts`: `false` on a store whose products are published means a token from this app sees no products, and every read then records `not_visible` while the shop-wide check keeps deciding (see #962 in the specification, §8.4).

Rollback: release the previous commit; old images ignore the columns, so the migration can stay. Tokens stored meanwhile stay sealed on their rows and are used again when the new images return; an old image's uninstall leaves the envelope as it was, and the next reinstall or shop erasure removes it. Migrate 87 down through the guarded schema owner only after the old images are back; it drops the columns and with them the stored tokens. Shopify keeps those tokens until the app is uninstalled; when new images return they list them, reuse the newest and delete the rest.

### Migration 86

**Migration 86: list and upload-admission indexes (audit 3.4 and 3.5).** Staging applies it automatically on the first deploy after the merge (no manual-apply marker, no grants). Applied on production on 15 December 2026. On a database that still needs it, apply it by hand before `:stable` moves to a commit that contains it, and only after migration 85 below (the guarded migrator applies the next file only). Follow the migration 83 steps below with these values:
- Step 2 baseline: expect `85|20261215000100` (skip the `attacl` count). Also note the two table sizes, which set how long the index builds hold their write locks: `SELECT 'purchase_orders|'||count(*) FROM purchase_orders; SELECT 'artwork_assets|'||count(*) FROM artwork_assets;`.
- Step 3 checkpoint file: `pre-20261215000200.dump`.
- Step 4 dry run: `migrate 85 20261215000100 --dry-run`; the row above `(1 row)` must still show `85 | 20261215000100`.
- Step 5 apply: `migrate 85 20261215000100`; the row above `(1 row)` must show `86 | 20261215000200`.
- Step 6 read back: use the query below. Until `:stable` moves, the running worker logs one expected level-40 `schema_ledger_drift` line with `unexpectedVersions: ["20261215000200"]`; the new worker logs none.
- At step 7, refresh the production ledger and queue version readbacks and rerun the [promote check](../../deployment/m5-runtime/README.md#promote-to-production). Release only when it passes.

The migration adds two indexes and nothing else: `purchase_orders_order_list` serves the date-sorted orders list, its cursor and the Home statistics window; `artwork_tenant_retained` serves the retained-bytes sum in upload admission. Both are built without `CONCURRENTLY`, because the guarded migrator runs each file in one transaction: each briefly blocks writes to its table (`purchase_orders` by order ingestion, `artwork_assets` by uploads and inspection) while it builds. No row, column, function or grant changes. The `digest|relations` line of [state.sql](../../deployment/m5-runtime/privacy-apply-2026-12/state.sql) (line 36) and [readback.sql](../../deployment/m5-runtime/privacy-apply-2026-12/readback.sql) (line 8) changes, because it lists every relation in `public`, indexes included; the function, column, membership and schema digests stay unchanged, and no privilege changes. Running images work with or without the indexes; new images are correct without them, only slower on large shops. Read back, as the schema owner:
```sql
SELECT indexdef FROM pg_indexes WHERE indexname IN ('purchase_orders_order_list','artwork_tenant_retained') ORDER BY indexname;
```
Expect exactly:
```text
CREATE INDEX artwork_tenant_retained ON public.artwork_assets USING btree (shop_id) INCLUDE (declared_bytes) WHERE (state <> 'DELETED'::text)
CREATE INDEX purchase_orders_order_list ON public.purchase_orders USING btree (shop_id, order_created_at, purchase_id)
```

Rollback: release the previous commit; old images ignore the indexes, so the migration can stay. Migrate 86 down through the guarded schema owner at any time; it drops the two indexes and nothing else.

### Migration 85

**Migration 85: outbox payload expiry (#963).** Staging applies it automatically on the first deploy after the merge. Applied on production on 15 December 2026. On a database that still needs it, apply it by hand before `:stable` moves to a commit that contains it, and in any case before 15 May 2027, when the first production outbox payload falls due. Follow the migration 83 steps below with these values:
- Step 2 baseline: expect `84|20261214000100` (skip the `attacl` count).
- Step 3 checkpoint file: `pre-20261215000100.dump`.
- Step 4 dry run: `migrate 84 20261214000100 --dry-run`; the row above `(1 row)` must still show `84 | 20261214000100`.
- Step 5 apply: `migrate 84 20261214000100`; the row above `(1 row)` must show `85 | 20261215000100`.
- Step 6 read back: use the queries below. The expected `schema_ledger_drift` line names `20261215000100`.
- Step 7: gate the release on the new ledger as described. Only the worker runs this code; web, the release verifier and the inspector are unaffected.

The migration adds one function, `expire_outbox_payloads(integer)`: `SECURITY DEFINER`, owned by the schema owner, `search_path=pg_catalog, public, pg_temp`, a batch of 1 to 100. It empties the payload (`'{}'`) of rows whose `purge_after` has passed and sets `erasure_state='erased'`; it never deletes a row or changes its state, lease or other fields, and touches no row that is not yet due. Inside the same transaction it revokes `EXECUTE` from `PUBLIC` and grants it to `insignia_queue_consume` when that role exists; a fresh installation gets the same grant from [queue-roles.sql](../../scripts/worker/queue-roles.sql). It also adds the partial index `outbox_events_erasure_due` on `(purge_after, id) WHERE erasure_state <> 'erased'`, built without `CONCURRENTLY`: it briefly blocks inserts into `outbox_events`, a tiny table written only by publication requests. No table or column grant changes: the worker still cannot read or write `outbox_events` directly, and a new claim never selects an erased row. The function digest changes by the new function; column, membership and schema digests stay unchanged. The index has no ACL of its own, so the relation ACL digest stays unchanged, as it did for migration 84's index; a formula that lists every relation, such as `privacy-apply-2026-12/state.sql`, lists the new index. Running images never call the function, so they keep working. If a new worker runs before the migration, each maintenance pass logs `queue_job_rejected` with `errorClass: OUTBOX_PAYLOAD_EXPIRY_UNAVAILABLE` and the other maintenance steps still run; nothing is written. Read back, as the schema owner:
```sql
SELECT prosecdef, proconfig, pg_get_userbyid(proowner) AS owner, proacl FROM pg_proc
  WHERE oid='public.expire_outbox_payloads(integer)'::regprocedure;
SELECT indexdef FROM pg_indexes WHERE indexname='outbox_events_erasure_due';
SELECT count(*) FROM outbox_events WHERE erasure_state<>'erased' AND purge_after<=clock_timestamp();
```
Expect `t|{"search_path=pg_catalog, public, pg_temp"}|insignia|{insignia=X/insignia,insignia_queue_consume=X/insignia}`, `CREATE INDEX outbox_events_erasure_due ON public.outbox_events USING btree (purge_after, id) WHERE (erasure_state <> 'erased'::text)`, and `0` (no production payload is due before 15 May 2027).

After the new worker starts, each 30-second maintenance pass erases up to 100 due outbox payloads. It logs nothing when it succeeds; the heartbeat's `deletion.overdueCount` shows whether any are left. Rollback: release the previous commit; old images ignore the function, so the migration can stay. Migrate 85 down through the guarded schema owner only after the old images are back; it drops the function, its grant and the index, and erased payloads stay erased.

### Migration 84

**Migration 84: product presence in Shopify (#945).** Staging applies it automatically on the first deploy after the merge. Applied on production on 14 December 2026. On a database that still needs it, apply it by hand before `:stable` moves to a commit that contains it ([record](delivery-2026-12-12-to-2026-12-14.md#production-database-operations-1214-december-2026)). Follow the migration 83 steps below with these values:
- Step 2 baseline: expect `83|20261213000100` (skip the `attacl` count).
- Step 3 checkpoint file: `pre-20261214000100.dump`.
- Step 4 dry run: `migrate 83 20261213000100 --dry-run`; the row above `(1 row)` must still show `83 | 20261213000100`.
- Step 5 apply: `migrate 83 20261213000100`; the row above `(1 row)` must show `84 | 20261214000100`.
- Step 6 read back: use the queries below. The expected `schema_ledger_drift` line names `20261214000100`.
- Step 7: gate the release on the new ledger as described. Web and worker run this code; the release verifier and inspector are unaffected.

The migration adds two nullable columns to `product_configs`, `shopify_deleted_at` and `shopify_checked_at` (no default, no backfill, no table rewrite, no row touched), and the partial index `product_configs_presence_due`, built without `CONCURRENTLY` (a short write lock on that small table). Inside the same transaction it grants `UPDATE(shopify_deleted_at, shopify_checked_at)` on `product_configs` to `insignia_queue_consume` when that role exists; a fresh installation gets the same grant from [queue-roles.sql](../../scripts/worker/queue-roles.sql). The web role's `UPDATE` on the table is table-level and already covers the columns. Running images never read or write the columns, so they keep working; new images need them. If new images run before the migration, every query naming `shopify_deleted_at` fails (the Home checklist, Free publish decisions, Method changes, the Billing read behind the Products list for Free and pending-Free stores, and the presence sweep, which then logs once per 5-minute rest) until you apply the migration or release the previous images; no data is written. The column-ACL digest changes by those two columns; relation (it lists the new index if its formula includes indexes), function, membership and schema digests stay unchanged. Read back, as the schema owner:
```sql
SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
  WHERE table_schema='public' AND table_name='product_configs' AND column_name LIKE 'shopify_%' ORDER BY 1;
SELECT indexdef FROM pg_indexes WHERE indexname='product_configs_presence_due';
SELECT column_name FROM information_schema.column_privileges
  WHERE table_name='product_configs' AND grantee='insignia_queue_consume' AND privilege_type='UPDATE' ORDER BY 1;
SELECT count(*) FROM product_configs WHERE shopify_deleted_at IS NOT NULL OR shopify_checked_at IS NOT NULL;
```
Expect two `timestamp with time zone|YES|` rows, one index on `(shopify_checked_at NULLS FIRST, shop_id) WHERE (shopify_deleted_at IS NULL)`, the worker's update columns `effective_operation_id`, `effective_revision_id`, `shopify_checked_at`, `shopify_deleted_at`, `updated_at`, and `0`.

After the new worker starts, its presence sweep (on by default; `INSIGNIA_PRODUCT_PRESENCE_SWEEP=off` turns it off, restart to apply) reads at most 5 shops per pass, one Admin GraphQL `nodes` query of up to 100 product IDs per shop, with the shop's offline credential. It rests 5 minutes after a pass that was not full or whose selection failed, and an hour on a shop whose read failed (a 401 included; the sweep forces no refresh) (`queue_job_rejected` with `errorClass: PRODUCT_PRESENCE_UNAVAILABLE`, and `failureKind` for credentials). It logs `product_presence` with a count when it marks setups. A failed read writes nothing.

**Release gate: the `products/delete` subscription.** The gate is met: worker images that process the topic have run on staging since about 12:42Z and on production since the `ed79ff0c` release at 14:09Z on 14 December 2026. The subscription (`topics = [ "products/delete" ]`, `include_fields = [ "id" ]`) ships in the API 2026-10 app version ([#975](https://github.com/Optidigi/insignia/pull/975)) in both app configs. Before that version, the sweep and the Free publish found deleted products without it. Never release that subscription to an environment whose worker predates #974: an older worker would leave the receipt unprocessed, where it counts as an `unsupported` webhook obligation and holds back that shop's privacy erasure. `apps/worker/test/subscribed-topics.test.mts` fails if either app config subscribes to a topic the worker would defer.

Rollback: release the previous commit; old images ignore the columns, so the migration can stay. Migrate 84 down through the guarded schema owner only after the old images are back; it drops the columns, the index and the grant, and with them every presence mark. Marks come back from the sweep after a later re-apply.

### Migration 83

**Migration 83: forced-refresh bound (#912).** Applied on 13 December 2026: on staging automatically on the first deploy after the merge (no manual-apply marker), on production by hand with the owner's go, before `:stable` moved to a commit that contains it ([record](delivery-2026-12-12-to-2026-12-14.md#production-database-operations-1214-december-2026)). The production steps below stay because Migration 84 above reuses them. Every image that installs or refreshes offline credentials runs this code: worker (and its publication hold command), web and the release verifier.

The migration adds the nullable column `shop_credentials.forced_refresh_at` with a finite-value check: no default, no backfill, no table rewrite, and no row touched (a brief `ACCESS EXCLUSIVE` lock on that small table). Running images never read or write it, so they keep working; new images need it (they write it on every install, refresh and Admin 401). There is no grant delta: every grant on `shop_credentials` in this repository is table-level ([queue-roles.sql](../../scripts/worker/queue-roles.sql), [publication-hold-command-grants.sql](../../deployment/m5-runtime/publication-hold-command-grants.sql)) and nothing grants its columns, so a role that writes the table today can write the new column. Relation, column, function, membership and schema ACL digests stay unchanged (the column digest covers only columns with an ACL).

Production, with the [migrator](../../deployment/m5-runtime/README.md#apply-a-migration-through-the-guarded-schema-owner) defined there and the merged commit's operations image:
1. Set the variables, and a read-only `psql` for the checks:
   ```sh
   IMG=ghcr.io/optidigi/insignia-heartbeat:sha-<merged commit>
   DB=insignia-prod-db-1
   ro() { ssh -o BatchMode=yes prod "docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' $DB psql -X -At -U insignia -d insignia"; }
   ```
2. Baseline. Expect `82|20261211000100` and `0`:
   ```sh
   ro <<'SQL'
   SELECT count(*), max(version) FROM schema_migrations;
   SELECT count(*) FROM pg_attribute WHERE attrelid='public.shop_credentials'::regclass AND attacl IS NOT NULL;
   SQL
   ```
3. Checkpoint (DB only; delete it once the read-back passes):
   ```sh
   ssh -o BatchMode=yes prod 'umask 077; d=$HOME/tmp/insignia-prod-checkpoint-<date>; mkdir -p "$d"
     docker exec insignia-prod-db-1 pg_dump -U insignia -d insignia -Fc > "$d/pre-20261213000100.dump"
     sha256sum "$d/pre-20261213000100.dump"; docker exec -i insignia-prod-db-1 pg_restore -l < "$d/pre-20261213000100.dump" | grep -c "TABLE DATA"'
   ```
4. Dry run, rolled back: `migrate 82 20261211000100 --dry-run`. The row above `(1 row)` must still show `82 | 20261211000100`.
5. Apply: `migrate 82 20261211000100`. The row above `(1 row)` must show `83 | 20261213000100`. Note the UTC time.
6. Read back (no token columns). Expect `timestamp with time zone|YES|`, `1`, `0`, `0` and no role rows:
   ```sh
   ro <<'SQL'
   SELECT data_type, is_nullable, column_default FROM information_schema.columns
     WHERE table_schema='public' AND table_name='shop_credentials' AND column_name='forced_refresh_at';
   SELECT count(*) FROM pg_constraint WHERE conrelid='public.shop_credentials'::regclass
     AND pg_get_constraintdef(oid) LIKE '%isfinite(forced_refresh_at)%';
   SELECT count(*) FROM shop_credentials WHERE forced_refresh_at IS NOT NULL;
   SELECT count(*) FROM pg_attribute WHERE attrelid='public.shop_credentials'::regclass AND attacl IS NOT NULL;
   SELECT rolname FROM pg_roles WHERE has_table_privilege(oid,'public.shop_credentials','UPDATE')
     AND NOT has_column_privilege(oid,'public.shop_credentials','forced_refresh_at','UPDATE');
   SQL
   ```
   Until `:stable` moves, the running worker logs one expected level-40 `schema_ledger_drift` line with `unexpectedVersions: ["20261213000100"]` (applied, not in its image); it does not repeat while the drift is unchanged, and the new worker logs none. Any other level 40/50 line counts against the read-back as usual.
7. Gate the release on the new ledger. A manual release (`release.yml`) re-tags images, so refresh the production ledger and queue version readbacks and rerun the [promote check](../../deployment/m5-runtime/README.md#promote-to-production) first. Release only when it passes.

Rollback: release the previous commit; old images ignore the column, so the migration can stay (the old worker then logs the same `schema_ledger_drift` line). A row the old images refresh keeps a stale stamp; if the new images return within the hour, a 401 on that version can mark the credential `reauth-required` one refresh early, which the merchant's next admin session recovers. Migrate 83 down through the guarded schema owner only after the old images are back; it drops the column and with it the forced-refresh records, nothing else.

After the change, an Admin 401 on a version that a forced refresh stored less than an hour ago no longer forces another refresh: the credential becomes `reauth-required` through the refusal fleet guard (one level-50 `offline_credential_reauth_required` line, `failureKind: credential.forced_refresh_rejected`) or, when the guard finds the refusal app-wide, is held for 15 minutes (`offline_credential_refresh_refused_fleet`, `credential.forced_refresh_rejected_fleet`) under the #790 hold rules: re-holds keep when the first hold began, and six hours after it the next such 401 marks the credential. The merchant's next admin session exchanges a new credential. List credentials that a forced refresh stored in the last hour, as the schema owner (no token columns):
```sql
SELECT shop_id,installation_generation,credential_version,state,forced_refresh_at,access_expires_at,updated_at
FROM shop_credentials WHERE forced_refresh_at>clock_timestamp()-interval '1 hour' ORDER BY forced_refresh_at;
```

### Triage of an unpersisted refresh

**Triage `offline_credential_refresh_unpersisted` (#936).** One level-50 line with `shopId` and `unpersistedStage` means Shopify accepted a refresh (and retired the stored refresh token) but this process did not store the new pair, so the credential may next look refused. `store_failed`: storing failed twice (a database fault). `claim_stale`: the claim was no longer this refresh's. It is harmless when the credential is `active` at the claimed version + 1, because another holder stored a pair, an exchange took over, or the first store committed before failing and the retry found it stored. Otherwise expect `reauth-required` after the next refusal, which the merchant's next admin session recovers. Read the credential as the schema owner (no token columns):
```sql
SELECT shop_id,installation_generation,credential_version,state,access_expires_at,refresh_claim_until,updated_at
FROM shop_credentials WHERE shop_id='<shopId>';
```

### Migration 82

**Migration 82: purchase discovery skips (#865).** Deployed: staging 11 December 2026 18:23:56Z, production 19:00:58Z (owner's go), each after a checkpoint and a rolled-back dry run. Only the worker image runs this code.
1. Apply `20261211000100_purchase_discovery_skips.sql` through the schema owner (schema 81 to 82). It creates the empty table `purchase_discovery_skips`, a child of `purchase_reconciliation_cursors` (`ON DELETE CASCADE`, so shop erasure removes its order references with the cursor). The running worker ignores it.
2. Apply the delta [discovery-skip-grants.sql](../../deployment/m5-runtime/discovery-skip-grants.sql) as the schema owner (`psql -v ON_ERROR_STOP=1 -f deployment/m5-runtime/discovery-skip-grants.sql`). `insignia_queue_consume` gains `SELECT, INSERT, UPDATE` on the new table, never `DELETE`. A fresh installation gets the same grant from [purchase-runtime-grants.sql](../../scripts/database/purchase-runtime-grants.sql). The relation ACL digest changes by that one table.
3. Replace the worker. Steps 1 and 2 must come first: the new worker writes skip rows when it completes a window and reads due skips on each purchase pass.

Rollback: start the previous worker image; it ignores the table, so the migration can stay. Migrate 82 down through the guarded schema owner only after the old worker is back, and export unresolved rows first (query below): the down migration drops every skip record and, with the table, its grant.

After the worker change, discovery skips an order version whose read failed with `invalid_provider_shape`, `incomplete_order` or `order_unavailable` on 3 consecutive window attempts, or with `provider_order_error` (a GraphQL `INTERNAL_SERVER_ERROR` or unrecognised error on a 200 response for that order) on 12 (about an hour). Throttling and HTTP 5xx never skip an order. The skip is stored with the window's completion and logged once as a `queue_job_rejected` error with `errorClass: PURCHASE_DISCOVERY_ORDER_SKIPPED` (internal shop id and failure kind, no order id). Each purchase pass reads at most 5 unresolved skips again, each at most once an hour for 7 days after the skip, and sets `resolved_at` when a read and reconciliation succeed; after 7 days the row stays unresolved for review. An unresolved skip may be a customized order that was never bound: review it in Shopify Admin by its order id, and fix the reader if the failure is ours. Count and list unresolved skips as the schema owner:
```sql
SELECT count(*) FROM purchase_discovery_skips WHERE resolved_at IS NULL;
SELECT shop_id,installation_generation,order_id,order_updated_at,failure_kind,skipped_at,last_attempt_at
FROM purchase_discovery_skips WHERE resolved_at IS NULL ORDER BY skipped_at;
```

### Migration 70

**Migration 70: store setting for automatic customer artwork email (D7).** Deployed in S. The procedure below records the web rollout.
1. Apply `20261119000100_merchant_customer_artwork_email.sql` through the schema owner (schema 69 to 70) before the new web image. It adds `merchant_preferences.notifications_version` and `customer_artwork_email` (constant defaults, no table rewrite) and adds `SUPPRESSED` to the `customer_artwork_notifications` state check. Running images ignore the columns and never write the new state.
2. No grant delta: web already has table-level `SELECT, INSERT, UPDATE` on `merchant_preferences` (which covers new columns and `FOR SHARE`) and `UPDATE(state, settled_at)` on `customer_artwork_notifications`. ACL digests stay unchanged; the monitor's column grants are unchanged and `SUPPRESSED` is not counted as stalled.
3. Replace web with the new image. Read back: Settings shows "Customer emails" on by default for every store; no notice changes until a merchant turns it off.
4. Rollback: an older web image ignores the setting, so stores that turned it off would get automatic email again; check `SELECT count(*) FROM merchant_preferences WHERE NOT customer_artwork_email` first. Already-suppressed notices stay settled. Migrating 70 down (after the old web is back) rewrites `SUPPRESSED` to `CANCELLED` (both terminal no-send states), restores the old check and drops the two columns, losing the stores' choices.

### Migration 71

**Migration 71: deactivation destroys the generation's signing keys (spec §5.5).** Deployed in W. The procedure below records the rollout and the separate cleanup for previously deactivated generations.
1. Apply `20261120000100_deactivated_installation_signing_keys.sql` through the schema owner (schema 70 to 71). It adds a `SECURITY DEFINER` trigger on `installation_generations`: when `deactivated_at` is first set (uninstall processing, or a reinstall deactivating the previous generation), the same transaction sets that generation's signing keys to `destroyed` and scrubs their private halves. Public keys, fingerprints and windows stay, so that generation's recorded orders still verify. The function is revoked from `PUBLIC` and granted to no role; no grant delta and no ACL digest change.
2. It does not sweep generations deactivated earlier. For one named generation, run the operator command as the schema owner, first as a dry run. The script imports `packages/database/dist`, so run it from a checkout of this commit after `corepack pnpm install --frozen-lockfile && corepack pnpm --filter @insignia/database build`:
   ```
   DATABASE_URL=<schema owner> node scripts/database/destroy-generation-signing-keys.mts --shop <tenant shop uuid> --generation <n>
   DATABASE_URL=<schema owner> node scripts/database/destroy-generation-signing-keys.mts --shop <tenant shop uuid> --generation <n> --apply
   ```
   The dry run prints the keys (id, state, whether a private half remains) and the ids it would destroy. It refuses an active or unknown generation, in both modes. `--apply` destroys through `destroyInactiveInstallationKeys`, which re-checks the deactivation under row locks, and prints the count. Output is one JSON line with no key material.
3. Rollback: migrate 71 down drops the trigger and function; keys already destroyed stay destroyed.

### Migration 72

**Migration 72: a recorded order keeps its artwork six months (spec §10.4).** Deployed in AD. The web image locks artwork before attaching it to an order, which prevents simultaneous attachments of the same file from deadlocking when the attachment extends retention. The web image also updates the order page's deletion warning.
1. Apply `20261121000100_purchased_artwork_retention.sql` through the schema owner (schema 71 to 72), before the new web image. It changes a CHECK and the guards on `artwork_assets` and adds triggers on the purchase tables, which needs short exclusive locks behind running traffic: run it with `PGOPTIONS='-c lock_timeout=5s'` and retry on a lock timeout (the migration is one transaction; a timeout leaves nothing applied). Accepting a quote now keeps the accepted offer and its artwork until 72 hours after acceptance when that is later than the 7-day deadline, so an order processed late (a retried `orders/create`, or one found by reconciliation) is still recorded with its design; a quote never ordered loses both when the grace ends. When an order's design is recorded (`orders/create`, paid or not), `SECURITY DEFINER` triggers extend, in the same transaction, the design payload to its collection plus six calendar months and each USABLE artwork it references to its own upload plus six months, capped at the design's deadline; a later attachment (merchant replacement or customer link) extends that asset the same way. The deadline is computed in UTC less a 2-day margin, so the existing six-month CHECKs (evaluated in the session time zone) still hold when erasure rewrites the row. The customer upload link, previews and download links follow the design's deadline already, and the inspector deletes objects from `artwork_assets.expires_at` as before. Uploads not on an order keep 7 days (a new upload is refused above 7 days). The asset CHECK becomes six months; the expiry guards allow only a later deadline, only for live rows and only as the schema owner. Erasure is unchanged: redaction sets assets `DELETING` and payloads to tombstones, which the inspector and `cleanup_purchase_payloads` remove at once. The migration backfills live accepted offers (grace from their acceptance time) and orders whose design is still live (both bounded by the old 7-day deadlines; re-running changes nothing). It does not lengthen customer upload links already issued: such a link keeps its old expiry, and the merchant can issue a new one from the order page, which lasts as long as the design.
2. No grant delta: the seven new functions are revoked from `PUBLIC` and granted to no role. Function and relation ACL digests may move only if their formulas list every public function; read them back with the deploy baseline's formulas and record them in [delivery state](../delivery/state.md).
3. Read back (both return 0), and a new test order's artwork shows a deletion date about six months out:
   ```
   SELECT count(*) FROM purchase_design_payloads WHERE erased_at IS NULL AND expires_at>clock_timestamp() AND expires_at<=collected_at+interval '7 days';
   SELECT count(*) FROM artwork_assets a WHERE a.state='USABLE' AND a.expires_at>clock_timestamp() AND a.expires_at<=a.collected_at+interval '7 days' AND a.asset_id IN (
     SELECT r.asset_id FROM purchase_design_payloads p CROSS JOIN LATERAL customer_privacy_payload_assets(p.payload->'request') r WHERE p.erased_at IS NULL AND p.expires_at>clock_timestamp()
     UNION SELECT e.asset_id FROM purchase_artwork_events e WHERE e.kind='ATTACH' AND e.erased_at IS NULL AND e.expires_at>clock_timestamp());
   ```
4. Rollback is images only: the old web works with the extended deadlines (with the rare deadlock above). Migrate 72 down refuses as soon as any asset is kept past 7 days (any recorded order or recent acceptance), because shortening would delete artwork early; treat the migration as forward-only.

## Candidate qualification and topology until infra

Build web from [scripts/runtime/Dockerfile.web](../../scripts/runtime/Dockerfile.web) and its thin [build launcher](../../scripts/runtime/build-web.sh); worker uses [scripts/worker/Dockerfile](../../scripts/worker/Dockerfile) and [build launcher](../../scripts/worker/build-worker.sh). Use the accepted exact source/tree and natural final-head CI, including physical process/image checks. Retain image IDs, export hashes/size, artifact inventory, migration hashes, CI run/attempt and reviewed Compose hashes. A healthy `/live`, portable package or source test does not prove authenticated readiness or native acceptance. Local isolated PostgreSQL qualification does not replace physical process/image checks.

Privately freeze prior images, current applied migration ledger, roles/queue state, effective routing, mounts, consumers, independent release authority and protected purchase/paid facts. Compare the actual host against this baseline before selecting effects. Applied migrations are immutable. A fresh install uses the complete current schema-owner workflow; an existing installation applies only reviewed missing append migrations after backup/compatibility qualification. Use the current schema-owner path and derive the required migration set from `packages/database/migrations`; retired fixed-baseline helpers are not upgrade procedures.

The selected integration adds strict authoring/presentation fields and privately referenced merchant photo sources. Schema45 images are only a pre-write rollback: after selected authoring, publication, movement or customer-link writes, keep a backend/worker that understands those contracts. The old artwork/merchant-preview cleanup executor must be drained before new source references become writable; its pre-integration repository does not understand those references. That executor belongs to the existing immutable host inspector/artwork-main service, separately from the general queue-worker container. Inventory and qualify that consumer and its current role/view access too; replacing only the web and queue-worker images does not upgrade it. Database reference guards do not establish the old consumer’s cleanup fairness or complete runtime qualification. Upgrade the paired web/worker and least-privilege grants together after the additive migrations. Never restore an old image or database snapshot over newer purchases, accepted quotes, attachments or financial facts. After the first new-format write, recovery uses the qualified compatible candidate/fix-forward path or a separately reviewed data-aware recovery; retained old image bytes alone are not a rollback qualification.

For an existing installation that already has qualified M9 privacy/lifecycle permissions, the older M8 bootstrap grant preconditions are not an upgrade recipe: they deliberately reject every non-trigger SECURITY DEFINER function, including those later scoped APIs. Preserve the existing qualified permissions. Apply the reviewed selected-feature grant delta only (new preferences/order-label/capability tables, the asset-reference view read and queue order-label writes), and compare pre-existing relation/function ACLs and role memberships before/after. Never revoke later qualified APIs merely to make an earlier bootstrap guard pass. The inspector's runtime role check must explicitly recognize only the required asset_id reference view, with no draft-data access or view mutation authority.

For an existing selected-UI installation, apply [the order-label grant delta](../../deployment/m5-runtime/order-label-runtime-grants.sql) as the schema owner with the actual existing `web_role` and queue `worker_role` identifiers. It adds only `SELECT(shop_id,order_id)` on customer order fences and `SELECT(shop_id,installation_generation)` on shop fences. These identifiers let verified order-name projection honor erasure; source receipts/timestamps, full-table reads and fence mutation remain unavailable. Fresh bootstrap grants contain the same columns. Do not rerun old bootstrap grants over later qualified privacy APIs, create roles, reset exhausted webhook attempts or submit a second checkout to repair ingestion. Normal independent discovery can reconcile the already verified order after the delta. Verify actual restricted facade calls, not merely table creation or a label-table SELECT.

[deployment/production/compose.yaml](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/production/compose.yaml) is the whole production runtime: database, signer, web, worker, verifier and the two monitor services in project `insignia`. Its secrets come from the stack's `.env` and `secrets/` in existing custody; do not create substitute credentials. A deploy changes only image tags, `INSIGNIA_RELEASE_PROFILE` and the verifier command (plus a reviewed environment change); any other delta is a reviewed change to this file first. The reviewed web command is `/usr/local/bin/node /srv/insignia/web/dist/server/entry.mjs`, with `init: true`, nonprivileged user and bounded stop grace. The generated application `.mjs` is a build artifact. [The Compose control](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/scripts/runtime/production-compose.test.mts) renders it and checks identities, custody paths, the signer boundary, routing and command/init semantics. Preserve `Host(app.insigniacustomizer.com)`, TLS, the database's address/aliases and the data binds. Changing the project name, `down -v` or creating containers while the data volume is unmounted (refused by `create_host_path: false`) would violate that boundary.

Web and worker send their existing structured output to the host's persistent journal. Before
deploying that logging configuration, verify that Docker supports `journald` and that the host
journal uses persistent storage. Keep the host's existing size and access limits. Use
`journalctl CONTAINER_NAME=insignia-web --since '48 hours ago'` and the equivalent for
`insignia-worker` from an authorized operator account. At the first later replacement, verify that
entries from both container IDs remain queryable by the stable name. The 48-hour baseline is
available only after that observation window has elapsed and retention covers it. Preserve the
application's existing redaction when aggregating latency and error classes.

The worker runs on the private network plus its own outbound bridge (`insignia_worker-egress`); it adds no proxy network, capabilities or writable code mount, and publishes only its health port on host loopback `127.0.0.1:9464` for the heartbeat. The historical split-project files ([compose.yaml](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/m5-runtime/compose.yaml) over [the canonical base](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/m5-019r/compose.yaml), [scripts/worker/worker-compose.yaml](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/scripts/worker/worker-compose.yaml) with [worker-compose.yaml](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/m5-runtime/worker-compose.yaml)) and their render controls describe the pre-AC layout only. The runtime guard checks independently rendered Compose against actual image/executable inventory and private same-database observations. The current queue upgrade is [48 to 49](../../deployment/m5-runtime/README.md#upgrade-the-queue-schema-from-48-to-49); the [43 to 48 runbook](pg-boss-48.md) covers the owner migration, grants, and restore rehearsal for #670.

For exported artifacts, distinguish the OCI manifest selector from its image-config digest: CI may report the config digest as `imageId`, while the native containerd image store reports the manifest as its loaded image ID. Verify the export hash, every referenced OCI blob, config and uncompressed layer digest; compare Docker’s loaded `Id`, `Descriptor.digest`, configuration and root filesystem against those independently qualified bytes. Bind `INSIGNIA_WORKER_IMAGE` and web to the verified native full lowercase `sha256:<64 hex>` selector and retain both manifest/config identities in the deployment receipt. A qualified registry `name@sha256:<64 hex>` is a separate supported identity; do not invent a RepoDigest for a local export or substitute a mutable tag. The worker’s real offline-refresh transport needs allocated-host outbound DNS/TLS and bounded provider readiness; rendered topology alone cannot prove egress or Shopify success.

[Release-verification web](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/m5-runtime/release-verification-compose.yaml) and [worker](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/m5-runtime/release-verification-worker-compose.yaml) overlays mount only the prequalified shared metadata directory read-only at `/run/insignia/release-verification`, with host-path creation disabled. Apply each to its own project, preserving directory identity. Independent collector credentials, append custody, receiver and executable remain outside app runtimes. Inspect the actual verifier/consumer binding after recreating web; rebind only when that verified contract requires it, and obtain fresh correlated observations before admission; old evidence retains its real expiry.

Schema51 adds guarded recovery from a durable, exact NOT_DISPATCHED restoration receipt. Apply the reviewed append migration through the existing schema owner before deploying its compatible backend/worker. The owner-triggered append-only consumption audit grants no app direct DML; preserve original claims/receipts and all ordinary role restrictions. No down migration or database restoration may discard used recovery evidence. Resume the exact original publication identity under fresh authorization; unchanged provider readback alone never permits a retry.

## Cloudflare origin allowlist until infra

Owner decision, 11 November 2026: Insignia's origin admits only Cloudflare's edge. Both Insignia routers (`insignia-web`, before deploy AH `insignia-canonical-m5-019r`, and `insignia-uninstall-private`) use the route-level `insignia-cloudflare-origin` `ipAllowList` middleware, defined on the web container's labels in [the production stack](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/production/compose.yaml). It matches the TCP peer address; it sets no `ipStrategy`, so a client-supplied `X-Forwarded-For` cannot satisfy it. Other sites, the shared `websecure` entrypoint, Traefik's static configuration and its ACME HTTP-01 challenge on port 80 are unchanged. A direct request to the origin gets `403 Forbidden` from Traefik. Shopify (app proxy, webhooks, embedded admin, OAuth) reaches `app.insigniacustomizer.com` through Cloudflare's proxied DNS. Both routers serve only that host. The container health check (`127.0.0.1`) and Traefik's load-balancer health check (container network) do not pass through a router. The verifier uses its socket.

[cloudflare-ips.json](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/m5-019r/cloudflare-ips.json) is the pinned copy of `https://api.cloudflare.com/client/v4/ips`, with its `etag`. The `sourcerange` label must equal its IPv4 then IPv6 CIDRs joined by commas; [the Compose control](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/scripts/runtime/production-compose.test.mts) enforces that. Cloudflare changes these ranges rarely and announces it in advance.

To refresh:
1. Fetch the API. If its `etag` equals the pinned one, stop.
2. Otherwise update the JSON (`etag`, `retrievedAt`, both lists in API order) and the label together, and merge them through CI.
3. Recreate only the web service (`--no-deps`). Check that a storefront app-proxy request succeeds and that a direct-origin request gets 403.

A stale list fails closed for the new edge addresses only. Traefik's access log shows those requests as 403s from addresses outside the pinned list.

## Signer custody text until 19 December

The [signing-owner overlay](../../deployment/m5-runtime/signing-owner-compose.yaml) is armed only for an owner signing run (a rotation or an emergency run, below) and disarmed afterwards; an ordinary web deployment omits its two mounts. Preserve each run's plan, run root and binding under actual retention; do not rewrite old release receipts, extend validity or remove wrapping-key custody. Current trusted-release, Function, public-config, key and tenant admission checks remain mandatory.

**Separate signer** (the `signer` service of [the production stack](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/production/compose.yaml); [signer-compose.yaml](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/m5-runtime/signer-compose.yaml) is the historical overlay).
- The `signer` service (container `insignia-signer`) in project `insignia` runs the worker image with `node /srv/insignia/worker/dist/signer-main.js`. It runs as its own uid with web's group (`user: "10101:1000"`), read-only, `cap_drop: ALL`, on the `private` network only. It has no port and no Traefik labels.
- It serves `POST /v1/sign` and `POST /v1/provision` (and `GET /health`) on `/run/insignia/signer/signer.sock`.
  - The socket is mode 0660 in a directory owned `10101:1000`, mode 0710.
  - Web (uid 1000, group 1000) mounts that directory read-only and can connect. It can never read the key file.
  - Host directory: `/srv/data/insignia/prod/runtime-state/signer-socket` (before infra `/srv/data/saas/insignia/runtime-state/signer-socket`; before deploy AC `~/.local/share/insignia/runtime/signer-socket`).
- It logs one JSON line per request (`signer_sign`/`signer_provision`: outcome, shop, generation, key id, ms) and hourly counts. It never logs key material or messages.
- If the signer is down, quotes fail closed with a retryable 503 (`SignerUnavailable` in diagnostics).
- Each signature holds its key row `FOR SHARE` in a short transaction, from the active-key check until the signature exists, with no IO in between. A revoke, retirement or re-wrap therefore commits either before the check (which then refuses) or after the signature.

**Where the KEK lives (for separate backup custody).**
- **Host file (production on `prod`):** `/srv/secrets/insignia/prod/files/signing-wrap-keys.json`, installed by infra from `secrets/insignia/prod.files/signing-wrap-keys.json.sops` (before infra `/srv/saas/infra/stacks/insignia/secrets/signing-wrap-keys.json`; before deploy AC `~/.local/share/insignia/runtime/signer-secrets/signing-wrap-keys.production.json`, kept until the cleanup pass).
  - It is a regular file, owner uid 10101 (the signer), mode 0400, at most 4096 bytes.
  - The host login (uid 1000) and web cannot read it, so reading it needs root or docker.
  - Infra's `apps/insignia/compose.yaml` binds that path directly (the historical overlay used `INSIGNIA_SIGNING_WRAP_KEY_FILE`).
- **In the container:** bind-mounted read-only at `/run/insignia/signing-wrap-keys.json`. The signer refuses a symlink, another owner, or any mode other than 0400/0600.
- **Format** (UTF-8 JSON, 1 to 4 keys):
  ```json
  {"version":1,"currentKeyId":"signing-20261111","keys":{"signing-20261111":"<base64 of exactly 32 random bytes>"}}
  ```
  `currentKeyId` seals new envelopes; the other keys only open envelopes during a KEK rotation.
- The file is the only copy outside the signer's memory. It is not in web or worker env, the images, the repository, logs or database checkpoints.
- **Backup:** back it up separately from database backups, under a different recipient or custody, so a database backup alone never yields a seed. Losing it costs availability only: rotate to a new key with a new KEK.

## Host-local image tags

**Rollback from GHCR.** On the host, with a GitHub token that has only `read:packages` (kept outside the checkout, not in a compose file):

```sh
docker login ghcr.io -u <github-user> --password-stdin < <read-only-token-file>
docker pull ghcr.io/optidigi/insignia-web:<commit>
docker image inspect --format '{{.Id}}' ghcr.io/optidigi/insignia-web:<commit>   # must equal the recorded manifest ID
docker logout ghcr.io
```

Then deploy that image ID through the usual qualified path, exactly as with a loaded CI archive. Images built before this job existed are only in their deploy folders on the host.

**Local tags on the host (since deploy AC).** The stack names images by local tag, `insignia/<service>:<commit>` (`insignia/web`, `insignia/worker`, `insignia/signer`, `insignia/verifier`, `insignia/heartbeat`; `<commit>` is the 8-hex source commit), with `pull_policy: never`. A deploy tags the qualified image ID (`docker tag <image id> insignia/<service>:<commit>`) before editing the stack's `compose.yaml`. Tags are mutable, so deploy readback compares each running container's image ID with the recorded qualified ID; the database image stays pinned by digest.

**Package visibility (checked, done):** the five app packages (`insignia-web`, `-worker`, `-verifier`, `-heartbeat`, `-inspector-host`) are **private** and the custody job checks this on every run. `insignia-site` is the public marketing site and stays public.

## Activation identities as of 19 December

The [operating model](../delivery/operating-model.md#effective-resource-scope) says who may activate a production Shopify version. EUR admission compares its record with the runtime profile, and the verifier compares each store's Functions with that profile. After releasing an approved candidate in Shopify, switch the profile and EUR record together in one infra commit. Production Staging 12 is Active. Shopify rollback restores Staging 11 with its matching profile and EUR record. Staging 10 is historical. [Delivery state](../delivery/state.md#deployed-identities) · [Production v12 activation](delivery-2026-12-19.md#production-staging-12-activation)

| | Staging 10 (historical) | Staging 11 (v12 rollback target) | Staging 12 (Active) |
| --- | --- | --- | --- |
| Shopify UTC observation | Released 15 December at 13:52:05–11 | Sole Active readback 16 December at 20:09:57 | Released 19 December at 12:37:04–12 |
| Infra PR | [#72](https://github.com/Optidigi/infra/pull/72), merged as `4f5e05ed` | [#75](https://github.com/Optidigi/infra/pull/75), merged as `79ff1160` | [#83](https://github.com/Optidigi/infra/pull/83), merged as `fdaf97c6` |
| Version | `1296795500545` | `1299267125249` | `1303231791105` |
| Tag and profile | `prod-staging10-bc27d511-20261215` | `prod-staging11-f6b20fe9-20261216` | `prod-staging12-4b9fb6c7-20261219` |
| EUR record SHA-256 | `55d03aef834c080b7d2f90abcb4e3ffff0f0f270b2b47f4f8bce61ba12d8e9c5` | `c8ffd6bf69bffff5773d1a44332a49c4a7d6b27eaada87dd2aeea916bc5075d4` | `87c7152b63f518ca5b2155577f8d8f2d381a3b3454458bcfccad7288a80f166f` |
| `moduleHash` | `2eda3f07…` | `6c3a83aa…` | `8df3c2c0…` |
| Theme asset version | `01a279d7-b0a8-7087-b777-29d2d88550be`, 22 assets (main `bc27d511`) | `01a28052-78d4-72f5-9463-945ee3064a8b`, 22 assets (main `f6b20fe9`) | `01a28df2-1f80-7154-9688-1ea1fbba8c3c`, 22 assets (main `4b9fb6c7`) |
| Functions | `959c9972` (API 2026-10), modules `85a11ead…` / `a3e0f5a9…` | Same as Staging 10 | Same as Staging 11 |

Never release `1248762724353` or the [NEVER_RELEASE versions](../delivery/operating-model.md#effective-resource-scope).

Use the candidate and currently Active identities for each new activation. For the Staging 10 activation, the operator applied migrations 85–87 and released `e6feb531` under the v9 profile first. Then the operator ran the promote check with the v10 profile and rebound EUR record, released the Shopify candidate and switched the profile and record. Version 10 added `unauthenticated_read_product_listings`. Stores use the Admin check (`market: no_scope`) until a staff member accepts that scope and the stored credential records it on refresh.

## Quote renewal grant on Staging 5

Apply the staging quote renewal grant as a separate schema-owner operation after review, outside the timed EUR probe window. The script requires the exact schema 81 ledger through `20261210000100`, the owner of the ledger and renewal table, and the existing restricted `insignia_runtime` login with renewal SELECT. It refuses broader renewal write privileges. Fresh installations receive the column grant during web role provisioning. [Staging SQL](../../deployment/m8-journey/staging-quote-renewal-grant.sql), [web role provisioning](../../deployment/m8-journey/web-runtime-grants.sql).

1. Confirm the target is the current Staging 5 database in `insignia-staging-db-1` and record its ledger and ACL baselines read-only. Use the reviewed SQL from the exact Insignia commit. Apply only this file, since full provisioning includes policies and earlier grant setup.
2. Dry run with the transaction rolled back. After a successful dry run, apply the same reviewed file.

   ```sh
   set -o pipefail
   sql=deployment/m8-journey/staging-quote-renewal-grant.sql
   staging_psql() {
     ssh -o BatchMode=yes prod 'docker exec -i insignia-staging-db-1 psql -X -v ON_ERROR_STOP=1 -U insignia -d insignia'
   }
   sed 's/^COMMIT;$/ROLLBACK;/' "$sql" | staging_psql
   # Apply in the approved staging window after checking the dry run.
   staging_psql < "$sql"
   ```

3. Read back the column ACL delta. Expect 13 new `INSERT` column privileges without grant option for `insignia_runtime` on `public.quote_authorization_renewals`, exactly the columns named in the file. Verify `created_at` still uses its default and explicit INSERT on it is denied. Table-level INSERT, UPDATE, DELETE and TRUNCATE must be denied. Compare the ledger, relation, function, membership, schema and policy readbacks with the baseline. Only the column ACL digest should change.
4. In the approved no-payment USD fixture, accept a fresh signed quote and use the owning buyer session to renew over the normal Shopify app proxy with its observed groups. Retry the identical body and idempotency key over a fresh connection. Compare both successful responses for the same quote, replacement set, application and signed buckets. Read back one renewal and one additional authorization set for that quote, and compare the original accepted quote with its baseline. If the test applied a line, clear the fixture cart and verify it is empty. Finish at the cart.

## Provisional EUR window on Staging 5

**Legacy profile `eur-nl-qualification-v1`.** Covers one shop (`shopId`, `shopifyShopGid`, installation and authorization generation/epoch, `primaryMarketGid`) and Netherlands buyers. Production used it for the review store `insignia-review-eu` on 16 Nov 2026 while the release was being qualified. Use v2 after qualification.

**Staging 5 provisional v1.** With `INSIGNIA_RELEASE_PROFILE=staging-insignia-staging-5-6a32f870`, Shopify version `1289858547713` and the registered Insignia Staging app identity, v1 also requires `expiresAt`. It was limited to the NL/EUR staging fixture `insignia-staging-u8gmwyhx` (installation generation 3, primary Market `115496583545`), bound by the record's shop and installation fields. The window closed on 10 December 2026, when the final v2 record replaced it ([evidence](shopify-review-through-2026-12-16.md#10-december-staging-5-eur-qualification)); the rules below record how it worked. Set `qualifiedAt` to the provisional start and `expiresAt` to the absolute cutoff, both as UTC timestamps ending in `Z`. Use the earliest possible effective start when setting the window. The cutoff must follow the start by at most 45 minutes. Keep the installation generation, authorization generation and epoch, primary Market and evidence reference bound to the approved run.

The window admits fresh EUR work from `qualifiedAt` up to `expiresAt`, exclusive. A missing, invalid or expired qualification blocks fresh provisional EUR signing. USD and already applied Shopify carts remain available. Keep EUR blank during rollout. Merge the schema-only change first, apply the merged migration `20261210000100` through the guarded schema owner, then verify schema 81 and the web LOGIN policy and grants before merging the cutoff build. The migration configures an existing qualified LOGIN. Later LOGIN setup uses the same policy and grants through [web-runtime-grants.sql](../../deployment/m8-journey/web-runtime-grants.sql).

The purchase history lookup admits a synchronously committed provisional set while the PostgreSQL clock is
inside the window. The purchase repository also needs the retained offer data. Confirmation records a database
observation of the committed set before cutoff. A confirmation that commits after cutoff can preserve purchase history
once visible. A set first visible at or after cutoff cannot acquire confirmation.

Buyer responses require a durable confirmation and an open window using the selected set's stored expiry. At or after
cutoff, accept and renew for provisional sets return `422 UNSUPPORTED_MARKET` without carriers, including same-key replay
after a restart or a change to the EUR setting. The buyer checks the cutoff before writing retained offer or cart
application data, after each write transaction, and at the final Astro middleware return after response serialization,
timing and transport headers.

An in-flight commit can leave ownership, retained offer or application rows visible after cutoff. Those rows carry
private bookkeeping. The buyer only gets a new quote identity and signed set through the guarded response. Cart reads
require the exact signed carrier, and purchase reconciliation verifies the carrier from the Shopify order against
private history. Shopify carts already handed off and their associated purchase history follow their existing rules.

Before opening the provisional window, verify on the deployed build that an expired value blocks fresh EUR issuance
after web restarts. Qualify replay locally with both buyer HTTP routes through Astro middleware and the Node response
writer, and with the disposable PostgreSQL buyer and purchase repositories. After cutoff and restart, a first replay
of either command must refuse carriers. The purchase repository must still return no offer for an unlinked acceptance,
and cart and purchase reads must continue to work for a set handed off before cutoff. Clear the test carts and confirm
the configuration is cleared or rolled back after the run. A Staging 5 final v2 setting becomes admissible only after
native qualification passes and the reviewed release code binds the exact v2 record. Until that binding ships, filling
in a v2 value keeps EUR off. The qualified record and deployment still need the existing operator evidence and rollout
checks.
