# Current runtime configuration and deployment boundaries

[Optidigi/infra](https://github.com/Optidigi/infra/tree/main/apps/insignia) owns the live production and staging configuration since 30 November 2026. Runtime and database cutover changes go through that repository. The Compose paths, service names and rollout commands below describe the previous layout. [Delivery state](../../docs/delivery/state.md) records deployed application identities and [the operating model](../../docs/delivery/operating-model.md) owns effective permissions.

**Live layout (Optidigi/infra, since 30 November 2026).** The private infra repository is the source of truth; this summary only says where things are.
- **Configuration:** [apps/insignia/compose.yaml](https://github.com/Optidigi/infra/tree/main/apps/insignia/compose.yaml) with `prod.env` and `staging.env` beside it. Images follow [release channels](#release-channels): staging runs the `:main` images, which [images.yml](../../.github/workflows/images.yml) tags after each green CI run on main; production runs `:stable`, which [release.yml](../../.github/workflows/release.yml) moves to the images CI built for one commit (git tag `stable`; an older commit rolls back). The marketing site (`apps/site`, infra app `insignia-site`) shares the release tags; see [Deployed identities](../../docs/delivery/state.md#deployed-identities) for what production's site runs. Infra's `bin/deploy` deploys the app as Compose project `insignia-<env>` (`insignia-prod`, `insignia-staging`). Production services are `db`, `signer`, `web`, `worker`, `verifier`, `heartbeat` and `snapshot`; staging has no `heartbeat` or `snapshot`. Containers are named `insignia-<env>-<service>-1`.
- **Data:** `/srv/data/insignia/<env>` (production: the LUKS2 volume `/dev/mapper/insignia`). Same subfolders as before: `postgres/`, `runtime-state/`, `monitor/` and `artwork-inspector/`.
- **Secrets:** `/srv/secrets/insignia/<env>`: `app.env` for interpolated secrets and `files/` for secret files (R2 and email profiles, verifier startup file, monitor database file, relay secret, signing wrapping key, publication-hold database URL). Infra keeps them encrypted under `secrets/insignia/<env>.files/`.
- **Database:** database and owner role `insignia` (renamed from `insignia_rewrite`). The address `10.0.7.250` and the alias `insignia-rewrite-m5-019-database` are kept for the verifier and the host inspector.
- **Artwork inspector:** infra's `bin/insignia-inspector <env>` installs the CI-built inspector package from GHCR and runs it as the user unit `insignia-<env>-inspector.service`. It replaced the hand-installed `insignia-artwork-inspection.service` on production.
- **Commands:** run Compose through infra's `bin/deploy` or with the same project name and env files, for example `docker exec -it insignia-prod-db-1 psql -U insignia -d insignia`. Never print `docker compose config` without `-q`: it renders the secrets.
- **Manual Shopify Admin API calls:** Shopify enforces an IP allowlist of `65.109.22.104/32` for both the production and staging apps. The host prefers IPv6, so a manual Admin API call from the host must force IPv4 (for example `curl -4`), or Shopify refuses it. The app's own traffic is unaffected.

The rest of this README was written for the layout below. When a procedure names `/srv/saas/infra/stacks/insignia`, `$STACK/secrets/`, `/srv/data/saas/insignia`, the `insignia-database` container or the `insignia_rewrite` database or owner role, use the live equivalents above.

**Previous layout (deploy AC, 18 November 2026, until the move to infra).**
- **Stack:** `STACK=/srv/saas/infra/stacks/insignia`, project `insignia`. `$STACK/compose.yaml` (0640, no secrets) is installed from [deployment/production/compose.yaml](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/production/compose.yaml), the single source of the runtime shape; its render control is [production-compose.test.mts](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/scripts/runtime/production-compose.test.mts). `$STACK/.env` (0600) holds the nine interpolated secrets (`${NAME:?}` fails closed); `$STACK/secrets/` (0700) holds the secret files (R2 profiles, email profiles, verifier startup file, monitor database file, relay secret, and the signer's wrapping key owned by uid 10101, 0400). Never print `docker compose config` without `-q`: it renders `.env`.
- **Containers:** `insignia-database`, `insignia-signer`, `insignia-web`, `insignia-worker`, `insignia-verifier`, `insignia-heartbeat`, `insignia-heartbeat-snapshot`. Networks `insignia_private` (10.0.7.0/24, internal), `insignia_worker-egress`, `insignia_verifier-egress`, external `proxy`. The database keeps 10.0.7.250 (the host inspector connects by IP) and the alias `insignia-rewrite-m5-019-database` (pinned in `deployment/release-verifier/artifact.mts` and `scripts/release/collector-native.mts`; removal is [server-refactor input](../../docs/backlog/README.md#server-refactor-input-insignia)). Traefik routers `insignia-web` and `insignia-uninstall-private` share the service `insignia-web` (renamed from `insignia-canonical-m5-019r`/`insignia-rewrite-m5-019` in deploy AH, 19 Nov 2026).
- **Data:** `DATA=/srv/data/saas/insignia` is the LUKS2 volume (`/dev/mapper/insignia`, fstab; the docker drop-in `insignia-volume.conf` orders Docker after `srv-data-saas-insignia.mount`; the bare mountpoint is `chattr +i`). It holds `postgres/`, `runtime-state/{signer-socket,artwork-readiness,m5-verify,verifier-state,verifier-auth}`, `monitor/{heartbeat.json,heartbeat-snapshot.json,aggregates,backup-marker}`, and `artwork-inspector/{releases/<tree>,inspection.env}`. Every bind is long syntax with `create_host_path: false`, so an unmounted volume fails container creation instead of creating empty sources.
- **Commands:** `docker compose --project-directory $STACK ps|up -d --no-deps --pull never <service>|logs <service>`; `docker exec insignia-database psql …`. Recreate one service at a time with `--no-deps --force-recreate --pull never`.
- **Before deploy AC** the services ran in projects `insignia-production`, `insignia-rewrite-m5-019`, `insignia-uninstall-m5-024`, `insignia-release-verifier` and `insignia-heartbeat` from `%h/.local/share/insignia/runtime/*.private.json` with data on `/srv/insignia`. The historical overlays in this directory document those retired layouts.

## Current state

[Delivery state](../../docs/delivery/state.md#deployed-identities) owns the live Shopify version, release profile, Function pins, image digests and schema versions. The settings and limits below still apply.

- **Release binding.** For each release, read the asset URL from a live Shopify product page and compare the CDN bytes with the qualified build. Shopify's manifest declares the production R2 origin.
- **Production database.** Started fresh on 16 November 2026 on the LUKS2 volume ([cutover record](../../docs/history/delivery-2026-11-12-to-2026-12-09.md#production-cutover-16-november-2026)). The database keeps `10.0.7.250` and the aliases `database` and `insignia-rewrite-m5-019-database`; the verifier uses the pinned old alias. Artwork bucket `insignia-production` (EU), prefix `artwork`.
- **Queue.** [Delivery state](../../docs/delivery/state.md#deployed-identities) records the deployed queue schema for each environment. pg-boss 12.42.1 requires schema 49, applied [by hand right before the new images](#upgrade-the-queue-schema-from-48-to-49). The [43 to 48 runbook](pg-boss-48.md) records the 26 November transition.
- **`INSIGNIA_M7_EXPECTED_FUNCTIONS_JSON`** in web is `{"appKey":…}` only since 13 November 2026 ([Expected Function configuration](#expected-function-configuration)). Worker and verifier never carried it.
- **Web grants on `buyer_visitor_admission`:** `SELECT, INSERT, DELETE` and `UPDATE(window_at,issued_at)`, as in [web-runtime-grants.sql](../m8-journey/web-runtime-grants.sql). The worker has no access.
- **Rollback limits:**
  - Web images up to `bf512171` are not rollback targets (#374): they cannot start a session for a visitor with a trusted address on schema 61 and later.
  - Do not roll back the worker alone to an image from before #371 while sessions above the old quotas exist.
  - Web and worker images accept exactly one queue schema: 49 with pg-boss 12.42.1, 48 with 12.41.0 and earlier (from 12.40.0), 43 before that. Change the schema with the images: [48 and 49](#upgrade-the-queue-schema-from-48-to-49), [43 and 48](pg-boss-48.md#recovery-decisions).
  - Database restores and down migrations are never an automatic rollback.
- **Any installed store (#520):** nothing is pinned to rewrite-dev. The verifier verifies the store a request names, reading it with that store's own offline token (its startup file carries the credential wrapping key; see the [verifier README](../release-verifier/README.md)). The worker admits orders from any store with its own release record and Functions.
- **`INSIGNIA_STORE_SETUP_ENABLED=1`** in web (#520, changed by #956): for a store with no cart transform or validation, web creates both without blocking at the first staff draft create or save (the first publish is the fallback) and turns blocking on at a later publish ([spec §6.2](../../docs/architecture/implementation-plan.md#62-function-installation-and-projections)). A first publish also creates the store's first non-expiring signing key, with the publishing staff member's verified session. Foreign or other partial Function deployments, revoked or retired keys and an owner's pending rotation are left to the owner. Unset (or any other value), web does none of this; remove it to stop automatic setup.
- **`INSIGNIA_PUBLICATION_RELEASE_REFRESH`** in web (owner decision 3): unset, a publish in progress keeps its shop's trusted release record fresh in the background; `0` switches that off, and each publication step collects on its own when its record is stale, as before.
- **Worker health host:** the worker serves `/live`, `/ready` and `/metrics` on port 4301 on its own loopback. `INSIGNIA_WORKER_HEALTH_HOST=0.0.0.0` (the only other accepted value besides the default `127.0.0.1`; anything else is a startup error) lets the container listen on all interfaces so the deployment can publish `127.0.0.1:9464:4301` on the host loopback only, for the heartbeat producer's availability probe ([alerts README](../alerts/README.md#vps-producer-and-aggregate-sources)). Never publish it on a public interface.
- **Owner signing runs:** rotation and the one-step emergency revoke (#375) are in [Signing wrapping-key (KEK) custody](#signing-wrapping-key-kek-custody).

## Production artifact custody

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

## Deploy next

The 13 November standing approval for rewrite-dev deploys is superseded; production and rewrite-dev follow the [operating model](../../docs/delivery/operating-model.md#effective-resource-scope). The deploys of 12–13 November followed these steps; their exact records are in the [runtime transitions history](../../docs/history/rewrite-dev-through-2026-11-15.md) and the [deploy history](../../docs/delivery/history-2026-11-12-bug-batch.md).

**Server images (web, worker, verifier)** follow the [bounded deployment and recovery sequence](#bounded-deployment-and-recovery-sequence):
1. Freeze the baseline: applied migration ledger, ACL digests, protected facts, prior images and configurations. Check available space for the running images and live data. Use the streamed image load from [Production artifact custody](#production-artifact-custody).
2. Take a DB-only checkpoint (no configuration, so no wrapping key) and restore-verify it in isolated PostgreSQL, with a dry run of each new migration and grant. Shred its encrypted copies once the deploy is read back.
3. Apply each new migration on its own through the guarded schema owner with an explicit expected ledger ([exact commands](#apply-a-migration-through-the-guarded-schema-owner)). Order migrations against images as each migration's section says.
4. Replace the verifier (re-pinning its code manifest), then web (`--no-deps`), then the worker, under the current profile. Leave the signer and inspector alone unless their code changed.
5. Read back: no error-level lines, fresh web and quiesced worker reads of the same release record, expected ACL digests and unchanged protected facts.

**Historical single-plan policy.** [`entitlement-policy.json`](entitlement-policy.json) is a historical single-plan policy (Standard only). It is not the current plan mapping. The current mapping is [monthly-plan-entitlement-policy-candidate.json](../m8-journey/monthly-plan-entitlement-policy-candidate.json).

**Shopify plan changes.** Follow the [monthly plan rollout](../m8-journey/monthly-plan-rollout.md)
for plan handles, listing pricing, legacy annual contracts and downgrade behavior. Verify effective
pricing and access on the authorized test store. The
[resubmission checklist](../../docs/delivery/shopify-review-resubmission.md#deploy-bd-native-validation)
records the latest no-charge Shopify test approvals and storefront checks.

**Migration 65: abandoned publication hold release (#466 part B).** Deployed 14 November 2026 (deploy D). The [design record](../../docs/architecture/design-466-abandoned-hold-release.md) holds the states and the fence.
1. Apply `20261114000100_publication_abandonment.sql` through the schema owner (schema 64 to 65) before any image. It adds the progress phase `abandoned`, the activation kinds `ABANDON_CLAIMED`/`ABANDON_RESTORED`, their triggers, the owner-only append-only `m5_publication_abandonment_audit`, and `m5_operator_claim_abandoned_hold(...)` for part A's command (EXECUTE revoked from PUBLIC; granted only if the operator role already exists). It creates no role. Running images never produce the new states, so it can go first.
2. Run [publication-operator-role.sql](../../scripts/database/publication-operator-role.sql) as the schema owner, after the migration. It is idempotent: it creates the `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS` role `insignia_publication_operator` if absent, refuses if a runtime role holds it, and grants it EXECUTE on the operator function. Part A grants it to the command identity (below).
3. Apply [publication-abandonment-grants.sql](publication-abandonment-grants.sql) as the schema owner with `-v worker_role=insignia_queue_consume`. The worker gains `SELECT` and `UPDATE(kind, version, hold)` on `m5_activation_state`, `SELECT` and `UPDATE(phase, version)` on `m4_publication_progress`, `UPDATE(status, failed_at, failure_class, availability_resolved_at)` on `publication_operations`, `SELECT, DELETE` on `m5_current_publication_pointer`, and `SELECT` on `m5_availability_resolutions` and `m5_activation_evidence` (read by the transition triggers). It must not reach the audit table, the restoration consumptions or the operator function; the file checks that.
   Expected digests after steps 1–3, computed read-only on rewrite-dev from its current rows: function ACL `d4d878c2f0c78cb6208ba0bd8fe7dcf7`, column ACL `d87c8eeab55a3b187a4cfd3b059a2f7b`, relation ACL `4672e9ca992737d0f83f7ed00d29b22b`; schema ACL unchanged; the role list gains `insignia_publication_operator`. The membership digest stays `ecaa139dcbfa0804e836860644b9d830` because the role has no members and the schema owner `insignia_rewrite` is a superuser. A non-superuser owner with `CREATEROLE` would get an implicit admin membership on PostgreSQL 16 and later, which would change it.
4. Deploy web (ABANDONED short-circuits, projection, editor states), then the worker with `INSIGNIA_PUBLICATION_ABANDONMENT=off` (the default). Publish one test product to Active and confirm nothing else changed.
5. Set the worker to `flag`: it flags nothing on a healthy store and leaves `OPERATOR_HOLD` rows (such as `QA cover B – Tee`) untouched.
6. Set it to `restore` and run the native check with `INSIGNIA_PUBLICATION_ABANDON_AFTER_MS=300000`: stop a test publish after the hold (close the tab); the product returns to Active, the editor shows "Publishing didn't finish, so your product is back as it was", and Publish works again. Then remove the override (default 10 minutes).
7. While the worker is `off` (the default), nothing is flagged either: a post-activation `RESTORATION_CLAIMED` whose one no-dispatch retry (the N2 fix) is used up stays `ACTIVATED_RESTORATION_PENDING` until `flag` or `restore` applies the stale-claim rule.
8. Rollback: set the worker to `off` first; that stops every worker effect. A web rollback is possible while no `ABANDON_*` row exists; after the first one, recovery is fix-forward. The down migration refuses once abandonment evidence exists.

Bounds (startup errors when out of range): `INSIGNIA_PUBLICATION_ABANDON_AFTER_MS` 300000–86400000 (default 600000), `INSIGNIA_PUBLICATION_RELEASE_WAIT_FLAG_MS` (default 86400000), `ABANDON_CLAIM_STALE_MS` (default 120000). Log event `publication_abandonment` (info for restored/finalized, warn otherwise), counter `insignia_publication_abandonment_total{outcome}`, gauge `insignia_publication_holds_flagged`.

**#466 part A: publication hold operator command (owner-run, server only).** Deployed 14 November 2026 (deploy E). It handles a held product that B leaves alone (`OPERATOR_HOLD`), one shop and config per run, over SSH on the host, by the owner or by the lead or agents on the owner's instruction. There is no admin UI. It is `dist/publication-hold-main.js` in the worker image, run in a one-off container of the deployed worker by the infra command `/srv/stacks/bin/insignia-publication-hold` ([Optidigi/infra](https://github.com/Optidigi/infra) `bin/insignia-publication-hold`; [publication-hold.sh](publication-hold.sh) is only a pointer to it now). The [design record](../../docs/architecture/design-466-abandoned-hold-release.md#9-part-a-operator-command-built-after-b) holds the rules.

*Install (once, after a worker image that contains the command is deployed).* Migration 65 and `publication-operator-role.sql` must already be applied. Apply migration 66, `20261115000100_operator_command_key.sql` (schema 65 to 66), through the schema owner first: a unique index that makes an operator claim's command key single-use per shop in the database. It is index-only; running images are unaffected, and down drops it.
1. Create the command's own LOGIN identity from private custody, as the schema owner (the password is typed at the prompt, never on a command line or in history):
   ```
   docker exec -it insignia-prod-db-1 psql -U insignia -d insignia
   CREATE ROLE insignia_publication_hold LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2;
   \password insignia_publication_hold
   ```
2. Apply [publication-hold-command-grants.sql](publication-hold-command-grants.sql) as the schema owner:
   ```
   docker exec -i insignia-prod-db-1 psql -U insignia -d insignia -v ON_ERROR_STOP=1 -v command_role=insignia_publication_hold < deployment/m5-runtime/publication-hold-command-grants.sql
   ```
   It grants the identity `insignia_publication_operator` (the only route to `m5_operator_claim_abandoned_hold`), `CONNECT`, `USAGE` on schema `public` (review note A3), and only what the command reads and writes:
   - `SELECT` on `shops`, `installation_generations`, `product_configs`, `publication_operations`, `m4_publication_progress`, `m5_activation_state`, `m5_current_publication_pointer`, `m5_availability_resolutions` and `m5_activation_evidence`;
   - row-lock columns, needed because B's T2/T3 and the existing resolution run unchanged with `FOR UPDATE`: `UPDATE(updated_at)` on `shops` and `product_configs`, and `UPDATE(created_at)` on `installation_generations`. These are provenance timestamps nothing reads as authority; `activated_at` and `deactivated_at` are excluded. A security-definer lock function would fork B's restore path, so it is not used;
   - B's T2/T3 and the resolution: `UPDATE(kind, version, hold, resolution_digest)` on `m5_activation_state`, `UPDATE(phase, version)` on `m4_publication_progress`, `UPDATE(status, failed_at, failure_class, availability_resolved_at)` on `publication_operations`, `DELETE` on `m5_current_publication_pointer`, `INSERT` on `m5_availability_resolutions`;
   - the offline token (as the worker): `SELECT, UPDATE` on `shop_credentials`, `SELECT` on `shop_credential_acquisitions`.

   It refuses a superuser, a runtime role or an identity that holds another role, and checks that the identity cannot reach the abandonment audit, the restoration consumptions, signing keys, `deactivated_at` or `shops.current_generation`. The role list gains `insignia_publication_hold`; the membership, relation-ACL and column-ACL digests change. Read them back with the deploy baseline's formulas and record them in [delivery state](../../docs/delivery/state.md).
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

**Migration 67: artwork cleanup backoff and review (#474).** Deployed 14 November 2026 (deploy F). Only the host inspector runs this code; web, worker and verifier images are unaffected.
1. Apply `20261116000100_artwork_cleanup_backoff.sql` through the schema owner (schema 66 to 67) before the new inspector. It adds six columns with constant defaults (no table rewrite): per kind, deletion (`cleanup_*`) and a USABLE row's quarantine key (`quarantine_cleanup_*`), `*_attempts`, `*_failure` (`STORAGE_UNAVAILABLE` or `STATE_UNAVAILABLE`) and `*_review_at`, plus the partial index `artwork_cleanup_review`. The running inspector ignores the columns. Down drops them.
2. Apply the delta [artwork-cleanup-backoff-grants.sql](artwork-cleanup-backoff-grants.sql) as the schema owner (`psql -v ON_ERROR_STOP=1 -f deployment/m5-runtime/artwork-cleanup-backoff-grants.sql`). `insignia_artwork_inspect` gains `UPDATE` on exactly those six columns; nothing else changes (it already reads the whole table, web has table-level `SELECT`, the monitor's column list is unchanged). Do not re-apply [artwork-runtime-grants.sql](../../scripts/database/artwork-runtime-grants.sql) on an existing installation: its access check refuses the merchant-preview grants the inspector also holds, and it aborts (deploy F dry run, 14 Nov 2026). The delta is idempotent; a fresh installation gets the same columns from the full file. The column-ACL digest changes by those six columns; function, membership and schema digests stay unchanged, and the relation digest moves only if its formula lists the new index. Read them back with the deploy baseline's formulas and record them in [delivery state](../../docs/delivery/state.md).
3. Hand over to the new immutable inspector package from CI per the [inspector README](../artwork-inspector/README.md). `qualifyArtworkRuntimeRole` runs only at startup and requires the exact update set: the new package refuses before step 2, and the old one refuses if it restarts after step 2. The running old inspector is unaffected, so do not restart it between step 2 and the handover.

*Rollback after step 2* (the old package refuses to start once the grant is applied). Either revoke the six columns as the schema owner, which keeps migration 67 and is enough for the old package:
```
REVOKE UPDATE(cleanup_attempts, cleanup_failure, cleanup_review_at,
  quarantine_cleanup_attempts, quarantine_cleanup_failure, quarantine_cleanup_review_at)
  ON public.artwork_assets FROM insignia_artwork_inspect;
```
or migrate 67 down through the guarded schema owner (dropping the columns drops their grants). Then start the old package and confirm readiness. Read back and record the column-ACL digest: after a down migration it should equal the pre-migration value; after a revoke the columns remain with an emptied ACL, so the digest may differ from it. The bookkeeping is lost with a down migration and is unused by the old package with a revoke; neither affects retention.

After handover, a failed cleanup attempt waits 5 s, doubling to 15 minutes. Each failure logs `queue_job_rejected` at warn with `errorClass` and `attempt` only. At the 12th consecutive failure the row gets `*_review_at` and later failures log `ARTWORK_CLEANUP_NEEDS_REVIEW`. A deletion keeps retrying every 15 minutes; a USABLE row's quarantine cleanup stops, and retention deletion removes that key with the asset. A success clears all three columns. The heartbeat's existing overdue check already counts a stuck deletion (`REJECTED`/`DELETING`, expired rows), but not a DELETED tombstone whose re-sweep needs review: the monitor role's column grants ([monitor-grants.sql](../alerts/monitor-grants.sql)) do not include `cleanup_review_at`, so adding it is a separate monitor-grant change, not part of this deploy. The gauge `insignia_artwork_cleanup_review_rows` is set after each sweep in the inspector's registry; the inspector serves no metrics endpoint, so read the rows directly: `SELECT asset_id,state,cleanup_attempts,cleanup_failure,cleanup_review_at,quarantine_cleanup_attempts,quarantine_cleanup_failure,quarantine_cleanup_review_at FROM artwork_assets WHERE cleanup_review_at IS NOT NULL OR quarantine_cleanup_review_at IS NOT NULL`. After fixing the cause, resume a stopped quarantine row as the schema owner with `UPDATE artwork_assets SET quarantine_cleanup_attempts=0,quarantine_cleanup_failure=NULL,quarantine_cleanup_review_at=NULL WHERE asset_id=...`.

**Migration 68: settled order receipts leave the retention alert (#488).** Deployed 14 November 2026 (deploy G). Apply `20261117000100_webhook_obligation_discovery_closure.sql` through the schema owner (schema 67 to 68), in any order relative to images: it only replaces the body of `pending_shopify_webhook_obligations(integer)`, which the running worker calls. `CREATE OR REPLACE` keeps the function's owner, `SECURITY DEFINER` and its EXECUTE grant, so no grant delta and no ACL digest changes; no worker, web, verifier or inspector image change. From the next 30-second retention pass, an erased receipt no longer counts toward `UnsupportedPayloadRetentionBlocked` when it was processed, or when the evidence of its own effect is recorded for its order (the captured `id`) under the same shop generation: `orders/create` when the order is in `purchase_orders`; `orders/paid` when that purchase has its `purchase_paid_facts` row; `orders/updated` when that purchase has a `purchase_observations` row observed at or after the receipt arrived. A discovery watermark alone never closes one (Shopify returns only orders created in the 60 days before the query, so a stalled discovery can pass a change it no longer reads). A failed `refunds/create` keeps alerting (its facts carry no order ID; capturing `order_id` is a possible later improvement). After the 180-day fact erasure empties the captured `id`, an unprocessed receipt counts again. No row is written: such a receipt keeps its `failed` state, attempts and failure class. The three 7 November receipts of order #1005 stop alerting on their own: discovery recorded the order, its paid fact and an observation at `21:09:15Z` that day, after all three arrived (checked read-only on rewrite-dev). No owner step is needed. Read back: the line stops, and `SELECT category_count FROM pending_shopify_webhook_obligations(100) WHERE topic LIKE 'orders/%' OR topic='refunds/create'` returns no rows. Any other unprocessed receipt keeps alerting at error. Down restores the previous body (every fact counted).

**Migration 69: order receipt retry backoff (#491).** Deployed 15 November 2026 (deploy H). Only the worker image runs this code; web, verifier, signer and inspector are unaffected.
1. Apply `20261118000100_order_receipt_retry_backoff.sql` through the schema owner (schema 68 to 69). It adds the nullable column `inbox_messages.next_attempt_at` (no default, no table rewrite). The running worker ignores it.
2. Apply the delta [order-receipt-backoff-grants.sql](order-receipt-backoff-grants.sql) as the schema owner (`psql -v ON_ERROR_STOP=1 -f deployment/m5-runtime/order-receipt-backoff-grants.sql`). `insignia_queue_consume` gains `UPDATE(next_attempt_at)` on `inbox_messages`; nothing else changes (it already reads the whole table; web and monitor are unchanged). The delta is idempotent; a fresh installation gets the same grant from [purchase-runtime-grants.sql](../../scripts/database/purchase-runtime-grants.sql). The column-ACL digest changes by that one column; relation, function, membership and schema digests stay unchanged.
3. Replace the worker with the binding-head image. Steps 1 and 2 must come first: the new worker writes the column when an attempt fails, and without the grant that write is refused and the receipt stays leased until its one-minute lease expires.

After the worker change, a failed `orders/create`, `orders/paid`, `orders/updated` or `refunds/create` attempt waits 5 s, doubling to a 15-minute cap (5, 10, 20, 40, 80, 160, 320, 640, 900, 900, 900 s; the 30-second recovery pass rounds the short ones up), for 12 attempts in all instead of 5 back-to-back ones. A pg-boss retry that arrives before the receipt is due completes as `deferred`. Since #794 each webhook job is sent with a 5-second `retryDelay` (the receipt's base), so pg-boss's own backoff (`retryDelay · 2^retryCount`, plus up to that again in jitter) never starts a retry before the receipt is due; the queue row keeps its reviewed 2-second policy, jobs queued before the change keep 2 seconds, and the 30-second recovery pass still takes any receipt a retry missed. When the job's sixth and last queue attempt fails while the receipt has attempts left, the job completes (a warning, not an error) and the recovery pass makes the remaining attempts; a failed job would have marked the receipt's handoff exhausted on the next duplicate delivery. After the 12th failure the receipt stays `failed` with its attempts and failure class and is not retried; recurring discovery reconciles the order and the migration-68 rule decides whether it alerts after payload erasure. Receipts already failed with 5 attempts and still retained get their remaining 7 attempts; on rewrite-dev the only such receipts are the three erased 7 November ones, which are never reselected (checked read-only, 15 Nov 2026). Rollback: the old worker ignores the column; migrate 69 down only after the old worker is back (dropping the column drops its grant).

**Migration 88: shop erasure uninstall window (#1032).** Follow its own [runbook](privacy-uninstall-window/README.md), not the migration 83 steps: the worker's first pass after the commit starts irreversible erasures unless recovery is paused first. It is marked `-- insignia:manual-apply`. Applied on staging and production on 19 December 2026.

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

**Migration 86: list and upload-admission indexes (audit 3.4 and 3.5).** Staging applies it automatically on the first deploy after the merge (no manual-apply marker, no grants). Applied on production on 15 December 2026. On a database that still needs it, apply it by hand before `:stable` moves to a commit that contains it, and only after migration 85 below (the guarded migrator applies the next file only). Follow the migration 83 steps below with these values:
- Step 2 baseline: expect `85|20261215000100` (skip the `attacl` count). Also note the two table sizes, which set how long the index builds hold their write locks: `SELECT 'purchase_orders|'||count(*) FROM purchase_orders; SELECT 'artwork_assets|'||count(*) FROM artwork_assets;`.
- Step 3 checkpoint file: `pre-20261215000200.dump`.
- Step 4 dry run: `migrate 85 20261215000100 --dry-run`; the row above `(1 row)` must still show `85 | 20261215000100`.
- Step 5 apply: `migrate 85 20261215000100`; the row above `(1 row)` must show `86 | 20261215000200`.
- Step 6 read back: use the query below. Until `:stable` moves, the running worker logs one expected level-40 `schema_ledger_drift` line with `unexpectedVersions: ["20261215000200"]`; the new worker logs none.
- At step 7, refresh the production ledger and queue version readbacks and rerun the [promote check](#promote-to-production). Release only when it passes.

The migration adds two indexes and nothing else: `purchase_orders_order_list` serves the date-sorted orders list, its cursor and the Home statistics window; `artwork_tenant_retained` serves the retained-bytes sum in upload admission. Both are built without `CONCURRENTLY`, because the guarded migrator runs each file in one transaction: each briefly blocks writes to its table (`purchase_orders` by order ingestion, `artwork_assets` by uploads and inspection) while it builds. No row, column, function or grant changes. The `digest|relations` line of [state.sql](privacy-apply-2026-12/state.sql) (line 36) and [readback.sql](privacy-apply-2026-12/readback.sql) (line 8) changes, because it lists every relation in `public`, indexes included; the function, column, membership and schema digests stay unchanged, and no privilege changes. Running images work with or without the indexes; new images are correct without them, only slower on large shops. Read back, as the schema owner:
```sql
SELECT indexdef FROM pg_indexes WHERE indexname IN ('purchase_orders_order_list','artwork_tenant_retained') ORDER BY indexname;
```
Expect exactly:
```text
CREATE INDEX artwork_tenant_retained ON public.artwork_assets USING btree (shop_id) INCLUDE (declared_bytes) WHERE (state <> 'DELETED'::text)
CREATE INDEX purchase_orders_order_list ON public.purchase_orders USING btree (shop_id, order_created_at, purchase_id)
```

Rollback: release the previous commit; old images ignore the indexes, so the migration can stay. Migrate 86 down through the guarded schema owner at any time; it drops the two indexes and nothing else.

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

**Migration 84: product presence in Shopify (#945).** Staging applies it automatically on the first deploy after the merge. Applied on production on 14 December 2026. On a database that still needs it, apply it by hand before `:stable` moves to a commit that contains it ([record](../../docs/history/delivery-2026-12-12-to-2026-12-14.md#production-database-operations-1214-december-2026)). Follow the migration 83 steps below with these values:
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

**Migration 83: forced-refresh bound (#912).** Applied on 13 December 2026: on staging automatically on the first deploy after the merge (no manual-apply marker), on production by hand with the owner's go, before `:stable` moved to a commit that contains it ([record](../../docs/history/delivery-2026-12-12-to-2026-12-14.md#production-database-operations-1214-december-2026)). The production steps below stay because Migration 84 above reuses them. Every image that installs or refreshes offline credentials runs this code: worker (and its publication hold command), web and the release verifier.

The migration adds the nullable column `shop_credentials.forced_refresh_at` with a finite-value check: no default, no backfill, no table rewrite, and no row touched (a brief `ACCESS EXCLUSIVE` lock on that small table). Running images never read or write it, so they keep working; new images need it (they write it on every install, refresh and Admin 401). There is no grant delta: every grant on `shop_credentials` in this repository is table-level ([queue-roles.sql](../../scripts/worker/queue-roles.sql), [publication-hold-command-grants.sql](publication-hold-command-grants.sql)) and nothing grants its columns, so a role that writes the table today can write the new column. Relation, column, function, membership and schema ACL digests stay unchanged (the column digest covers only columns with an ACL).

Production, with the [migrator](#apply-a-migration-through-the-guarded-schema-owner) defined there and the merged commit's operations image:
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
7. Gate the release on the new ledger. A manual release (`release.yml`) re-tags images, so refresh the production ledger and queue version readbacks and rerun the [promote check](#promote-to-production) first. Release only when it passes.

Rollback: release the previous commit; old images ignore the column, so the migration can stay (the old worker then logs the same `schema_ledger_drift` line). A row the old images refresh keeps a stale stamp; if the new images return within the hour, a 401 on that version can mark the credential `reauth-required` one refresh early, which the merchant's next admin session recovers. Migrate 83 down through the guarded schema owner only after the old images are back; it drops the column and with it the forced-refresh records, nothing else.

After the change, an Admin 401 on a version that a forced refresh stored less than an hour ago no longer forces another refresh: the credential becomes `reauth-required` through the refusal fleet guard (one level-50 `offline_credential_reauth_required` line, `failureKind: credential.forced_refresh_rejected`) or, when the guard finds the refusal app-wide, is held for 15 minutes (`offline_credential_refresh_refused_fleet`, `credential.forced_refresh_rejected_fleet`) under the #790 hold rules: re-holds keep when the first hold began, and six hours after it the next such 401 marks the credential. The merchant's next admin session exchanges a new credential. List credentials that a forced refresh stored in the last hour, as the schema owner (no token columns):
```sql
SELECT shop_id,installation_generation,credential_version,state,forced_refresh_at,access_expires_at,updated_at
FROM shop_credentials WHERE forced_refresh_at>clock_timestamp()-interval '1 hour' ORDER BY forced_refresh_at;
```

**Triage `offline_credential_refresh_unpersisted` (#936).** One level-50 line with `shopId` and `unpersistedStage` means Shopify accepted a refresh (and retired the stored refresh token) but this process did not store the new pair, so the credential may next look refused. `store_failed`: storing failed twice (a database fault). `claim_stale`: the claim was no longer this refresh's. It is harmless when the credential is `active` at the claimed version + 1, because another holder stored a pair, an exchange took over, or the first store committed before failing and the retry found it stored. Otherwise expect `reauth-required` after the next refusal, which the merchant's next admin session recovers. Read the credential as the schema owner (no token columns):
```sql
SELECT shop_id,installation_generation,credential_version,state,access_expires_at,refresh_claim_until,updated_at
FROM shop_credentials WHERE shop_id='<shopId>';
```

**Migration 82: purchase discovery skips (#865).** Deployed: staging 11 December 2026 18:23:56Z, production 19:00:58Z (owner's go), each after a checkpoint and a rolled-back dry run. Only the worker image runs this code.
1. Apply `20261211000100_purchase_discovery_skips.sql` through the schema owner (schema 81 to 82). It creates the empty table `purchase_discovery_skips`, a child of `purchase_reconciliation_cursors` (`ON DELETE CASCADE`, so shop erasure removes its order references with the cursor). The running worker ignores it.
2. Apply the delta [discovery-skip-grants.sql](discovery-skip-grants.sql) as the schema owner (`psql -v ON_ERROR_STOP=1 -f deployment/m5-runtime/discovery-skip-grants.sql`). `insignia_queue_consume` gains `SELECT, INSERT, UPDATE` on the new table, never `DELETE`. A fresh installation gets the same grant from [purchase-runtime-grants.sql](../../scripts/database/purchase-runtime-grants.sql). The relation ACL digest changes by that one table.
3. Replace the worker. Steps 1 and 2 must come first: the new worker writes skip rows when it completes a window and reads due skips on each purchase pass.

Rollback: start the previous worker image; it ignores the table, so the migration can stay. Migrate 82 down through the guarded schema owner only after the old worker is back, and export unresolved rows first (query below): the down migration drops every skip record and, with the table, its grant.

After the worker change, discovery skips an order version whose read failed with `invalid_provider_shape`, `incomplete_order` or `order_unavailable` on 3 consecutive window attempts, or with `provider_order_error` (a GraphQL `INTERNAL_SERVER_ERROR` or unrecognised error on a 200 response for that order) on 12 (about an hour). Throttling and HTTP 5xx never skip an order. The skip is stored with the window's completion and logged once as a `queue_job_rejected` error with `errorClass: PURCHASE_DISCOVERY_ORDER_SKIPPED` (internal shop id and failure kind, no order id). Each purchase pass reads at most 5 unresolved skips again, each at most once an hour for 7 days after the skip, and sets `resolved_at` when a read and reconciliation succeed; after 7 days the row stays unresolved for review. An unresolved skip may be a customized order that was never bound: review it in Shopify Admin by its order id, and fix the reader if the failure is ours. Count and list unresolved skips as the schema owner:
```sql
SELECT count(*) FROM purchase_discovery_skips WHERE resolved_at IS NULL;
SELECT shop_id,installation_generation,order_id,order_updated_at,failure_kind,skipped_at,last_attempt_at
FROM purchase_discovery_skips WHERE resolved_at IS NULL ORDER BY skipped_at;
```

**Migration 70: store setting for automatic customer artwork email (D7).** Deployed in S. The procedure below records the web rollout.
1. Apply `20261119000100_merchant_customer_artwork_email.sql` through the schema owner (schema 69 to 70) before the new web image. It adds `merchant_preferences.notifications_version` and `customer_artwork_email` (constant defaults, no table rewrite) and adds `SUPPRESSED` to the `customer_artwork_notifications` state check. Running images ignore the columns and never write the new state.
2. No grant delta: web already has table-level `SELECT, INSERT, UPDATE` on `merchant_preferences` (which covers new columns and `FOR SHARE`) and `UPDATE(state, settled_at)` on `customer_artwork_notifications`. ACL digests stay unchanged; the monitor's column grants are unchanged and `SUPPRESSED` is not counted as stalled.
3. Replace web with the new image. Read back: Settings shows "Customer emails" on by default for every store; no notice changes until a merchant turns it off.
4. Rollback: an older web image ignores the setting, so stores that turned it off would get automatic email again; check `SELECT count(*) FROM merchant_preferences WHERE NOT customer_artwork_email` first. Already-suppressed notices stay settled. Migrating 70 down (after the old web is back) rewrites `SUPPRESSED` to `CANCELLED` (both terminal no-send states), restores the old check and drops the two columns, losing the stores' choices.

**Migration 71: deactivation destroys the generation's signing keys (spec §5.5).** Deployed in W. The procedure below records the rollout and the separate cleanup for previously deactivated generations.
1. Apply `20261120000100_deactivated_installation_signing_keys.sql` through the schema owner (schema 70 to 71). It adds a `SECURITY DEFINER` trigger on `installation_generations`: when `deactivated_at` is first set (uninstall processing, or a reinstall deactivating the previous generation), the same transaction sets that generation's signing keys to `destroyed` and scrubs their private halves. Public keys, fingerprints and windows stay, so that generation's recorded orders still verify. The function is revoked from `PUBLIC` and granted to no role; no grant delta and no ACL digest change.
2. It does not sweep generations deactivated earlier. For one named generation, run the operator command as the schema owner, first as a dry run. The script imports `packages/database/dist`, so run it from a checkout of this commit after `corepack pnpm install --frozen-lockfile && corepack pnpm --filter @insignia/database build`:
   ```
   DATABASE_URL=<schema owner> node scripts/database/destroy-generation-signing-keys.mts --shop <tenant shop uuid> --generation <n>
   DATABASE_URL=<schema owner> node scripts/database/destroy-generation-signing-keys.mts --shop <tenant shop uuid> --generation <n> --apply
   ```
   The dry run prints the keys (id, state, whether a private half remains) and the ids it would destroy. It refuses an active or unknown generation, in both modes. `--apply` destroys through `destroyInactiveInstallationKeys`, which re-checks the deactivation under row locks, and prints the count. Output is one JSON line with no key material.
3. Rollback: migrate 71 down drops the trigger and function; keys already destroyed stay destroyed.

**Migration 72: a recorded order keeps its artwork six months (spec §10.4).** Deployed in AD. The web image locks artwork before attaching it to an order, which prevents simultaneous attachments of the same file from deadlocking when the attachment extends retention. The web image also updates the order page's deletion warning.
1. Apply `20261121000100_purchased_artwork_retention.sql` through the schema owner (schema 71 to 72), before the new web image. It changes a CHECK and the guards on `artwork_assets` and adds triggers on the purchase tables, which needs short exclusive locks behind running traffic: run it with `PGOPTIONS='-c lock_timeout=5s'` and retry on a lock timeout (the migration is one transaction; a timeout leaves nothing applied). Accepting a quote now keeps the accepted offer and its artwork until 72 hours after acceptance when that is later than the 7-day deadline, so an order processed late (a retried `orders/create`, or one found by reconciliation) is still recorded with its design; a quote never ordered loses both when the grace ends. When an order's design is recorded (`orders/create`, paid or not), `SECURITY DEFINER` triggers extend, in the same transaction, the design payload to its collection plus six calendar months and each USABLE artwork it references to its own upload plus six months, capped at the design's deadline; a later attachment (merchant replacement or customer link) extends that asset the same way. The deadline is computed in UTC less a 2-day margin, so the existing six-month CHECKs (evaluated in the session time zone) still hold when erasure rewrites the row. The customer upload link, previews and download links follow the design's deadline already, and the inspector deletes objects from `artwork_assets.expires_at` as before. Uploads not on an order keep 7 days (a new upload is refused above 7 days). The asset CHECK becomes six months; the expiry guards allow only a later deadline, only for live rows and only as the schema owner. Erasure is unchanged: redaction sets assets `DELETING` and payloads to tombstones, which the inspector and `cleanup_purchase_payloads` remove at once. The migration backfills live accepted offers (grace from their acceptance time) and orders whose design is still live (both bounded by the old 7-day deadlines; re-running changes nothing). It does not lengthen customer upload links already issued: such a link keeps its old expiry, and the merchant can issue a new one from the order page, which lasts as long as the design.
2. No grant delta: the seven new functions are revoked from `PUBLIC` and granted to no role. Function and relation ACL digests may move only if their formulas list every public function; read them back with the deploy baseline's formulas and record them in [delivery state](../../docs/delivery/state.md).
3. Read back (both return 0), and a new test order's artwork shows a deletion date about six months out:
   ```
   SELECT count(*) FROM purchase_design_payloads WHERE erased_at IS NULL AND expires_at>clock_timestamp() AND expires_at<=collected_at+interval '7 days';
   SELECT count(*) FROM artwork_assets a WHERE a.state='USABLE' AND a.expires_at>clock_timestamp() AND a.expires_at<=a.collected_at+interval '7 days' AND a.asset_id IN (
     SELECT r.asset_id FROM purchase_design_payloads p CROSS JOIN LATERAL customer_privacy_payload_assets(p.payload->'request') r WHERE p.erased_at IS NULL AND p.expires_at>clock_timestamp()
     UNION SELECT e.asset_id FROM purchase_artwork_events e WHERE e.kind='ATTACH' AND e.erased_at IS NULL AND e.expires_at>clock_timestamp());
   ```
4. Rollback is images only: the old web works with the extended deadlines (with the rare deadlock above). Migrate 72 down refuses as soon as any asset is kept past 7 days (any recorded order or recent acceptance), because shortening would delete artwork early; treat the migration as forward-only.

**Theme or other app-version change.** Do the server steps first under the current profile. Then (production: [#853](https://github.com/Optidigi/insignia/pull/853), [#940](https://github.com/Optidigi/insignia/pull/940)):
1. Create the candidate once, inactive (`shopify app deploy --config <toml> --no-build --no-release`), from the frozen package of the current profile. Replace only the changed files: theme assets come from the CI build of the source (artifact `m1-001-foundation-<sha>`; for a `main` commit it is kept by that commit's merge-group CI run, which the push run reuses), byte-identical to a local build. Functions keep their frozen package bytes unless the owner authorizes a Function change.
2. Read the candidate back through App Management: one new version, still inactive; the Active version and its modules unchanged; the same module registrations (uuid and identifier) in both versions; only the expected modules changed. Function modules must keep identical config, including `module_wasm_size_bytes`. Record the binding's `moduleHash` ([method](../release-verifier/README.md#app-identity-and-adding-a-release-profile)).
3. Bind it while it is inactive, in a PR from a `release/` branch in this repository so Runtime retains the qualified archives. Include the release-binding JSON, verifier profile, Shopify runtime profile and worker purchase admission target. On the binding tree, run the native purchase qualification tests to check that the runtime can resolve the version and send an exact release verification request.
4. Let the binding reach the running images (staging `:main`; production `:stable`). The new profile stays unused until the environment selects it.
5. Release the candidate with exactly one `app release`, then switch `INSIGNIA_RELEASE_PROFILE` and the EUR record for web, worker and verifier in one infra change. On production, follow [Activate a production Shopify version](#activate-a-production-shopify-version).
6. Obtain fresh admission: web and quiesced worker reads match one new release record labelled with the new version.

**No fail-closed window at candidate creation.** Since 1 December 2026 the verifier no longer reads the app's version list or Active version ([verifier README](../release-verifier/README.md#what-it-verifies)), so creating a candidate changes nothing at runtime. The only interruption is the deploy in step 5 that switches `INSIGNIA_RELEASE_PROFILE` and the EUR record for web, worker and verifier together: signing pauses for both currencies until all three run the new profile and a fresh release record is collected (about a minute). The 30–43 minute windows of 12–13 November came from the earlier inventory check and no longer apply.

**Native staging.** Staging must retain the prior qualified theme manifest's UID/name. The repository's `extensions/insignia-theme/shopify.extension.toml` is explicitly local-preview configuration, not the native registration manifest. Copy reviewed blocks/snippets/locales and exact CI assets into fresh staging while preserving that native manifest, original Function targets and `.shopify/project.json`; omit cached deploy bundles. Compare every module identity and non-theme configuration before release, not only file hashes.

## Expected Function configuration

Source from this change onward takes each Function's expected input-query fingerprint from the trusted release record (Active version plus module baseline, including the query), the same authority admin activation, signing and checkout admission already use. The private web value `INSIGNIA_M7_EXPECTED_FUNCTIONS_JSON` needs only `{"appKey":"<SHOPIFY_CLIENT_ID>"}` and no longer changes at a Function release.

Live Shopify Admin returns `inputQuery: null` for both owned Functions. Observation v2 records that as not observable (`inputQuerySha256: null`) and does not compare it; the trusted release record is the query gate, and readiness still fails closed without a fresh release-bound record. If Admin returns a query, it must equal the record's.

Operator migration: none is required. The legacy `transformInputQuerySha256`, `validationInputQuerySha256` and `observationVersion` fields are still accepted (64-hex and `2` when present), then ignored. Images built before this change require them. Those images predate `bf512171`, so since #374 they are no longer rollback targets ([Current state](#current-state)). The rewrite-dev value was reduced to `appKey` only with the `9b5dbdee` web deploy (13 November 2026).

## Qualify an immutable candidate

Build web from [scripts/runtime/Dockerfile.web](../../scripts/runtime/Dockerfile.web) and its thin [build launcher](../../scripts/runtime/build-web.sh); worker uses [scripts/worker/Dockerfile](../../scripts/worker/Dockerfile) and [build launcher](../../scripts/worker/build-worker.sh). Use the accepted exact source/tree and natural final-head CI, including physical process/image checks. Retain image IDs, export hashes/size, artifact inventory, migration hashes, CI run/attempt and reviewed Compose hashes. A healthy `/live`, portable package or source test does not prove authenticated readiness or native acceptance. Local isolated PostgreSQL qualification does not replace physical process/image checks.

Privately freeze prior images, current applied migration ledger, roles/queue state, effective routing, mounts, consumers, independent release authority and protected purchase/paid facts. Compare the actual host against this baseline before selecting effects. Applied migrations are immutable. A fresh install uses the complete current schema-owner workflow; an existing installation applies only reviewed missing append migrations after backup/compatibility qualification. Use the current schema-owner path and derive the required migration set from `packages/database/migrations`; retired fixed-baseline helpers are not upgrade procedures.

The selected integration adds strict authoring/presentation fields and privately referenced merchant photo sources. Schema45 images are only a pre-write rollback: after selected authoring, publication, movement or customer-link writes, keep a backend/worker that understands those contracts. The old artwork/merchant-preview cleanup executor must be drained before new source references become writable; its pre-integration repository does not understand those references. That executor belongs to the existing immutable host inspector/artwork-main service, separately from the general queue-worker container. Inventory and qualify that consumer and its current role/view access too; replacing only the web and queue-worker images does not upgrade it. Database reference guards do not establish the old consumer’s cleanup fairness or complete runtime qualification. Upgrade the paired web/worker and least-privilege grants together after the additive migrations. Never restore an old image or database snapshot over newer purchases, accepted quotes, attachments or financial facts. After the first new-format write, recovery uses the qualified compatible candidate/fix-forward path or a separately reviewed data-aware recovery; retained old image bytes alone are not a rollback qualification.

For an existing installation that already has qualified M9 privacy/lifecycle permissions, the older M8 bootstrap grant preconditions are not an upgrade recipe: they deliberately reject every non-trigger SECURITY DEFINER function, including those later scoped APIs. Preserve the existing qualified permissions. Apply the reviewed selected-feature grant delta only (new preferences/order-label/capability tables, the asset-reference view read and queue order-label writes), and compare pre-existing relation/function ACLs and role memberships before/after. Never revoke later qualified APIs merely to make an earlier bootstrap guard pass. The inspector's runtime role check must explicitly recognize only the required asset_id reference view, with no draft-data access or view mutation authority.

For an existing selected-UI installation, apply [the order-label grant delta](order-label-runtime-grants.sql) as the schema owner with the actual existing `web_role` and queue `worker_role` identifiers. It adds only `SELECT(shop_id,order_id)` on customer order fences and `SELECT(shop_id,installation_generation)` on shop fences. These identifiers let verified order-name projection honor erasure; source receipts/timestamps, full-table reads and fence mutation remain unavailable. Fresh bootstrap grants contain the same columns. Do not rerun old bootstrap grants over later qualified privacy APIs, create roles, reset exhausted webhook attempts or submit a second checkout to repair ingestion. Normal independent discovery can reconcile the already verified order after the delta. Verify actual restricted facade calls, not merely table creation or a label-table SELECT.

## Preserve the existing topology

[deployment/production/compose.yaml](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/production/compose.yaml) is the whole production runtime: database, signer, web, worker, verifier and the two monitor services in project `insignia`. Its secrets come from the stack's `.env` and `secrets/` in existing custody; do not create substitute credentials. A deploy changes only image tags, `INSIGNIA_RELEASE_PROFILE` and the verifier command (plus a reviewed environment change); any other delta is a reviewed change to this file first. The reviewed web command is `/usr/local/bin/node /srv/insignia/web/dist/server/entry.mjs`, with `init: true`, nonprivileged user and bounded stop grace. The generated application `.mjs` is a build artifact. [The Compose control](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/scripts/runtime/production-compose.test.mts) renders it and checks identities, custody paths, the signer boundary, routing and command/init semantics. Preserve `Host(app.insigniacustomizer.com)`, TLS, the database's address/aliases and the data binds. Changing the project name, `down -v` or creating containers while the data volume is unmounted (refused by `create_host_path: false`) would violate that boundary.

Web and worker send their existing structured output to the host's persistent journal. Before
deploying that logging configuration, verify that Docker supports `journald` and that the host
journal uses persistent storage. Keep the host's existing size and access limits. Use
`journalctl CONTAINER_NAME=insignia-web --since '48 hours ago'` and the equivalent for
`insignia-worker` from an authorized operator account. At the first later replacement, verify that
entries from both container IDs remain queryable by the stable name. The 48-hour baseline is
available only after that observation window has elapsed and retention covers it. Preserve the
application's existing redaction when aggregating latency and error classes.

The worker runs on the private network plus its own outbound bridge (`insignia_worker-egress`); it adds no proxy network, capabilities or writable code mount, and publishes only its health port on host loopback `127.0.0.1:9464` for the heartbeat. The historical split-project files ([compose.yaml](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/m5-runtime/compose.yaml) over [the canonical base](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/m5-019r/compose.yaml), [scripts/worker/worker-compose.yaml](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/scripts/worker/worker-compose.yaml) with [worker-compose.yaml](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/m5-runtime/worker-compose.yaml)) and their render controls describe the pre-AC layout only. The runtime guard checks independently rendered Compose against actual image/executable inventory and private same-database observations. The current queue upgrade is [48 to 49](#upgrade-the-queue-schema-from-48-to-49); the [43 to 48 runbook](pg-boss-48.md) covers the owner migration, grants, and restore rehearsal for #670.

For exported artifacts, distinguish the OCI manifest selector from its image-config digest: CI may report the config digest as `imageId`, while the native containerd image store reports the manifest as its loaded image ID. Verify the export hash, every referenced OCI blob, config and uncompressed layer digest; compare Docker’s loaded `Id`, `Descriptor.digest`, configuration and root filesystem against those independently qualified bytes. Bind `INSIGNIA_WORKER_IMAGE` and web to the verified native full lowercase `sha256:<64 hex>` selector and retain both manifest/config identities in the deployment receipt. A qualified registry `name@sha256:<64 hex>` is a separate supported identity; do not invent a RepoDigest for a local export or substitute a mutable tag. The worker’s real offline-refresh transport needs allocated-host outbound DNS/TLS and bounded provider readiness; rendered topology alone cannot prove egress or Shopify success.

[Release-verification web](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/m5-runtime/release-verification-compose.yaml) and [worker](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/m5-runtime/release-verification-worker-compose.yaml) overlays mount only the prequalified shared metadata directory read-only at `/run/insignia/release-verification`, with host-path creation disabled. Apply each to its own project, preserving directory identity. Independent collector credentials, append custody, receiver and executable remain outside app runtimes. Inspect the actual verifier/consumer binding after recreating web; rebind only when that verified contract requires it, and obtain fresh correlated observations before admission; old evidence retains its real expiry.

Schema51 adds guarded recovery from a durable, exact NOT_DISPATCHED restoration receipt. Apply the reviewed append migration through the existing schema owner before deploying its compatible backend/worker. The owner-triggered append-only consumption audit grants no app direct DML; preserve original claims/receipts and all ordinary role restrictions. No down migration or database restoration may discard used recovery evidence. Resume the exact original publication identity under fresh authorization; unchanged provider readback alone never permits a retry.

## Cloudflare-only origin

Owner decision, 11 November 2026: Insignia's origin admits only Cloudflare's edge. Both Insignia routers (`insignia-web`, before deploy AH `insignia-canonical-m5-019r`, and `insignia-uninstall-private`) use the route-level `insignia-cloudflare-origin` `ipAllowList` middleware, defined on the web container's labels in [the production stack](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/production/compose.yaml). It matches the TCP peer address; it sets no `ipStrategy`, so a client-supplied `X-Forwarded-For` cannot satisfy it. Other sites, the shared `websecure` entrypoint, Traefik's static configuration and its ACME HTTP-01 challenge on port 80 are unchanged. A direct request to the origin gets `403 Forbidden` from Traefik. Shopify (app proxy, webhooks, embedded admin, OAuth) reaches `app.insigniacustomizer.com` through Cloudflare's proxied DNS. Both routers serve only that host. The container health check (`127.0.0.1`) and Traefik's load-balancer health check (container network) do not pass through a router. The verifier uses its socket.

[cloudflare-ips.json](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/deployment/m5-019r/cloudflare-ips.json) is the pinned copy of `https://api.cloudflare.com/client/v4/ips`, with its `etag`. The `sourcerange` label must equal its IPv4 then IPv6 CIDRs joined by commas; [the Compose control](https://github.com/Optidigi/insignia/blob/9ffedd9c4205abcf103838788e01431750f45fca/scripts/runtime/production-compose.test.mts) enforces that. Cloudflare changes these ranges rarely and announces it in advance.

To refresh:
1. Fetch the API. If its `etag` equals the pinned one, stop.
2. Otherwise update the JSON (`etag`, `retrievedAt`, both lists in API order) and the label together, and merge them through CI.
3. Recreate only the web service (`--no-deps`). Check that a storefront app-proxy request succeeds and that a direct-origin request gets 403.

A stale list fails closed for the new edge addresses only. Traefik's access log shows those requests as 403s from addresses outside the pinned list.

## Signing wrapping-key (KEK) custody

Since keys no longer expire (spec §5.5), each key's Ed25519 seed is protected by its envelope, by custody of the wrapping key, and by holding a private half only while the key is pending or active.
- **Envelope:** `signing_keys.private_envelope` is AES-256-GCM with a random 96-bit nonce per seal and a 128-bit tag.
- **Associated data:** the AAD binds `['insignia-signing-key', 1, shop, installation generation, authorization generation, key id]`, so an envelope cannot be moved to another key or shop.
- **Kid:** `wrapping_key_id` equals the envelope `kid`. Opening checks that the derived public key equals the stored one.
- **Scrub at retirement:** a retiring, revoked or destroyed key has no envelope (migration 57, one-way). The worker destroys closed windows once per UTC day.
- **Memory:** the seed exists only in signer memory while signing and is zeroed afterwards.

The [signing-owner overlay](signing-owner-compose.yaml) is armed only for an owner signing run (a rotation or an emergency run, below) and disarmed afterwards; an ordinary web deployment omits its two mounts. Preserve each run's plan, run root and binding under actual retention; do not rewrite old release receipts, extend validity or remove wrapping-key custody. Current trusted-release, Function, public-config, key and tenant admission checks remain mandatory.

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

**Database access.**
- `insignia_signer` (LOGIN, password in the signer's private `DATABASE_URL`) is the only runtime role that reads `private_envelope`.
  - It has SELECT and INSERT on `signing_keys`, and `UPDATE(private_envelope, wrapping_key_id)`.
  - It has `SELECT(shop_id, generation, authorization_generation)` on `installation_generations`, for the identity trigger, and EXECUTE on `signing_key_scope`.
  - It cannot delete keys or change state, window or identity.
- Web (`insignia_runtime`) reads every signing-key column except `private_envelope`. It updates only lifecycle columns, including nulling the envelope at retirement, and cannot insert or delete keys.
- Migration 64's trigger enforces the envelope split: a role that cannot SELECT `private_envelope` (web) may only clear the envelope and `wrapping_key_id`, and only in the statement that retires, revokes or destroys the key. It cannot overwrite the active key's envelope to stop signing silently. Web can still stop signing by revoking or retiring the active key (it keeps `UPDATE(state)`), but that change is visible and recorded, with a command key for a revoke; the guard closes only the silent form, where the key still looks active.
- The worker reaches signing keys only through `destroy_expired_signing_keys`, and cannot read envelopes.
- **Apply as the schema owner:**
  1. [signing-key-runtime-grants.sql](signing-key-runtime-grants.sql) (earlier delta);
  2. [signer-runtime-grants.sql](signer-runtime-grants.sql), before the signer starts;
  3. [web-signing-envelope-revoke.sql](web-signing-envelope-revoke.sql), after web runs the signer-client image.

**Re-wrap (KEK rotation).**
1. As root, write the new key into the file as `currentKeyId`, keep the old key in `keys`, and keep owner 10101 and mode 0400.
2. Recreate the signer.
3. Run the signer service's command with `--rewrap` in a one-off container of Compose project `insignia-prod`, using the env files infra's `bin/deploy` passes: `docker compose -p insignia-prod … run --rm --no-deps signer /usr/local/bin/node /srv/insignia/worker/dist/signer-main.js --rewrap`. It re-seals every pending or active envelope under the current key and prints `signer_rewrap` counts. Retired keys have no envelope and are skipped.
4. Confirm that every remaining `wrapping_key_id` is the new id.
5. Remove the old key from the file and recreate the signer.

**Non-expiring rotation (owner action).**
1. Arm the [signing-owner overlay](signing-owner-compose.yaml) with a plan of `{keyId, firstDay: shop-local today, lastDay: 2147483647}`.
2. Start the action from the embedded admin. The flow runs:
   1. the signer creates the pending key and web receives only its public half;
   2. the outgoing key is scheduled to today + 3;
   3. both Functions are published;
   4. web reads them back;
   5. web activates, which scrubs the outgoing key's private half.
3. Disarm. The worker destroys the outgoing key once its window has closed.

**A stopped rotation.** While the pending key or the shortened window is stored but not published, Add to cart fails; `public_config_drift` is logged once Add to cart has been failing on drift for 5 minutes (buyer requests raise it, so a quiet shop logs nothing). Resume it: arm again with the same plan file and a new empty run root, keeping the stopped run root as evidence, and start the action again. It reuses the pending key (the signer creates no second seed) and publishes by compare-and-set. It journals the replaced published config's digest and each tolerated difference in `published-config-tolerance.json`. A different plan for that key id, or any other published difference, still stops it.
- **Activation went through but its acknowledgement was lost** (`ACTIVATE_KEY` uncertain): re-running stops, because an active key cannot be resumed. Check the key's state in `signing_keys`: if it is `active` and the published config equals the expected one, nothing more is needed.
- **Lost plan file:** rebuild the plan from the pending key's row (`key_id`, `first_valid_day`, `last_valid_day`) with the current binding.
- **Abandoning a pending key:** it cannot be deleted, only revoked (an emergency plan listing it, with `bumpEpoch: false`). The next rotation (with another key id) accepts a revoked key that was never published and publishes it as revoked.

**Emergency (suspected leak): one owner run.** The emergency plan revokes the named keys, optionally bumps the authorization epoch, and publishes the resulting stricter config by compare-and-set with an exact readback (`signing-emergency.ts`, #375).
1. Write the plan file and arm the [signing-owner overlay](signing-owner-compose.yaml) with it and a new empty run root:
   ```json
   {"version":"m5-signing-emergency-plan-v1",
    "plan":{"revokeKeyIds":[1,2],"bumpEpoch":true,"allowNoActiveKey":true,"reason":"suspected leak <date>"},
    "binding":{ ... the current binding, authorizationEpoch before the bump ... }}
   ```
   - List every leaked key, including any pending key of a stopped rotation.
   - `allowNoActiveKey: true` is required when the plan revokes the active key. Issuance then stops: Add to cart fails until the rotation in step 3. That is the intended emergency result. Without it, a plan that would leave no active key stops before any write.
2. Start the action from the embedded admin's signing page, as for a rotation. `PROVISIONED` means the run published and read back the stricter config. The run:
   1. reads the published config and checks that it differs from the stored one only by tightening. A pending key that the plan does not revoke and that is not published yet stops the run, because publishing would make it verifiable;
   2. bumps the epoch (if planned);
   3. revokes the listed keys;
   4. repeats the owner rotation's pre-check with no pending key;
   5. publishes by compare-and-set and reads back.

   Each step is reserved and settled in the run root. `emergency-precheck.json`, `emergency-publication.json` and `emergency-readback.json` record the replaced published digest and compare digest, the tolerated differences, the new digest, epoch and remaining active key, and the readback digest.
3. Disarm. If issuance should continue, rotate to a fresh key at once (above). The rotation's binding must carry the bumped `authorizationEpoch`.

**Publish-only.** Use the same plan with `revokeKeyIds: []` and `bumpEpoch: false` when the stored config is already stricter than the published one, for example a revocation that was saved but never published. It changes no key or epoch. The same pre-check gates it, and it publishes by compare-and-set and reads back. If the published config already equals the stored one, it only reads back.

**Interrupted or uncertain run.** Re-arm the same plan file with a new empty run root and start again. Every database step is idempotent for the plan:
- the epoch command is keyed by the plan digest (which includes the binding epoch), so a re-run returns the epoch this plan produced and never bumps twice;
- an already revoked key is skipped.

`UNCERTAIN` means only the publication's acknowledgement was lost; the re-run reads it back. A plan bound to an epoch another command has since bumped stops before any write.

**Boundaries.**
- The run never creates or activates a key, and needs no private key material. The signer and the KEK are not involved.
- It needs no Function release observation, because it only tightens what the Functions already verify.
- Product publication never starts it. While an emergency plan is armed, publication preparation waits until the run has completed.
- A concurrent writer is serialized by compare-and-set. A rotation that started before the bump stops at its next scope check or stale compare-and-set, and an emergency started during a rotation stops at its pre-check unless it revokes that rotation's pending key.
- The embedded signing page latches read-only in a browser after a start. For the next run (a resume, or the rotation that follows), use another browser profile or clear that page's site data. The server's run root, not the browser, enforces one run per plan.

**Why it still needs a staff session.** Every Shopify Admin write in the web app uses the staff's online grant; the publication needs one. An operator-only command would need two things that do not exist today:
- **A new owner write authority.** The command would publish with the stored offline token, which exists only with buyer mode on and serves only the buyer path today. No owner write uses it.
- **A new executable in the web image.** The image has one Astro server entry, and only web's database role (`insignia_runtime`) may revoke keys and bump the epoch. The worker and signer roles cannot.

Both are owner decisions; until then the staff-session route stays.

Bumping the epoch without revoking the leaked key is not enough: the following rotation only retires it (window to today + 3), so lines minted with it at the new epoch would verify for days.

**Blast radius.**

| Leak | What the attacker gets |
| --- | --- |
| Database or checkpoint only | Ciphertext of pending/active keys only; no seed. |
| KEK file only | Nothing without the envelopes. |
| Worker compromise | No KEK and no envelope access; no seed. |
| Web or host-login (uid 1000) compromise | No KEK and no envelope access. It can request signatures for real v3 headers of the active key, within the signer's rate limits and audit, for as long as it is compromised. Respond as under **Emergency**: one emergency run revokes the active (and any pending) key and bumps the epoch, then rotate. |
| Signer compromise | KEK plus envelopes, so the active (and any pending) seed. Retired keys have no envelope. Run the emergency plan for the active and any pending key with an epoch bump; install a new KEK (re-wrap steps 1–2; revoked keys have nothing to re-wrap); then rotate the key. |

An HSM- or KMS-held KEK remains a recommendation for a later change.

## Image custody (GHCR)

CI artifacts expire after three days, so rollback images are also kept in private GitHub Container Registry packages (owner decision D6). After every successful [CI](../../.github/workflows/ci.yml) run on a push to `main`, the [Release image custody](../../.github/workflows/images.yml) workflow (`workflow_run`) copies the qualified archives of that exact commit, without rebuilding. They come from a successful merge-group or push CI run of that commit whose archive jobs all succeeded and whose archives have not expired ([source rule](../../scripts/ci/release-source.mts)): the merge-group run that a reused push attempt names in its `release-source-<run>-<attempt>-<source>` marker (only the attempt that triggered custody counts), or the push run itself when it ran everything ([CI checks and artifacts](../../docs/delivery/operating-model.md#ci-checks-and-artifacts)); a pull-request run never qualifies. The archives go to:

| Package | Archive (artifact) |
| --- | --- |
| `ghcr.io/optidigi/insignia-web:sha-<commit>` | `web-image.tar` (`m5-web-image-…`) |
| `ghcr.io/optidigi/insignia-worker:sha-<commit>` | `worker-image.tar` (`m5-024-worker-image-…`); the signer runs from a worker image |
| `ghcr.io/optidigi/insignia-verifier:sha-<commit>` | `verifier-image.tar` (`release-verifier-…`) |
| `ghcr.io/optidigi/insignia-heartbeat:sha-<commit>` | `heartbeat-image.tar` (`operations-runtime-…`) |
| `ghcr.io/optidigi/insignia-inspector-host:sha-<commit>` | `inspector.tar` (`artwork-inspector-…`), wrapped unchanged in a `FROM scratch` image |
| `ghcr.io/optidigi/insignia-site:sha-<commit>` | `site-image.tar` (`site-image-…`), the marketing site built and smoke-tested by the runtime `site` job |

`<commit>` is the full `main` commit SHA. The five app images also keep the plain `<commit>` tag (same digest) for older readers; images published before the unified release have only that plain tag and no `sha-` tag. `skopeo copy --preserve-digests` pushes each OCI archive as is, and the job fails unless the registry's manifest digest equals the archive's single manifest digest, which is the `manifestId` that `qualify.mjs` records and the image ID Docker shows after loading the archive. The job summary lists each pushed digest. Only this workflow and the release workflow have `packages: write` (custody also has `actions: read` to fetch the run's artifacts). The source run must hold all six archives. Only a docs-route push run publishes nothing (a docs-only commit builds no images); a marked run that no longer qualifies, a full-route push run without its archives, or a source run missing any archive fails before pushing. After "Re-run failed jobs", custody takes each archive from the newest attempt that produced it. The app packages must stay private (the job checks this); `insignia-site` is public on purpose.

### Release channels

App and marketing site are one product with one release and one git tag, the same convention as the other Optidigi repositories:

- **Staging (`:main`).** After each custody run, a serialized `main` job finds the newest main commit (first-parent, last 50) whose six `sha-<commit>` images all exist, checks all six first and then moves `:main` for all six to that commit, so staging app and site come from the same commit. The job converges: it always aims at the newest complete commit, so overlapping runs cannot move `:main` back, and if a move fails partway (some images moved, others not) the next run finishes it. On the host, the infra tracker checks `:main` every 5 minutes and infra-sync runs every minute, so a merge runs on staging about 12 minutes later.
- **Production (`:stable`).** [release.yml](../../.github/workflows/release.yml) re-tags the six `sha-<commit>` images of one commit as `:stable` (no rebuild) and moves the git tag `stable` to it. When the chosen commit has no full set (a docs-only commit, or one from before the unified release), it releases the newest earlier commit that has all six. It runs only when started by hand or by a `v*` tag, so a rollback stays in place until someone releases again. Changes to Shopify Functions, extensions, app config or release profiles need their Shopify app version deployed before the server release.
- **Rollback.** Release an older commit (Actions → release, `commit=<sha>`); the app and the site roll back together. Only commits published with all six `sha-` images qualify, so `release.yml` cannot roll back to a commit from before the unified release.
- **Retired.** The separate site release (`release-site.yml`, `site-v*` tags, git tag `site-stable`) and the `site-image.yml` workflow are gone. The `site-stable` git tag still exists and is deleted by the operator after the Shopify App Store review; nothing reads it.
- **First unified release (11 December 2026).** It moved all six `:stable` tags (app and site) to main `bcd0565`. No commit before the unified release has a full set of `sha-` images. [Deployed identities](../../docs/delivery/state.md#deployed-identities) records what production runs.

**Migrations.** Moving `:main` or `:stable` changes images only; migrations are applied separately, in timestamp order, on staging before production. Write them by the [migration rules](../../packages/database/README.md#writing-a-migration).

- **Staging applies them automatically on deploy**, through infra `bin/insignia-migrate` ([infra#58](https://github.com/optidigi/infra/pull/58)). Before the new images start, it runs the [migrator](#apply-a-migration-through-the-guarded-schema-owner) once per pending file, so each migration runs while the previous release still serves. The first refusal or error stops the deploy and the old containers keep running.
- **Production stays manual**: apply each migration by hand ([commands](#apply-a-migration-through-the-guarded-schema-owner)), before or after the images as its own section says.
- **Migrations marked `-- insignia:manual-apply`, or using `transaction:false`,** merge normally, and the automatic staging deploy refuses them before start; the old containers keep serving and every later deploy waits. **Not migration 88:** it erases shops, so it has its [own runbook](privacy-uninstall-window/README.md) instead of these steps. For any other, on staging only:
  1. Apply the file with the [commands](#apply-a-migration-through-the-guarded-schema-owner) below, using the merged commit's image and the staging database: `IMG=ghcr.io/optidigi/insignia-heartbeat:sha-<merged commit>` and `DB=insignia-staging-db-1`. Run `migrate <rows> <last> --allow-manual --dry-run` first, then `migrate <rows> <last> --allow-manual`. A `transaction:false` file is refused even then and needs its own procedure in its section.
  2. Apply any separate grants file its section names.
  3. Rerun the stopped deploy: `infra-sync --only insignia staging`, as root on the host. It redeploys only Insignia staging, from the infra checkout as it stands, without fetching it, and applies any later pending migrations first. Do not use `infra-sync --all`: it redeploys every app on the host, production included.
  4. Do any "after the images" step its section names.

**Ledger drift warning (#802).** The worker image carries its commit's migrations in `/srv/insignia/worker/migrations`. At startup and every 30 seconds the worker compares them with `schema_migrations` and logs one level-40 `schema_ledger_drift` line listing `missingVersions` (bundled, not applied) and `unexpectedVersions` (applied, not bundled). It logs again only when the drift changes, and logs nothing when they are equal. `/ready` and `/live` do not change. The worker role needs a read grant first: run [schema-ledger-grants.sql](schema-ledger-grants.sql) once as the schema owner (it grants `SELECT(version)` on `schema_migrations` to `insignia_queue_consume`, nothing else). Without it the worker logs one `schema_ledger_unavailable` line instead. Run it on a fresh installation too, after the queue roles exist. It changes only the column-ACL digest, by that one column; record the new value.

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

### Promote to production

Production follows `:stable`. Agents may move it to a staging-verified commit once this check passes ([operating model](../../docs/delivery/operating-model.md#effective-resource-scope)). Every release needs it, Renovate-only ones included. The check itself promotes nothing.

[promote-check.mts](../../scripts/release/promote-check.mts) is a read-only preflight for one commit. It writes nothing and never connects to a database. It checks that:

- all six `sha-<commit>` images exist in GHCR;
- the verifier image's code manifest can be read;
- the production ledger has exactly the commit's migrations, and lists any missing ones in the order to apply them;
- the production queue reports exactly one version and it matches the schema required by that commit's web and worker ([queue upgrade](#upgrade-the-queue-schema-from-48-to-49));
- the release profile exists in the commit and belongs to the production app;
- web's startup parser accepts the EUR value, and its `activeVersionRef` and `functionsSourceCommit` match that profile ([#792](https://github.com/optidigi/insignia/issues/792)).

When every check passes, it prints the exact `apps/insignia/prod.env` pins. `VERIFIER_MANIFEST_SHA256` is derived the same way as the infra tracker's `DERIVE` line. It exits 1 and lists every mismatch otherwise.

1. On the production host, read the application ledger and queue version in read-only sessions. Copy both files to where you run step 2.
   ```sh
   docker exec -e PGOPTIONS='-c default_transaction_read_only=on' insignia-prod-db-1 \
     psql -X -At -v ON_ERROR_STOP=1 -U insignia -d insignia -c 'SELECT version FROM schema_migrations ORDER BY version' > ~/prod-ledger.txt
   docker exec -e PGOPTIONS='-c default_transaction_read_only=on' insignia-prod-db-1 \
     psql -X -At -v ON_ERROR_STOP=1 -U insignia -d insignia -c 'SELECT version FROM pgboss.version' > ~/prod-queue-version.txt
   ```
2. Run the check from a clean checkout of the commit (it refuses any other `HEAD`). It reuses web's EUR parser, so build web's packages first. App images are private, so `GHCR_TOKEN` is a GitHub token with only `read:packages`:
   ```sh
   git worktree add ../insignia-promote <commit> && cd ../insignia-promote
   corepack pnpm install --frozen-lockfile && corepack pnpm --filter '@insignia/web^...' build
   GHCR_TOKEN=$(cat <read-only-token-file>) node scripts/release/promote-check.mts --commit <commit> \
     --release-profile <INSIGNIA_RELEASE_PROFILE> --eur-qualification '<INSIGNIA_EUR_NL_QUALIFICATION, or "" for EUR off>' \
     --ledger ~/prod-ledger.txt --queue-version ~/prod-queue-version.txt
   ```
3. Apply any missing application migrations [through the guarded schema owner](#apply-a-migration-through-the-guarded-schema-owner) in the order printed. Each migration's section says whether it goes before or after the images. If the queue version differs, hold promotion and follow the [queue upgrade or rollback](#upgrade-the-queue-schema-from-48-to-49). Refresh both readbacks before rerunning the check.
4. Set the printed pins in infra `apps/insignia/prod.env` (and the site pin in `apps/insignia-site/prod.env`), along with the same profile and EUR value that were checked.
5. Verify production after the release: read back the running image IDs, the Shopify Active version and the verifier record against the checked commit, and record them in [Deployed identities](../../docs/delivery/state.md#deployed-identities). A new production Shopify version has its [own steps](#activate-a-production-shopify-version).

### Activate a production Shopify version

The [operating model](../../docs/delivery/operating-model.md#effective-resource-scope) says who may activate a production Shopify version. EUR admission compares its record with the runtime profile, and the verifier compares each store's Functions with that profile. After releasing an approved candidate in Shopify, switch the profile and EUR record together in one infra commit. Production Staging 12 is Active. Shopify rollback restores Staging 11 with its matching profile and EUR record. Staging 10 is historical. [Delivery state](../../docs/delivery/state.md#deployed-identities) · [Production v12 activation](../../docs/history/delivery-2026-12-19.md#production-staging-12-activation)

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

Never release `1248762724353` or the [NEVER_RELEASE versions](../../docs/delivery/operating-model.md#effective-resource-scope).

Use the candidate and currently Active identities for each new activation. For the Staging 10 activation, the operator applied migrations 85–87 and released `e6feb531` under the v9 profile first. Then the operator ran the promote check with the v10 profile and rebound EUR record, released the Shopify candidate and switched the profile and record. Version 10 added `unauthenticated_read_product_listings`. Stores use the Admin check (`market: no_scope`) until a staff member accepts that scope and the stored credential records it on refresh.

**Before activating:**
1. Release the images that carry the binding to `:stable` under the current profile and current EUR record ([Promote to production](#promote-to-production)), and read production back.
2. Run the promote check with `--release-profile <candidate profile>` and the exact rebound EUR string planned for `prod.env`, read from a 0600 file. It must print `names <candidate version> / <Functions commit>`. This is what keeps an unparseable record out of production.
3. Open the Optidigi/infra PR that changes only `INSIGNIA_RELEASE_PROFILE` and `INSIGNIA_EUR_NL_QUALIFICATION` in `apps/insignia/prod.env` to exactly the checked values. Get an independent review, but don't merge it yet.
4. Have the production development storefront passwords (read from each store's admin, never stored) and access to a USD production store.

**Permission.** The [operating model](../../docs/delivery/operating-model.md#effective-resource-scope) covers activation. Record the basis first. It includes re-releasing the current Active version as a rollback.

**Activate:**
1. Set `CANDIDATE_VERSION_TAG` to the checked candidate tag and release it exactly once:
   ```sh
   shopify app release --config shopify.app.prod.toml --version "$CANDIDATE_VERSION_TAG" --allow-updates
   ```
   Always pass `--allow-updates`: without it, Shopify CLI 5.2.2 refuses a non-interactive release that changes extensions, and releases nothing.
2. Read Shopify back through App Management: the candidate is the sole Active version, the version count is unchanged, `1248762724353` and the NEVER_RELEASE versions are inactive, and the Active module config matches the candidate `moduleHash` recorded before activation.
3. Merge the infra PR at once and let infra-sync deploy it (it runs every minute). It recreates web, worker and verifier with the new profile and EUR record.
4. Expect signing to pause for both currencies for about a minute, until all three services run the new profile and the verifier has collected a fresh record.

**Failure modes:**
- Profile and EUR record don't match (one changed without the other, or a wrong `activeVersionRef`): every EUR quote fails closed as a 5xx outage for buyers in the listed countries. USD is unaffected.
- Unparseable EUR record: every buyer route is down until web restarts with a valid value. The promote check on the exact string prevents this.
- Blank EUR record: EUR buyers get the polite `422 UNSUPPORTED_MARKET` refusal. USD is unaffected.

**Verify:**
- Web, worker and verifier (its command) run the candidate profile. The web process holds the checked EUR record. Compare hashes without printing the value.
- A fresh release record names the released version and its Function modules.
- The storefront serves the candidate's theme asset version and every served asset hash matches the candidate package.
- On the production development fixtures an NL/EUR test order may be paid with the test payment method ([operating model](../../docs/delivery/operating-model.md#effective-resource-scope)); its order webhooks must be processed and the purchase recorded.
- A sold-out product shows the #901 sold-out Customise state.
- On the production development fixtures, a USD and an NL/EUR test cart reach checkout at the quoted total. Stop before payment and empty both carts.
- All services are healthy, with no restarts and no warn or error lines.
- Re-check the reviewer localization path and the record identities in [Deployed identities](../../docs/delivery/state.md#deployed-identities), then record the activation there.

**Rollback:**
- Only EUR fails: set `INSIGNIA_EUR_NL_QUALIFICATION=` (blank) in infra and keep the new profile. EUR buyers get the refusal; USD keeps selling.
- For a Shopify rollback from v12, restore Shopify v11 `1299267125249` with `shopify app release --config shopify.app.prod.toml --version prod-staging11-f6b20fe9-20261216 --allow-updates`. If the settings switch has landed, restore the v11 profile and exact v11 EUR record in the same infra commit, preserving current image pins. Verify profile `prod-staging11-f6b20fe9-20261216` and the full v11 EUR SHA-256 above. Never use v10 to roll back v12. The activation decision covers this rollback. Expect a short signing pause.
- Server images older than the binding of the running profile cannot start with it. To roll the server back past the v12 binding ([#1130](https://github.com/Optidigi/insignia/pull/1130)), first put Shopify, the profile and the EUR record back on v11.
- If the step-2 Shopify readback fails, don't merge the infra PR; roll back.
- Read the rollback back: the previous version is the sole Active version, the version count is unchanged, and web, worker and verifier run the restored profile. Verify the EUR record digest, a fresh release record for that version and its Function modules, and service health.

## Apply a migration through the guarded schema owner

Used on staging on 8 December 2026 for `20261207000200` and `20261208000100` (ledger 76 → 77 → 78). Production uses the same commands with `insignia-prod-db-1`, after an isolated restore and dry run of its checkpoint (Deploy next, step 2). The December 2026 production apply of migrations 77–79 has its own [runbook](privacy-apply-2026-12/README.md).

- **Schema owner.** The database's bootstrap role `insignia` (infra `DB_NAME`; `POSTGRES_USER` of the `db` service; a superuser). It owns every application table and function. `psql` inside the `db` container connects as it over the local socket, so no password is read, typed or printed. Never apply a migration as a runtime role.
- **Migrator.** The operations image `ghcr.io/optidigi/insignia-heartbeat` carries every migration of its commit, the pinned `dbmate` (`/srv/insignia/bin/dbmate`) and `scripts/operations/guarded-migration.mts`. That command prints exactly what `dbmate up` runs for the **next** migration only: its `-- migrate:up` block and `INSERT INTO schema_migrations(version)`, in one transaction with `lock_timeout` 5 s. It refuses files marked `transaction:false`, and files whose letters contain "manual apply" once everything else is removed (the `insignia:manual-apply` marker in any spelling, with or without "insignia") unless you pass `--allow-manual`; the automatic staging deploy never passes it. It runs with no network; `psql` in the `db` container executes its output. CI checks on every full run that this path builds the same schema as `dbmate up`.
- **Expected ledger.** You pass the ledger you expect: its row count and last version. The command refuses unless that ledger is a prefix of the image's migrations. In the database, the transaction refuses unless the ledger is exactly that prefix, and checks it again (plus the new version) before `COMMIT`. Any failure, including a lock timeout, leaves nothing applied. It applies only the next file in timestamp order, so a migration merged with an older timestamp than one already applied is refused; give it a new timestamp.

Use the image of the commit being deployed (staging: the commit `:main` points at), or of the newest commit before it that has images (a docs-only commit has none). The host pulls it from private GHCR: log in first as in **Rollback from GHCR** above if `docker image inspect $IMG` finds nothing. Without a `read:packages`-only token, never put a broader GitHub token on the host: pull the image on the operator host, check every blob's SHA-256 against GHCR, stream it with `docker save $IMG | ssh prod docker load`, and confirm that the loaded image ID equals the GHCR digest. On the operator machine:

```sh
IMG=ghcr.io/optidigi/insignia-heartbeat:sha-<commit>
DB=insignia-staging-db-1   # set it for every run: production is insignia-prod-db-1
# migrate <ledger rows before> <last version before> [--dry-run] [--allow-manual]
# psql runs only when the command succeeded; a pull failure or refused ledger stops before it.
migrate() { ssh -o BatchMode=yes prod "sql=\$(docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --entrypoint /srv/insignia/bin/node $IMG scripts/operations/guarded-migration.mts $*) && printf '%s\n' \"\$sql\" | docker exec -i $DB psql -X -U insignia -d insignia"; }
```

1. **Baseline** (read-only, `SET default_transaction_read_only=on`): `SELECT count(*), max(version) FROM schema_migrations`, the ACL digests, and the rows the migration touches. Compare the count with the image: `ssh -o BatchMode=yes prod "docker run --rm --network none --entrypoint ls $IMG packages/database/migrations" | wc -l`.
2. **Checkpoint**, DB only, kept in a `0700` directory under the operator's home on the host:
   ```sh
   ssh -o BatchMode=yes prod 'umask 077; d=$HOME/tmp/insignia-<env>-checkpoint-<date>; mkdir -p "$d"
     docker exec <db container> pg_dump -U insignia -d insignia -Fc > "$d/pre-<version>.dump"
     sha256sum "$d/pre-<version>.dump"; docker exec -i <db container> pg_restore -l < "$d/pre-<version>.dump" | grep -c "TABLE DATA"'
   ```
   Delete it once the readback passes. Keep it if anything is off.
3. **Dry run** on the live database, rolled back: `migrate <rows> <last> --dry-run`. The row above `(1 row)` must still show the old count.
4. **Apply**, one migration per run, in order: `migrate <rows> <last>`. The row above `(1 row)` must show `<rows>+1` and the new version. Note the UTC time. For the next migration, run it again with the new count and version.
5. **Read back:** the new objects exist and are owned by `insignia`; runtime privileges match `packages/database/test/web-runtime-grants.test.ts` (check with `has_table_privilege` and `has_function_privilege` for each `insignia_*` role); column, membership and schema digests are unchanged unless the migration's section says otherwise; `docker logs --since <apply time> insignia-<env>-worker-1` shows no level 40/50 lines through at least two reconciliation passes (one every 30 s).

**Images without the migrator** (before this command shipped, such as the frozen production images) and the [December 2026 production apply](privacy-apply-2026-12/README.md) use the same guards from a checkout of the commit that adds the migration. `guarded <file> <rows> <last>` replaces `migrate <rows> <last>` in steps 3 and 4; pipe a dry run through `sed 's/^COMMIT;$/ROLLBACK;/'`:

```sh
# guarded <migration file> <ledger rows before> <last version before>
guarded() {
  local v; v=$(basename "$1" | cut -d_ -f1)
  grep -q 'transaction:false' "$1" && { echo 'not supported' >&2; return 2; }
  printf '%s\n' '\set ON_ERROR_STOP 1' 'BEGIN;' \
    "DO \$g\$ BEGIN IF (SELECT count(*) FROM public.schema_migrations)<>$2 OR (SELECT max(version) FROM public.schema_migrations)<>'$3' OR EXISTS(SELECT 1 FROM public.schema_migrations WHERE version='$v') THEN RAISE EXCEPTION 'ledger guard'; END IF; END \$g\$;"
  awk '/^-- migrate:up/{on=1;next} /^-- migrate:down/{exit} on' "$1"
  printf '%s\n' "INSERT INTO public.schema_migrations(version) VALUES ('$v');" \
    "DO \$g\$ BEGIN IF (SELECT count(*) FROM public.schema_migrations)<>$(($2+1)) THEN RAISE EXCEPTION 'ledger post-guard'; END IF; END \$g\$;" \
    'COMMIT;' 'SELECT count(*), max(version) FROM public.schema_migrations;'
}
DB=insignia-staging-db-1   # production: insignia-prod-db-1
psql_owner() { ssh -o BatchMode=yes prod "docker exec -i -e PGOPTIONS='-c lock_timeout=5s' $DB psql -X -U insignia -d insignia"; }
```

### Enable quote renewal on existing Staging 5

Apply the staging quote renewal grant as a separate schema-owner operation after review, outside the timed EUR probe window. The script requires the exact schema 81 ledger through `20261210000100`, the owner of the ledger and renewal table, and the existing restricted `insignia_runtime` login with renewal SELECT. It refuses broader renewal write privileges. Fresh installations receive the column grant during web role provisioning. [Staging SQL](../m8-journey/staging-quote-renewal-grant.sql), [web role provisioning](../m8-journey/web-runtime-grants.sql).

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

## Upgrade the queue schema from 48 to 49

pg-boss 12.42.1 ([#1019](https://github.com/Optidigi/insignia/pull/1019)) needs queue schema 49. Images from before #1019 have 12.41.0 and need 48. Web and worker never migrate the queue: they start pg-boss with `migrate: false` and `createSchema: false`, their roles have no DDL rights, and each accepts exactly one schema. The schema owner (`insignia`) applies 49 by hand on each environment while the old images run, right before that environment starts the new images. Nothing is stopped for it. The application ledger, Shopify version, release profile and EUR record do not change.

**What changes.** pg-boss migration 49 replaces the body of `pgboss.create_queue` (only the owner calls it, and its grants stay) and adds one partial index, `job_common_i18` on `pgboss.job_common`. The index covers waiting jobs that have a group; Insignia sets no group, so it stays empty. There are no new columns, no row rewrites and no grant changes. [queue-roles.sql](../../scripts/worker/queue-roles.sql) only changes its version check to 49; don't rerun it for this upgrade.

**What each image does** (rehearsed on 18 December 2026 with the built `eaa5d5e8` and #1019 web and worker on PostgreSQL 18):

| Images and schema | Web | Worker |
| --- | --- | --- |
| Old, running, 48 becomes 49 | Keeps accepting webhooks, if its queue client had started | Keeps processing jobs and maintenance. `/ready` returns 503, so Docker marks it unhealthy but does not restart it |
| Old, started or restarted on 49 | `/live` returns 200, but webhooks return 503, and buyer artwork needs the same client | Exits 1 at start, and Docker keeps retrying |
| Old, on 49, any pg-boss `error` event (a dropped connection, a failed fetch or maintenance pass) | Reconnects and keeps accepting webhooks | Exits 1 after 45 seconds and cannot start again ([what to do](#old-worker-exits-on-49)) |
| New, on 48 | As old web on 49 | As old worker on 49 |
| New, waiting on 48 when 49 is applied | Recovers on the next request, without a restart | Starts on Docker's next retry (at most 1 minute apart) |

So the upgrade itself costs no downtime. The exposure is the time between the apply and the image switch, usually about 6 minutes, sometimes 12: the old images must not restart in it. Jobs stay queued while no worker runs, and Shopify retries a webhook that got 503. Starting the new images before the apply is the order to avoid, because webhooks and buyer artwork then fail until 49 is applied.

**Locks.** The transaction locks `pgboss.version` and builds the index under a `SHARE` lock on `pgboss.job_common`. It waits at most 5 seconds for each lock and then stops with `canceling statement due to lock timeout` (SQLSTATE `55P03`) and nothing applied: run the same file again. A running `pg_dump` causes this, so don't apply during a backup.

**Index build.** The 5 seconds do not limit the build itself, which reads every job, finished ones included, and has no time limit. No job can be added, fetched or completed meanwhile. 200,000 jobs took about 70 ms in local tests and 2 million up to 5 seconds; a busy or cold disk takes longer. Web gives up on a queue statement after 10 seconds, lock wait included, and answers 503. The dry run does the same build under the same locks, so count the jobs before it (step 4 below).

**Print the SQL** from a clean checkout, after `corepack pnpm install --frozen-lockfile && corepack pnpm --filter '@insignia/worker...' build`. Printing needs no database.

```sh
node scripts/database/install-queue.mts --print-upgrade-from-48 > queue-49.sql
node scripts/database/install-queue.mts --print-rollback-to-48 > queue-48.sql
sha256sum --check <<'SUMS'
d523d0122fca0482868f1ca2c6bc8eb4715df5a7420c507e628e66738a04454f  queue-49.sql
1f2b8252b431c03e770f81206e6bd43c4c5b40023cf63ef18b4f9f7fab32a0d8  queue-48.sql
SUMS
```

Each file is one transaction. `queue-49.sql` refuses unless it runs as the owner of schema `pgboss`, the schema is exactly 48, and the queues are exactly the two Insignia queues, on `job_common` and unpaused. It runs pg-boss's own migration, builds the index in the same transaction and checks version 49 and a valid index before `COMMIT`. Any failure commits nothing. `queue-48.sql` is pg-boss's own reverse with the same guards. Neither touches jobs.

**Commands**

```sh
DB=insignia-staging-db-1 WEB=insignia-staging-web-1   # production: insignia-prod-db-1, insignia-prod-web-1
ro() { ssh -o BatchMode=yes prod "docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' $DB psql -X -At -v ON_ERROR_STOP=1 -U insignia -d insignia"; }
queue_psql() { ssh -o BatchMode=yes prod "docker exec -i $DB psql -X -v ON_ERROR_STOP=1 -U insignia -d insignia"; }
baseline() {
  ro <<'SQL'
SELECT 'version|'||version FROM pgboss.version;
SELECT 'queue|'||name||'|paused='||(paused_on IS NOT NULL) FROM pgboss.queue ORDER BY name;
SELECT 'jobs|'||name||'|'||state||'|'||count(*) FROM pgboss.job GROUP BY name, state ORDER BY name, state;
SELECT 'index|'||indisready::text||'|'||indisvalid::text FROM pg_index
WHERE indexrelid=to_regclass('pgboss.job_common_i18') AND indrelid='pgboss.job_common'::regclass;
SELECT 'ledger|'||count(*)||'|'||max(version) FROM public.schema_migrations;
SQL
  grep "^SELECT 'digest|" deployment/m5-runtime/privacy-apply-2026-12/state.sql | ro
}
```

**Prepare**, for either direction:

1. Nothing else may recreate or restart this environment's web or worker until the new images run: no infra change to Insignia, no other release, no Docker or host restart.
2. Check that web's queue client has started since the container did. It starts on the first webhook or buyer artwork request:
   ```sh
   ssh -o BatchMode=yes prod "docker logs --since \$(docker inspect -f '{{.State.StartedAt}}' $WEB) $WEB 2>&1 | grep -c '\"event\":\"worker_started\"'"
   ```
   With `0`, webhooks and buyer artwork fail from the apply until the new web runs. Send a webhook or open the designer with artwork first, or accept that gap.
3. Record the baseline: `baseline > queue-before.txt` and `ro < deployment/m5-runtime/queue-acl.sql > queue-acl-before.txt`. The `digest|` lines are the standard ACL digests and do not list grants inside `pgboss`; [queue-acl.sql](queue-acl.sql) does.
4. Add up the `jobs|` counts in `queue-before.txt`. Above 2 million, stop and plan a window in which webhooks may fail.
5. Dry run: `(printf '%s\n' '\timing on'; sed 's/^COMMIT;$/ROLLBACK;/' queue-49.sql) | queue_psql`. The last version shown is 48, and the `CREATE INDEX` time is what the apply will take.
6. On production, also take a database-only checkpoint ([step 2](#apply-a-migration-through-the-guarded-schema-owner)).

**Apply:** `queue_psql < queue-49.sql`. The last version shown is 49.

**Read back:**

- `baseline | diff queue-before.txt -`: `version|49`, a new `index|true|true`, and job counts that differ only by work done since. Everything else is equal.
- `ro < deployment/m5-runtime/queue-acl.sql | diff queue-acl-before.txt -` prints nothing.
- Once the new images run: the image IDs match the release, web and worker are healthy, the worker's `/ready` returns 200, neither logs a level 40 or 50 line, and a new webhook is processed. Record the schema in [Deployed identities](../../docs/delivery/state.md#deployed-identities).

### Old worker exits on 49

The old worker checks the schema before it recovers from a pg-boss `error`, so on 49 that check never passes. `docker logs` shows `worker_queue_fault` (level 50), 45 seconds later `worker_queue_fault_exit`, and then `worker_start_failed` on every Docker retry. Web keeps accepting webhooks and their jobs wait in the queue.

- **The new images are on their way:** do nothing. The new worker processes the waiting jobs.
- **They are not, or their deploy failed:** abort.

### Abort: the new images do not start

Abort as soon as the deploy is known to have failed or stopped. When web and worker still run the old images 10 minutes after the apply, look first; the tracker alone can take that long:

```sh
ssh -o BatchMode=yes prod "date -u; docker inspect -f '{{.Name}} {{.Config.Image}} {{.State.Status}} created={{.Created}}' $WEB ${WEB/web/worker}; pgrep -af '[b]in/deploy'"
gh api 'repos/optidigi/infra/commits?per_page=5' -q '.[]|.commit.committer.date+" "+(.commit.message|split("\n")[0])'
```

Take the first line that applies. All times are UTC.

1. **The old containers were created after the apply, or an infra commit since then says `back to last good images for` this environment:** the deploy failed. Abort now, even if a deploy is still running.
2. **A deploy is running:** look again every minute. Putting 48 back now would break the new images as they start.
3. **The new images were pinned (`newest images for` this environment) less than 3 minutes ago:** look again every minute.
4. **They were pinned longer ago:** the deploy failed or never started. Abort.
5. **They are not pinned:** look again every minute, and abort 15 minutes after the apply.

To abort:

1. `queue_psql < queue-48.sql` at once. The last version shown is 48. Until then one pg-boss `error` or restart stops the old worker for good.
2. An old worker that still runs returns 200 on `/ready` again without a restart. One that exited starts on Docker's next retry. The old web recovers on the next request. Check that a new webhook is processed.
3. Keep the new images away from 48, where their webhooks and buyer artwork fail until infra puts the old images back. On production, run `release.yml` for the commit that still runs, so `:stable` points back to it. On staging, apply 49 as soon as the new images do arrive ([step 4](#staging-queue-49)).
4. Find the cause before you apply 49 again, with the whole preparation.
   - **The new containers had started:** the deploy also rejected its images, and the tracker never pins those again. If the cause was outside the images and is fixed, wait until infra has a commit that pins the old images again (`back to last good images for` this environment, or on production the pin from step 3). Only then have root remove `/var/lib/infra/rejected/insignia-prod` (or `insignia-staging`) on the host. Removed earlier, the new images stay pinned and nothing deploys them. On production, remove it before you apply; on staging, continue with [step 4](#staging-queue-49). If the images were the cause, release a new commit.
   - **They never started:** nothing is rejected. On production, start again from [step 1](#production-queue-49). On staging the new images are still pinned and nothing retries them: apply 49, then at once have root run `/srv/stacks/bin/infra-sync --only insignia staging` on the host.

### Staging: queue 49

Staging follows `:main`, so its trigger is the merge:

1. Before merging, `baseline` must show `ledger|88|20261218000100` on staging; with 88 pending, the deploy refuses to start. Staging must run the newest `main` commit with images and #1019 must be alone in the merge queue. A deploy of an earlier commit after the apply would start old images on 49. Do the preparation above with the SQL from the PR head.
2. Merge. Wait until the [image custody](../../.github/workflows/images.yml) run for the merged commit has moved `:main`, then check the SQL hashes from that commit and apply at once. Applying earlier is not safer: if custody fails, staging stays on 49 with old images that cannot restart.
3. The tracker and infra-sync usually deploy the new images within about 6 minutes, sometimes 12. If they were faster than you, run the `docker inspect` from [abort](#abort-the-new-images-do-not-start). Apply only if web runs the new image and its `created=` time is less than 3 minutes ago. Ignore the worker's uptime: it restarts in a loop on 48. The deploy gives up after 5 minutes and puts the old images back, so when it is later than that, don't apply; wait for the old images and follow step 4.
4. If that deploy failed first, infra put the old images back on 48 and rejected the new ones. Wait for the infra commit `back to last good images for insignia-staging`. Only then, as root on the host, remove `/var/lib/infra/rejected/insignia-staging`. Wait for the next commit `newest images for insignia-staging` and apply then. If there is no rejected file, or it was removed too early, the new images are still pinned and nothing retries them: apply 49, then at once run `/srv/stacks/bin/infra-sync --only insignia staging` as root.

### Production: queue 49

Done on 19 December 2026; the steps stay for a database still on 48. Start production after staging is read back. Until 49 is applied the [promote check](#promote-to-production) refuses every commit that contains #1019. Those commits also contain migration 88, which has its [own runbook](privacy-uninstall-window/README.md): finish it first. Production must also already run a commit that contains migration 88 but not #1019. Without one there is no older commit that passes the promote check for a rollback.

1. On the host, check that `/var/lib/infra/rejected/insignia-prod` is absent or does not list the new images, which the promote check prints under `images` ([abort step 4](#abort-the-new-images-do-not-start)). Check `grep -x AUTO_RESTORE_DB_SNAPSHOT=0 /srv/stacks/apps/insignia/prod.env` on the host, so that a failed deploy never restores the database. Do the preparation above.
2. Run the promote check for the commit. Only `production queue schema` may fail.
3. Apply, read the queue version again and rerun the promote check. When it passes, run `release.yml` for that commit at once. The tracker and infra-sync usually deploy within about 6 minutes, sometimes 12, plus the deploy's own database snapshot. The heartbeat and the 15-minute health check may report the worker in that time.
4. Read back. Delete the checkpoint when everything matches.

### Roll back from queue 49 to 48

For new images that run; if they never started, [abort](#abort-the-new-images-do-not-start) instead. It is the same step in reverse, also without stopping anything: running new images keep working on 48, but they cannot restart on it and a new worker exits 45 seconds after any pg-boss `error`. Prepare as above with a `queue-48.sql` dry run (it shows 49). Print that file from a commit that contains #1019, and build the promote check for the older commit before you apply. Then apply `queue-48.sql` (48, and no index) and deploy the previous images at once. On production, run the promote check for the older commit, which must contain migration 88 and passes only on 48, then `release.yml`. On staging, apply when `:main` has moved to the merged revert.

### Restore an archive taken on queue 48

The new operations package restores it and leaves it on 48, where the new web and worker cannot start. Before they start, run `queue-49.sql` on the restored database as its schema owner: `psql -X -v ON_ERROR_STOP=1 -U insignia -d <restored database> < queue-49.sql`. The last version shown is 49. This applies to backups, checkpoints and infra's `_snapshots` dumps alike.

The upgrade changes no data, so a checkpoint restore is only for an unexpected failure, under the [recovery procedure](#bounded-deployment-and-recovery-sequence).

## Bounded deployment and recovery sequence

1. Qualify exact candidate CI/artifact/Compose identity, current privileges, same-database endpoints, actual schema and current source compatibility. Verify any existing permission covers named services/effects; group genuinely missing owner inputs once. Secret-bearing renders, tokens and credentials stay private.
2. Take a recoverable authorized backup and verify rollback images, configuration and protected-fact hashes in off-host custody. Account for pending/ambiguous operations, installation generations and actual cleanup deadlines before draining any writer.
3. Through the existing private channel, supply only independently qualified runtime identity, webhook/wrapping keys, scoped storage profile, Partner reads, signing/public configuration and current recurring-only entitlement mapping. Historical JSON is evidence/configuration for its actual consumer, not new provider/commercial authority. Verify effective values privately, including scopes/expiry; presence of keys is insufficient.
4. Render/compare the real host model, then perform only the allocated service recreation (`--no-deps` for a web-only change). Verify exact image/configuration, restricted roles, private readiness, current independent release/installation/Function admission, protected facts/services and graceful stop/restart. Stop on drift, failed readiness or unresolved external effect.
5. If qualification fails, quiesce affected consumers and reconcile effects before restoring prior compatible images/configuration. Preserve append migrations, immutable records, inbox/queues and sealed evidence. Database restoration is a separately qualified operation, never automatic down migration. Remove owned temporary artifacts and superseded Insignia tags after verification. Preserve active custody and shared networks.

## Credential rotation procedure

The [current checklist](../../docs/delivery/state.md) records authorization, status and closure evidence for actual credential cutover. This procedure requires a complete consumer/recovery inventory and private custody channel. Identify web/worker/inspector/verifier/backup/monitor/recovery consumers and their active startup dependencies; include storage/provider credentials only when separately allocated. Local rehearsals are not deployed credential rotation.

The owner allocation must name credentials/resources, permitted role/password/profile effects, private delivery, bounded drain/reconnect/rollback and cleanup ownership. Prepare new private credentials, rehearse exact consumers against an isolated target, and freeze old identity/grants/configuration and protected-fact hashes. Under that allocation, drain only identified consumers, cut over private configuration atomically, and verify each actual new connection/readiness/least-privilege path. Independently prove old credentials are rejected and retained facts, schema pins, installation/generation fences and unrelated services are unchanged. Reconcile any unknown operation before retry. Retire old private copies only after active-reference/mount checks and real retention accounting; permanent configuration custody does not extend credential/data lifetimes.

Use the current checklist for exact temporary-copy/data deadlines and recovery targets; this runbook neither extends them nor claims cleanup is scheduled. Preserve permanent configuration custody while enforcing the actual credential/data lifetime.

## EUR admission

The selected integration supports USD shops and EUR shops, each using its own shop currency. EUR stays disabled unless the `INSIGNIA_EUR_NL_QUALIFICATION` web env variable (in the stack's `compose.yaml`; the name is historical) holds a qualification profile. Supplying a profile is a private deployment operation after an actual native qualification of the release; its presence alone is not proof.

**Release-level profile `eur-qualification-v2` (preferred; owner decision D4, 16 Nov 2026).** Qualify the exact release once on a real EUR store (Designer, quote, cart, Functions, test checkout), then EUR is sold by **any** shop whose shop currency is EUR, to buyers whose country is in `countries` and in the shop's own primary Market. No per-merchant step. Exact keys:

```json
{"version":"eur-qualification-v2","activeVersionRef":"<Active app version id>","functionsSourceCommit":"<40-hex Function source commit>","countries":["AT","BE","HR","CY","EE","FI","FR","DE","GR","IE","IT","LV","LT","LU","MT","NL","PT","SK","SI","ES"],"qualifiedAt":"<UTC, e.g. 2026-11-16T22:00:00Z>","evidenceRef":"<reviewed evidence id>"}
```

`countries` is explicit, non-empty, two-letter uppercase ISO codes without duplicates (the euro area is the default list). `activeVersionRef` and `functionsSourceCommit` must both equal the running release profile (`apps/web/src/server/buyer/lean-primary-market.ts` compares both). After any app/theme release or Function change, write a new record from a new qualification or, by a recorded decision, rebind the qualified record; `qualifiedAt` and `evidenceRef` stay:
- Functions, pricing and signing unchanged: only `activeVersionRef` changes, as for Staging 6, production `1293353353217` and Staging 7 (all on 13 December 2026).
- The Function build changed but its behaviour did not (the production vectors are identical, and pricing and signing are unchanged): both `activeVersionRef` and `functionsSourceCommit` move to the new profile, as for the API 2026-10 rebuild on Staging 8 and production `1295160803329` (14 December 2026), each confirmed by a fresh EUR test order.
- Any other Function change: requalify.

Without a matching record every EUR quote fails closed as an outage on production profiles (not a buyer refusal). A buyer outside `countries`, a buyer outside the shop's primary Market, or a non-EUR shop gets `UNSUPPORTED_MARKET`.

**Legacy profile `eur-nl-qualification-v1`.** Covers one shop (`shopId`, `shopifyShopGid`, installation and authorization generation/epoch, `primaryMarketGid`) and Netherlands buyers. Production used it for the review store `insignia-review-eu` on 16 Nov 2026 while the release was being qualified. Use v2 after qualification.

**Staging 5 provisional v1.** With `INSIGNIA_RELEASE_PROFILE=staging-insignia-staging-5-6a32f870`, Shopify version `1289858547713` and the registered Insignia Staging app identity, v1 also requires `expiresAt`. It was limited to the NL/EUR staging fixture `insignia-staging-u8gmwyhx` (installation generation 3, primary Market `115496583545`), bound by the record's shop and installation fields. The window closed on 10 December 2026, when the final v2 record replaced it ([evidence](../../docs/delivery/shopify-review-resubmission.md#10-december-staging-5-eur-qualification)); the rules below record how it worked. Set `qualifiedAt` to the provisional start and `expiresAt` to the absolute cutoff, both as UTC timestamps ending in `Z`. Use the earliest possible effective start when setting the window. The cutoff must follow the start by at most 45 minutes. Keep the installation generation, authorization generation and epoch, primary Market and evidence reference bound to the approved run.

The window admits fresh EUR work from `qualifiedAt` up to `expiresAt`, exclusive. A missing, invalid or expired qualification blocks fresh provisional EUR signing. USD and already applied Shopify carts remain available. Keep EUR blank during rollout. Merge the schema-only change first, apply the merged migration `20261210000100` through the guarded schema owner, then verify schema 81 and the web LOGIN policy and grants before merging the cutoff build. The migration configures an existing qualified LOGIN. Later LOGIN setup uses the same policy and grants through [web-runtime-grants.sql](../m8-journey/web-runtime-grants.sql).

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

Either way, admission still independently reads current primary-Market membership and shop currency, checks tenant authority before and after the provider read and the read's freshness, and keeps the normal quote, signature, Function/release and contextual-price checks. EUR must equal the shop currency. Same-shop multi-currency, FX, GBP and other currencies are out of scope.

The protected VAT installation (`stitchs-vat-verification-20261004`) stays `UNRESOLVED_NO_RETRY` and is never an EUR test resource.
