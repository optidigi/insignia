# Production and staging runbook

[Optidigi/infra](https://github.com/Optidigi/infra/tree/main/apps/insignia) owns the live Compose file, image pins, settings and secrets for both environments. This runbook owns Insignia's own procedures on top of it. [Delivery state](../../docs/delivery/state.md#deployed-identities) records what runs now, and the [operating model](../../docs/delivery/operating-model.md#effective-resource-scope) says who may do what.

| You need to | Go to |
| --- | --- |
| Release to production, or roll a release back | [Promote to production](#promote-to-production) · [Release channels](#release-channels) · [Rollback limits](#rollback-limits) |
| Switch or roll back a Shopify version | [Activate a production Shopify version](#activate-a-production-shopify-version) |
| Free a product stuck in `OPERATOR_HOLD` | [Release a held product](#release-a-held-product) |
| Respond to a suspected signing-key leak | [Emergency run](#emergency-run) |
| Resume a stopped key rotation, rotate a key, or replace the wrapping key | [Signing keys](#signing-wrapping-key-kek-custody) |
| Understand a log line or a worker switch | [Worker switches and triage](#worker-switches-and-triage) |
| Apply a migration | [Guarded schema owner](#apply-a-migration-through-the-guarded-schema-owner) |
| Change the queue schema, or abort that | [Queue schema 48 and 49](#upgrade-the-queue-schema-from-48-to-49) · [Abort](#abort-the-new-images-do-not-start) |
| Recover from a failed deploy | [Deployment and recovery sequence](#bounded-deployment-and-recovery-sequence) |
| Restore the production database | [When, and how](#restore-the-production-database) · [The procedure](database-restore/README.md) |
| Rotate credentials | [Credential rotation](#credential-rotation-procedure) |

## Live layout

- **Configuration.** `/srv/stacks` on the host is a read-only checkout of infra; local edits are thrown away. The app is `/srv/stacks/apps/insignia/compose.yaml` with `prod.env` and `staging.env` beside it. `infra-sync` runs every minute and calls `bin/deploy` for what changed.
- **Projects.** `insignia-prod` runs `db`, `signer`, `web`, `worker`, `verifier`, `heartbeat` and `snapshot`. `insignia-staging` runs the same without `heartbeat` and `snapshot`. Containers are named `insignia-<env>-<service>-1`.
- **Data.** `/srv/data/insignia/<env>` with `postgres/`, `runtime-state/`, `monitor/` and `artwork-inspector/`. Production's is the LUKS2 volume `/dev/mapper/insignia`. Every bind uses `create_host_path: false`, so an unmounted volume stops container creation instead of creating empty folders.
- **Secrets.** `/srv/secrets/insignia/<env>`: `app.env`, and `files/` for the R2 and email profiles, verifier startup file, monitor database file, relay secret, signing wrapping key and publication-hold database URL. Infra keeps them encrypted under `secrets/insignia/`. Do not create substitute credentials.
- **Database.** Database and owner role `insignia`. Production keeps the address `10.0.7.250` for the host inspector and the alias `insignia-rewrite-m5-019-database` for the verifier. For example: `docker exec -it insignia-prod-db-1 psql -U insignia -d insignia`.
- **Artwork inspector.** Infra's `bin/insignia-inspector <env>` installs the CI-built package from GHCR as the user unit `insignia-<env>-inspector.service` ([inspector README](../artwork-inspector/README.md)).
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
  The hold file keeps buyer issuance and purchase processing paused during a Shopify version switch; without it, a recreated service would resume them.
  Never print `dc config` without `-q`: it renders the secrets. Never run `down -v` or change the project name.
- **Shopify Admin API by hand.** Shopify accepts only `65.109.22.104/32` for both apps and the host prefers IPv6, so force IPv4 (`curl -4`). The app's own traffic is unaffected.
- **Logs.** Web and worker write to the host's persistent journal: `journalctl CONTAINER_NAME=insignia-prod-web-1 --since '48 hours ago'`. Entries survive container replacement. Keep the host's size and access limits, and the application's redaction when you aggregate.

## Current state

[Delivery state](../../docs/delivery/state.md#deployed-identities) owns the live Shopify version, release profile, Function pins, image digests and schema versions.

- **Release binding.** For each release, read the asset URL from a live Shopify product page and compare the CDN bytes with the qualified build. Shopify's manifest declares the production R2 origin.
- **Artwork bucket** `insignia-production` (EU), prefix `artwork`.
- **`INSIGNIA_M7_EXPECTED_FUNCTIONS_JSON`** in web is `{"appKey":…}` only ([Expected Function configuration](#expected-function-configuration)). Worker and verifier never carry it.
- **Web grants on `buyer_visitor_admission`:** `SELECT, INSERT, DELETE` and `UPDATE(window_at,issued_at)`, as in [web-runtime-grants.sql](../m8-journey/web-runtime-grants.sql). The worker has no access.
- **Any installed store (#520):** the verifier verifies the store a request names, with that store's own offline token (its startup file carries the credential wrapping key; see the [verifier README](../release-verifier/README.md)). The worker admits orders from any store with its own release record and Functions.
- **`INSIGNIA_STORE_SETUP_ENABLED=1`** in web (#520, changed by #956): for a store with no cart transform or validation, web creates both without blocking at the first staff draft create or save (the first publish is the fallback) and turns blocking on at a later publish ([spec §6.2](../../docs/architecture/implementation-plan.md#62-function-installation-and-projections)). A first publish also creates the store's first non-expiring signing key, with the publishing staff member's verified session. Foreign or other partial Function deployments, revoked or retired keys and an owner's pending rotation are left to the owner. Unset (or any other value), web does none of this; remove it to stop automatic setup.
- **`INSIGNIA_PUBLICATION_RELEASE_REFRESH`** in web (owner decision 3): unset, a publish in progress keeps its shop's trusted release record fresh in the background; `0` switches that off, and each publication step collects on its own when its record is stale.
- **Worker health host.** The worker serves `/live`, `/ready` and `/metrics` on port 4301. `INSIGNIA_WORKER_HEALTH_HOST` accepts only `127.0.0.1` (default) and `0.0.0.0`; anything else is a startup error. Infra sets `0.0.0.0` and publishes the port on the host loopback only (`127.0.0.1:9464`, staging `9465`) for the heartbeat's availability probe ([alerts README](../alerts/README.md#vps-producer-and-aggregate-sources)). Never publish it on a public interface.
- **Plans.** The current plan mapping is [monthly-plan-entitlement-policy-candidate.json](../m8-journey/monthly-plan-entitlement-policy-candidate.json); infra's Compose file carries the deployed policy. [`entitlement-policy.json`](entitlement-policy.json) is the historical Standard-only policy. For plan handles, listing prices, legacy annual contracts and downgrades follow the [monthly plan rollout](../m8-journey/monthly-plan-rollout.md), and verify effective pricing and access on the authorized test store.

### Rollback limits

Roll back by [releasing an older commit](#release-channels). A database restore or a down migration is never an automatic rollback. Never restore an old image or database snapshot over newer purchases, accepted quotes, attachments or financial facts; once an image has written a new format, recover with an image that understands it or fix forward.

- **Queue schema.** Web and worker accept exactly one: 49 with pg-boss 12.42.1, 48 with 12.40.0 to 12.41.0, 43 before that. Change the schema with the images: [49 and 48](#roll-back-from-queue-49-to-48).
- **Web** images up to `bf512171` are not rollback targets (#374): they cannot start a session for a visitor with a trusted address on schema 61 and later.
- **Worker:** do not roll it back alone to an image from before #371 while sessions above the old quotas exist.
- **Sets with header flags 1 or 3**, for [signed base prices](../../docs/architecture/CART-LINE-V3.md#other-countries-at-the-same-garment-price) and [company prices](../../docs/architecture/CART-LINE-V3.md#company-prices): a web, worker or signer image from before a value can't read such a set, so an older worker can't verify an order that used one, and Functions from before it refuse it at checkout. The release profile's `maxLineFlags` allows them ([order](../release-verifier/README.md#adding-a-release-profile)): staging signs up to 3, production 1 since 23 December 2026. Once one exists, prefer fixing forward. To go back anyway, first select a profile with a lower `maxLineFlags` and wait until the last set has expired (three days), so that no cart holds one. That doesn't cover orders: a payment, refund or edit weeks later (a company with payment terms pays that late) makes the older worker read the order again and record a verification exception (`INVALID_ORDER_CARRIERS`). So roll the worker back only when no order used such a set, or fix forward. Count the sets per value (read-only); no row for a value means no order can have one:

  ```sql
  SELECT get_byte(decode(translate(left(envelope_carrier, 8), '-_', '+/'), 'base64'), 5) AS flags, count(*)
  FROM quote_authorization_sets
  WHERE length(envelope_carrier) = 236
  GROUP BY 1;
  ```

- **Sets renewed for another country** after they expired (#1240): a worker from before it records an order with such a set as `AUTHORIZATION_HISTORY_MISMATCH`, without binding or design, until a newer worker reads that order again.
- **Artwork at the edge of the photo** (#1256): a server from before it refuses such a position. Orders placed in between can then fail to draw on the order page, one failure stops the whole production sheet, and renewing such a design in a cart can be refused. Signed lines stay valid. Once such an order exists, prefer fixing forward.
- **Products published without a measurement** (#1258): a server from before it can't customize them, and the upload links of their orders are unavailable, until you roll forward or the merchant measures and publishes again.
- **Products with more than 100 variant photos or positions** (#1302): a storefront file from before #1317 can't open the Designer for them, and a server from before it can't read them. So put the storefront file with #1317 live in every store before a server that can save such a product, on staging and on production. It is live when the theme source commit of the Active version in the [delivery state](../../docs/delivery/state.md) contains #1317: `git merge-base --is-ancestor <commit of #1317 on main> <theme source>` exits 0. Once such a product is published, don't roll Shopify or the server back past #1317; fix forward instead. With an older Shopify version, that product's Designer says that it couldn't load, so nobody can order the product until the newer version is back. With that product in the cart, no other customized item can be added or changed either, until the shopper removes it; checkout keeps working. A server from between #1317 and #1318 still sells the product, but refuses to save it, and refuses each change to a method that it uses.
- **Theme binding.** A server image older than the binding of the running profile cannot start with it: put the profile and then Shopify back first ([rollback](#activate-a-production-shopify-version)).
- **Verifier** journals are not readable by images from before 1 December ([verifier README](../release-verifier/README.md#journals)).

Old images keep working on newer application schemas except as listed. Migrate down only through the [guarded schema owner](#apply-a-migration-through-the-guarded-schema-owner), and only after the old images are back. Both environments have every migration listed here.

| Migration | Before or after rolling images back | Migrating down |
| --- | --- | --- |
| 65 abandoned publication holds | Set `INSIGNIA_PUBLICATION_ABANDONMENT=off` first; that stops every worker effect. Web can go back only while no `ABANDON_*` row exists. After the first one, fix forward. | Refuses once abandonment evidence exists. |
| 66 operator command key | None. | Drops the unique index, and with it the single-use rule for command keys. |
| 67 artwork cleanup backoff | An inspector package from before this migration refuses to start while the six column grants exist. Migrate down first, or as the schema owner run `REVOKE UPDATE(cleanup_attempts, cleanup_failure, cleanup_review_at, quarantine_cleanup_attempts, quarantine_cleanup_failure, quarantine_cleanup_review_at) ON public.artwork_assets FROM insignia_artwork_inspect;`. | Drops the bookkeeping columns and their grants. |
| 68 settled receipts | None. | Restores the old body: every fact counts again. |
| 69 receipt backoff | Old worker ignores the column. | Drops the column and its grant. |
| 70 customer email setting | An older web ignores the setting and would email for stores that turned it off. Check `SELECT count(*) FROM merchant_preferences WHERE NOT customer_artwork_email` first. | Rewrites `SUPPRESSED` to `CANCELLED` and loses the stores' choices. |
| 71 destroyed generation keys | None. | Drops the trigger. Destroyed keys stay destroyed. |
| 72 six-month order artwork | Images only. | **Forward-only.** Refuses once an asset is kept past 7 days, because shortening would delete artwork early. |
| 82 discovery skips | Old worker ignores the table. | Export unresolved rows first ([query](#worker-switches-and-triage)): it drops every skip record. |
| 83 forced refresh | A credential the old images refresh keeps a stale stamp. If the new images return within the hour, a 401 on it can mark it `reauth-required` one refresh early; the merchant's next admin session recovers it. | Drops the forced-refresh records, nothing else. |
| 84 product presence | Never run a worker from before #974 while the app subscribes to `products/delete`: the receipt stays unprocessed and holds back that shop's privacy erasure. | Drops every presence mark. The sweep rebuilds them after a re-apply. |
| 85 outbox expiry | Old images ignore the function. | Erased payloads stay erased. |
| 86 list indexes | None. | Safe at any time. |
| 87 storefront token | Old images ignore the columns. Their uninstall leaves the sealed token; the next reinstall or the shop erasure removes it. | Drops the stored tokens. Returning new images list Shopify's, reuse the newest and delete the rest. |
| 88 shop erasure window | Follow its [own runbook](privacy-uninstall-window/README.md): the worker's first pass after the commit starts irreversible erasures unless recovery is paused first. | Same runbook. |
| 89 operator hold view | Put the old `snapshot` image back before migrating down. The new one reads the view, and without it reports `processing` and `deletion` as unknown. | Drops the view and the monitor's grant on it. |
| 90 deleted product resolution | None: old images never write the new outcome. | Refuses once a `PRODUCT_DELETED_OBSERVED` resolution exists. |
| 91 split purchase lines | None: old images never write a split signed line. A worker from before it reads an already recorded split purchase but records a verification exception (`INVALID_AUTHORIZATION_SIGNATURE` or `INCOMPLETE_AUTHORIZATION_SET`) on its next read of that order, so roll back only with no such purchase or fix forward. Count them with `SELECT count(*) FROM (SELECT 1 FROM purchase_lines GROUP BY purchase_id,set_id,line_index HAVING count(*)>1) s`. | Refuses once a split purchase line exists. |
| 92 data request erasure hold | None for running images. The worker's next pass erases shops that only a staged data request held, so before applying count them: `SELECT count(*) FROM customer_privacy_receipts WHERE operation='DATA_REQUEST_PENDING_EXPORT'` was 0 on both environments on 21 December 2026. Once such a shop is erased, an older operations image refuses the restore exclusions export (`incomplete order exclusions`): run the export from this release or later. | What was erased stays erased. A shop with a staged data request is held again, without end. |
| 93 shop erasure and late deliveries | None for running images. The worker's next passes erase uninstalled shops that only an expired delivery or a customer erasure with order IDs held. Before applying, count the unfinished erasures with `SELECT count(*) FROM shop_privacy_finalization_targets LEFT JOIN shop_privacy_finalization USING(shop_id,installation_generation) WHERE drained_at IS NULL`, the expired deliveries with `SELECT count(*) FROM inbox_messages WHERE source='shopify' AND state<>'processed' AND erasure_state='erased'` and the customer erasures with `SELECT count(*) FROM customer_privacy_receipts WHERE operation='ERASURE_STAGED'`. All were 0 on both environments on 21 December 2026. An expired one can also have kept a blocked `shop/redact` from its recovery. Once such a shop is erased, an older operations image refuses the restore exclusions export (`incomplete order exclusions`): run the export from this release or later. | What was erased stays erased. Such deliveries hold a shop again, without end. |
| 94 Method prices in any currency | Roll back only while no store uses a currency other than USD or EUR. Once a product is published or ordered in another one, fix forward. Images from before it fail for those stores: web can't read their Methods and refuses every quote, the customer artwork link doesn't open, and the worker can't read orders in any of the 118 currencies this release added, nor in JPY and the others without decimals (Shopify writes ¥1500 as `1500.0`). Count all four; each must be 0: `SELECT (SELECT count(*) FROM method_catalog WHERE amount_currency NOT IN ('USD','EUR')) methods, (SELECT count(*) FROM config_revisions WHERE published_value->>'shopCurrency' NOT IN ('USD','EUR')) publications, (SELECT count(*) FROM accepted_quotes WHERE presentment_currency NOT IN ('USD','EUR')) quotes, (SELECT count(*) FROM purchase_orders WHERE currency NOT IN ('USD','EUR')) purchases`. | Refuses once a Method has another currency. |
| 95 leftover product fields | An older web image does not wait for the removal's fence, so set `INSIGNIA_LEFTOVER_PRODUCT_FIELDS=off` before rolling back web alone. It shows a product whose customization was taken off as published, and opens Designer for it, until the new web is back. | Loses the place in each shop's products; the next version starts over. A product whose take-off or publish was abandoned cannot be customized again until its next publish. |
| 96 orders kept after an uninstall | Don't put back an artwork inspector from before 96 while an uninstalled shop still has kept orders: it deletes every file of such a shop at once, so the designs stay without their files. Rolling the worker back with it doesn't prevent that. Keep the worker and the inspector on the same release: only a worker with 96 marks files of uninstalled shops that no order needs. An older `snapshot` image counts kept data as overdue. After rolling web back, a reinstalled shop's earlier orders show as deleted by the uninstall until the new web is back; nothing is lost. | Put the old web, worker, inspector and `snapshot` images back first. The next cleanup then erases the kept designs and files of every uninstalled installation, also of shops that reinstalled. |
| 97 photos of a setup kept after an uninstall | Photos of setups stay after an uninstall. With older parts nothing is deleted wrongly and nothing is lost: an inspector from before 96 keeps trying to delete such a photo and is refused, logs `MERCHANT_PREVIEW_CLEANUP_UNAVAILABLE` each time, and from 20 of them on deletes no product photo of any shop (artwork is not affected); the new one catches up. A backup package from before 96 fails the whole backup while such a photo exists, that of 96 once its shop was uninstalled for 72 hours, and an older `snapshot` image counts the photo as overdue. An older web cannot open a reinstalled shop's setup with an earlier photo. | Migrate down before you put back an older inspector or backup package. The photos of setups of uninstalled and reinstalled shops are then deleted again, so those products need another photo. |
| 98 copied product fields | None: an older worker leaves copied fields alone, and the new one goes on when it is back. | Put the old worker back first. The next version reads every shop's products again. |
| 99 included products | None: old images ignore the columns and read only `free_product_id`, which the new image keeps writing for a plan of one product. | Put the old images back first. Refuses once a shop has a stored choice for a plan of more than one product; the Free product is kept. |
| 100 waiting method prices | An older web saves a method price only in the drafts, and an older worker puts no waiting price live. Before the new web returns, run `UPDATE product_configs SET waiting_prices=NULL WHERE waiting_prices IS NOT NULL`, or an older price could replace one published meanwhile. | Put the old web and worker back first. A price that still waits goes live with the product's next publish. |
| 101 counts of edited orders | None: an older web shows an edited order as one that needs review, without a production sheet, as before. | Put the old worker and web back first. Edited orders need review again until the next version reads them after another change. |
| 102 artwork taken by the store | None: a shopper can't change artwork while an older web runs, as before. A download through that web isn't recorded, so once the new web is back the shopper can still change that file; the order's history shows both. | Put the old web back first. Loses which files the store has taken; the next version counts all of them as taken. |
| 103 designs in a cart for 90 days | None: old images follow each record's own deadline. An older web can show a design that was deleted before its order arrived with the general text. An older web also stops a shop's uploads at 50 GiB of kept artwork instead of 200. | New designs get 72 hours again. Deadlines that were already extended stay. |
| 104 larger artwork | Apply before the images: a web with it can't start any upload without it. After a file over 5 MiB is stored, an older inspector refuses such a file that still waits, an older web can't download it for staff, and an older backup package fails the whole backup. | Refuses while a file over 5 MiB or an upload link of over 5 minutes is on record. |
| 105 provisional signing sets removed | Apply after the images: a web from before it reads the dropped columns and fails every acceptance, renewal and cart read without them. Staging applies it before the new images start, so those fail there until the deploy ends. | Migrate down before an older web returns, for the same reason. The columns come back empty, so every set counts as ordinary. |

## Production artifact custody

- The host runs images pinned by digest from private GHCR ([image custody](#image-custody-ghcr)). Infra removes unused images after each sync. It holds no mutable checkout.
- Keep CI downloads, build tools, Shopify staging, archives, deployment receipts and recovery material off-host. Remove an unavoidable temporary file once its operation is reconciled.
- Keep compatible rollback artifacts in verified off-host custody for the required recovery window. GHCR holds every published image; images built before image custody existed are not in it.
- To load an archive by hand, verify its checksum and its source and tree receipt, stream it with `ssh prod docker image load < "$verified_archive"`, and compare the loaded manifest digest before you use it. CI may report the image-config digest as `imageId` while the containerd store shows the manifest digest: compare like with like, and never substitute a mutable tag.
- Leave image namespaces and services outside the Insignia projects alone.

## Deploy next

**Server images** deploy themselves: staging follows `:main`, production follows `:stable` ([release channels](#release-channels)). For production, [promote](#promote-to-production).

**Theme or other app-version change.** Release the server images first under the current profile. Then:

1. Create the candidate once, inactive (`shopify app deploy --config <toml> --no-build --no-release`), from the frozen package of the current profile. Shopify CLI refuses a version message over 200 characters. Replace only the changed files: theme assets come from the CI build of the source (artifact `m1-001-foundation-<sha>`; for a `main` commit it is kept by that commit's merge-group CI run, which the push run reuses), byte-identical to a local build. Functions keep their frozen package bytes unless the owner authorizes a Function change.

   **Production has its own Function UIDs.** The `uid` in `extensions/insignia-cart-*/shopify.extension.toml` is the staging app's. In a production package, replace it with production's: transform `c56038d4-146a-405e-b47d-a055249eeeb3`, validation `552059da-2dc1-47f8-8fc0-14a5ccb6f665`. The theme's `uid` is the same for both apps. With another `uid`, Shopify creates a new Function registration, and releasing that version removes the one that every store's cart transform and validation belong to. Compare each `uid` with the live version's identifier before you create the candidate. `1308184510465` was made with the staging UIDs on 23 December 2026; the readback of step 2 caught it, and it must never be released.

   **The order card is built, not copied.** `--no-build` takes `extensions/insignia-order-card/dist/insignia-order-card.js` from the package, and `dist/` is not in Git. For each version whose card changed:
   - Make a folder from the source commit with only `extensions/insignia-order-card`, the app's TOML, `package.json`, the lockfile and the workspace file.
   - Run `pnpm install --frozen-lockfile --ignore-scripts --filter @insignia/order-card`, then `shopify app build --config <toml> --skip-dependencies-installation` with the pinned CLI.
   - Do this twice in separate folders. The two `.js` files must be equal; only the `.js.map` differs.
   - Put the extension with this `dist/` in the package, with its `node_modules` reachable. After creating the candidate, compare the file with `.shopify/deploy-bundle/<card uid>/dist/insignia-order-card.js`.
2. Read the candidate back through App Management: one new version, still inactive; the Active version and its modules unchanged; the same module registrations (uuid and identifier) in both versions, plus one for the order card in an app's first version with it; only the expected modules changed. Function modules must keep identical config, including `module_wasm_size_bytes`. Record the binding's `moduleHash` ([method](../release-verifier/README.md#adding-a-release-profile)).
3. Bind it while it is inactive, in a PR from a `release/` branch in this repository so Runtime retains the qualified archives. It holds one release profile entry and one binding file ([steps](../release-verifier/README.md#adding-a-release-profile)). On the binding tree, run the native purchase qualification tests to check that the runtime can resolve the version and send an exact release verification request.
4. Let the binding reach the running images (staging `:main`; production `:stable`). The new profile stays unused until the environment selects it.
5. Release the candidate with exactly one `app release`, then switch `INSIGNIA_RELEASE_PROFILE` for web, worker and verifier in one infra change. On production, follow [Activate a production Shopify version](#activate-a-production-shopify-version).
6. Obtain fresh admission: web and quiesced worker reads match one new release record labelled with the new version.

**Signing pause.** Creating the candidate changes nothing at runtime, because the verifier does not read the app's version list ([verifier README](../release-verifier/README.md#what-it-verifies)). Step 5 pauses signing for every shop for about a minute, until web, worker and verifier all run the new profile and a fresh release record is collected.

**Native staging.** Staging must retain the prior qualified theme manifest's UID/name. The repository's `extensions/insignia-theme/shopify.extension.toml` is explicitly local-preview configuration, not the native registration manifest. Copy reviewed blocks/snippets/locales and exact CI assets into fresh staging while preserving that native manifest, original Function targets and `.shopify/project.json`; omit cached deploy bundles. Compare every module identity and non-theme configuration before release, not only file hashes.

## Release a held product

A held product (`OPERATOR_HOLD`) is one that automatic recovery leaves alone (#466 part A). This command handles one shop and config per run, over SSH on the host, within the production scope in the [operating model](../../docs/delivery/operating-model.md#effective-resource-scope). There is no admin UI. It is infra's [`/srv/stacks/bin/insignia-publication-hold`](https://github.com/Optidigi/infra/blob/main/bin/insignia-publication-hold), which runs `dist/publication-hold-main.js` in a one-off container of the deployed worker. [Publication flow](../../docs/architecture/publication-flow.md#how-a-product-leaves-operator_hold) explains how a product gets here and which way out applies.

### Find the held product behind an alert

The alert mail names only the component `processing` and a count. That count adds up held products and other [stalled work](../alerts/README.md#vps-producer-and-aggregate-sources). List the held products, as the schema owner on the database:

```sql
SELECT shop_id, config_id, operation_id, updated_at FROM public.m5_operator_holds ORDER BY updated_at;
```

Each row counts once and gives the `--shop`, `--config` and `--operation` for the command below. No rows, or fewer than the mail's count, means that other work is stalled as well. While `processing` is already in trouble, a new hold sends no separate mail: it only raises the count in the next six-hour reminder. The reverse holds too: while a hold is open, other stalled work such as order webhooks sends no mail of its own, so release holds promptly. A row leaves the count when `restore` or `resolve` ends the hold. If the app was uninstalled, that needs a reinstall first, or the shop's erasure removes the row. If the merchant deleted the product in Shopify, `resolve` ends the hold.

### Run the command

Set this up in your own Bash (it quotes the arguments for the remote shell):

```bash
H() { ssh -t prod "sudo /srv/stacks/bin/insignia-publication-hold prod $(printf '%q ' "$@")"; }
```

1. **Inspect** (read only): `H inspect --shop <shopId> --config <configId>`. For each unresolved hold it prints the operation, `activation.kind`/`version`, `hold.heldSince`, the `before`/`held` states, the committed phase and status, the installation, and the live Shopify state: the product (`state`, `equalsHeld`, `equalsBefore`; or `deleted` when Shopify answers that the shop has no such product) and `registration`, `policy` and `public_config` (present, `matchesPrior`; `public_config` is shop-wide and for information only). Then `safeToRestore` and `reasons`. "Safe" means all of: `OPERATOR_HOLD` with Insignia's owned held receipt and no restoration yet; committed phase `prepared` of the current `requested` operation; the store was not reinstalled since the hold; the live product equals the held snapshot exactly; live `registration` and `policy` equal their pre-publish values. Only then it prints `inspectDigest`, bound to the activation version, the hold, the installation, the live product and fields, and the inspection time.
2. **Restore**, within 10 minutes of that inspection:
   `H restore --shop <shopId> --config <configId> --operation <operationId> --inspect-digest <inspectDigest> --command-key <key> --confirm`.
   Choose a new key per command, for example `owner-20261114-qa-cover-b`; a key is single-use per shop. It re-reads the product and fields first; any difference refuses with nothing claimed. Then it makes one status-only write to Shopify. `outcome: restored` ends with `ABANDON_RESTORED`; the merchant sees "your product is back as it was" and can publish again. If the command dies, the worker applies its stale rule after 2 minutes (back to `OPERATOR_HOLD`, `claim_unsettled`, never a write), so the merchant is never left on "restoring".
3. **Resolve**, when Shopify already shows the original (`before`) state or no longer has the product:
   `H resolve --shop <shopId> --config <configId> --operation <operationId> --command-key <key> --confirm`.
   It never writes to Shopify. It records the resolution, whose `outcome` says which of the two it saw (`ORIGINAL_STATE_OBSERVED` or `PRODUCT_DELETED_OBSERVED`). A live publish stays live (`RESTORED`); any other request fails as `availability-resolved` (`RESOLVED`). A phase `conflict` stays as it is. If field writes had started, the next publish can still be refused with `PUBLICATION_ANCHOR_CONFLICT` ([why](../../docs/architecture/publication-flow.md#how-a-product-leaves-operator_hold)).

**After `resolve` on a first publish**, the merchant can use **Remove setup**, and the product leaves Insignia's list. If field writes had started, leftover Insignia fields in Shopify can still stop shoppers from buying it plain. The remedy is to set the product up and publish it again. If that is refused with `PUBLICATION_ANCHOR_CONFLICT`, support has to correct the fields first.

**When restore refuses or stops** (exit 1; `outcome` and `reasons` in the line):
- Check `hold.version` in the `inspect` output first. No environment had a v1 or v2 hold on 19 December 2026. No command can clear one, and `equalsBefore` is never true for it: stop and report it.
- `product_changed`, `registration_changed`, `policy_changed`, `fields_written` (a later-phase hold), `installation_changed` (reinstalled store), `restoration_started`, `hold_not_owned`, `superseded`: restore the product by hand in Shopify admin to its `before` state (the status inspect shows), confirm with `inspect` that `equalsBefore` is true, then run `resolve`.
- `product_deleted`: there is nothing to restore. Run `resolve`. If it refuses, Shopify did not give it a definite answer: nothing was recorded, so retry later with the same key.
- `inspection_stale`, `inspection_mismatch`, `claim_refused`: something moved since the inspection; inspect again and decide again.
- `hold_version_unsupported` (from `resolve`): the stored hold is v1 or v2; see above.
- `credential_unavailable`, `observation_unavailable`, `fields_unavailable`: Shopify or the offline token could not be read; nothing was claimed. Retry later.
- `outcome: skipped`, `claim_in_flight`: an earlier run of this same command claimed and did not finish. `inspect` shows that claim's `commandKey` and `resumeInspectDigest`. Re-run the command with them after 2 minutes, or let the worker apply the stale rule. It either continues or hands the product back to `OPERATOR_HOLD` (`claim_unsettled`) because a crash may have dispatched; it never writes twice.
- `outcome: flagged` (`restore_conflict`, `restore_ambiguous`, `claim_unsettled`, `claim_fenced`): back at `OPERATOR_HOLD` with a receipt. Check the product in Shopify admin, restore it by hand if needed, then `resolve` with a new key.

**When the wrapper refuses** (exit 2, `by: wrapper`), one of these is wrong: it must run as root; the database URL file must be a regular 0600 file owned as infra renders it (uid 1000, from `secrets/insignia/prod.files/owners`) and name `insignia_publication_hold`; `app.env` must be a root-owned 0600 file; `compose.yaml` and `prod.env` must be root-owned files only root can write; the audit log must be a private 0600 file. Fix it in infra.

**Audit.** Every run, `inspect` and refusals included, prints one JSON line (`event: publication_hold_command`, never a token or provider body) and appends it to `/srv/data/insignia/prod/runtime-state/publication-hold-audit.jsonl` (0600). `restore` is also in `m5_publication_abandonment_audit` and `resolve` in `m5_availability_resolutions`.

**Exposure.** Like the worker, the command can decrypt and refresh any installed shop's offline token; it uses only the scoped shop's. While it runs, its database URL, the wrapping key and the app secret are visible to root and `docker inspect`. Run it only from the owner's login and do not leave it waiting.

**Identity.** The login `insignia_publication_hold` has only what [publication-hold-command-grants.sql](publication-hold-command-grants.sql) grants, and the command refuses a superuser or a runtime role. To install it on a new database, as the schema owner: apply [publication-operator-role.sql](../../scripts/database/publication-operator-role.sql); run `CREATE ROLE insignia_publication_hold LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2;` and set the password with `\password`; then apply the grants file with `psql -v ON_ERROR_STOP=1 -v command_role=insignia_publication_hold`. Store the URL (`postgresql://insignia_publication_hold:<password>@database:5432/insignia`) in infra as `secrets/insignia/prod.files/publication-hold-database-url.sops`.

## Worker switches and triage

Run the queries as the schema owner, for example `docker exec -it insignia-prod-db-1 psql -U insignia -d insignia`. None of them selects a token. Change a switch in infra's `apps/insignia/compose.yaml`; it needs a worker restart.

**Abandoned publications (`INSIGNIA_PUBLICATION_ABANDONMENT`).** `off` is the code default, `flag` only flags, and `restore` also restores; production and staging run `restore`. Values outside these bounds are startup errors: `INSIGNIA_PUBLICATION_ABANDON_AFTER_MS` 300000–86400000 (default 600000), `INSIGNIA_PUBLICATION_RELEASE_WAIT_FLAG_MS` 300000–604800000 (default 86400000), `ABANDON_CLAIM_STALE_MS` 30000–3600000 (default 120000). `INSIGNIA_PUBLICATION_RELEASE_WAIT_FLAG_MS` bounds two waits that the merchant's own request can still finish: a held product waiting for a Function release (`release_wait_after_writes`), and a live publication whose product is still draft because its restore was never sent (`restoration_stopped`). Both active modes also flag every unfinished hold from before a reinstall, at once (`installation_changed`). For the last two, put the product back by hand and run `resolve`. With `off`, a `RESTORATION_CLAIMED` whose one no-dispatch retry is used up stays `ACTIVATED_RESTORATION_PENDING`. Log event `publication_abandonment` (info for restored/finalized, warn otherwise), counter `insignia_publication_abandonment_total{outcome}`, gauge `insignia_publication_holds_flagged`. On production the monitor [mails about flagged products](#find-the-held-product-behind-an-alert); on staging, check them by hand. A flagged product needs the [hold command](#release-a-held-product).

**Product presence (`INSIGNIA_PRODUCT_PRESENCE_SWEEP`, on by default, `off` disables).** Each pass reads at most 5 shops, up to 100 products per shop. It rests 5 minutes after a pass that was not full or whose selection failed, and an hour on a shop whose read failed (a 401 included; it forces no refresh). `PRODUCT_PRESENCE_UNAVAILABLE` (`queue_job_rejected`) is such a failed read; nothing is written. It logs `product_presence` with a count when it marks setups.

**Leftover product fields (`INSIGNIA_LEFTOVER_PRODUCT_FIELDS`, on by default, `off` disables).** After a reinstall the worker removes the product fields the earlier installation left, and the ones Shopify's Duplicate copied, which keep a product from being bought ([publication flow](../../docs/architecture/publication-flow.md#after-a-reinstall)). It reads all products of a shop once, also for shops and duplicates from before migration 98, and then the last page again every 5 minutes. It starts 10 minutes after the worker, so that an older web, which does not wait for a removal under way, is gone after a deploy. Each pass reads one page of 50 products of at most 5 shops; a shop whose page failed, or with less than half of its Admin API budget left before a removal, rests 5 minutes (the latter as `product_fields.throttled`). `LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE` (`queue_job_rejected`, with `failureKind`) is such a failure, and it is tried again. Log event `leftover_product_fields` has the number of products cleaned. `unrecorded_product_fields` (warn, once per product and worker start) counts products with finished Insignia fields but no recorded publish, left alone because the fields were written more than 10 seconds after the product: check for a restored database, or a duplicate whose fields Shopify dated later than expected. Progress: `SELECT installation_generation,next_at,skipped,rereads,reread_at,watching,fenced_until FROM leftover_product_fields WHERE shop_id='<shopId>'`; `watching` is true once all products were read; `reread_at` is set and `rereads` grows while a product with an open publish or hold is left out.

**Waiting method prices.** A method price saved while a product is being published or taken off goes live when that ends ([publication flow](../../docs/architecture/publication-flow.md#a-new-method-price)). `WAITING_METHOD_PRICES_UNAVAILABLE` (`queue_job_rejected`) means that this failed for a product; every pass tries again. Waiting now: `SELECT shop_id,config_id,waiting_prices FROM product_configs WHERE waiting_prices IS NOT NULL`. A price waits as long as its product's publish or hold stays open.

**`products/delete` release gate.** Release that subscription only to an environment whose worker includes #974. `apps/worker/test/subscribed-topics.test.mts` fails if an app config subscribes to a topic the worker would defer.

**`offline_credential_refresh_unpersisted` (#936, level 50).** Shopify accepted a refresh and retired the stored refresh token, but this process did not store the new pair. `store_failed`: storing failed twice (a database fault). `claim_stale`: the claim was no longer this refresh's. It is harmless when the credential is `active` at the claimed version + 1. Otherwise expect `reauth-required` after the next refusal, which the merchant's next admin session recovers.
```sql
SELECT shop_id,installation_generation,credential_version,state,access_expires_at,refresh_claim_until,updated_at
FROM shop_credentials WHERE shop_id='<shopId>';
```

**`offline_credential_reauth_required` with `credential.forced_refresh_rejected` (#912, level 50).** An Admin 401 came on a version that a forced refresh stored less than an hour ago, so no further refresh is forced. The merchant's next admin session exchanges a new credential. When the fleet guard finds the refusal app-wide, the credential is held for 15 minutes instead (`offline_credential_refresh_refused_fleet`, `credential.forced_refresh_rejected_fleet`) under the #790 hold rules: re-holds keep when the first hold began, and six hours after it the next such 401 marks the credential.
```sql
SELECT shop_id,installation_generation,credential_version,state,forced_refresh_at,access_expires_at,updated_at
FROM shop_credentials WHERE forced_refresh_at>clock_timestamp()-interval '1 hour' ORDER BY forced_refresh_at;
```

**Failed order receipts (#491).** A failed `orders/create`, `orders/paid`, `orders/updated` or `refunds/create` attempt waits 5 s, doubling to 15 minutes, for 12 attempts in all. A queue retry that arrives early completes as `deferred`. When the sixth and last queue attempt fails while the receipt has attempts left, the job completes with a warning and the 30-second recovery pass makes the rest. After the 12th failure the receipt stays `failed`; recurring discovery reconciles the order.

**`UnsupportedPayloadRetentionBlocked` (#488).** An erased receipt counts only while it is unprocessed and the evidence of its effect is missing for its order under the same shop generation: the order for `orders/create`, its paid fact for `orders/paid`, a later observation for `orders/updated`. A failed `refunds/create` always counts. List what still counts:
```sql
SELECT topic, category_count FROM pending_shopify_webhook_obligations(100) WHERE topic LIKE 'orders/%' OR topic='refunds/create';
```

**`PURCHASE_DISCOVERY_ORDER_SKIPPED` (#865).** Discovery skipped an order version that failed 3 window attempts in a row (`invalid_provider_shape`, `incomplete_order`, `order_unavailable`), or 12 for `provider_order_error`. Throttling and HTTP 5xx never skip an order. Each purchase pass retries at most 5 skips, each at most once an hour for 7 days; then the row stays unresolved for review. An unresolved skip may be a customized order that was never bound: look it up in Shopify Admin by its order id, and fix the reader if the failure is ours.
```sql
SELECT shop_id,installation_generation,order_id,order_updated_at,failure_kind,skipped_at,last_attempt_at
FROM purchase_discovery_skips WHERE resolved_at IS NULL ORDER BY skipped_at;
```

**`ARTWORK_CLEANUP_NEEDS_REVIEW` (#474, host inspector).** A failed cleanup waits 5 s, doubling to 15 minutes. At the 12th failure in a row the row gets `*_review_at`. A deletion keeps retrying every 15 minutes; a `USABLE` row's quarantine cleanup stops, and retention deletion later removes that key with the asset. The heartbeat's overdue check counts a stuck deletion, but not a `DELETED` tombstone whose re-sweep needs review, and the inspector serves no metrics endpoint, so read the rows:
```sql
SELECT asset_id,state,cleanup_attempts,cleanup_failure,cleanup_review_at,quarantine_cleanup_attempts,quarantine_cleanup_failure,quarantine_cleanup_review_at
FROM artwork_assets WHERE cleanup_review_at IS NOT NULL OR quarantine_cleanup_review_at IS NOT NULL;
```
After fixing the cause, resume a stopped quarantine row:
```sql
UPDATE artwork_assets SET quarantine_cleanup_attempts=0,quarantine_cleanup_failure=NULL,quarantine_cleanup_review_at=NULL WHERE asset_id='<assetId>';
```
Never re-apply [artwork-runtime-grants.sql](../../scripts/database/artwork-runtime-grants.sql) on an existing installation: its access check refuses the merchant-preview grants the inspector also holds.

**Storefront tokens (#962).** A shop stores one once its staff approved `unauthenticated_read_product_listings` and a credential exchange or refresh recorded the scope (at most an hour later). Until then the shop-wide Admin check decides. Creation is leased: once per installation per 10 minutes, at most 5 per UTC day.
```sql
SELECT count(*) FILTER (WHERE storefront_envelope IS NOT NULL) AS stored,
  count(*) FILTER (WHERE storefront_envelope IS NULL
    AND 'unauthenticated_read_product_listings'=ANY(string_to_array(replace(coalesce(scopes,''),' ',''),','))) AS granted_without,
  count(*) FILTER (WHERE storefront_attempts>=5
    AND storefront_attempted_at>=date_trunc('day', now(), 'UTC')) AS capped_today
FROM shop_credentials WHERE state<>'revoked';
```
Each proposal, acceptance and renewal `buyer_request_timing` line in the web logs carries `market` (`answered`, `outside_market`, `not_visible`, `channel_locked`, `throttled`, `provider_unavailable`, `budget`, …) and `token` (`stored`, `reused`, `created`, `create_failed`, `blocked`, …). `seesProducts: false` on a store whose products are published means a token from this app sees no products, and the shop-wide check keeps deciding.

**`OUTBOX_PAYLOAD_EXPIRY_UNAVAILABLE` (#963).** A maintenance pass could not call `expire_outbox_payloads`; the other steps still ran. Otherwise each pass erases up to 100 due payloads and logs nothing. The heartbeat's `deletion.overdueCount` shows what is left.

**`schema_ledger_drift` (#802, level 40).** The worker compares its bundled migrations with `schema_migrations` at startup and every 30 seconds: `missingVersions` (bundled, not applied) and `unexpectedVersions` (applied, not bundled). It logs again only when the drift changes. Between applying a production migration and releasing its images, one line naming that version is expected. `schema_ledger_unavailable` means the worker role lacks its read grant: run [schema-ledger-grants.sql](schema-ledger-grants.sql) once as the schema owner, on a fresh installation after the queue roles exist. It changes only the column-ACL digest, by that one column; record the new value.

**Signing keys of a deactivated installation.** Deactivation destroys that generation's private keys in the same transaction. Generations deactivated before migration 71 were not swept. For one named generation, from a checkout after `corepack pnpm install --frozen-lockfile && corepack pnpm --filter @insignia/database build`, as the schema owner:
```sh
DATABASE_URL=<schema owner> node scripts/database/destroy-generation-signing-keys.mts --shop <tenant shop uuid> --generation <n>          # dry run
DATABASE_URL=<schema owner> node scripts/database/destroy-generation-signing-keys.mts --shop <tenant shop uuid> --generation <n> --apply
```
Both refuse an active or unknown generation. Public keys stay, so that generation's recorded orders still verify. Output holds no key material.

## Expected Function configuration

The app takes each Function's expected input-query fingerprint from the trusted release record (Active version plus module baseline, including the query), the same authority admin activation, signing and checkout admission already use. The private web value `INSIGNIA_M7_EXPECTED_FUNCTIONS_JSON` needs only `{"appKey":"<SHOPIFY_CLIENT_ID>"}` and does not change at a Function release.

Live Shopify Admin returns `inputQuery: null` for both owned Functions. Observation v2 records that as not observable (`inputQuerySha256: null`) and does not compare it; the trusted release record is the query gate, and readiness still fails closed without a fresh release-bound record. If Admin returns a query, it must equal the record's.

The legacy `transformInputQuerySha256`, `validationInputQuerySha256` and `observationVersion` fields are still accepted (64-hex and `2` when present), then ignored.

## Qualify an immutable candidate

Build web from [scripts/runtime/Dockerfile.web](../../scripts/runtime/Dockerfile.web) with its [launcher](../../scripts/runtime/build-web.sh), and worker from [scripts/worker/Dockerfile](../../scripts/worker/Dockerfile) with its [launcher](../../scripts/worker/build-worker.sh). Release only images that CI built and checked for that exact source and tree. Retain image IDs, export hashes and sizes, the artifact inventory, migration hashes and the CI run and attempt. A healthy `/live`, a portable package or a source test proves neither authenticated readiness nor native acceptance, and a local PostgreSQL test does not replace the physical process and image checks.

Before you select effects, privately freeze the prior images, applied migration ledger, roles and queue state, effective routing, mounts, consumers, release authority and protected purchase and paid facts, and compare the actual host with that baseline.

- **Migrations.** Applied migrations are immutable. A fresh install uses the complete schema-owner workflow; an existing one applies only reviewed missing migrations from `packages/database/migrations`, after backup and compatibility checks. Retired fixed-baseline helpers are not upgrade procedures.
- **Grants.** On an existing installation apply only the reviewed delta. Do not rerun old bootstrap grants over later privacy or lifecycle permissions, and never revoke later qualified APIs to make an earlier bootstrap guard pass. Compare relation and function ACLs and role memberships before and after, and check the actual restricted calls, not only that a table exists.
- **Inspector.** The host inspector is a separate consumer with its own role: replacing web and worker does not upgrade it. Qualify it with them. Its role check must recognize only the asset-reference view it needs, with no draft data or view mutation.
- **Repair.** Do not create roles, reset exhausted webhook attempts or submit a second checkout to repair ingestion: discovery reconciles a verified order.
- **Publication recovery.** No down migration or database restore may discard used recovery evidence. Resume the exact original publication identity under fresh authorization; an unchanged provider readback alone never permits a retry.

## Preserve the existing topology

Infra's [compose.yaml](https://github.com/Optidigi/infra/blob/main/apps/insignia/compose.yaml) is the whole runtime. A release changes only image pins, `INSIGNIA_RELEASE_PROFILE` and the verifier manifest; any other change is a reviewed infra change first. Keep:

- the web command `/usr/local/bin/node /srv/insignia/web/dist/server/entry.mjs`, `init: true`, non-root users, read-only root filesystems, `cap_drop: ALL` and the bounded stop grace. Web's `stop_grace_period` must stay at 40 s: web waits up to 35 s for running publishes ([below](#web-during-a-deploy));
- the single host rule, the database address, aliases and data binds;
- the signer on the private network only, without port or router labels;
- the worker on the private network plus its own egress network, without the proxy network, capabilities or a writable code mount. Its offline-credential refresh needs outbound DNS and TLS, which a rendered file cannot prove;
- the release-verification directory, mounted read-only in web and worker, with host-path creation disabled. Collector credentials, append custody and the receiver stay outside the app containers. After recreating web, inspect the actual verifier binding and obtain fresh observations before admission; old evidence keeps its real expiry.

### Web during a deploy

Compose stops the old web container before it starts the new one, so the app is down for a moment on every deploy: about 6 seconds on staging on 20 December 2026, from the stop signal until the new container was healthy. Until then Traefik has no route to web.

When publishes are running, web first lets them finish, for at most 35 seconds, and keeps serving: it stays healthy and Traefik keeps routing to it ([what happens to a publish](../../docs/architecture/publication-flow.md#when-web-stops)). That moves the short downtime; it does not lengthen it. The other replaced containers do not wait for web, from Docker Compose 5.7.0 on (the host has 5.8.1; older versions stop every replaced service before they start any): no service in infra's Compose file depends on another, so the signer and the verifier are back within seconds while web still waits.

Such a stop logs one `web_publications_drained` line, at warn level with `cut_off` when a publish did not finish. Then check that store's product ([held products](#release-a-held-product)).

## Cloudflare-only origin

Owner decision, 11 November 2026: Insignia's origin admits only traffic that came through Cloudflare. Infra enforces it for every app on the host, so there is no address list to refresh in this repository:

- The host publishes no web port. Cloudflare Tunnel (`cloudflared`) is the only way in and hands requests to Traefik on the `edge` network.
- Both Insignia routers (`insignia-web` and `insignia-uninstall-private`, staging `insignia-staging-…`) carry the middleware `cloudflare-only@file`. It admits only the `edge` network's addresses and matches the TCP peer, so a client-supplied `X-Forwarded-For` cannot satisfy it. It is defined in infra's [middlewares.yml](https://github.com/Optidigi/infra/blob/main/platform/traefik/dynamic/middlewares.yml).
- The uninstall router keeps access logs and tracing off.
- Container health checks do not pass through a router, and the verifier uses its socket.

Change it only through an infra pull request. Afterwards check that a storefront app-proxy request succeeds and that the host still answers no web request sent to its own address.

## Signing wrapping-key (KEK) custody

Since keys no longer expire (spec §5.5), each key's Ed25519 seed is protected by its envelope, by custody of the wrapping key, and by holding a private half only while the key is pending or active.
- **Envelope:** `signing_keys.private_envelope` is AES-256-GCM with a random 96-bit nonce per seal and a 128-bit tag.
- **Associated data:** the AAD binds `['insignia-signing-key', 1, shop, installation generation, authorization generation, key id]`, so an envelope cannot be moved to another key or shop.
- **Kid:** `wrapping_key_id` equals the envelope `kid`. Opening checks that the derived public key equals the stored one.
- **Scrub at retirement:** a retiring, revoked or destroyed key has no envelope (migration 57, one-way). The worker destroys closed windows once per UTC day.
- **Memory:** the seed exists only in signer memory while signing and is zeroed afterwards.

**The signer** (infra's `signer` service, container `insignia-<env>-signer-1`) runs the worker image with `node /srv/insignia/worker/dist/signer-main.js`. It runs as its own uid with web's group (`10101:1000`), read-only, `cap_drop: ALL`, on the `private` network only, without a port or router labels.
- It serves `POST /v1/sign`, `POST /v1/provision` and `GET /health` on `/run/insignia/signer/signer.sock`, mode 0660 in a directory owned `10101:1000`, mode 0710 (host: `/srv/data/insignia/<env>/runtime-state/signer-socket`). Web mounts that directory read-only and can connect; it can never read the key file.
- It logs one JSON line per request (`signer_sign`/`signer_provision`: outcome, shop, generation, key id, ms) and hourly counts, never key material or messages.
- If the signer is down, quotes fail closed with a retryable 503 (`SignerUnavailable` in diagnostics).
- Each signature holds its key row `FOR SHARE` in a short transaction, from the active-key check until the signature exists, with no IO in between. A revoke, retirement or re-wrap therefore commits either before the check (which then refuses) or after the signature.

**Where the KEK lives.**
- **Host file:** `/srv/secrets/insignia/<env>/files/signing-wrap-keys.json`, which infra installs from `secrets/insignia/<env>.files/signing-wrap-keys.json.sops`. It is a regular file, owner uid 10101, mode 0400, at most 4096 bytes. The host login (uid 1000) and web cannot read it; reading it needs root or docker.
- **In the container:** bind-mounted read-only at `/run/insignia/signing-wrap-keys.json`. The signer refuses a symlink, another owner, or any mode other than 0400/0600.
- **Format** (UTF-8 JSON, 1 to 4 keys). `currentKeyId` seals new envelopes; the other keys only open envelopes during a KEK rotation.
  ```json
  {"version":1,"currentKeyId":"signing-20261111","keys":{"signing-20261111":"<base64 of exactly 32 random bytes>"}}
  ```
- **Copies:** infra's encrypted file is the source. The key is not in web or worker env, the images, this repository, logs or database checkpoints.
- **Backup:** back it up separately from database backups, under a different recipient or custody, so a database backup alone never yields a seed. Losing it costs availability only: rotate to a new key with a new KEK.

**Database access.**
- `insignia_signer` (LOGIN, password in the signer's private `DATABASE_URL`) is the only runtime role that reads `private_envelope`.
  - It has SELECT and INSERT on `signing_keys`, and `UPDATE(private_envelope, wrapping_key_id)`.
  - It has `SELECT(shop_id, generation, authorization_generation)` on `installation_generations`, for the identity trigger, and EXECUTE on `signing_key_scope`.
  - It cannot delete keys or change state, window or identity.
- Web (`insignia_runtime`) reads every signing-key column except `private_envelope`. It updates only lifecycle columns, including nulling the envelope at retirement, and cannot insert or delete keys.
- Migration 64's trigger enforces the envelope split: a role that cannot SELECT `private_envelope` (web) may only clear the envelope and `wrapping_key_id`, and only in the statement that retires, revokes or destroys the key. It cannot overwrite the active key's envelope to stop signing silently. Web can still stop signing by revoking or retiring the active key (it keeps `UPDATE(state)`), but that change is visible and recorded, with a command key for a revoke; the guard closes only the silent form, where the key still looks active.
- The worker reaches signing keys only through `destroy_expired_signing_keys`, and cannot read envelopes.
- **On a new database, apply as the schema owner:**
  1. [signing-key-runtime-grants.sql](signing-key-runtime-grants.sql) (earlier delta);
  2. [signer-runtime-grants.sql](signer-runtime-grants.sql), before the signer starts;
  3. [web-signing-envelope-revoke.sql](web-signing-envelope-revoke.sql), after web runs the signer-client image.

### Replace the wrapping key (re-wrap)

Infra writes the key file from its encrypted copy on every deploy, so change it there; an edit on the host is lost.

1. In infra, edit `secrets/insignia/prod.files/signing-wrap-keys.json.sops` with `sops`: add the new key and name it as `currentKeyId`, and keep the old key in `keys`. Merge it and wait until infra-sync has installed the file (owner 10101, mode 0400).
2. Recreate the signer, which otherwise keeps the old file open. As root, with `dc` from [Compose by hand](#live-layout): `dc up -d --no-deps --force-recreate signer`.
3. Re-seal: `dc run --rm --no-deps signer /usr/local/bin/node /srv/insignia/worker/dist/signer-main.js --rewrap`. It re-seals every pending or active envelope under the current key and prints `signer_rewrap` counts. Retired keys have no envelope and are skipped.
4. Confirm that every remaining `wrapping_key_id` is the new id, for every shop.
5. Remove the old key from the encrypted file the same way, and recreate the signer again.

### Arm and disarm an owner signing run

A rotation and an emergency run need the [signing-owner overlay](signing-owner-compose.yaml), which mounts a plan file and an empty run root into web. An ordinary web deploy omits both mounts. Preserve each run's plan, run root and binding under actual retention; do not rewrite old release receipts, extend validity or remove wrapping-key custody. Trusted-release, Function, public-config, key and tenant admission checks stay mandatory.

**Arm**, as root on the host:
1. Make sure no Insignia release or infra change is on its way: a deploy recreates web without the overlay.
2. In a private directory outside `/srv/stacks`, place the overlay file, the plan file (owner uid 1000, mode 0600, at most 16000 bytes) and a new empty run root (owner uid 1000, mode 0700).
3. With `dc` from [Compose by hand](#live-layout), check the render and then recreate web:
   ```sh
   export INSIGNIA_SIGNING_OWNER_PLAN=<plan file> INSIGNIA_SIGNING_OWNER_RUN_ROOT=<run root>
   dc -f <overlay file> config -q && dc -f <overlay file> up -d --no-deps web
   ```

**Disarm:** `dc up -d --no-deps web`. Check that the new container has neither mount.

### Write the plan file

One plan covers one shop. Its JSON has exactly `version`, `plan` and `binding`, and the binding has exactly the seven fields shown in the examples below. Any extra or missing field, or a value that differs from the live installation, stops the run. Read the binding and the shop's keys with this read-only query; it selects no credential, token or envelope:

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
   - `firstDay` and `lastDay` are days since 1 January 1970, in the shop's time zone. `firstDay` is today (20806 is 19 December 2026); `lastDay` 2147483647 means no expiry. For today: `echo $(( $(date -ud "$(TZ=<shop time zone> date +%F)" +%s) / 86400 ))`.
   - At most four keys fit, the new one included. Every key that is not yet `destroyed` counts, retired and revoked ones too. With four others the run stops before any write; wait until the worker has destroyed one whose window has closed.
2. Open the app's `/admin/signing` page in that shop's Shopify Admin, as staff who can edit, and start the action. `WAITING_FOR_VERIFICATION` means the shop has no fresh verifier record yet. The flow runs:
   1. the signer creates the pending key and web receives only its public half;
   2. the outgoing key is scheduled to today + 3;
   3. both Functions are published;
   4. web reads them back;
   5. web activates, which scrubs the outgoing key's private half.
3. Disarm. The worker destroys the outgoing key once its window has closed.

**Don't rotate a shop's key twice within three days.** The Functions would then verify with three keys, which puts the heaviest cart 0.46% over Shopify's instruction limit (2.46% with subscriptions), and checkout refuses it.

**A stopped rotation.** While the pending key or the shortened window is stored but not published, Add to cart fails; `public_config_drift` is logged once Add to cart has been failing on drift for 5 minutes (buyer requests raise it, so a quiet shop logs nothing). Resume it: arm again with the same plan file and a new empty run root, keeping the stopped run root as evidence, and start the action again. It reuses the pending key (the signer creates no second seed) and publishes by compare-and-set. It journals the replaced published config's digest and each tolerated difference in `published-config-tolerance.json`. A different plan for that key id, or any other published difference, still stops it.
- **Activation went through but its acknowledgement was lost** (`ACTIVATE_KEY` uncertain): re-running stops, because an active key cannot be resumed. Check the key's state in `signing_keys`: if it is `active` and the published config equals the expected one, nothing more is needed.
- **Lost plan file:** rebuild the plan from the pending key's row (`key_id`, `first_valid_day`, `last_valid_day`) with the current binding.
- **Abandoning a pending key:** it cannot be deleted, only revoked (an emergency plan listing it, with `bumpEpoch: false`). The next rotation (with another key id) accepts a revoked key that was never published and publishes it as revoked.

### Emergency run

For a suspected leak, one owner run. The emergency plan revokes the named keys, optionally bumps the authorization epoch, and publishes the resulting stricter config by compare-and-set with an exact readback (`signing-emergency.ts`, #375).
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
   - `authorizationEpoch` is the value before the bump.
   - `revokeKeyIds`: every leaked key, including any pending key of a stopped rotation; at most four, and each must exist in this installation generation.
   - `allowNoActiveKey: true` is required when the plan revokes the active key. Issuance then stops: Add to cart fails until the rotation in step 3. That is the intended emergency result. Without it, a plan that would leave no active key stops before any write.
2. Start the action on the app's `/admin/signing` page, as for a rotation. `PROVISIONED` means the run published and read back the stricter config. The run:
   1. reads the published config and checks that it differs from the stored one only by tightening. A pending key that the plan does not revoke and that is not published yet stops the run, because publishing would make it verifiable;
   2. bumps the epoch (if planned);
   3. revokes the listed keys;
   4. repeats the owner rotation's pre-check with no pending key;
   5. publishes by compare-and-set and reads back.

   Each step is reserved and settled in the run root. `emergency-precheck.json`, `emergency-publication.json` and `emergency-readback.json` record the replaced published digest and compare digest, the tolerated differences, the new digest, epoch and remaining active key, and the readback digest.
3. Disarm. If issuance should continue, [rotate](#rotate-a-key-owner-action) to a fresh key at once. The rotation's binding must carry the bumped `authorizationEpoch`.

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
| Web or host-login (uid 1000) compromise | No KEK and no envelope access. It can request signatures for real v3 headers of the active key, within the signer's rate limits and audit, for as long as it is compromised. Respond with the [emergency run](#emergency-run), which revokes the active (and any pending) key and bumps the epoch, then rotate. |
| Signer compromise | KEK plus envelopes, so the active (and any pending) seed of **every shop**. Retired keys have no envelope. Follow [signer compromise](#signer-compromise). |

#### Signer compromise

One wrapping key protects the keys of every shop in the environment, so treat every shop with a pending or active key as affected ([query](#write-the-plan-file) without the shop condition).

1. **Every affected shop:** an [emergency run](#emergency-run) that revokes its active and any pending key and bumps the epoch. Each shop needs its own plan, run root and staff session.
2. **Once:** install a new wrapping key, [re-wrap](#replace-the-wrapping-key-re-wrap) steps 1 and 2. Do this before any rotation, or the new signing keys are sealed under the leaked key.
3. **Every affected shop:** [rotate](#rotate-a-key-owner-action) to a fresh key with the bumped epoch. Its Add to cart fails from step 1 until this is done.
4. **Once, after the last shop:** finish the re-wrap, steps 3 to 5. Drop the old wrapping key only when step 4 there shows that no envelope still uses it; a key left under it could no longer sign.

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

`<commit>` is the full `main` commit SHA. The five app images also keep the plain `<commit>` tag (same digest); images from before 11 December 2026 have only that one. `skopeo copy --preserve-digests` pushes each OCI archive as is, and the job fails unless the registry's manifest digest equals the archive's single manifest digest, which is the `manifestId` that `qualifyImageArchive` in [image-identity.mts](../../scripts/runtime/image-identity.mts) records and the image ID Docker shows after loading the archive. The job summary lists each pushed digest. Only this workflow and the release workflow have `packages: write` (custody also has `actions: read` to fetch the run's artifacts). The source run must hold all six archives. Only a docs-route push run publishes nothing (a docs-only commit builds no images); a marked run that no longer qualifies, a full-route push run without its archives, or a source run missing any archive fails before pushing. After "Re-run failed jobs", custody takes each archive from the newest attempt that produced it. The app packages must stay private (the job checks this); `insignia-site` is public on purpose.

### Release channels

App and marketing site are one product with one release and one git tag, the same convention as the other Optidigi repositories:

- **Staging (`:main`).** After each custody run, a serialized `main` job finds the newest main commit (first-parent, last 50) whose six `sha-<commit>` images all exist, checks all six first and then moves `:main` for all six to that commit, so staging app and site come from the same commit. The job converges: it always aims at the newest complete commit, so overlapping runs cannot move `:main` back, and if a move fails partway (some images moved, others not) the next run finishes it. On the host, the infra tracker checks `:main` every 5 minutes and infra-sync runs every minute, so a merge runs on staging about 12 minutes later.
- **Production (`:stable`).** [release.yml](../../.github/workflows/release.yml) re-tags the six `sha-<commit>` images of one commit as `:stable` (no rebuild) and moves the git tag `stable` to it. When the chosen commit has no full set (a docs-only commit, or one from before 11 December 2026), it releases the newest earlier commit that has all six. It runs only when started by hand or by a `v*` tag, so a rollback stays in place until someone releases again. Changes to Shopify Functions, extensions, app config or release profiles need their Shopify app version deployed before the server release.
- **Rollback.** Release an older commit (Actions → release, `commit=<sha>`); the app and the site roll back together. Only commits published with all six `sha-` images qualify, so `release.yml` cannot go back further than `bcd0565` (11 December 2026). Check the [rollback limits](#rollback-limits) and run the [promote check](#promote-to-production) for the older commit first, reading its result [as for a rollback](#promote-check-for-a-rollback).
- **`site-stable`.** The old site release is gone. Its git tag still exists, nothing reads it, and the operator deletes it after the Shopify App Store review.

**Migrations.** Moving `:main` or `:stable` changes images only; migrations are applied separately, in timestamp order, on staging before production. Write them by the [migration rules](../../packages/database/README.md#writing-a-migration).

- **Staging applies them automatically on deploy**, through infra `bin/insignia-migrate` ([infra#58](https://github.com/optidigi/infra/pull/58)). Before the new images start, it runs the [migrator](#apply-a-migration-through-the-guarded-schema-owner) once per pending file, so each migration runs while the previous release still serves. The first refusal or error stops the deploy and the old containers keep running.
- **Production stays manual**: apply each migration by hand ([commands](#apply-a-migration-through-the-guarded-schema-owner)), before or after the images as its own notes say ([where they go](#notes-for-a-new-migration)).
- **Migrations marked `-- insignia:manual-apply`, or using `transaction:false`,** merge normally, and the automatic staging deploy refuses them before start; the old containers keep serving and every later deploy waits. **Not migration 88:** it erases shops, so it has its [own runbook](privacy-uninstall-window/README.md) instead of these steps. For any other, on staging only:
  1. Apply the file with the [commands](#apply-a-migration-through-the-guarded-schema-owner) below, using the merged commit's image and the staging database: `IMG=ghcr.io/optidigi/insignia-heartbeat:sha-<merged commit>` and `DB=insignia-staging-db-1`. Run `migrate <rows> <last> --allow-manual --dry-run` first, then `migrate <rows> <last> --allow-manual`. A `transaction:false` file is refused even then and needs its own procedure in its notes.
  2. Apply any separate grants file its notes name.
  3. Rerun the stopped deploy: `infra-sync --only insignia staging`, as root on the host. It redeploys only Insignia staging, from the infra checkout as it stands, without fetching it, and applies any later pending migrations first. Do not use `infra-sync --all`: it redeploys every app on the host, production included.
  4. Do any "after the images" step its notes name.

A production apply that the running worker does not know yet shows as [`schema_ledger_drift`](#worker-switches-and-triage).

**Pull an image by hand.** Infra pulls release images itself; you need this only for a one-off container such as the migrator. On the host, with a GitHub token that has only `read:packages` (kept outside the checkout, not in a compose file):

```sh
docker login ghcr.io -u <github-user> --password-stdin < <read-only-token-file>
docker pull ghcr.io/optidigi/insignia-heartbeat:sha-<commit>
docker image inspect --format '{{.Id}}' ghcr.io/optidigi/insignia-heartbeat:sha-<commit>   # must equal the recorded manifest ID
docker logout ghcr.io
```

### Promote to production

Production follows `:stable`. Agents may move it to a staging-verified commit once this check passes ([operating model](../../docs/delivery/operating-model.md#effective-resource-scope)). Every release needs it, Renovate-only ones included. The check itself promotes nothing.

[promote-check.mts](../../scripts/release/promote-check.mts) is a read-only preflight for one commit. It writes nothing and never connects to a database. It checks that:

- all six `sha-<commit>` images exist in GHCR;
- the verifier image's code manifest can be read;
- the production ledger has exactly the commit's migrations, and lists any missing ones in the order to apply them;
- the production queue reports exactly one version and it matches the schema required by that commit's web and worker ([queue upgrade](#upgrade-the-queue-schema-from-48-to-49));
- the release profile exists in the commit and belongs to the production app.

When every check passes, it prints the `apps/insignia/prod.env` pins the release should produce, to compare with what the infra tracker writes. `VERIFIER_MANIFEST_SHA256` is derived the same way as the tracker's `DERIVE` line. It exits 1 and lists every mismatch otherwise.

1. On the production host, read the application ledger and queue version in read-only sessions. Copy both files to where you run step 2.
   ```sh
   docker exec -e PGOPTIONS='-c default_transaction_read_only=on' insignia-prod-db-1 \
     psql -X -At -v ON_ERROR_STOP=1 -U insignia -d insignia -c 'SELECT version FROM schema_migrations ORDER BY version' > ~/prod-ledger.txt
   docker exec -e PGOPTIONS='-c default_transaction_read_only=on' insignia-prod-db-1 \
     psql -X -At -v ON_ERROR_STOP=1 -U insignia -d insignia -c 'SELECT version FROM pgboss.version' > ~/prod-queue-version.txt
   ```
2. Run the check from a clean checkout of the commit (it refuses any other `HEAD`). It reads the worker's queue contract, so build the worker's packages first. App images are private, so `GHCR_TOKEN` is a GitHub token with only `read:packages`:
   ```sh
   git worktree add ../insignia-promote <commit> && cd ../insignia-promote
   corepack pnpm install --frozen-lockfile && corepack pnpm --filter '@insignia/worker^...' build
   GHCR_TOKEN=$(cat <read-only-token-file>) node scripts/release/promote-check.mts --commit <commit> \
     --release-profile <INSIGNIA_RELEASE_PROFILE> \
     --ledger ~/prod-ledger.txt --queue-version ~/prod-queue-version.txt
   ```
3. Apply any missing application migrations [through the guarded schema owner](#apply-a-migration-through-the-guarded-schema-owner) in the order printed. Each migration's [notes](#notes-for-a-new-migration) say whether it goes before or after the images. If the queue version differs, hold promotion and follow the [queue upgrade or rollback](#upgrade-the-queue-schema-from-48-to-49). Refresh both readbacks before rerunning the check.
4. Release the commit: `gh workflow run release.yml -f commit=<commit>`. It moves `:stable` for all six images, and within minutes the infra tracker writes the app and site pins to infra and production restarts on them. Don't edit the pins by hand. Edit infra `prod.env` by hand only to change the release profile ([Activate a production Shopify version](#activate-a-production-shopify-version)).
5. Verify production after the release: compare the pins the tracker wrote with the printed ones, then read back the running image IDs, the Shopify Active version and the verifier record against the checked commit, and record them in [Deployed identities](../../docs/delivery/state.md#deployed-identities). A new production Shopify version has its [own steps](#activate-a-production-shopify-version).

#### Promote check for a rollback

Additive migrations stay applied when images roll back, so for an older commit the `production ledger` line normally fails with `applied but not in this commit: …`. The check then exits 1 and prints no pins. That one failure is expected, and the rollback may go on, only when:

- every migration it lists may stay applied under the [rollback limits](#rollback-limits), with the steps in its row done;
- the line does not also say `not applied`;
- every other line passes, the queue schema included.

The digests to release are then in the check's own `images` and `verifier manifest` lines.

### Activate a production Shopify version

The [operating model](../../docs/delivery/operating-model.md#effective-resource-scope) says who may activate a production Shopify version. The verifier compares each store's Functions with the runtime profile. After releasing an approved candidate in Shopify, switch the profile in one infra commit. Production Staging 21b is Active. A Shopify rollback to Staging 15 (v15) with its own profile works only while production runs an image that still has that profile, as `3ee3ab1d` does. Later images always sign base prices, which its Functions refuse. After that, fix forward until a next version is Active and Staging 21b is its rollback. [Delivery state](../../docs/delivery/state.md#deployed-identities)

|  | Staging 15 (rollback target of image `3ee3ab1d`) | Staging 21b (Active) |
| --- | --- | --- |
| Shopify UTC observation | Released 21 December at 18:45:15–24 | Released 23 December at 10:33:55, read back at 10:34:01 |
| Infra PR | [#92](https://github.com/Optidigi/infra/pull/92), merged as `ff054353` | [#99](https://github.com/Optidigi/infra/pull/99), merged as `cdd2a0ab` |
| Version | `1305681100801` | `1308188803073` |
| Tag and profile | `prod-staging15-6528984c-20261221` | `prod-staging21b-6dab481b-20261223` |
| `maxLineFlags` | 0 | 1 |
| `moduleHash` | `912c95ae…` | `14d69da2…` |
| Theme asset version | `01a299c7-fb0c-7b10-9719-bd0208dae0d7`, 22 assets (main `6528984c`) | `01a2a0ac-704e-7918-94cc-1b1a8ed172a5`, 26 assets (main `6dab481b`) |
| Functions | `75db1b4c` (API 2026-10), modules `45533d90…` / `b4a9ec5e…` | `34019d1b`, modules `3426878e…` / `6a5496fb…` |

Never release `1248762724353` or the [NEVER_RELEASE versions](../../docs/delivery/operating-model.md#effective-resource-scope).

Use the candidate and currently Active identities for each new activation, and update this table.

**Before activating:**
1. Release the images that carry the binding to `:stable` under the current profile ([Promote to production](#promote-to-production)), and read production back.
2. Run the promote check with `--release-profile <candidate profile>`. Its `release profile` line must name the candidate version.
3. Open the Optidigi/infra PR that changes only `INSIGNIA_RELEASE_PROFILE` in `apps/insignia/prod.env` to exactly the checked value. Get an independent review, but don't merge it yet.
4. Have the production development storefront passwords (read from each store's admin, never stored) and access to a USD production store.

**Permission.** The [operating model](../../docs/delivery/operating-model.md#effective-resource-scope) covers activation. Record the basis first. It includes re-releasing the current Active version as a rollback.

**Activate:**
1. Set `CANDIDATE_VERSION_TAG` to the checked candidate tag and release it exactly once:
   ```sh
   shopify app release --config shopify.app.prod.toml --version "$CANDIDATE_VERSION_TAG" --allow-updates
   ```
   Always pass `--allow-updates`: without it, Shopify CLI 5.2.2 refuses a non-interactive release that changes extensions, and releases nothing.
2. Read Shopify back through App Management: the candidate is the sole Active version, the version count is unchanged, `1248762724353` and the NEVER_RELEASE versions are inactive, and the Active module config matches the candidate `moduleHash` recorded before activation.
3. Merge the infra PR at once and let infra-sync deploy it (it runs every minute). It recreates web, worker and verifier with the new profile.
4. Expect signing to pause for every shop for about a minute, until all three services run the new profile and the verifier has collected a fresh record.

Infra also has `INSIGNIA_SHOPIFY_RELEASE_HOLD=1` in `prod.env`, which pauses buyer issuance and defers purchase processing around a switch. Its [README](https://github.com/Optidigi/infra#readme) says how to set and clear it.

**Failure modes:**
- Missing `INSIGNIA_RELEASE_PROFILE` in web: it starts without a word and `/live` stays 200, but every admin and buyer route that needs its services answers 503 until web restarts with a valid value. Staff order and artwork routes answer 401 instead, because they cannot sign anyone in. No log line names the cause. A worker with purchases enabled exits at start instead. An empty or unknown value stops both at start.

**Verify:**
- Web, worker and verifier (its command) run the candidate profile. The switch is done only when `/var/lib/infra/last-sync.json` on the host shows the infra commit with an empty `failed`; the containers can be healthy before that.
- A fresh release record names the released version and its Function modules.
- The storefront serves the candidate's theme asset version and every served asset hash matches the candidate package.
- On the production development fixtures an NL/EUR test order may be paid with the test payment method ([operating model](../../docs/delivery/operating-model.md#effective-resource-scope)); its order webhooks must be processed and the purchase recorded.
- A sold-out product shows the #901 sold-out Customise state.
- On the production development fixtures, a USD and an NL/EUR test cart reach checkout at the quoted total. Stop before payment and empty both carts.
- All services are healthy, with no restarts and no warn or error lines.
- Re-check the reviewer localization path and the record identities in [Deployed identities](../../docs/delivery/state.md#deployed-identities), then record the activation there.

**Rollback:**
- **To a profile with a lower `maxLineFlags`, change the profile first**, then release the previous Shopify version at once. In the other order the server keeps signing sets that the restored Functions refuse. Signing pauses until both are back.
- **From Staging 21b to Staging 15**, only with an image that still has its profile, that means: revert [infra #99](https://github.com/Optidigi/infra/pull/99) and keep the current image pins, then run `shopify app release --config shopify.app.prod.toml --version prod-staging15-6528984c-20261221 --allow-updates`. The activation decision covers this rollback.
- **What shoppers lose on Staging 15.** Its theme can't decode cart lines signed with flags 1 and marks them for review. Its Functions refuse them at checkout until the customer renews them. In currencies other than USD and EUR its theme shows Designer's generic error screen, and checkout refuses customized items. So count the sets first ([rollback limits](#rollback-limits)) and prefer fixing forward.
- **Server.** Images older than the binding of the running profile cannot start with it. The server goes back to the commit named in [Deployed identities](../../docs/delivery/state.md#deployed-identities), which runs the same profile. The oldest commit it can go back to is `c9e8f718`, which knows v15 and migrations 94 to 97 but not Staging 21b: first put the profile and Shopify back on Staging 15. Don't use `f6eea226` or older: it knows only 93 migrations, refuses stores that installed without `read_markets` and can't read sets with header flags 1.

  | Image | `c83c37b91dda1e73e61504714cf9dd8b56e15a9a` (current rollback) | `c9e8f7183345c69ea938c7c0d767a825443048a2` (only after Staging 15 is back) |
  | --- | --- | --- |
  | Web | `sha256:163c0aa7256c660d9055757dafc9ff996cdd67822a2e2171ebf71e5857a50482` | `sha256:f962425e15adda88982a1d1b24b18d0374fd3f022017192e68be8a056a30d671` |
  | Worker and signer | `sha256:e593ea4371a425706b186e0c88e105e6cd562e275244b8f1483cf8afa279d222` | `sha256:2d06ee97da3abc2ebd7266cbe631a4b563411bfb73d1c6822aa128e7d34cf31a` |
  | Verifier | `sha256:31ad59a91d3fd0abab1544b47ef8f04ee873621d2220ff7e41b221eaf0353bc1` | `sha256:a72b745d75806ddffe29ad7548e6bad17baf4b2107f86f53026a3fc2f1f01b53` |
  | Verifier code manifest | `27d2d72f740cce5921f391a0877850867d493fbe0715cee74d6b38ae924f06f9` | `541de5f9b31a7273fd2f0d28dd4d22e12f3b0e7546d5710ffffe184f333b844b` |
  | Monitor | `sha256:61e5fd79cc434db17d7338356964935cc98fcf814e61169d9d76376426b42618` | `sha256:34ed32cc5b1ef1af55e8c8aaf28920419bf1e227f28ce6729842d87c0c7e6699` |
  | Host inspector | `sha256:af01c45059f8e3a3e9e5d880ab731ee9d99ed6c593379f57e2f54c69d92dfa60` | `sha256:e8ac7e57e9523bee20733cdc3b5ef588b279ab0ff533a184e0b3f184aceebde0` |
  | Site | `sha256:8a5f4ece2465c232e7296411890fb9aa7beefe9a5be08cc8ce102f6768fbe967` | `sha256:5c6641327ec7eecd738732b7c1f1753bf86894c811f884474a16defc49bb0b23` |

- If the step-2 Shopify readback fails, don't merge the infra PR; roll back.
- Read the rollback back: the previous version is the sole Active version, the version count is unchanged, and web, worker and verifier run the restored profile. Verify a fresh release record for that version and its Function modules, and service health.

## Apply a migration through the guarded schema owner

Staging applies migrations by itself on deploy; production applies each one by hand ([which, and when](#release-channels)). The commands are the same with `insignia-prod-db-1`, after a dry run on an isolated restore of its checkpoint. Order each migration against the images as its own section or its file says, and gate the release on the new ledger with the [promote check](#promote-to-production).

- **Schema owner.** The database's bootstrap role `insignia` (infra `DB_NAME`; `POSTGRES_USER` of the `db` service; a superuser). It owns every application table and function. `psql` inside the `db` container connects as it over the local socket, so no password is read, typed or printed. Never apply a migration as a runtime role.
- **Migrator.** The operations image `ghcr.io/optidigi/insignia-heartbeat` carries every migration of its commit, the pinned `dbmate` (`/srv/insignia/bin/dbmate`) and `scripts/operations/guarded-migration.mts`. That command prints exactly what `dbmate up` runs for the **next** migration only: its `-- migrate:up` block and `INSERT INTO schema_migrations(version)`, in one transaction with `lock_timeout` 5 s. It refuses files marked `transaction:false`, and files whose letters contain "manual apply" once everything else is removed (the `insignia:manual-apply` marker in any spelling, with or without "insignia") unless you pass `--allow-manual`; the automatic staging deploy never passes it. It runs with no network; `psql` in the `db` container executes its output. CI checks on every full run that this path builds the same schema as `dbmate up`.
- **Expected ledger.** You pass the ledger you expect: its row count and last version. The command refuses unless that ledger is a prefix of the image's migrations. In the database, the transaction refuses unless the ledger is exactly that prefix, and checks it again (plus the new version) before `COMMIT`. Any failure, including a lock timeout, leaves nothing applied. It applies only the next file in timestamp order, so a migration merged with an older timestamp than one already applied is refused; give it a new timestamp.

Use the image of the commit being deployed (staging: the commit `:main` points at), or of the newest commit before it that has images (a docs-only commit has none). The host pulls it from private GHCR: log in first as in **Pull an image by hand** above if `docker image inspect $IMG` finds nothing. Without a `read:packages`-only token, never put a broader GitHub token on the host: pull the image on the operator host, check every blob's SHA-256 against GHCR, stream it with `docker save $IMG | ssh prod docker load`, and confirm that the loaded image ID equals the GHCR digest.

**From a checkout.** When the image is not on the host, the same script can print the SQL from a clean checkout of that commit; it needs only Node, no install or build. Done on staging on 19 December 2026 and on production on 20 and 23 December. Set `DB` as below, use this `migrate` in the steps, and count the files with `ls packages/database/migrations | wc -l`:

```sh
migrate() { local sql; sql=$(node scripts/operations/guarded-migration.mts "$@") && printf '%s\n' "$sql" | ssh -o BatchMode=yes prod "docker exec -i $DB psql -X -U insignia -d insignia"; }
```

**From the image**, on the operator machine:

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

**Images without the migrator** (before 8 December 2026) use the same guards from a checkout of the commit that adds the migration. `guarded <file> <rows> <last>` replaces `migrate <rows> <last>` in steps 3 and 4; pipe a dry run through `sed 's/^COMMIT;$/ROLLBACK;/'`:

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

### Notes for a new migration

Most migrations need none. One that needs steps beyond the commands above gets a short subsection here, named after it: before or after the images, the separate grants file, any `transaction:false` procedure, and the readback. Give a longer procedure its own file and link it here. Add its row to the [rollback limits](#rollback-limits) in the same PR. Once it is applied on staging and production, delete the steps and keep the row.

A migration with its own runbook: [88, the shop erasure window](privacy-uninstall-window/README.md). For a restored database that still needs an older one, the steps are in Git: [up to 88](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/runbook-through-2026-12-19.md#applied-migrations), [89 and 90](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/delivery-2026-12-20.md#migration-89-on-staging-and-production), [94 to 97](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/delivery-2026-12-23.md#migrations-94-to-97).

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

### Restore the production database

Follow [database-restore](database-restore/README.md). It stops the app, builds the copy beside the live database, carries forward what must not go back in time (access tokens, signing keys, publications, quotes), repeats every erasure and expiry since the copy, checks it and swaps the two. It also says what is lost for good. It is a last resort:

- A failed release needs no restore: leave the live database as it is and [roll the images back](#rollback-limits) or fix forward.
- If the live database cannot be read, no procedure covers it: stop and ask the owner.

**The copies that exist.** Every production deploy first dumps the database to `/srv/data/insignia/prod/_snapshots/db-<UTC time>.dump`. Only root can read that folder, infra keeps the newest three, and they are on the same volume as the database. A dump holds the database only, not the artwork objects. `AUTO_RESTORE_DB_SNAPSHOT=0` in infra's `prod.env` stops a failed deploy from restoring one by itself: that would skip every step above. The deploy tries the last good images, and if those fail too it stops and keeps the dump for you.

**Never** put a copy in service without repeating the erasures since. A copy from before 14:36 UTC on 19 December 2026 contains the shop erased that day; the last known one was deleted on 20 December.

To look inside a backup archive without any effect on production, restore it into an isolated database with the [backup runbook](../backup/README.md#isolated-restore-and-mandatory-hold).

## Credential rotation procedure

The [current checklist](../../docs/delivery/state.md) records authorization, status and closure evidence for actual credential cutover. This procedure requires a complete consumer/recovery inventory and private custody channel. Identify web/worker/inspector/verifier/backup/monitor/recovery consumers and their active startup dependencies; include storage/provider credentials only when separately allocated. Local rehearsals are not deployed credential rotation.

The owner allocation must name credentials/resources, permitted role/password/profile effects, private delivery, bounded drain/reconnect/rollback and cleanup ownership. Prepare new private credentials, rehearse exact consumers against an isolated target, and freeze old identity/grants/configuration and protected-fact hashes. Under that allocation, drain only identified consumers, cut over private configuration atomically, and verify each actual new connection/readiness/least-privilege path. Independently prove old credentials are rejected and retained facts, schema pins, installation/generation fences and unrelated services are unchanged. Reconcile any unknown operation before retry. Retire old private copies only after active-reference/mount checks and real retention accounting; permanent configuration custody does not extend credential/data lifetimes.

Use the current checklist for exact temporary-copy/data deadlines and recovery targets; this runbook neither extends them nor claims cleanup is scheduled. Preserve permanent configuration custody while enforcing the actual credential/data lifetime.

## EUR admission

Nothing in the current server reads an EUR record: USD and EUR stores sell in every active Market ([spec](../../docs/architecture/implementation-plan.md#4-pricing-engine)). There is no per-release EUR qualification, and a Shopify version switch changes only `INSIGNIA_RELEASE_PROFILE`.

`INSIGNIA_EUR_NL_QUALIFICATION` was removed from infra on 23 December 2026 ([infra #100](https://github.com/Optidigi/infra/pull/100)): neither the running server images nor the rollback images read it.

The protected VAT installation (`stitchs-vat-verification-20261004`) stays `UNRESOLVED_NO_RETRY` and is never an EUR test resource.
