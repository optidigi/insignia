# Production and staging runbook

[Optidigi/infra](https://github.com/Optidigi/infra/tree/main/apps/insignia) owns the live Compose file, image pins, settings and secrets for both environments. This runbook owns Insignia's own procedures on top of it. [Delivery state](../../docs/delivery/state.md#deployed-identities) records what runs now, and the [operating model](../../docs/delivery/operating-model.md#effective-resource-scope) says who may do what.

| You need to | Go to |
| --- | --- |
| Release to production | [Promote to production](#promote-to-production) · [Next production release](#next-production-release) |
| Roll a release back | [Release channels](#release-channels) · [Rollback limits](#rollback-limits) |
| Make, switch or roll back a Shopify version | [Deploy next](#deploy-next) · [Activate a production Shopify version](#activate-a-production-shopify-version) |
| Find a publish that did not finish | [Unfinished publishes](#unfinished-publishes) |
| Respond to a suspected signing-key leak | [Emergency run](#emergency-run) |
| Rotate a key, resume a stopped rotation, or replace the wrapping key | [Signing keys](#signing-wrapping-key-kek-custody) |
| Turn the owners' dashboard on, or find out why it refuses | [Owners' dashboard](#owners-dashboard) |
| Understand a log line or a worker switch | [Worker switches and triage](#worker-switches-and-triage) |
| Apply a migration | [Guarded schema owner](#apply-a-migration-through-the-guarded-schema-owner) |
| Recover from a failed deploy, or restore the database | [Recovery](#recovery) |
| Rotate credentials | [Credential rotation](#credential-rotation-procedure) |

## Live layout

- **Configuration.** `/srv/stacks` on the host is a read-only checkout of infra's `validated` branch, which CI moves once `validate` passes on `main`; local edits are thrown away. The app is `/srv/stacks/apps/insignia/compose.yaml` with `prod.env` and `staging.env` beside it. `infra-sync` runs every minute and calls `bin/deploy` for what changed.
- **Projects.** `insignia-prod` runs `db`, `signer`, `web`, `worker`, `heartbeat` and `snapshot`. `insignia-staging` has no `heartbeat` and `snapshot`. Containers are named `insignia-<env>-<service>-1`.
- **Data.** `/srv/data/insignia/<env>` with `postgres/`, `runtime-state/`, `monitor/` and `artwork-inspector/`. Production's is the LUKS2 volume `/dev/mapper/insignia`. Every bind uses `create_host_path: false`, so an unmounted volume stops container creation instead of creating empty folders.
- **Secrets.** `/srv/secrets/insignia/<env>`: `app.env`, and `files/` for the profiles and keys. Infra keeps them encrypted under `secrets/insignia/`. Do not create substitute credentials.
- **Database.** Database and owner role `insignia`: `docker exec -it insignia-prod-db-1 psql -U insignia -d insignia`. Production keeps the address `10.0.7.250` for the host inspector.
- **Artwork inspector.** A separate consumer with its own role and user unit, `insignia-<env>-inspector.service`. Infra's `bin/insignia-inspector <env>` installs its package from GHCR ([inspector README](../artwork-inspector/README.md)).
- **Artwork bucket.** Production uses `insignia-production` (EU), prefix `artwork`.
- **Compose by hand.** Deploys go through infra. When a step here needs Compose itself, run it as root exactly as `bin/deploy` does:
  ```sh
  export APP=insignia ENV=prod DATA_DIR=/srv/data/insignia/prod SECRETS_DIR=/srv/secrets/insignia/prod
  D=/srv/stacks/apps/insignia
  dc() {
    local files=(-f "$D/compose.yaml")
    if grep -qxF 'INSIGNIA_SHOPIFY_RELEASE_HOLD=1' "$D/prod.env"; then
      files+=(-f /srv/stacks/bin/insignia-prod-shopify-hold.yaml)
    fi
    docker compose -p insignia-prod --project-directory "$D" "${files[@]}" --env-file "$D/prod.env" --env-file "$SECRETS_DIR/app.env" "$@"
  }
  ```
  The hold file keeps signing and purchase processing paused during a Shopify version switch; without it, a recreated service would resume them. Never print `dc config` without `-q`: it renders the secrets. Never run `down -v` or change the project name.
- **Shopify Admin API by hand.** Shopify accepts only `65.109.22.104/32` for both apps and the host prefers IPv6, so force IPv4 (`curl -4`).
- **Logs.** Web and worker write to the host's persistent journal, which survives container replacement: `journalctl CONTAINER_NAME=insignia-prod-web-1 --since '48 hours ago'`.

## Current state

[Delivery state](../../docs/delivery/state.md#deployed-identities) owns the live Shopify version, release profile, image digests and schema versions. Settings that matter here:

- **`INSIGNIA_STORE_SETUP_ENABLED=1`** in web: web sets up a new store's Functions and its first signing key by itself ([spec §6.2](../../docs/specification.md#62-function-installation-and-projections)). Any other value, or none, stops that.
- **`INSIGNIA_WORKER_HEALTH_HOST`** accepts only `127.0.0.1` (default) and `0.0.0.0`. The worker serves `/live`, `/ready` and `/metrics` on port 4301. Infra sets `0.0.0.0` and publishes it on the host's loopback only (production `127.0.0.1:9464`, staging `9465`) for the [heartbeat](../alerts/README.md#vps-producer-and-aggregate-sources). Never publish it on a public interface.
- **Plans.** Infra's Compose file carries the deployed mapping, now [monthly-plan-entitlement-policy-candidate.json](../m8-journey/monthly-plan-entitlement-policy-candidate.json). Changes follow the [monthly plan rollout](../m8-journey/monthly-plan-rollout.md).

A release changes only image pins and `INSIGNIA_RELEASE_PROFILE` in infra. Any other change is a reviewed infra change first. Keep these when you edit Compose: non-root users, read-only root filesystems, `cap_drop: ALL`, `init: true`, the signer without port or router labels, the worker without the proxy network but with outbound DNS and TLS, and web's `stop_grace_period` at 40 seconds.

### Web during a deploy

Compose stops the old web container before it starts the new one, so the app is down for about 6 seconds on every deploy. When publishes are running, web first finishes them, for at most 35 seconds, and keeps serving meanwhile ([publication flow](../../docs/architecture/publication-flow.md#when-web-stops)). Such a stop logs one `web_publications_drained` line, at warn level with `cut_off` when a publish did not finish. The other containers don't wait for web.

### Rollback limits

Roll back by [releasing an older commit](#release-channels). A database restore or a down migration is never an automatic rollback. Never put an old image or snapshot over newer purchases, accepted quotes, artwork or financial facts. Once an image has written a new format, recover with an image that understands it, or fix forward.

- **Queue schema.** Web and worker accept exactly one, now 49. Every rollback target runs it.
- **Theme binding.** An image older than the binding of the running profile can't start with it: put the profile and then Shopify back first ([rollback](#activate-a-production-shopify-version)).
- **Sets with header flags 1 or 3**, for [signed base prices](../../docs/architecture/CART-LINE-V3.md#other-countries-at-the-same-garment-price) and [company prices](../../docs/architecture/CART-LINE-V3.md#company-prices). Images and Functions from before a value can't read such a set. Once one exists, prefer fixing forward. To go back anyway:
  - First select a profile with a lower `maxLineFlags` and wait three days, until the last set has expired and no cart holds one.
  - Roll the worker back only when no order used such a set. A payment, refund or edit weeks later makes an older worker read the order again and record `INVALID_ORDER_CARRIERS`.
  - Count the sets per value. No row for a value means that no order can have one:

  ```sql
  SELECT get_byte(decode(translate(left(envelope_carrier, 8), '-_', '+/'), 'base64'), 5) AS flags, count(*)
  FROM quote_authorization_sets
  WHERE length(envelope_carrier) = 236
  GROUP BY 1;
  ```

- **Products with more than 100 variant photos or positions.** The storefront file with #1317 must be live in every store before a server with #1318 can save such a product. It is live when `git merge-base --is-ancestor 0b70d9adf <theme source commit of the Active version>` exits 0. Once such a product is published, don't roll Shopify or the server back past them. An older storefront file can't open its Designer, and with the product in the cart no other customized item can be added or changed. A server from before #1317 can't read the product; one between the two can't save it.

Every production rollback target has the first 97 migrations. Old images keep working on newer schemas except as listed. Migrate down only through the [guarded schema owner](#apply-a-migration-through-the-guarded-schema-owner), and only after the old images are back.

| Migration | Images from before it | Migrating down |
| --- | --- | --- |
| 98 copied product fields | Leave copied fields alone; the new worker goes on when it is back. | The next version reads every shop's products again. |
| 99 included products | Ignore the columns and read only `free_product_id`. | Refuses once a shop has a stored choice for a plan of more than one product. |
| 100 waiting method prices | Web saves a method price only in the drafts, and the worker puts no waiting price live. Before the new web returns, run `UPDATE product_configs SET waiting_prices=NULL WHERE waiting_prices IS NOT NULL`, or an older price could replace a newer one. | A price that still waits goes live with the product's next publish. |
| 101 counts of edited orders | Show an edited order as one that needs review, without a production sheet. | Edited orders need review until they are read again after another change. |
| 102 artwork taken by the store | Don't record a download, so with the new web back the shopper can still change that file. The order's history shows both. | Loses which files the store has taken; the next version counts all as taken. |
| 103 designs in a cart for 90 days | Follow each record's own deadline. Web stops a shop's uploads at 50 GiB of kept artwork instead of 200. | New designs get 72 hours again. Extended deadlines stay. |
| 104 larger artwork | After a file over 5 MiB is stored: the inspector refuses it while it waits, and web can't download it for staff. | Refuses while a file over 5 MiB or an upload link of over 5 minutes is on record. |
| 105 provisional signing sets removed | Web reads the dropped columns and **fails every acceptance, renewal and cart read**. | Migrate down before an older web returns. |
| 106 no publish hold | **Can't publish, list products or run the `snapshot` queries.** | Put the old images back and migrate down right after. An unfinished publish then goes on in the old image. |
| 107 no activation evidence | Keep working. | Gives finished publishes an empty evidence mark, for the older images. |
| 108 no release records | From before 107: **can't sign, publish or admit orders.** From 107 on: work on either schema. | Puts empty tables back, without the old verifier or its roles. That doesn't bring an image from before 107 back: fix forward. |
| 109 usage events | Keep working, and send none. | Refuses once a store has an ID or a deletion waits: these rows are the only way to find a store in PostHog. Leave the tables in place. |
| 110 usage statistics switch | Ignore it, and **an image with 109 sends for stores that turned it off**: clear `POSTHOG_PROJECT_KEY` in web and worker first. | Refuses while a store has it off. |
| 111 Designer totals | Keep working, and count nothing. | Drops the days that weren't sent yet. |
| 112 features per store | Ignore them: every store has what its plan gives. | Refuses while a store has an exception or a change is on record. |
| 113 monitor reads Shopify failures | Keep working. | First remove `aggregateFiles.shopify` from the heartbeat's configuration. Otherwise the signal becomes unknown, which mails, also with an older `snapshot`. |
| 114 dashboard | Ignore it, but **a web image from before the dashboard has no program for its service**: take `dashboard` out of `COMPOSE_PROFILES` first. | Stop the dashboard first: it can't show anything without it. |

### Next production release

Production runs an image from before migration 98. **The server goes first, on the running Shopify version's profile, and the Shopify version last.** So signing never pauses; publishing and saving some method prices fail for the few minutes between steps 3 and 4.

**The release is one fixed commit on `main`:** `f80eeaa3a9ee343f66af8c839109cd29b1a0be33`, which adds the profile `prod-staging30-ad59f28f-20261228`. `main` and staging go on meanwhile, with later migrations and Shopify versions, and a later fix goes into the next release. So take everything from this commit, never from the newest `main`:
- **Migrations:** `IMG=ghcr.io/optidigi/insignia-heartbeat:sha-<commit>`. This release ends at 108; later rows in the table above don't belong to it.
- **Promote check:** from a checkout of this commit.
- **Images:** `gh workflow run release.yml -f commit=<commit>`. Without `commit` it releases the newest `main`.
- **Infra:** staging and production share one Compose file. Until this release is done, a setting or service that only a later commit knows must stay optional and off in production.

Do it in one session:

1. **Prepare.** The Shopify version exists, inactive: `1314793881601` ([binding](prod-staging30-ad59f28f-20261228-release-binding.json)). Remove `TRACK_VERIFIER_IMAGE` and `DERIVE_VERIFIER_MANIFEST_SHA256` from infra's `prod.env`: no verifier image is built any more, and the tracker waits until all tracked images are from one build. Keep `VERIFIER_IMAGE` and `VERIFIER_MANIFEST_SHA256`; the verifier keeps running until step 4. Have two infra changes ready: the tracker (`bin/images.py`) must read far enough back to find this commit's images, because it only sees the newest 500 versions of each; and a reviewed pull request that takes out the verifier, its own tests included, to merge in step 4.
2. **No unfinished publish.** Both counts must be 0, now and again right before step 3: the new images can't restore a product that the old one still holds. Then apply migrations 98 to 104.
   ```sql
   SELECT count(*) FROM m4_publication_progress WHERE phase<>'active';
   SELECT count(*) FROM m5_activation_state WHERE hold IS NOT NULL AND kind NOT IN ('RESTORED','RESOLVED','ABANDON_RESTORED');
   ```
3. **The images.** In the [promote check](#promote-to-production) only the line `production ledger` may fail, with exactly 105 to 108 as not applied.
4. **At once after the images:** first check that infra's deploy is finished and good (it starts only after infra's `validate` passes on the tracker's commit, and is normally done about 10 minutes after `:stable` moves), because it may still put `3ee3ab1d` back, which can't sign after 105: `/var/lib/infra/last-sync.json` names the tracker's commit with an empty `failed`, and the new images run. The second count must be 0 again, or 106 refuses; the first may not be, because a new publish can't finish before 107. If the second isn't 0, release `3ee3ab1d` again and finish that publish there. Then 105, 106 and 107. Until 107 no publish can finish, and a method price that live products inherit can't be saved. The monitor's snapshot needs 106. Then check signing, a publish and an order. Next, merge the infra pull request that takes out the `verifier` service and its two settings in both env files, and check that its container is gone: it doesn't know the new profile, so it would fail the deploy of step 5 and infra would put the old profile back. Then apply 108. After 105 there is no way back to `3ee3ab1d` without migrating down and, once the verifier is out, putting it back first; after 108 none at all.
5. **The Shopify version**, then the profile ([step 5](#deploy-next)). Until both are live, don't publish a product with more than 100 variant photos and don't take customization off: the old storefront file can't open such a product, and the old Functions don't refuse a taken-off one.
6. **Clean up** once no older image is needed. Remove what is left of the verifier, and the publish hold's settings, scripts and secrets, from infra. Then drop the five unused roles. Migrations can't, because roles belong to the whole server. As the schema owner, in each database of that server:
   ```sql
   DROP OWNED BY insignia_publication_hold, insignia_publication_operator, insignia_release_append;
   DROP OWNED BY insignia_release_operator, insignia_release_owner;
   ```
   and then once:
   ```sql
   DROP ROLE insignia_publication_hold, insignia_publication_operator, insignia_release_append;
   DROP ROLE insignia_release_operator, insignia_release_owner;
   ```

Delete this section when both environments are done.

## Production artifact custody

- The host runs images pinned by digest from private GHCR ([image custody](#image-custody-ghcr)). Infra removes unused images after each sync. The host holds no mutable checkout.
- Keep CI downloads, build tools, Shopify packages, receipts and recovery material off the host. Remove a temporary file once its operation is done.
- Release only images that CI built and checked for that exact source. To load an archive by hand, verify its checksum and source, stream it with `ssh prod docker image load < "$verified_archive"`, and compare the loaded manifest digest. The image check in CI prints the manifest digest, while some Docker hosts show the image-config digest: compare like with like, and never substitute a mutable tag.
- Leave images and services outside the Insignia projects alone.

## Deploy next

**Server images:** staging is pinned by hand in infra and production follows `:stable` ([release channels](#release-channels)).

**Theme or other app-version change.** Release the server images first under the current profile, unless [delivery state](../../docs/delivery/state.md) gives another order. Then:

1. Create the candidate once, inactive (`shopify app deploy --config <toml> --no-build --no-release`), from the frozen package of the current profile. Shopify CLI refuses a version message over 200 characters. Replace only the changed files. Theme assets come from the CI build of the source (artifact `m1-001-foundation-<sha>`, kept by that commit's merge-group run). Functions keep their frozen package bytes unless a Function change is authorized.

   **Production has its own Function UIDs.** The `uid` in `extensions/insignia-cart-*/shopify.extension.toml` is the staging app's. In a production package, use transform `c56038d4-146a-405e-b47d-a055249eeeb3` and validation `552059da-2dc1-47f8-8fc0-14a5ccb6f665`. The theme's `uid` is the same for both apps. With another `uid`, Shopify creates a new Function registration, and releasing that version removes the one that every store's cart transform and validation belong to. Compare each `uid` with the live version's identifier before you create the candidate.

   **The theme's manifest is the native one.** `extensions/insignia-theme/shopify.extension.toml` in this repository is for local preview. Keep the package's own manifest, Function targets and `.shopify/project.json`; copy blocks, snippets, locales and CI assets into it, and leave out cached deploy bundles.

   **The order card is built, not copied.** `--no-build` takes `extensions/insignia-order-card/dist/insignia-order-card.js` from the package, and `dist/` is not in Git. For each version whose card changed:
   - Make a folder from the source commit with only `extensions/insignia-order-card`, the app's TOML, `package.json`, the lockfile and the workspace file.
   - Run `pnpm install --frozen-lockfile --ignore-scripts --filter @insignia/order-card`, then `shopify app build --config <toml> --skip-dependencies-installation` with the pinned CLI.
   - Do this twice in separate folders. The two `.js` files must be equal; only the `.js.map` differs.
   - Put the extension with this `dist/` in the package, with its `node_modules` reachable. After creating the candidate, compare the file with `.shopify/deploy-bundle/<card uid>/dist/insignia-order-card.js`.
2. Read the candidate back through App Management: one new version, still inactive; the Active version unchanged; the same module registrations (uuid and identifier) in both versions, plus one for the order card in an app's first version with it; only the expected modules changed. Unchanged Functions keep identical config, `module_wasm_size_bytes` included. Record the binding's `moduleHash` ([method](#adding-a-release-profile)).
3. Bind it while it is inactive, in a PR from a `release/` branch, so CI keeps the qualified archives. It holds one release profile entry and one binding file ([steps](#adding-a-release-profile)).
4. Let the binding reach the running images. The new profile stays unused until the environment selects it.
5. Release the candidate with exactly one `app release`, then switch `INSIGNIA_RELEASE_PROFILE` for web in one infra change. On production, follow [Activate a production Shopify version](#activate-a-production-shopify-version).
6. Check that a store gets a signed price and that the worker matches its order.

### Adding a release profile

[`runtime-release-profile.ts`](../../packages/shopify/src/runtime-release-profile.ts) lists the running and the rollback release of each environment, with what the [store check](../../docs/specification.md#store-check) expects of a store. There is no default. For a new version, in one PR:

- Add an entry, as the first of its app: `name` (production: the version tag; staging: `staging-` plus the version tag), `activeVersionRef` (the version's ID), `functions` (the Function build it runs), `app` and `maxLineFlags` (the highest header `flags` its Functions accept: 1 for [signed base prices](../../docs/architecture/CART-LINE-V3.md#other-countries-at-the-same-garment-price), 3 also for [company prices](../../docs/architecture/CART-LINE-V3.md#company-prices)).
- Add `<version tag>-release-binding.json` here, with the readback of the inactive version. `scripts/release/profiles.test.mts` fails unless every entry has its binding file and the two agree.
- Only for a new Function build: add its constant in the same file (source commit, API version, input-query hashes) and the header flags it reads in `profiles.test.mts`. `CURRENT_FUNCTION_BUILD` in [`profiles.mts`](../../scripts/release/profiles.mts) always describes the current source.
- Only for other scopes: change `REQUIRED_SCOPES` in the same file. All profiles share it, so a scope that a running version doesn't request yet stops signing for its stores.
- Delete the entry and binding file of a release that is no longer the running or rollback release of its environment.

A binding's `moduleHash` is the SHA-256 of the canonical JSON (keys sorted at every level, no whitespace) of one object built from the version's App Management modules (`appVersionByTag(...).appModuleVersions`): each key is `<handle>|<specification.identifier>` and each value is `{"uuid": registrationUuid, "userIdentifier": registrationId, "config": config}`.

### Signing pause

Creating the candidate changes nothing at runtime. In step 5 signing and publishing stop only when the two versions differ in the Functions' API version or a required scope ([store check](../../docs/specification.md#store-check)). Then they wait until the app version and the running profile agree, about a minute in either order. Prices that are already signed keep working and orders are still matched.

## Owners' dashboard

What it does: [spec §13.4](../../docs/specification.md#134-the-owners-dashboard). It is the service `dashboard` in infra's Compose file, from the web image, with `/srv/insignia/web/dashboard/server/entry.mjs` as its program. The Compose profile `dashboard` turns it on.

**Turning it on**, per environment:

1. Migrations up to 114, and a web image that has the dashboard.
2. Its role, as the schema owner. Run the file again whenever it changes; it keeps the password.
   ```sh
   ssh -o BatchMode=yes prod "docker exec -i <db container> psql -X -v ON_ERROR_STOP=1 -U insignia -d insignia" < scripts/database/dashboard-role.sql
   ```
   Then set the password with `\password insignia_dashboard` in an interactive `psql`, so that no log or history has it.
3. In infra's encrypted secrets, `DASHBOARD_DATABASE_URL` with that password.
4. The host under `access:` in infra's `platform/cloudflare/domains.yaml`, before the container starts.
5. Add `dashboard` to `COMPOSE_PROFILES`. Then log in once, and open the address in a private window: it must ask for a login. Production says "Production" under the name Insignia; staging has a black or white strip on top.

| Setting | Value |
| --- | --- |
| `INSIGNIA_DASHBOARD_ACCESS_TEAM` | The team's Access domain, `<team>.cloudflareaccess.com` |
| `INSIGNIA_DASHBOARD_ACCESS_AUDIENCE` | The audience of this environment's Access application. Never the other one's |
| `INSIGNIA_DASHBOARD_OPERATORS` | The owners' addresses, separated by commas |
| `INSIGNIA_DASHBOARD_ORIGIN` | `https://<host>`, the only page that changes are accepted from. It also decides whether the pages say production or staging |
| `DATABASE_URL` | The role above |
| `POSTHOG_ERRORS_KEY`, `POSTHOG_PROJECT_ID` | Optional: the [key for PostHog](#worker-switches-and-triage) and the project's number, for the crash list |
| `INSIGNIA_DASHBOARD_MONITOR_DIR` | Optional: the monitor's `aggregates` directory, read-only, for the last backup and overdue deletions |

- **503 on every page:** a required setting is missing or wrong. The log line `dashboard_not_set_up` names it, without its value.
- **403:** `dashboard_refused` has the reason. After a login that worked, look at the audience and the list of owners; when only a change is refused, at the origin.
- **Taking a person's access away:** remove the address from `INSIGNIA_DASHBOARD_OPERATORS` and from the Access policy.

## Unfinished publishes

The monitor counts every publish or take-off that is not live 10 minutes after its last step as [stalled work](../alerts/README.md#vps-producer-and-aggregate-sources). The mail names only the component `processing` and a count. While `processing` is already in trouble, a new one sends no separate mail: it raises the count in the next six-hour reminder. List them, as the schema owner:

```sql
SELECT shop_id, config_id, operation_id, o.status, p.phase, u.updated_at
FROM unfinished_publications u JOIN publication_operations o USING (shop_id, config_id, operation_id)
JOIN m4_publication_progress p USING (shop_id, config_id, operation_id) ORDER BY u.updated_at;
```

- **`requested`, `acknowledged` or `observed`:** the merchant can press **Continue publication** on the product.
- **`failed`:** the merchant publishes again. `publication-field-conflict` means that something else changed the product's Insignia fields. If the next publish is refused with `PUBLICATION_ANCHOR_CONFLICT`, support has to correct the fields first.

[Publication flow](../../docs/architecture/publication-flow.md#when-a-publish-stops) says what the product does meanwhile. A row leaves the count once the product's publish or take-off is live.

## Worker switches and triage

Run the queries as the schema owner; none selects a token. Change a switch in infra's `apps/insignia/compose.yaml`; it needs a worker restart.

**Product presence** (`INSIGNIA_PRODUCT_PRESENCE_SWEEP`, on by default, `off` disables). Marks setups whose product was deleted in Shopify, and logs `product_presence` with a count. `PRODUCT_PRESENCE_UNAVAILABLE` (`queue_job_rejected`) is a failed read of one shop: nothing is written, and it is tried again after an hour.

**Usage events** ([spec §13.3](../../docs/specification.md#133-usage-events)). Off without `POSTHOG_PROJECT_KEY`. To switch on, staging first:

1. The privacy texts are live, and the owner has checked again whether merchants need 30 days' notice.
2. A PostHog project in the EU for this environment only, with **Discard client IP data** on; otherwise it stores our server's address with each event. Turn error tracking on there, with a monthly spending limit for it.
3. Migrations 109 to 113, then the images. Without 109 or 111 the worker logs `ANALYTICS_DELETION_UNAVAILABLE` or `DESIGNER_DAYS_UNAVAILABLE` every minute, also without a key; without 110 web can't read store preferences, and without 112 no Designer opens and nothing can be bought or published. Mark our own stores as test stores in the dashboard. 113 is only for the [monitor's signal about Shopify](../alerts/README.md#aggregate-sources), which works without PostHog.
4. The settings below. The API key goes into infra's encrypted secrets as `POSTHOG_API_KEY`, the rest into its `apps/insignia/<environment>.env`. Recreate the worker first or web and worker together, because a worker without the project key deletes finished days of Designer use unsent.
5. On staging, with a test store on the app version whose Designer reports use:
   - Open the Designer on a product page. Shopify's proxy must pass `X-Insignia-Usage: 1` on the configuration answer, and an empty 204 on `POST …/v1/usage`.
   - Turn its statistics off on its page in the dashboard, with the deletion in PostHog, then `UPDATE analytics_deletions SET next_attempt_at=now()`. Its persons disappear from PostHog, and days later its events and the row.

| Setting | Where | Value |
| --- | --- | --- |
| `POSTHOG_PROJECT_KEY` | web, worker | The project's key for sending events. It can't read, so it is no secret |
| `POSTHOG_HOST` | web, worker | Only when it isn't `https://eu.i.posthog.com` |
| `INSIGNIA_COMMIT` | web, worker | Don't set it: each image carries its own commit, which events report as the app version. `unknown` means it was built without one |
| `POSTHOG_PROJECT_ID` | worker | The project's number |
| `POSTHOG_DELETION_KEY` | worker | An API key for this one project, with only `person:read`, `person:write` and `error_tracking:read`; the dashboard reads the crash list with the same one. Make it in PostHog under a [service account](https://posthog.com/docs/api), so it keeps working when a person leaves, or else as a personal key. Never in web |

- `store_plan_not_saved` (warn): the last known plan of a store wasn't stored, usually because migration 112 or a grant is missing. The next answer from Shopify tries again. Nothing else is affected.
- `usage_events_failed` (warn, at most hourly per process) has the number of failures since the last line. A batch of up to 100 events that failed counts as one. Nothing else is affected.
- `ANALYTICS_DELETION_UNAVAILABLE` (`queue_job_rejected`): an erased store is not deleted in PostHog yet. A setting is missing, the key was refused, PostHog is down or migration 109 is not applied. It is tried again after 5 minutes, later once a day. Keep both worker settings also when you stop sending events. What still waits: `SELECT * FROM analytics_deletions ORDER BY next_attempt_at`. A job normally takes 10 to 12 days. After 14 it counts in the monitor's [`overdueCount`](../alerts/README.md#aggregate-sources), which sends a mail.
- **Errors.** Sent for each: the time, the kind of error, our fixed codes, the place in our code, the app version, and where known the store's random ID, plan and whether it is a test store ([spec §13.3](../../docs/specification.md#133-usage-events)). A Designer crash is sent as an event of its own, at once and without any shopper ID; it isn't only in the daily totals. PostHog's error tracking groups errors by our own fingerprint. It stays the same in a later build, but a Designer crash gets a new one with each storefront release. The full error, with its message, is only in our own log: search it for the codes in the issue. To hear of a new one, set up [these alerts](../alerts/README.md#errors-from-posthog).
  - An issue of the Designer (`surface` is `designer`) names a built file, line and column, and `shopify_release`, the ID of the theme asset version: `cdn.shopify.com/extensions/<ID>/…` in the addresses of the storefront's files. Check out the [theme source commit](../../docs/delivery/state.md#deployed-identities) of that version, install, build `@insignia/contracts`, and then:

    ```sh
    (cd apps/storefront && corepack pnpm exec vite build --sourcemap hidden --outDir "$HOME/tmp/designer-map")
    node -p "new (require('node:module').SourceMap)(JSON.parse(fs.readFileSync(process.argv[1] + '.map', 'utf8'))).findOrigin(+process.argv[2], +process.argv[3])" \
      "$HOME/tmp/designer-map/<file>" <line> <column>
    ```
- **A staff member or store objects by email.** Statistics go off for the whole store, as in its Settings; tell the store, because it can turn them on again there. Do it on the store's page in the [dashboard](#owners-dashboard), and choose there whether PostHog also deletes what it already has. Without the dashboard, as the schema owner; `true` also deletes in PostHog:
  ```sql
  SELECT turn_statistics_off(shop_id, false) FROM shops WHERE shop_domain='<shop>.myshopify.com';
  ```

**Leftover product fields** (`INSIGNIA_LEFTOVER_PRODUCT_FIELDS`, on by default, `off` disables). Removes fields that an earlier installation or Shopify's Duplicate left, which keep a product from being bought ([publication flow](../../docs/architecture/publication-flow.md#after-a-reinstall)).
- `leftover_product_fields` has the number of products cleaned.
- `LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE` (`queue_job_rejected`, with `failureKind`): a page failed and is tried again after 5 minutes.
- `unrecorded_product_fields` (warn, once per product and worker start): products with finished Insignia fields but no recorded publish, left alone. Check for a restored database, or a duplicate whose fields Shopify dated later than expected.
- Progress: `SELECT installation_generation,next_at,skipped,rereads,reread_at,watching,fenced_until FROM leftover_product_fields WHERE shop_id='<shopId>'`. `watching` is true once all products were read; `reread_at` is set while a product with an open publish is left out.

**Waiting method prices.** A method price saved while a product is being published goes live when that ends ([publication flow](../../docs/architecture/publication-flow.md#a-new-method-price)). `WAITING_METHOD_PRICES_UNAVAILABLE` means that this failed for a product; every pass tries again. Waiting now: `SELECT shop_id,config_id,waiting_prices FROM product_configs WHERE waiting_prices IS NOT NULL`.

**`offline_credential_refresh_unpersisted`** (level 50). Shopify accepted a refresh and retired the stored token, but the new pair was not stored: `store_failed` is a database fault, `claim_stale` means that another refresh took over. It is harmless when the credential is `active` at the claimed version + 1. Otherwise expect `reauth-required`, which the merchant's next admin session recovers.

**`offline_credential_reauth_required`** with `credential.forced_refresh_rejected` (level 50). Shopify refused a credential that was refreshed less than an hour ago. The merchant's next admin session recovers it. When every shop is refused, credentials are held for 15 minutes at a time instead (`offline_credential_refresh_refused_fleet`): look at Shopify or the app's own credentials.
```sql
SELECT shop_id,installation_generation,credential_version,state,forced_refresh_at,access_expires_at,refresh_claim_until,updated_at
FROM shop_credentials WHERE shop_id='<shopId>' OR forced_refresh_at>clock_timestamp()-interval '1 hour';
```

**Failed order receipts.** A failed order webhook is tried 12 times, 5 seconds to 15 minutes apart. After that the receipt stays `failed` and recurring discovery reconciles the order. When the installation ends, its open order receipts are closed as `INSTALLATION_ENDED`. Don't reset attempts or place a second order to repair it.

**`UnsupportedPayloadRetentionBlocked`.** A webhook's payload was erased before its effect was seen. List what still counts:
```sql
SELECT topic, category_count FROM pending_shopify_webhook_obligations(100) WHERE topic LIKE 'orders/%' OR topic='refunds/create';
```

**`PURCHASE_DISCOVERY_ORDER_SKIPPED`.** Discovery skipped an order that kept failing. It is retried for 7 days, then the row stays for review. It may be a customized order without its design: look it up in Shopify by its ID, and fix the reader if the failure is ours.
```sql
SELECT shop_id,installation_generation,order_id,order_updated_at,failure_kind,skipped_at,last_attempt_at
FROM purchase_discovery_skips WHERE resolved_at IS NULL ORDER BY skipped_at;
```

**`ARTWORK_CLEANUP_NEEDS_REVIEW`** (host inspector). A cleanup failed 12 times in a row. A deletion keeps retrying every 15 minutes; the quarantine cleanup of a `USABLE` file stops. The heartbeat doesn't see every case, so read the rows:
```sql
SELECT asset_id,state,cleanup_attempts,cleanup_failure,cleanup_review_at,quarantine_cleanup_attempts,quarantine_cleanup_failure,quarantine_cleanup_review_at
FROM artwork_assets WHERE cleanup_review_at IS NOT NULL OR quarantine_cleanup_review_at IS NOT NULL;
```
After fixing the cause, resume a stopped quarantine row:
```sql
UPDATE artwork_assets SET quarantine_cleanup_attempts=0,quarantine_cleanup_failure=NULL,quarantine_cleanup_review_at=NULL WHERE asset_id='<assetId>';
```
Never re-apply [artwork-runtime-grants.sql](../../scripts/database/artwork-runtime-grants.sql) on an existing installation: it refuses the grants the inspector also holds.

**Storefront tokens.** A shop has one once its staff approved `unauthenticated_read_product_listings`; until then a shop-wide check decides whether a product is for sale. At most 5 creations per installation per day.
```sql
SELECT count(*) FILTER (WHERE storefront_envelope IS NOT NULL) AS stored,
  count(*) FILTER (WHERE storefront_envelope IS NULL
    AND 'unauthenticated_read_product_listings'=ANY(string_to_array(replace(coalesce(scopes,''),' ',''),','))) AS granted_without,
  count(*) FILTER (WHERE storefront_attempts>=5
    AND storefront_attempted_at>=date_trunc('day', now(), 'UTC')) AS capped_today
FROM shop_credentials WHERE state<>'revoked';
```
The optional `market` object in `buyer_request_timing` shows only the last recorded Market check. When a request checks several products, a later check can overwrite an earlier fallback or `seesProducts` result. For the recorded check, `market.market` is `answered` or `outside_market` when the Market supplied the stock answer, and `failed` when the check stopped with an error. Other values, such as `not_visible`, indicate fallback to the shop-wide Admin check.

Web probes product visibility when it stores a newly created or reused token, including when it replaces a rejected stored token. Web copies the probe's `true` or `false` into `market.seesProducts` if it is ready when the Market read returns normally within budget. A failed or timed-out read can omit the field. `seesProducts: false` means Shopify returned an empty product list for that token. Web uses a valid country-specific stock answer immediately and drops late probe results without a follow-up log.

**`OUTBOX_PAYLOAD_EXPIRY_UNAVAILABLE`.** A pass could not erase expired payloads. The heartbeat's `deletion.overdueCount` shows what is left.

**`schema_ledger_drift`** (level 40). The database and the worker don't have the same migrations: `missingVersions` are not applied, `unexpectedVersions` are not in the image. One line is expected between a production migration and its images. `schema_ledger_unavailable` means that the worker role lacks its read grant: run [schema-ledger-grants.sql](schema-ledger-grants.sql) once as the schema owner.

**`worker_queue_fault`** (level 50). The queue connection failed; 45 seconds later the worker exits (`worker_queue_fault_exit`) and Docker starts it again. When it keeps failing, compare the [queue schema](#upgrade-the-queue-schema-from-48-to-49).

**Every admin and buyer route answers 503 while `/live` is 200:** web has no `INSIGNIA_RELEASE_PROFILE`. No log line names the cause. An empty or unknown value stops web. The worker doesn't read it.

**Private keys of an ended installation** are destroyed when it ends. For a generation where that didn't happen, from a checkout after `corepack pnpm install --frozen-lockfile && corepack pnpm --filter @insignia/database build`, as the schema owner:
```sh
DATABASE_URL=<schema owner> node scripts/database/destroy-generation-signing-keys.mts --shop <tenant shop uuid> --generation <n>          # dry run
DATABASE_URL=<schema owner> node scripts/database/destroy-generation-signing-keys.mts --shop <tenant shop uuid> --generation <n> --apply
```
Both refuse an active or unknown generation. Public keys stay, so recorded orders still verify.

## Cloudflare-only origin

Insignia's origin admits only traffic that came through Cloudflare. Infra enforces it for every app on the host:

- The host publishes no web port. Cloudflare Tunnel is the only way in and hands requests to Traefik on the `edge` network.
- Both Insignia routers (`insignia-web` and `insignia-uninstall-private`, staging `insignia-staging-…`) carry the middleware `cloudflare-only@file`, which matches the TCP peer, so a client-supplied `X-Forwarded-For` can't satisfy it ([middlewares.yml](https://github.com/Optidigi/infra/blob/main/platform/traefik/dynamic/middlewares.yml)).
- The uninstall router keeps access logs and tracing off.

After a change in infra, check that a storefront app-proxy request succeeds and that the host answers no web request sent to its own address.

## Signing wrapping-key (KEK) custody

Signing keys don't expire ([spec §5.5](../../docs/specification.md#55-keyconfiguration-rollout)). Each private half is stored encrypted under one wrapping key (KEK), and only while its signing key is pending or active. Retiring, revoking or destroying a key erases it for good.

**The signer** (service `signer`, container `insignia-<env>-signer-1`) is the only process that has the KEK. It runs the worker image with `node /srv/insignia/worker/dist/signer-main.js`, as `10101:1000`, on the `private` network.
- Web asks it for signatures over `/run/insignia/signer/signer.sock` (host: `/srv/data/insignia/<env>/runtime-state/signer-socket`, mode 0710), which web mounts read-only.
- It logs one JSON line per request (`signer_sign`, `signer_provision`) and hourly counts, never key material.
- When it is down, quotes fail with a retryable 503 (`SignerUnavailable`).

**The KEK file.**
- **Host:** `/srv/secrets/insignia/<env>/files/signing-wrap-keys.json`, which infra installs from `secrets/insignia/<env>.files/signing-wrap-keys.json.sops`. A regular file, owner uid 10101, mode 0400, at most 4096 bytes.
- **Container:** mounted read-only at `/run/insignia/signing-wrap-keys.json`. The signer refuses a symlink, another owner, or any mode other than 0400 and 0600.
- **Format** (1 to 4 keys). `currentKeyId` seals new envelopes; the others only open envelopes during a replacement.
  ```json
  {"version":1,"currentKeyId":"signing-20261111","keys":{"signing-20261111":"<base64 of exactly 32 random bytes>"}}
  ```
- **Backup:** infra's encrypted file is the source. Back it up apart from database backups, under a different custody, so a database backup alone never yields a private key. Losing it costs availability only: rotate every shop to a new key under a new KEK.

**Database access.** Only `insignia_signer` can read `signing_keys.private_envelope`. Web can erase an envelope when it retires or revokes a key, never replace one. The worker only destroys keys whose window has closed. On a new database, apply as the schema owner:
1. [signing-key-runtime-grants.sql](signing-key-runtime-grants.sql);
2. [signer-runtime-grants.sql](signer-runtime-grants.sql), before the signer starts;
3. [web-signing-envelope-revoke.sql](web-signing-envelope-revoke.sql).

### Replace the wrapping key (re-wrap)

Infra writes the key file from its encrypted copy on every deploy, so change it there.

1. In infra, edit `secrets/insignia/prod.files/signing-wrap-keys.json.sops` with `sops`: add the new key, name it as `currentKeyId`, and keep the old key in `keys`. Merge it and wait until infra-sync has installed the file (owner 10101, mode 0400).
2. Recreate the signer, which otherwise keeps the old file open. As root, with `dc` from [Compose by hand](#live-layout): `dc up -d --no-deps --force-recreate signer`.
3. Re-seal: `dc run --rm --no-deps signer /usr/local/bin/node /srv/insignia/worker/dist/signer-main.js --rewrap`. It prints `signer_rewrap` counts.
4. Confirm that no envelope uses another key: `SELECT wrapping_key_id, count(*) FROM signing_keys WHERE wrapping_key_id IS NOT NULL GROUP BY 1` shows only the new ID.
5. Remove the old key from the encrypted file the same way, and recreate the signer again.

### Arm and disarm an owner signing run

A rotation and an emergency run need the [signing-owner overlay](signing-owner-compose.yaml), which mounts a plan file and an empty run root into web. Keep each run's plan and run root as evidence.

**Arm**, as root on the host:
1. Make sure no Insignia release or infra change is on its way: a deploy recreates web without the overlay.
2. In a private directory outside `/srv/stacks`, place the overlay file, the plan file (owner uid 1000, mode 0600, at most 16000 bytes) and a new empty run root (owner uid 1000, mode 0700).
3. With `dc` from [Compose by hand](#live-layout), check the render and then recreate web:
   ```sh
   export INSIGNIA_SIGNING_OWNER_PLAN=<plan file> INSIGNIA_SIGNING_OWNER_RUN_ROOT=<run root>
   dc -f <overlay file> config -q && dc -f <overlay file> up -d --no-deps web
   ```

**Disarm:** `dc up -d --no-deps web`. Check that the new container has neither mount.

The embedded signing page becomes read-only in a browser after a start. For the next run, use another browser profile or clear that page's site data.

### Write the plan file

One plan covers one shop. Its JSON has exactly `version`, `plan` and `binding`, and the binding exactly the seven fields shown below. Any extra or missing field, or a value that differs from the live installation, stops the run. Read the binding and the shop's keys with this read-only query; it selects no credential, token or envelope:

```sh
docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' insignia-prod-db-1 \
  psql -X -At -F ' | ' -v ON_ERROR_STOP=1 -v shop='<shop>.myshopify.com' -U insignia -d insignia <<'SQL'
SELECT json_build_object(
         'shop', s.shop_domain,
         'shopId', 'gid://shopify/Shop/' || s.shopify_shop_id,
         'installationId', i.external_installation_id,
         'tenantShopId', s.shop_id,
         'installationGeneration', i.generation::text,
         'authorizationGeneration', i.authorization_generation,
         'authorizationEpoch', i.authorization_epoch) AS binding,
       (SELECT json_agg(json_build_object('keyId', k.key_id, 'state', k.state,
                 'firstDay', k.first_valid_day, 'lastDay', k.last_valid_day) ORDER BY k.key_id)
          FROM signing_keys k
         WHERE k.shop_id = s.shop_id AND k.installation_generation = i.generation) AS keys
  FROM shops s
  JOIN installation_generations i ON i.shop_id = s.shop_id AND i.generation = s.current_generation
 WHERE s.shop_domain = :'shop' AND i.deactivated_at IS NULL;
SQL
```

The first value is the binding, ready to paste; the second lists the keys. Leave out the `s.shop_domain` condition to list every active shop.

### Rotate a key (owner action)

1. Write the plan file from the [current binding](#write-the-plan-file) and [arm](#arm-and-disarm-an-owner-signing-run) with it:
   ```json
   {
     "version": "m5-signing-owner-plan-v1",
     "plan": { "keyId": 2, "firstDay": 20806, "lastDay": 2147483647 },
     "binding": {
       "shop": "example-shop.myshopify.com",
       "shopId": "gid://shopify/Shop/1234567890",
       "installationId": "gid://shopify/AppInstallation/9876543210",
       "tenantShopId": "00000000-0000-4000-8000-000000000001",
       "installationGeneration": "1",
       "authorizationGeneration": "00000000-0000-4000-8000-000000000002",
       "authorizationEpoch": 0
     }
   }
   ```
   - `keyId`: a number from 1 to 65535 that this installation generation has never used.
   - `firstDay` is today, in days since 1 January 1970 in the shop's time zone: `echo $(( $(date -ud "$(TZ=<shop time zone> date +%F)" +%s) / 86400 ))`. `lastDay` 2147483647 means no expiry.
   - At most four keys fit, the new one included. Every key that is not yet `destroyed` counts. With four others the run stops before any write; wait until the worker has destroyed one whose window has closed.
2. Open the app's `/admin/signing` page in that shop's Shopify Admin, as staff who can edit, and start the action. The [store check](../../docs/specification.md#store-check) must pass. The run creates the pending key, shortens the outgoing key to today + 3, publishes and reads back the configuration, and activates the new key.
3. Disarm. The worker destroys the outgoing key once its window has closed.

**Don't rotate a shop's key twice within three days.** The Functions would then verify with three keys, which puts the heaviest cart over Shopify's instruction limit, and checkout refuses it.

**A stopped rotation.** While the change is stored but not published, Add to cart fails; `public_config_drift` is logged after 5 minutes of failing. Arm again with the same plan file and a new empty run root, and start the action again. It reuses the pending key. A different plan for that key ID, or another difference in the published configuration, still stops it.
- **`ACTIVATE_KEY` uncertain:** running again stops, because an active key can't be resumed. If the key is `active` in `signing_keys` and the published configuration has it, nothing more is needed.
- **Lost plan file:** rebuild it from the pending key's row (`key_id`, `first_valid_day`, `last_valid_day`) with the current binding.
- **Abandoning a pending key:** it can only be revoked, with an emergency plan that lists it and `bumpEpoch: false`. The next rotation uses another key ID.

### Emergency run

For a suspected leak. It revokes the named keys, can raise the authorization epoch, and publishes the stricter configuration with an exact read-back.

1. Write the plan file from the [current binding](#write-the-plan-file) and [arm](#arm-and-disarm-an-owner-signing-run) with it and a new empty run root:
   ```json
   {
     "version": "m5-signing-emergency-plan-v1",
     "plan": {
       "revokeKeyIds": [1, 2],
       "bumpEpoch": true,
       "allowNoActiveKey": true,
       "reason": "suspected leak 19 December 2026"
     },
     "binding": {
       "shop": "example-shop.myshopify.com",
       "shopId": "gid://shopify/Shop/1234567890",
       "installationId": "gid://shopify/AppInstallation/9876543210",
       "tenantShopId": "00000000-0000-4000-8000-000000000001",
       "installationGeneration": "1",
       "authorizationGeneration": "00000000-0000-4000-8000-000000000002",
       "authorizationEpoch": 0
     }
   }
   ```
   - `revokeKeyIds`: every leaked key, including any pending key of a stopped rotation; at most four, and each must exist in this installation generation.
   - `bumpEpoch`: always together with revoking the leaked key. A new epoch alone is not enough, because a rotation only retires the old key and it would verify for three more days.
   - `allowNoActiveKey: true` is required when the plan revokes the active key. Add to cart then fails until the rotation in step 3, which is intended.
   - `authorizationEpoch` in the binding is the value before the bump.
2. Start the action on the app's `/admin/signing` page, as staff who can edit. `PROVISIONED` means that the stricter configuration was published and read back. A pending key that the plan doesn't revoke and that isn't published yet stops the run before any write.
3. Disarm. To sell again, [rotate](#rotate-a-key-owner-action) to a new key at once, with the raised `authorizationEpoch` in the binding.

**Interrupted, or `UNCERTAIN`:** arm the same plan file with a new empty run root and start again. Nothing is done twice, and the epoch is raised only once.

**Publish only.** When the stored configuration is already stricter than the published one, use the same plan with `revokeKeyIds: []` and `bumpEpoch: false`. It changes no key or epoch.

While an emergency plan is armed, product publications wait until the run has completed.

**What a leak gives away:**

| Leak | What the attacker gets | Do |
| --- | --- | --- |
| Database or backup only | Encrypted private halves | Nothing at once |
| KEK file only | Nothing without the database | [Replace the wrapping key](#replace-the-wrapping-key-re-wrap) |
| Worker | No KEK, no envelopes | Nothing for the keys |
| Web, or the host login | Signatures of the active key, within the signer's limits, while it lasts | Emergency run, then rotate |
| Signer | The active and pending private keys of **every shop** | [Signer compromise](#signer-compromise) |

#### Signer compromise

Treat every shop with a pending or active key as affected ([query](#write-the-plan-file) without the shop condition).

1. **Every affected shop:** an [emergency run](#emergency-run) that revokes its active and any pending key and bumps the epoch. Each shop needs its own plan, run root and staff session.
2. **Once:** [replace the wrapping key](#replace-the-wrapping-key-re-wrap), steps 1 and 2. Do this before any rotation, or the new signing keys are sealed under the leaked key.
3. **Every affected shop:** [rotate](#rotate-a-key-owner-action) to a new key with the raised epoch. Its Add to cart fails from step 1 until this is done.
4. **Once, after the last shop:** finish the replacement, steps 3 to 5.

## Image custody (GHCR)

After every successful [CI](../../.github/workflows/ci.yml) run on `main`, [Release image custody](../../.github/workflows/images.yml) copies that commit's archives to GHCR without rebuilding, and checks the digests ([which CI run it takes them from](../../docs/delivery/operating-model.md#ci-checks-and-artifacts)). A docs-only commit has no images. The four app packages are private; `insignia-site` is public on purpose.

| Package, tag `sha-<full commit>` | Holds |
| --- | --- |
| `ghcr.io/optidigi/insignia-web` | Web |
| `ghcr.io/optidigi/insignia-worker` | Worker and signer |
| `ghcr.io/optidigi/insignia-heartbeat` | Monitor, migrator and other operations tools |
| `ghcr.io/optidigi/insignia-inspector-host` | The host inspector's package |
| `ghcr.io/optidigi/insignia-site` | Marketing site |

**Pull an image by hand**, for a one-off container such as the migrator. On the host, with a GitHub token that has only `read:packages` (never a broader one):

```sh
docker login ghcr.io -u <github-user> --password-stdin < <read-only-token-file>
docker pull ghcr.io/optidigi/insignia-heartbeat:sha-<commit>
docker image inspect --format '{{.Id}}' ghcr.io/optidigi/insignia-heartbeat:sha-<commit>   # must equal the recorded manifest ID
docker logout ghcr.io
```

### Release channels

App and marketing site are one product with one release and one Git tag.

- **Staging (`:main`).** Image custody moves `:main` to the newest commit whose five images all exist. The app staging stack does not follow it: it is pinned by hand in infra, until its cart check on 2 January 2027. Verify the five-image build, the inspector manifest and migrations, then change the staging pins and matching release profile in a reviewed infra change. It deploys once `validate` passes on infra `main`; confirm the deployed digests before testing. Preview the static site locally.
- **Production (`:stable`).** [release.yml](../../.github/workflows/release.yml) tags the five images of one commit as `:stable`, without a rebuild, and moves the Git tag `stable`. For a commit without a full set it takes the newest earlier one that has all five. It runs when started by hand, by a `v*` tag, or on its [weekday schedule](#automatic-releases). A tag is for a new release only, because it runs the `release.yml` of the tagged commit; release an older commit through Actions. The infra tracker then pins the new digests, and once infra's `validate` passes the server deploys them: about 10 minutes.
- **Rollback.** Release an older commit (Actions → release, `commit=<sha>`); app and site go back together and stay there until someone releases again: a release of anything but the newest `main` pauses the schedule. First check the [rollback limits](#rollback-limits) and run the [promote check for a rollback](#promote-check-for-a-rollback).

**Migrations** are separate from the images. Write them by the [migration rules](../../packages/database/README.md#writing-a-migration).

- **Staging applies them on deploy**, through infra's `bin/insignia-migrate`, one by one before the new images start. The first refusal or error stops the deploy and the old containers keep running.
- **Production stays manual:** apply each one [by hand](#apply-a-migration-through-the-guarded-schema-owner), before or after the images as its notes say.
- **Marked `-- insignia:manual-apply`, or using `transaction:false`:** the staging deploy refuses these, and every later deploy waits. On staging, except for migration 88, which has its [own runbook](privacy-uninstall-window/README.md):
  1. Apply the file with the [commands below](#apply-a-migration-through-the-guarded-schema-owner), with `IMG` of the merged commit and `DB=insignia-staging-db-1`: first `migrate <rows> <last> --allow-manual --dry-run`, then without `--dry-run`. A `transaction:false` file is refused even then and needs its own procedure in its notes.
  2. Apply any separate grants file its notes name.
  3. Rerun the stopped deploy, as root on the host: `/srv/stacks/bin/infra-sync --only insignia staging`. Never `--all`: it redeploys every app on the host, production included.
  4. Do any "after the images" step its notes name.

**A rejected image.** A failed deploy puts the last good images back and lists the new ones in `/var/lib/infra/rejected/insignia-<env>`; the tracker never pins those again. First pause automatic releases, because the next one has new images and would bring the same fault back: `git push -f origin origin/main:refs/tags/release-hold`. If the cause was outside the images and is fixed, wait for the infra commit that pins the old images again (`back to last good images for`), then have root remove that file.

#### Automatic releases

On weekdays at 09:00 UTC the workflow releases the newest `main` by itself, but only when just Renovate's updates were merged since the last release. It then needs no promote check, because what that check compares can't have changed. Otherwise it prints one line that says what holds it back, and ends green. All of this must hold:

- The Git tag `stable` is an ancestor of `main`, and Renovate is the only author and co-author since then.
- Only dependency files changed (`AUTO_PATHS` in the workflow): manifests, the pnpm lockfile, Dockerfiles, workflows and the Node pins. So a migration, a release profile, a Shopify Function input, a Wasm pin or any source file waits for a person.
- pg-boss, pg, kysely, `@shopify/shopify-api` and the Node major are the same, every check on the commit is green, and its five images exist.
- The Git tag `release-hold` doesn't exist. A manual release of anything but the newest `main` sets it, and a manual release of the newest `main` removes it. To pause by hand: `git push -f origin origin/main:refs/tags/release-hold`.

Automatic releases aren't recorded in [Deployed identities](../../docs/delivery/state.md#deployed-identities). Before a rollback, take the previous commit from the runs of [release.yml](../../.github/workflows/release.yml).

### Promote to production

Every release by hand needs this check. [promote-check.mts](../../scripts/release/promote-check.mts) is read-only and promotes nothing. For one commit it checks that all five images exist, that production's ledger has exactly the commit's migrations, that the queue schema matches, and that the release profile exists and belongs to the production app. When all pass it prints the pins the release should produce. Otherwise it exits 1 and lists every mismatch.

1. On the production host, read the ledger and queue version. Copy both files to where you run step 2.
   ```sh
   docker exec -e PGOPTIONS='-c default_transaction_read_only=on' insignia-prod-db-1 \
     psql -X -At -v ON_ERROR_STOP=1 -U insignia -d insignia -c 'SELECT version FROM schema_migrations ORDER BY version' > ~/prod-ledger.txt
   docker exec -e PGOPTIONS='-c default_transaction_read_only=on' insignia-prod-db-1 \
     psql -X -At -v ON_ERROR_STOP=1 -U insignia -d insignia -c 'SELECT version FROM pgboss.version' > ~/prod-queue-version.txt
   ```
2. Run the check from a clean checkout of the commit (it refuses any other `HEAD`). `GHCR_TOKEN` is a GitHub token with only `read:packages`:
   ```sh
   git worktree add ../insignia-promote <commit> && cd ../insignia-promote
   corepack pnpm install --frozen-lockfile && corepack pnpm --filter '@insignia/worker^...' build
   GHCR_TOKEN=$(cat <read-only-token-file>) node scripts/release/promote-check.mts --commit <commit> \
     --release-profile <INSIGNIA_RELEASE_PROFILE> \
     --ledger ~/prod-ledger.txt --queue-version ~/prod-queue-version.txt
   ```
3. Apply the missing migrations that go before the images [through the guarded schema owner](#apply-a-migration-through-the-guarded-schema-owner), in the order printed, and repeat steps 1 and 2. A migration that goes after the images stays listed as `not applied`; then the check still exits 1 and prints no pins. That is right only when nothing else fails. The digests are in its `images` line.
4. Release: `gh workflow run release.yml -f commit=<commit>`. The infra tracker writes the pins, and once infra's `validate` passes on that commit the server restarts production on them: about 10 minutes. Don't edit the pins by hand.
5. Apply the migrations that go after the images.
6. Verify: compare the pins the tracker wrote with the checked digests, read back the running images and the Shopify Active version, and record them in [Deployed identities](../../docs/delivery/state.md#deployed-identities).

#### Promote check for a rollback

Additive migrations stay applied when images roll back, so the `production ledger` line normally fails with `applied but not in this commit: …`. The rollback may go on only when:

- every migration it lists may stay applied under the [rollback limits](#rollback-limits), with the steps in its row done;
- the line does not also say `not applied`;
- every other line passes.

### Activate a production Shopify version

The [operating model](../../docs/delivery/operating-model.md#effective-resource-scope) says who may do this and names the versions that must never be released. Record the basis first; it covers going back to the current Active version too. Take the candidate's identities from its release binding, and those of the Active version and its rollback from [Deployed identities](../../docs/delivery/state.md#deployed-identities).

To read the rollback to Staging 15 back: `maxLineFlags` 0, `moduleHash` `912c95ae…`, theme asset version `01a299c7-fb0c-7b10-9719-bd0208dae0d7` with 22 assets (`6528984c`), Functions `75db1b4c` (API 2026-10) with modules `45533d90…` / `b4a9ec5e…`, [infra #92](https://github.com/Optidigi/infra/pull/92). Once production runs a later image than `3ee3ab1d`, Staging 15 no longer works: fix forward until a next version is Active and Staging 21b is its rollback.

**Before activating:**
1. Release the images that carry the binding to `:stable` under the current profile ([Promote to production](#promote-to-production)), and read production back.
2. Run the promote check with `--release-profile <candidate profile>`. Its `release profile` line must name the candidate version.
3. Open the infra PR that changes only `INSIGNIA_RELEASE_PROFILE` in `apps/insignia/prod.env` to exactly the checked value. Get an independent review, but don't merge it yet.
4. Have the storefront passwords of the production development stores (read from each store's admin, never stored) and access to a USD production store.

**Activate:**
1. Release the checked candidate exactly once. Without `--allow-updates`, Shopify CLI refuses a non-interactive release that changes extensions:
   ```sh
   shopify app release --config shopify.app.prod.toml --version "$CANDIDATE_VERSION_TAG" --allow-updates
   ```
2. Read Shopify back through App Management: the candidate is the sole Active version, the version count is unchanged, and the Active module config matches the candidate's `moduleHash`. If this fails, don't merge the infra PR; roll back.
3. Merge the infra PR at once. Once infra's `validate` passes, infra-sync recreates web with the new profile. [Signing pauses](#signing-pause) only when the versions differ in something the store check compares.

`INSIGNIA_SHOPIFY_RELEASE_HOLD=1` in infra's `prod.env` pauses signing and purchase processing around a switch, when you need that. Infra's [README](https://github.com/Optidigi/infra#readme) says how to set and clear it.

**Verify:**
- `/var/lib/infra/last-sync.json` on the host shows the infra commit with an empty `failed`. The containers can be healthy before that.
- Web runs the candidate profile and all services are healthy, without restarts and without warn or error lines.
- The storefront serves the candidate's theme asset version, and every served asset equals the candidate package's.
- On the production development stores, a USD and an NL/EUR test cart reach checkout at the quoted total. One NL/EUR test order may be paid with the test payment method; its purchase must be recorded.
- Record the activation in [Deployed identities](../../docs/delivery/state.md#deployed-identities).

**Rollback:**
- **Shopify and profile.** To a profile with a lower `maxLineFlags`, change the profile first and release the previous Shopify version at once after it. In the other order the server keeps signing sets that the restored Functions refuse. To Staging 15: revert [infra #99](https://github.com/Optidigi/infra/pull/99) with the current image pins, then run `shopify app release --config shopify.app.prod.toml --version prod-staging15-6528984c-20261221 --allow-updates`.
- **What shoppers lose on Staging 15.** Its theme and Functions refuse carts signed with flags 1 until the customer renews them, and in currencies other than USD and EUR customizing doesn't work. So count the sets first ([rollback limits](#rollback-limits)) and prefer fixing forward.
- **Server.** To the commit in [Deployed identities](../../docs/delivery/state.md#deployed-identities), which runs the same profile. The oldest one possible is `c9e8f718`, which doesn't know Staging 21b: first put the profile and Shopify back on Staging 15.

  | Image | `c83c37b91dda1e73e61504714cf9dd8b56e15a9a` (current rollback) | `c9e8f7183345c69ea938c7c0d767a825443048a2` (only after Staging 15 is back) |
  | --- | --- | --- |
  | Web | `sha256:163c0aa7256c660d9055757dafc9ff996cdd67822a2e2171ebf71e5857a50482` | `sha256:f962425e15adda88982a1d1b24b18d0374fd3f022017192e68be8a056a30d671` |
  | Worker and signer | `sha256:e593ea4371a425706b186e0c88e105e6cd562e275244b8f1483cf8afa279d222` | `sha256:2d06ee97da3abc2ebd7266cbe631a4b563411bfb73d1c6822aa128e7d34cf31a` |
  | Monitor | `sha256:61e5fd79cc434db17d7338356964935cc98fcf814e61169d9d76376426b42618` | `sha256:34ed32cc5b1ef1af55e8c8aaf28920419bf1e227f28ce6729842d87c0c7e6699` |
  | Host inspector | `sha256:af01c45059f8e3a3e9e5d880ab731ee9d99ed6c593379f57e2f54c69d92dfa60` | `sha256:e8ac7e57e9523bee20733cdc3b5ef588b279ab0ff533a184e0b3f184aceebde0` |
  | Site | `sha256:8a5f4ece2465c232e7296411890fb9aa7beefe9a5be08cc8ce102f6768fbe967` | `sha256:5c6641327ec7eecd738732b7c1f1753bf86894c811f884474a16defc49bb0b23` |

- **Read the rollback back:** the previous version is the sole Active one, the version count is unchanged, web runs the restored profile, and web and worker are healthy.

## Apply a migration through the guarded schema owner

Staging applies migrations by itself on deploy; production applies each one by hand ([which, and when](#release-channels)), after a dry run on an isolated restore of its checkpoint. Applied migrations are immutable.

- **Schema owner.** The database role `insignia`. `psql` inside the `db` container connects as it over the local socket, so no password is read, typed or printed. Never apply a migration as a runtime role.
- **Migrator.** `scripts/operations/guarded-migration.mts`, in the operations image `insignia-heartbeat`. It prints the SQL of the **next** migration only, in one transaction with a `lock_timeout` of 5 seconds. You pass the ledger you expect: its row count and last version. Any difference, or any failure, leaves nothing applied. It refuses a migration that is older than one already applied: give it a new timestamp.

**From the image**, on the operator machine. Use the image of the commit being deployed, or of the newest commit before it that has images. [Pull it](#image-custody-ghcr) first when the host doesn't have it.

```sh
IMG=ghcr.io/optidigi/insignia-heartbeat:sha-<commit>
DB=insignia-staging-db-1   # set it for every run: production is insignia-prod-db-1
# migrate <ledger rows before> <last version before> [--dry-run] [--allow-manual]
# psql runs only when the command succeeded; a pull failure or refused ledger stops before it.
migrate() { ssh -o BatchMode=yes prod "sql=\$(docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --entrypoint /srv/insignia/bin/node $IMG scripts/operations/guarded-migration.mts $*) && printf '%s\n' \"\$sql\" | docker exec -i $DB psql -X -U insignia -d insignia"; }
```

**From a checkout**, when the image is not on the host: a clean checkout of that commit, with only Node.

```sh
migrate() { local sql; sql=$(node scripts/operations/guarded-migration.mts "$@") && printf '%s\n' "$sql" | ssh -o BatchMode=yes prod "docker exec -i $DB psql -X -U insignia -d insignia"; }
```

1. **Baseline** (read-only, `SET default_transaction_read_only=on`): `SELECT count(*), max(version) FROM schema_migrations`, the ACL digests (the `digest|` lines of [state.sql](privacy-apply-2026-12/state.sql)), and the rows the migration touches.
2. **Checkpoint**, database only, in a private directory on the host:
   ```sh
   ssh -o BatchMode=yes prod 'umask 077; d=$HOME/tmp/insignia-<env>-checkpoint-<date>; mkdir -p "$d"
     docker exec <db container> pg_dump -U insignia -d insignia -Fc > "$d/pre-<version>.dump"
     sha256sum "$d/pre-<version>.dump"; docker exec -i <db container> pg_restore -l < "$d/pre-<version>.dump" | grep -c "TABLE DATA"'
   ```
   Delete it once the readback passes. Keep it if anything is off.
3. **Dry run** on the live database, rolled back: `migrate <rows> <last> --dry-run`. The row above `(1 row)` must still show the old count.
4. **Apply**, one migration per run, in order: `migrate <rows> <last>`. The row above `(1 row)` must show `<rows>+1` and the new version. Note the UTC time.
5. **Read back:** the new objects exist and are owned by `insignia`; the runtime roles' privileges match `packages/database/test/web-runtime-grants.test.ts`; the digests are unchanged unless its notes say otherwise; `docker logs --since <apply time> insignia-<env>-worker-1` shows no level 40 or 50 lines for at least a minute, except one [`schema_ledger_drift`](#worker-switches-and-triage).

On an existing installation, apply only the grants a migration names. Don't rerun old bootstrap grants over later ones.

### Notes for a new migration

Most migrations need none. One that needs steps beyond the commands above gets a short subsection here: before or after the images, the separate grants file, any `transaction:false` procedure, and the readback. Add its row to the [rollback limits](#rollback-limits) in the same PR. Once it is applied on staging and production, delete the steps and keep the row while a rollback target is older.

For a restored database that still needs an older migration, the steps are in Git: [up to 88](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/runbook-through-2026-12-19.md#applied-migrations), [89 and 90](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/delivery-2026-12-20.md#migration-89-on-staging-and-production), [94 to 97](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/delivery-2026-12-23.md#migrations-94-to-97), and the [rollback rows up to 97](https://github.com/optidigi/insignia/blob/6d12e18b5/deployment/m5-runtime/README.md#rollback-limits). Migration 88 starts irreversible shop erasures and has its [own runbook](privacy-uninstall-window/README.md).

## Upgrade the queue schema from 48 to 49

Both environments run queue schema 49 (pg-boss 12.42.1). Web and worker never migrate the queue, and each accepts exactly one schema: with another one the worker exits at start and web answers webhooks and buyer artwork with 503. A later pg-boss release that changes the schema needs its own reviewed SQL in [install-queue.mts](../../scripts/database/install-queue.mts). The schema owner applies that right before the new images start, while nothing else can restart the old ones. The [procedure used for 49](https://github.com/optidigi/insignia/blob/6d12e18b5/deployment/m5-runtime/README.md#upgrade-the-queue-schema-from-48-to-49), with its abort and rollback, is the example to follow. [queue-acl.sql](queue-acl.sql) lists the grants to compare before and after.

### Restore an archive taken on queue 48

Before web and worker start on a restored database that is still on 48, upgrade it. Print the SQL from a clean checkout; printing needs no database:

```sh
corepack pnpm install --frozen-lockfile && corepack pnpm --filter '@insignia/worker...' build
node scripts/database/install-queue.mts --print-upgrade-from-48 > queue-49.sql
echo 'd523d0122fca0482868f1ca2c6bc8eb4715df5a7420c507e628e66738a04454f  queue-49.sql' | sha256sum --check
psql -X -v ON_ERROR_STOP=1 -U insignia -d <restored database> < queue-49.sql
```

The last version shown is 49. It is one transaction: any failure leaves nothing applied.

## Recovery

- **A failed release needs no database restore.** Leave the live database as it is and [roll the images back](#rollback-limits) or fix forward. A failed deploy tries the last good images by itself. If those fail too, it stops and keeps its dump.
- **Before you stop or restore anything,** settle what is still open: unfinished publishes, orders and key runs. Never repeat an effect whose result is unknown before you have read it back.
- **If the live database can't be read,** no procedure covers it: stop and ask the owner.

### Restore the production database

A last resort. Follow [database-restore](database-restore/README.md). It says what is lost for good, and repeats every erasure and expiry since the copy. **Never** put a copy in service without that.

**The copies that exist.** Every production deploy first dumps the database to `/srv/data/insignia/prod/_snapshots/db-<UTC time>.dump`. Only root can read that folder, infra keeps the newest three, and they are on the same volume as the database. A dump has no artwork files. Staging's are in `/srv/data/insignia/staging/_checkpoints`, before a migration only. Keep `AUTO_RESTORE_DB_SNAPSHOT=0` in infra's `prod.env`: otherwise a failed deploy restores a dump by itself and skips every step above.

To only look inside a copy, do steps 1 and 4 of that procedure: they build it beside the live database and stop nothing. It can hold data of people who were erased since, so delete it when you are done, within 7 days: `docker exec "$DB" dropdb -U insignia "$COPY"` and `rm -rf "$W"`.

## Credential rotation procedure

For database passwords, storage and provider credentials. Signing keys have [their own procedure](#signing-wrapping-key-kek-custody). Local rehearsals don't rotate a deployed credential.

1. List every consumer: web, worker, signer, inspector, backup, monitor and recovery tools. Check in the [operating model](../../docs/delivery/operating-model.md#effective-resource-scope) that the change is covered.
2. Create the new credential privately and test each consumer with it against an isolated target.
3. Put it in infra's encrypted secrets and let infra deploy. Check that each consumer makes a new connection with it and has only its own rights.
4. Prove that the old credential is refused, then remove its copies.
