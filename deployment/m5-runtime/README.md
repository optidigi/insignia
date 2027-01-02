# Production runbook

[Optidigi/infra](https://github.com/Optidigi/infra/tree/main/apps/insignia) owns the live Compose file, image pins, settings and secrets. This runbook owns Insignia's own procedures on top of it. [Delivery state](../../docs/delivery/state.md#deployed-identities) records what runs now, and the [operating model](../../docs/delivery/operating-model.md#effective-resource-scope) says who may do what.

| You need to | Go to |
| --- | --- |
| Release to production | [Promote to production](#promote-to-production) |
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

- **Configuration.** `/srv/stacks` on the host is a read-only checkout of infra's `validated` branch, which CI moves once `validate` passes on `main`; local edits are thrown away. The app is `/srv/stacks/apps/insignia/compose.yaml` with `prod.env` beside it. `infra-sync` runs every minute and calls `bin/deploy` for what changed.
- **Project.** `insignia-prod` runs `db`, `signer`, `web`, `worker`, `heartbeat` and `snapshot`. Containers are named `insignia-prod-<service>-1`.
- **Data.** `/srv/data/insignia/prod` with `postgres/`, `runtime-state/`, `monitor/` and `artwork-inspector/`. It is the LUKS2 volume `/dev/mapper/insignia`. Every bind uses `create_host_path: false`, so an unmounted volume stops container creation instead of creating empty folders.
- **Secrets.** `/srv/secrets/insignia/prod`: `app.env`, and `files/` for the profiles and keys. Infra keeps them encrypted under `secrets/insignia/`. Do not create substitute credentials.
- **Database.** Database and owner role `insignia`: `docker exec -it insignia-prod-db-1 psql -U insignia -d insignia`. It keeps the address `10.0.7.250` for the host inspector.
- **Artwork inspector.** A separate consumer with its own role and user unit, `insignia-prod-inspector.service`. Infra's `apps/insignia/install-inspector` installs its package from GHCR ([inspector README](../artwork-inspector/README.md)).
- **Artwork bucket.** `insignia-production` (EU), prefix `artwork`.
- **Compose by hand.** Deploys go through infra. When a step here needs Compose itself, run it as root exactly as `bin/deploy` does:
  ```sh
  export APP=insignia ENV=prod DATA_DIR=/srv/data/insignia/prod SECRETS_DIR=/srv/secrets/insignia/prod
  D=/srv/stacks/apps/insignia
  dc() { docker compose -p insignia-prod --project-directory "$D" -f "$D/compose.yaml" --env-file "$D/prod.env" --env-file "$SECRETS_DIR/app.env" "$@"; }
  ```
  Never print `dc config` without `-q`: it renders the secrets. Never run `down -v` or change the project name.
- **Shopify Admin API by hand.** Shopify accepts only `65.109.22.104/32` for both apps and the host prefers IPv6, so force IPv4 (`curl -4`).
- **Logs.** Web and worker write to the host's persistent journal, which survives container replacement: `journalctl CONTAINER_NAME=insignia-prod-web-1 --since '48 hours ago'`.

## Current state

[Delivery state](../../docs/delivery/state.md#deployed-identities) owns the live Shopify version, release profile, image digests and schema versions. Settings that matter here:

- **`INSIGNIA_STORE_SETUP_ENABLED=1`** in web: web sets up a new store's Functions and its first signing key by itself ([spec §6.2](../../docs/specification.md#62-function-installation-and-projections)). Any other value, or none, stops that.
- **`INSIGNIA_WORKER_HEALTH_HOST`** accepts only `127.0.0.1` (default) and `0.0.0.0`. The worker serves `/live`, `/ready` and `/metrics` on port 4301. Infra sets `0.0.0.0` and publishes it on the host's loopback only (`127.0.0.1:9464`) for the [heartbeat](../alerts/README.md#vps-producer-and-aggregate-sources). Never publish it on a public interface.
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
- **More than 32 lines or 10,000 customized items.** An image from before migration 122 can't read such a set or order.
  - **Sets** exist only under a profile with `maxLines` 64. To go back, first select a profile with `maxLines` 32 and wait three days, as above.
  - **Orders of more than 10,000 items** can come under any profile once the [Functions that read 64 lines](../../docs/architecture/CART-LINE-V3.md#limits) are live: the quantity isn't signed, so a shopper can raise it in the cart. The same goes for more than 32 order lines, when a discount splits lines. So before that Shopify version is released, migration 122 and web and worker images that have it must run.
  - Roll the worker back only after [release 37](#activate-a-production-shopify-version) is live again, and when all of these are 0:

  ```sql
  SELECT (SELECT count(*) FROM accepted_quotes WHERE customized_quantity > 10000) AS quotes,
    (SELECT count(*) FROM quote_authorization_sets WHERE jsonb_array_length(member_carriers) > 32) AS sets,
    (SELECT count(*) FROM (SELECT FROM purchase_lines GROUP BY purchase_id
      HAVING sum(quantity) > 10000 OR count(*) > 32) AS larger) AS orders;
  ```

**The server can go back to `5a8326e2`** (release 47) once web and worker run `prod-release47-15a81e94-20270101`: older images don't know `prod-release55-f5de6c5c-20270101`. It can go to `4cfe9c8d` (release 46) once production is [back on release 37](#activate-a-production-shopify-version) with its profile: older images don't know `prod-release47-15a81e94-20270101` either. No further: orders of more than 10,000 pieces are stored since 1 January. Once web and worker run the right profile, [release](#release-channels) the older commit. The migrations stay.

If a merged infra change fails to deploy, the server is back on its old settings but infra's `main` still has the bad ones, and every deploy tries them again: revert that pull request first.

What each earlier migration does to old images is in Git: [up to 108](https://github.com/optidigi/insignia/blob/ef49b91dfd761219ca7716644de2c6c2e96c78fd/deployment/m5-runtime/README.md#rollback-limits).

Every later rollback target has the first 108 migrations. Old images keep working on newer schemas except as listed. Migrate down only through the [guarded schema owner](#apply-a-migration-through-the-guarded-schema-owner), and only after the old images are back.

| Migration | Images from before it | Migrating down |
| --- | --- | --- |
| 109 usage events | Keep working, and send none. | Refuses once a store has an ID or a deletion waits: these rows are the only way to find a store in PostHog. Leave the tables in place. |
| 110 usage statistics switch | Ignore it, and **an image with 109 sends for stores that turned it off**: clear `POSTHOG_PROJECT_KEY` in web and worker first. | Refuses while a store has it off. |
| 111 Designer totals | Keep working, and count nothing. | Drops the days that weren't sent yet. |
| 112 features per store | Ignore them: every store has what its plan gives. | Refuses while a store has an exception or a change is on record. |
| 113 monitor reads Shopify failures | Keep working. | First remove `aggregateFiles.shopify` from the heartbeat's configuration. Otherwise the signal becomes unknown, which mails, also with an older `snapshot`. |
| 114 dashboard | Ignore it, but **a web image from before the dashboard has no program for its service**: take `dashboard` out of `COMPOSE_PROFILES` first. | Stop the dashboard first: it can't show anything without it. |
| 115 dashboard analytics | Keep working. Apply it before a newer web image: without it Home, Merchants and Analytics fail. | First an older web image, for the same reason. |
| 116 development stores | Keep working, and know only the stores we marked: erased test stores count as merchants again. Apply it before newer images: without it the dashboard fails and no usage event is sent. | First older images, for the same reason. Refuses once an erased store is known as a test store: nothing else remembers that. |
| 117 cost of a plan | Keep working, but an older web image doesn't update `paid` when a plan changes. Apply it before the new images: without it web saves no plans and the dashboard's stores fail. | First older web images, for the same reason. The costs are read from Shopify again. |
| 118 stores we wrote to | Keep working, but an older dashboard fails on pages that list a "sent" line. Apply it before a newer web image: without it "I've sent it" fails. | First an older web image. Refuses once such a line exists. |
| 119 worker reads features per store | Keep working. Apply it before a newer worker image: without it the worker's usage events and error reports are lost (`usage_events_failed`). | First older images, for the same reason. |
| 120 share of stores | Keep working. **Once a feature went to a share, go back only to an image that has 120**: older ones take the feature from every store that has it by the share or as our test store, and their dashboard fails on System, whose list names the share, and when that feature is changed. Apply it before newer images: without it no Designer opens and nothing can be bought or published. | First older images, for the same reason. Refuses while a feature has a share. |
| 121 groups, giving to many stores, pause | Keep working, and leave groups alone. What was given to many stores are ordinary exceptions, so those stay. **They don't know a pause: while a feature is paused, an older image gives it back at once to every store that had it by us.** First [end the pause](#before-going-back-to-an-image-without-121). Once a feature was ever paused, an older dashboard also fails on System and on the handled problems of Live, whose lists name the pause. Apply it before newer images: without it no Designer opens and nothing can be bought or published. | First older images, for the same reason. Refuses while a feature is paused, while there is a group, and once the log names a pause or has a change of chosen stores, which has no reason. |
| 122 larger orders | Keep working while no set or order has more than 32 lines or 10,000 customized items ([count them](#rollback-limits)). Apply it, and run web and worker images that have it, before the Shopify version whose Functions read 64 lines. | First release 37's profile and Shopify version. Refuses once a larger order or set is stored. |
| 123 visitors of the website | Keep working, but an older web image stores no answers and **an older worker deletes nobody who withdrew**: [see to that](#the-websites-statistics-off-or-an-older-worker). Apply it before newer images: without it the worker logs `VISITOR_DELETION_UNAVAILABLE`, and a yes to cookies on the website isn't stored. | First older images. Refuses once someone said yes: the rows are the proof, and the only way to find those visitors in PostHog. |
| 124 plan history | Keep working, and their plan changes are kept too: the database adds them. A store that returns within a day with the same plan is counted again up to a day later. They don't keep until when a store pays nor why it left, so a store that goes on paying can still be listed as stopping until a newer image sees it. **First the [privacy page](https://insigniacustomizer.com/privacy) has to say what is kept:** the migration starts keeping it at once. Then apply it before newer images: without it web saves no plans and the dashboard can't show them. | First older images, for the same reason. Refuses once a plan changed or a reason is known: nothing else has the income of the past. |
| 125 monitor and website visitors | Keep working. Before or after the images: without it the monitor leaves out [website visitors](../alerts/README.md#aggregate-sources) that are deleted too late. | Any time; they are left out again. |
| 126 included product in one column | Keep working. Apply it before newer images: without it a store whose product only an older image stored loses that choice. **Right before going back to an older image,** also every later time, run `UPDATE merchant_preferences SET free_product_id=NULL, free_product_generation=NULL WHERE free_product_id IS NOT NULL`. Otherwise a store sells the product that an older image stored last, not the one chosen since. Going forward again needs nothing: older images write both columns. | Any time; the product is in both columns again. |

#### The website's statistics off, or an older worker

Who withdrew has to be deleted in PostHog within 30 days, whatever we run.

- **Off:** remove the repository variable `PUBLIC_STATISTICS_KEY` and release the site. Keep the worker, `POSTHOG_SITE_PROJECT_ID` and `POSTHOG_DELETION_KEY`. The cookie question is gone then, so nobody can withdraw there. If it stays off, delete everyone: `UPDATE site_visitors SET delete_at=now() WHERE deleted_at IS NULL`. Remove `POSTHOG_SITE_PROJECT_ID`, not the key, once `SELECT count(*) FROM site_visitors WHERE deleted_at IS NULL` is 0.
- **Older web image:** it can't store a withdrawal, so remove the variable and release the site too. Nobody is followed then. An answer that was missed in between stays in the visitor's browser, and arrives on their first visit after both are back. If that takes more than three weeks, delete everyone as above.
- **Older worker:** nothing is lost, the rows wait. If a newer one isn't back within three weeks, delete by hand: in PostHog, Persons, search each `visitor_id` of `SELECT visitor_id FROM site_visitors WHERE deleted_at IS NULL AND delete_at < now()`, and delete the person with events and recordings. Then `UPDATE site_visitors SET deleted_at=now() WHERE visitor_id='<number>'`.

#### Before going back to an image without 121

As the schema owner: `SELECT feature FROM feature_settings WHERE paused`. No row: nothing to do. Otherwise, for each feature, in the dashboard while the newer images still run:

- **Stores may have it again:** resume it.
- **They may not:** set who gets it to "Only the plan", and take it back from every store that was given it. The pause itself can stay. This forgets who had it, so first keep the answer of `SELECT shop_id, ends_at FROM store_exceptions WHERE name = '<feature>' AND allowed AND (ends_at IS NULL OR ends_at > now())`; afterwards it must have no row.

If the new dashboard itself is why you go back, do the same as the schema owner: `UPDATE feature_settings SET paused = false WHERE feature = '<feature>'` to resume, or else `UPDATE feature_settings SET audience = 'plan', share = NULL WHERE feature = '<feature>'` and `DELETE FROM store_exceptions WHERE name = '<feature>' AND allowed`.

## Production artifact custody

- The host runs images pinned by digest from private GHCR ([image custody](#image-custody-ghcr)). Infra removes unused images after each sync. The host holds no mutable checkout.
- Keep CI downloads, build tools, Shopify packages, receipts and recovery material off the host. Remove a temporary file once its operation is done.
- Release only images that CI built and checked for that exact source. To load an archive by hand, verify its checksum and source, stream it with `ssh prod docker image load < "$verified_archive"`, and compare the loaded manifest digest. The image check in CI prints the manifest digest, while some Docker hosts show the image-config digest: compare like with like, and never substitute a mutable tag.
- Leave images and services outside the Insignia projects alone.

## Deploy next

**Server images:** production follows `:stable` ([release channels](#release-channels)).

**Theme or other app-version change.** Release the server images first under the current profile, unless [delivery state](../../docs/delivery/state.md) gives another order. Then:

1. Create the candidate once, inactive (`shopify app deploy --config <toml> --no-build --no-release`), from the frozen package of the current profile. Shopify CLI refuses a version message over 200 characters. Replace only the changed files. Theme assets come from the CI build of the source (artifact `m1-001-foundation-<sha>`, kept by that commit's merge-group run). Functions keep their frozen package bytes unless a Function change is authorized.

   **Production has its own Function UIDs.** The `uid` in `extensions/insignia-cart-*/shopify.extension.toml` is the test app's. In a production package, use transform `c56038d4-146a-405e-b47d-a055249eeeb3` and validation `552059da-2dc1-47f8-8fc0-14a5ccb6f665`. The theme's `uid` is the same for both apps. With another `uid`, Shopify creates a new Function registration, and releasing that version removes the one that every store's cart transform and validation belong to. Compare each `uid` with the live version's identifier before you create the candidate.

   **The theme's manifest is the native one.** `extensions/insignia-theme/shopify.extension.toml` in this repository is for local preview. Keep the package's own manifest, Function targets and `.shopify/project.json`; copy blocks, snippets, locales and CI assets into it, and leave out cached deploy bundles.

   **The order card is built, not copied.** `--no-build` takes `extensions/insignia-order-card/dist/insignia-order-card.js` from the package, and `dist/` is not in Git. For each version whose card changed:
   - Make a folder from the source commit with only `extensions/insignia-order-card`, the app's TOML, `package.json`, the lockfile and the workspace file.
   - Run `pnpm install --frozen-lockfile --ignore-scripts --filter @insignia/order-card`, then `shopify app build --config <toml> --skip-dependencies-installation` with the pinned CLI.
   - Do this twice in separate folders. The two `.js` files must be equal; only the `.js.map` differs.
   - Put the extension with this `dist/` in the package, with its `node_modules` reachable. After creating the candidate, compare the file with `.shopify/deploy-bundle/<card uid>/dist/insignia-order-card.js`.
2. Read the candidate back through App Management: one new version, still inactive; the Active version unchanged; the same module registrations (uuid and identifier) in both versions, plus one for the order card in an app's first version with it; only the expected modules changed. Unchanged Functions keep identical config, `module_wasm_size_bytes` included. Record the binding's `moduleHash` ([method](#adding-a-release-profile)).
3. Bind it while it is inactive, in a PR from a `release/` branch, so CI keeps the qualified archives. It holds one release profile entry and one binding file ([steps](#adding-a-release-profile)).
4. Let the binding reach the running images. The new profile stays unused until production selects it.
5. Release the candidate with exactly one `app release`, then switch `INSIGNIA_RELEASE_PROFILE` for web in one infra change. On production, follow [Activate a production Shopify version](#activate-a-production-shopify-version).
6. Check that a store gets a signed price and that the worker matches its order.

### Adding a release profile

[`runtime-release-profile.ts`](../../packages/shopify/src/runtime-release-profile.ts) lists production's running, next and rollback releases and the newest one of the test app "Insignia Staging", with what the [store check](../../docs/specification.md#store-check) expects of a store. There is no default. For a new version, in one PR:

- Add an entry, as the first of its app: `name` (production: the version tag; test app: `staging-` plus the version tag), `activeVersionRef` (the version's ID), `functions` (the Function build it runs), `app` and `maxLineFlags` (the highest header `flags` its Functions accept: 1 for [signed base prices](../../docs/architecture/CART-LINE-V3.md#other-countries-at-the-same-garment-price), 3 also for [company prices](../../docs/architecture/CART-LINE-V3.md#company-prices)) and `maxLines` (the customized lines its Functions accept: 32, or 64 with 500,000 items per line, [limits](../../docs/architecture/CART-LINE-V3.md#limits)).
- Add `<version tag>-release-binding.json` here, with the readback of the inactive version. `scripts/release/profiles.test.mts` fails unless every entry has its binding file and the two agree.
- Only for a new Function build: add its constant in the same file (source commit, API version, input-query hashes) and the header flags and lines it reads in `profiles.test.mts`. `CURRENT_FUNCTION_BUILD` in [`profiles.mts`](../../scripts/release/profiles.mts) always describes the current source.
- Only for other scopes: change `REQUIRED_SCOPES` in the same file. All profiles share it, so a scope that a running version doesn't request yet stops signing for its stores.
- Delete the entry and binding file of a production release that is no longer running or its rollback, and of the test app's previous one.

A binding's `moduleHash` is the SHA-256 of the canonical JSON (keys sorted at every level, no whitespace) of one object built from the version's App Management modules (`appVersionByTag(...).appModuleVersions`): each key is `<handle>|<specification.identifier>` and each value is `{"uuid": registrationUuid, "userIdentifier": registrationId, "config": config}`.

### Signing pause

Creating the candidate changes nothing at runtime. In step 5 signing and publishing stop only when the two versions differ in the Functions' API version or a required scope ([store check](../../docs/specification.md#store-check)). Then they wait until the app version and the running profile agree, about a minute in either order. Prices that are already signed keep working and orders are still matched.

## Owners' dashboard

What it does: [spec §13.4](../../docs/specification.md#134-the-owners-dashboard). It is the service `dashboard` in infra's Compose file, from the web image, with `/srv/insignia/web/dashboard/server/entry.mjs` as its program. The Compose profile `dashboard` turns it on.

**Turning it on:**

1. Migrations up to 124, and a web image that has the dashboard.
2. Its role, as the schema owner. Run the file again whenever it changes; it keeps the password.
   ```sh
   ssh -o BatchMode=yes prod "docker exec -i insignia-prod-db-1 psql -X -v ON_ERROR_STOP=1 -U insignia -d insignia" < scripts/database/dashboard-role.sql
   ```
   Then set the password with `\password insignia_dashboard` in an interactive `psql`, so that no log or history has it.
3. In infra's encrypted secrets, `DASHBOARD_DATABASE_URL` with that password.
4. The host under `access:` in infra's `platform/cloudflare/domains.yaml`, before the container starts.
5. Add `dashboard` to `COMPOSE_PROFILES`. Then log in once, and open the address in a private window: it must ask for a login. It says "Production" under the name Insignia; a strip "Not the real dashboard" on top means that `INSIGNIA_DASHBOARD_ORIGIN` is wrong.

| Setting | Value |
| --- | --- |
| `INSIGNIA_DASHBOARD_ACCESS_TEAM` | The team's Access domain, `<team>.cloudflareaccess.com` |
| `INSIGNIA_DASHBOARD_ACCESS_AUDIENCE` | The audience of the dashboard's own Access application |
| `INSIGNIA_DASHBOARD_OPERATORS` | The owners' addresses, separated by commas |
| `INSIGNIA_DASHBOARD_ORIGIN` | `https://<host>`, the only page that changes are accepted from. Only `https://dashboard.insigniacustomizer.com` counts as production |
| `DATABASE_URL` | The role above |
| `POSTHOG_ERRORS_KEY`, `POSTHOG_PROJECT_ID` | Optional: the [key for PostHog](#worker-switches-and-triage) and the project's number, for the errors, what shoppers do, and what everyone does on our own website |
| `POSTHOG_SITE_PROJECT_ID` | Optional: the number of PostHog's project Website, with the visitors of our website who allowed statistics. It is read with the same key. Without it the page Website shows everyone's numbers, and says that PostHog isn't connected where the visitors' would be |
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

**Product presence** (`INSIGNIA_PRODUCT_PRESENCE_SWEEP`, on by default, `off` disables). Marks setups whose product was deleted in Shopify, and logs `product_presence` with a count. `PRODUCT_PRESENCE_UNAVAILABLE` (`queue_job_rejected`) is a failed read of one shop: nothing is written, and it is tried again after an hour. No answer from Shopify or a refused token (401) is a warning the first time and an error the second.

**Usage events** ([spec §13.3](../../docs/specification.md#133-usage-events)). Off without `POSTHOG_PROJECT_KEY`. Before you switch them off, or go back to a worker without the hourly pulse, [end its watch](../alerts/README.md#a-pulse-through-posthog). To switch on:

1. The privacy texts are live, and the owner has checked again whether merchants need 30 days' notice.
2. A PostHog project in the EU for production only, with **Discard client IP data** on; otherwise it stores our server's address with each event. Turn error tracking on there, with a monthly spending limit for it.
3. Migrations 109 to 113, 116 and 119 to 121, then the images. Without 109 or 111 the worker logs `ANALYTICS_DELETION_UNAVAILABLE` or `DESIGNER_DAYS_UNAVAILABLE` every minute, also without a key; without 110 web can't read store preferences, and without 112, 120 or 121 no Designer opens and nothing can be bought or published. Mark our own stores as test stores in the dashboard. 113 is only for the [monitor's signal about Shopify](../alerts/README.md#aggregate-sources), which works without PostHog.
4. The settings below. The API key goes into infra's encrypted secrets as `POSTHOG_API_KEY`, the rest into its `apps/insignia/prod.env`. Recreate the worker first or web and worker together, because a worker without the project key deletes finished days of Designer use unsent.
5. With a test store of our own on the app version whose Designer reports use:
   - Open the Designer on a product page. Shopify's proxy must pass `X-Insignia-Usage: 2` on the configuration answer, and an empty 204 on `POST …/v1/usage`.
   - Turn its statistics off on its page in the dashboard, with the deletion in PostHog. A day later its persons disappear from PostHog, and days after that its events and the row.

| Setting | Where | Value |
| --- | --- | --- |
| `POSTHOG_PROJECT_KEY` | web, worker | The project's key for sending events. It can't read, but keep it private: whoever has it can put errors and events among the stores'. That is why the website, whose key is public, has a project of its own |
| `POSTHOG_HOST` | web, worker | Only when it isn't `https://eu.i.posthog.com` |
| `INSIGNIA_COMMIT` | web, worker | Don't set it: each image carries its own commit, which events report as the app version. `unknown` means it was built without one |
| `POSTHOG_PROJECT_ID` | worker | The project's number |
| `POSTHOG_DELETION_KEY` | worker | The API key of PostHog's service account "Insignia production", for both projects, App and Website, with all permissions, so that later uses need no new key (owner, 29 December). It needs at least `person:read`, `person:write`, `session_recording:write`, `error_tracking:read` and `query:read`; the dashboard reads the errors, the Designer's daily totals and the website's statistics with the same one. Make it in PostHog under a [service account](https://posthog.com/docs/api), so it keeps working when a person leaves, or else as a personal key. Never in web |
| `POSTHOG_SITE_PROJECT_ID` | worker | The number of the website's own project, in the same PostHog organization. Anyone can send with its public key below, and the limits are shared: a flood can stop the counting and the error reports, not the app |
| `PUBLIC_STATISTICS_KEY` | GitHub repository variable | The key of the website's own project for sending. It is built into the site, so a change needs a release. Without it the [website](../../docs/specification.md#the-website) asks and sends nothing |

- `store_plan_not_saved` (warn): the last known plan of a store wasn't stored, because migration 112, 117 or 124 or a grant is missing, a Partner setting is malformed (logged once at start, without a store), or Shopify gave no answer. The next answer from Shopify tries again; a background look at that store returns after a day. Nothing else is affected.
- `uninstall_reason_not_saved` (warn): why a store left isn't known yet: Shopify gave no answer, or migration 124 or a grant is missing. It is asked again after 6 hours. `uninstall_reason_unknown` (warn): Shopify has a choice that we don't know, kept as "other". Compare [our list](../../apps/web/src/server/uninstall-reason.ts) with the reasons in the Partner Dashboard. The uninstall and the erasure don't wait for either.
- `development_store_not_saved` (warn): whether Shopify calls a store a development store wasn't stored: Shopify didn't say, or migration 116 or a grant is missing. The next time the app reads its installation it tries again. Nothing else is affected.
- `usage_events_failed` (warn, at most hourly per process) has the number of failures since the last line. A batch of up to 100 events that failed counts as one. Nothing else is affected.
- `usage_event_refused` (warn, with `usageEvent`, at most hourly per event and process): a page sent this event of ours with something in it that the server doesn't know, so it isn't counted. Expected shortly after a release, from pages that were already open; otherwise the page and [the list](../../packages/contracts/src/v1/usage-events.ts) differ. For a `site_…` event, a stranger can have sent it.
- `ANALYTICS_DELETION_UNAVAILABLE` (`queue_job_rejected`): an erased store is not deleted in PostHog yet. As an error: a setting is missing, the key was refused or migration 109 is not applied. As a warning: PostHog gives no answer. It is tried again after 5 minutes, later once a day. Keep both worker settings also when you stop sending events. What still waits: `SELECT * FROM analytics_deletions ORDER BY next_attempt_at`. A job normally takes 10 to 12 days. After 14 it counts in the monitor's [`overdueCount`](../alerts/README.md#aggregate-sources), which sends a mail.
- `VISITOR_DELETION_UNAVAILABLE` (`queue_job_rejected`): a visitor of the website who withdrew, or said yes 12 months ago, is not deleted in PostHog yet, for the same reasons (here migration 123 and `POSTHOG_SITE_PROJECT_ID`). It is tried again after an hour. What still waits: `SELECT * FROM site_visitors WHERE deleted_at IS NULL AND (withdrawn_at IS NOT NULL OR agreed_at < now() - interval '12 months')`. 14 days after the withdrawal, or after those 12 months, it counts in the same `overdueCount`, once migration 125 is applied.
- `site_visitors_not_found` (warn, with a count): PostHog knew fewer visitors than we asked it to delete. Normal for someone who left right after their yes, before anything was sent. If it is as high as the number of withdrawals, check that `POSTHOG_SITE_PROJECT_ID` is the project of `PUBLIC_STATISTICS_KEY`.
- **What arrived.** [`usage-arrivals.mts`](../../apps/dashboard/scripts/usage-arrivals.mts) compares the events and codes in our contracts with what PostHog has in both projects: what arrived and when last, what never did, and what we don't know. It only reads, and prints no key, store or visitor. It runs in the dashboard's container, which has the key, with the list of the release that is live. The time is optional; PostHog can need a few minutes before it shows an event, and a day in the Designer is sent after it ended. On the server, from a checkout:

  ```sh
  docker exec -i insignia-prod-dashboard-1 node --input-type=module-typescript - 2027-01-31T20:00:00Z < apps/dashboard/scripts/usage-arrivals.mts
  ```
- **Errors.** Sent for each: the time, the kind of error, our fixed codes, the place in our code, the app version, and where known the store's random ID, plan, features and whether it is a test store ([spec §13.3](../../docs/specification.md#133-usage-events)). A Designer crash is sent as an event of its own, at once and without any shopper ID; it isn't only in the daily totals. PostHog's error tracking groups errors by our own fingerprint. It stays the same in a later build, but a Designer crash gets a new one with each storefront release. The full error, with its message, is only in our own log: search it for the codes in the issue. To hear of a new one, set up [these alerts](../alerts/README.md#errors-from-posthog).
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
- `LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE` (`queue_job_rejected`, with `failureKind`): a page failed and is tried again after 5 minutes. No answer from Shopify or a refused token (401) is a warning for the first 10 minutes.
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
- Both Insignia routers (`insignia-web` and `insignia-uninstall-private`) carry the middleware `cloudflare-only@file`, which matches the TCP peer, so a client-supplied `X-Forwarded-For` can't satisfy it ([middlewares.yml](https://github.com/Optidigi/infra/blob/main/platform/traefik/dynamic/middlewares.yml)).
- The uninstall router keeps access logs and tracing off.

After a change in infra, check that a storefront app-proxy request succeeds and that the host answers no web request sent to its own address.

## Signing wrapping-key (KEK) custody

Signing keys don't expire ([spec §5.5](../../docs/specification.md#55-keyconfiguration-rollout)). Each private half is stored encrypted under one wrapping key (KEK), and only while its signing key is pending or active. Retiring, revoking or destroying a key erases it for good.

**The signer** (service `signer`, container `insignia-prod-signer-1`) is the only process that has the KEK. It runs the worker image with `node /srv/insignia/worker/dist/signer-main.js`, as `10101:1000`, on the `private` network.
- Web asks it for signatures over `/run/insignia/signer/signer.sock` (host: `/srv/data/insignia/prod/runtime-state/signer-socket`, mode 0710), which web mounts read-only.
- It logs one JSON line per request (`signer_sign`, `signer_provision`) and hourly counts, never key material.
- When it is down, quotes fail with a retryable 503 (`SignerUnavailable`).

**The KEK file.**
- **Host:** `/srv/secrets/insignia/prod/files/signing-wrap-keys.json`, which infra installs from `secrets/insignia/prod.files/signing-wrap-keys.json.sops`. A regular file, owner uid 10101, mode 0400, at most 4096 bytes.
- **Container:** mounted read-only at `/run/insignia/signing-wrap-keys.json`. The signer refuses a symlink, another owner, or any mode other than 0400 and 0600.
- **Format** (1 to 4 keys). `currentKeyId` seals new envelopes; the others only open envelopes during a replacement.
  ```json
  {"version":1,"currentKeyId":"signing-20261111","keys":{"signing-20261111":"<base64 of exactly 32 random bytes>"}}
  ```
- **Backup:** infra's encrypted file is the source. Never put it in a database backup, so that an opened backup alone never yields a private key. Losing it costs availability only: rotate every shop to a new key under a new KEK.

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

- **`:main`.** Image custody moves it to the newest commit whose five images all exist. Nothing is deployed from it.
- **Production (`:stable`).** [release.yml](../../.github/workflows/release.yml) tags the five images of one commit as `:stable`, without a rebuild, and moves the Git tag `stable`. For a commit without a full set it takes the newest earlier one that has all five. It runs when started by hand, by a `v*` tag, or on its [weekday schedule](#automatic-releases). A tag is for a new release only, because it runs the `release.yml` of the tagged commit; release an older commit through Actions. The infra tracker then pins the new digests, and once infra's `validate` passes the server deploys them: about 10 minutes.
- **Rollback.** Release an older commit (Actions → release, `commit=<sha>`); app and site go back together and stay there until someone releases again: a release of anything but the newest `main` pauses the schedule. First check the [rollback limits](#rollback-limits) and run the [promote check for a rollback](#promote-check-for-a-rollback).

**Migrations** are separate from the images. Write them by the [migration rules](../../packages/database/README.md#writing-a-migration), and apply each one [by hand](#apply-a-migration-through-the-guarded-schema-owner), before or after the images as its notes say. The migrator refuses two kinds:

- **Marked `-- insignia:manual-apply`:** its [notes](#notes-for-a-new-migration) have extra steps. Read them, then add `--allow-manual`.
- **`transaction:false`:** always refused. It needs its own procedure in its notes.

**A rejected image.** A failed deploy puts the last good images back and lists the new ones in `/var/lib/infra/rejected/insignia-prod`; the tracker never pins those again. First pause automatic releases, because the next one has new images and would bring the same fault back: `git push -f origin origin/main:refs/tags/release-hold`. If the cause was outside the images and is fixed, wait for the infra commit that pins the old images again (`back to last good images for`), then have root remove that file.

#### Automatic releases

On weekdays at 09:00 UTC the workflow releases the newest `main` by itself, but only when just Renovate's updates were merged since the last release. It then needs no promote check, because what that check compares can't have changed. Otherwise it prints one line that says what holds it back, and ends green. All of this must hold:

- The Git tag `stable` is an ancestor of `main`, and Renovate is the only author and co-author since then.
- Only dependency files changed (`AUTO_PATHS` in the workflow): manifests, the pnpm lockfile, Dockerfiles, workflows and the Node pins. So a migration, a release profile, a Shopify Function input, a Wasm pin or any source file waits for a person.
- pg-boss, pg, kysely, `@shopify/shopify-api` and the Node major are the same, every check on the commit is green, and its five images exist.
- The Git tag `release-hold` must not exist. A manual release of anything but the newest `main` sets it, and a manual release of the newest `main` removes it. To pause by hand: `git push -f origin origin/main:refs/tags/release-hold`.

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

To read the rollback to release 47 back: `maxLineFlags` 3, `maxLines` 64 and the identities in [its binding](prod-release47-15a81e94-20270101-release-binding.json).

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
   Run it from the candidate's package with the order card's `node_modules` in place. Without them the CLI refuses before it releases anything ("Type reference for admin.order-details.block.render could not be found").
2. Read Shopify back through App Management: the candidate is the sole Active version, the version count is unchanged, and the Active module config matches the candidate's `moduleHash`. If this fails, don't merge the infra PR; roll back.
3. Merge the infra PR at once. Exception: with a higher `maxLineFlags` or `maxLines`, first wait until the new Functions run, which can take Shopify several minutes. Put a cart that only they accept in two stores before you activate, and merge as soon as both reach checkout. Once infra's `validate` passes, infra-sync recreates web with the new profile. [Signing pauses](#signing-pause) only when the versions differ in something the store check compares.

**Pausing around a switch, when you need that:** set `INSIGNIA_M7_BUYER_ENABLED=0` (signing) and `INSIGNIA_M8_PURCHASE_ENABLED=0` (purchase processing) in infra's `prod.env` and merge. Before you switch Shopify, wait until `/var/lib/infra/last-sync.json` names that commit with an empty `failed`, and check that web and worker run with 0. Until then a failed deploy goes back to the previous settings, with both at 1. Keep both at 0 until step 2 confirms the sole Active version and web runs the new profile, then set them back to 1 in a separate pull request.

**Verify:**
- `/var/lib/infra/last-sync.json` on the host shows the infra commit with an empty `failed`. The containers can be healthy before that.
- Web runs the candidate profile and all services are healthy, without restarts and without warn or error lines.
- The storefront serves the candidate's theme asset version, and every served asset equals the candidate package's.
- On the production development stores, a USD and an NL/EUR test cart reach checkout at the quoted total. One NL/EUR test order may be paid with the test payment method; its purchase must be recorded.
- Record the activation in [Deployed identities](../../docs/delivery/state.md#deployed-identities).

**Rollback:**
- **Shopify and profile.** To release 47, whose Functions and limits are the same, so either order works. From the Active version's package with the order card's `node_modules` in place, run `shopify app release --config shopify.app.prod.toml --version prod-release47-15a81e94-20270101 --allow-updates`. Then revert the infra pull request that selected `prod-release55-f5de6c5c-20270101`, with the current image pins, and wait until `/var/lib/infra/last-sync.json` names a commit that has it, with an empty `failed`, and web and worker run `prod-release47-15a81e94-20270101`. Also do this when the switch failed: a later sync would select the new profile again.
- **Further back, to release 37,** in this order, because its Functions refuse more than 32 customized lines or 10,000 pieces:
  1. Select `prod-release37-c8f1665a-20261230` in an infra pull request, with the current image pins, and wait for it in the same way.
  2. At once after that, run the command above with `--version prod-release37-c8f1665a-20261230`.

  A shopper with a larger cart can't check out any more and has to make it smaller. Going back with the images has [its own limits](#rollback-limits).
- **To a profile with a lower `maxLineFlags` or `maxLines`**, always change the profile first and release the previous Shopify version at once after it. In the other order the server keeps signing sets that the restored Functions refuse. A version without an extension that the Active one has also needs `--allow-deletes`.
- **Server.** See [Rollback limits](#rollback-limits).
- **Read the rollback back:** the previous version is the sole Active one, the version count is unchanged, web runs the restored profile, and web and worker are healthy.

## Apply a migration through the guarded schema owner

Each migration is applied to production by hand ([when](#release-channels)), after a dry run on an isolated restore of its checkpoint. Applied migrations are immutable.

- **Schema owner.** The database role `insignia`. `psql` inside the `db` container connects as it over the local socket, so no password is read, typed or printed. Never apply a migration as a runtime role.
- **Migrator.** `scripts/operations/guarded-migration.mts`, in the operations image `insignia-heartbeat`. It prints the SQL of the **next** migration only, in one transaction with a `lock_timeout` of 5 seconds. You pass the ledger you expect: its row count and last version. Any difference, or any failure, leaves nothing applied. It refuses a migration that is older than one already applied: give it a new timestamp.

**From the image**, on the operator machine. Use the image of the commit being deployed, or of the newest commit before it that has images. [Pull it](#image-custody-ghcr) first when the host doesn't have it.

```sh
IMG=ghcr.io/optidigi/insignia-heartbeat:sha-<commit>
DB=insignia-prod-db-1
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
   ssh -o BatchMode=yes prod 'umask 077; d=$HOME/tmp/insignia-prod-checkpoint-<date>; mkdir -p "$d"
     docker exec insignia-prod-db-1 pg_dump -U insignia -d insignia -Fc > "$d/pre-<version>.dump"
     sha256sum "$d/pre-<version>.dump"; docker exec -i insignia-prod-db-1 pg_restore -l < "$d/pre-<version>.dump" | grep -c "TABLE DATA"'
   ```
   Delete it once the readback passes. Keep it if anything is off.
3. **Dry run** on the live database, rolled back: `migrate <rows> <last> --dry-run`. The row above `(1 row)` must still show the old count.
4. **Apply**, one migration per run, in order: `migrate <rows> <last>`. The row above `(1 row)` must show `<rows>+1` and the new version. Note the UTC time.
5. **Read back:** the new objects exist and are owned by `insignia`; the runtime roles' privileges match `packages/database/test/web-runtime-grants.test.ts`; the digests are unchanged unless its notes say otherwise; `docker logs --since <apply time> insignia-prod-worker-1` shows no level 40 or 50 lines for at least a minute, except one [`schema_ledger_drift`](#worker-switches-and-triage).

On an existing installation, apply only the grants a migration names. Don't rerun old bootstrap grants over later ones.

### Notes for a new migration

Most migrations need none. One that needs steps beyond the commands above gets a short subsection here: before or after the images, the separate grants file, any `transaction:false` procedure, and the readback. Add its row to the [rollback limits](#rollback-limits) in the same PR. Once it is applied on production, delete the steps and keep the row while a rollback target is older.

For a restored database that still needs an older migration, the steps are in Git: [up to 88](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/runbook-through-2026-12-19.md#applied-migrations), [89 and 90](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/delivery-2026-12-20.md#migration-89-on-staging-and-production), [94 to 97](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/delivery-2026-12-23.md#migrations-94-to-97), and the [rollback rows up to 97](https://github.com/optidigi/insignia/blob/6d12e18b5/deployment/m5-runtime/README.md#rollback-limits). Migration 88 starts irreversible shop erasures and has its [own runbook](privacy-uninstall-window/README.md).

## Upgrade the queue schema from 48 to 49

Production runs queue schema 49 (pg-boss 12.42.1). Web and worker never migrate the queue, and each accepts exactly one schema: with another one the worker exits at start and web answers webhooks and buyer artwork with 503. A later pg-boss release that changes the schema needs its own reviewed SQL in [install-queue.mts](../../scripts/database/install-queue.mts). The schema owner applies that right before the new images start, while nothing else can restart the old ones. The [procedure used for 49](https://github.com/optidigi/insignia/blob/6d12e18b5/deployment/m5-runtime/README.md#upgrade-the-queue-schema-from-48-to-49), with its abort and rollback, is the example to follow. [queue-acl.sql](queue-acl.sql) lists the grants to compare before and after.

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

**The copies that exist.** Every production deploy first dumps the database to `/srv/data/insignia/prod/_snapshots/db-<UTC time>.dump`. Only root can read that folder, infra keeps the newest three, and they are on the same volume as the database. A dump has no artwork files. Keep `AUTO_RESTORE_DB_SNAPSHOT=0` in infra's `prod.env`: otherwise a failed deploy restores a dump by itself and skips every step above.

To only look inside a copy, do steps 1 and 4 of that procedure: they build it beside the live database and stop nothing. It can hold data of people who were erased since, so delete it when you are done, within 7 days: `docker exec "$DB" dropdb -U insignia "$COPY"` and `rm -rf "$W"`.

## Credential rotation procedure

For database passwords, storage and provider credentials. Signing keys have [their own procedure](#signing-wrapping-key-kek-custody). Local rehearsals don't rotate a deployed credential.

1. List every consumer: web, worker, signer, inspector, backup, monitor and recovery tools. Check in the [operating model](../../docs/delivery/operating-model.md#effective-resource-scope) that the change is covered.
2. Create the new credential privately and test each consumer with it against an isolated target.
3. Put it in infra's encrypted secrets and let infra deploy. Check that each consumer makes a new connection with it and has only its own rights.
4. Prove that the old credential is refused, then remove its copies.
