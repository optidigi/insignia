# Current state and owner/operator checklist

This file owns current status, deployed identities, known limits and open owner/operator actions. Permissions and standing approvals are in the [operating model](operating-model.md#effective-resource-scope). Dated records are in the [history](../history/README.md), which is evidence, not instruction.

## Active assignment

Updated 20 December 2026.

1. **Owner, next:** paste the reviewed private v5 instructions into Shopify, verify reviewer access, and decide when to resubmit to the Shopify App Store. There is no deadline; the last resubmission was on 30 November. See the [Shopify review checklist](shopify-review-resubmission.md).
2. **Cleanup: done.** The simplification the owner approved on 19 December (KISS, DRY, YAGNI, cohesion, no regressions) is merged, verified on staging and [released](../history/delivery-2026-12-20.md), with a [comparison](../history/delivery-2026-12-20.md#comparison-before-and-after-the-cleanup) before and after. No agent work is open.
3. **Erased shop: no known copy is left.** On 20 December the production snapshots were [checked as root](../history/delivery-2026-12-20.md#production-snapshots-after-the-erasure) and the last one from before the erasure was deleted, ahead of the 7 January 2027 deadline ([#1032](https://github.com/optidigi/insignia/issues/1032), closed).

The [engineering lead decides](operating-model.md#effective-resource-scope) everything except the resubmission, within the limits listed there. Checklist rows that name the owner need the owner's access, custody or acceptance. Production runs a [named commit](#deployed-identities); staging follows `:main`. Both use Shopify v12 (Staging 12).

**Unverified.**
- **Reviewer access (4.5.4, 4.5.5):** reviewer-equivalent login and the independent walkthrough. A USD incognito attempt stopped at the storefront password gate ([status](shopify-review-resubmission.md#private-reviewer-instructions)).
- **Localization (5.1.2):** a Philippines start on production. Staging 11 passed the full path, and production v11 refused Belgium and Spain correctly ([staging](shopify-review-resubmission.md#16-december-staging-11-buyer-checks), [production](shopify-review-resubmission.md#16-december-production-v11-release-readback)).
- **Artwork chooser (2.1.1):** the native Safari file panel on macOS and iOS. The owner chose to skip it unless a Mac or iPhone check becomes available. The [WebKit check](shopify-review-resubmission.md#13-december-webkit-chooser-check) passed.
- **Shopify v12:** the gaps listed with the [staging](../history/delivery-2026-12-19.md#staging-12-activation) and [production](../history/delivery-2026-12-19.md#production-staging-12-activation) buyer checks.
- **Accessibility ([#978](https://github.com/optidigi/insignia/issues/978), closed by [#1143](https://github.com/optidigi/insignia/pull/1143)):** NVDA, JAWS and VoiceOver, and any screen reader inside a real store. [Orca 50.3 was run](../history/delivery-2026-12-20.md#screen-reader-check-with-orca) against local pages on 20 December, and what it found is fixed ([#1187](https://github.com/optidigi/insignia/pull/1187)); where the focus goes during an upload and after Open request changed after that run. Focus after returning from the Free confirmation, a full Shopify page, is Shopify's. On live staging, a configured sold-out product and missing variant-cell descriptions.

**Waiting for the next Shopify version.** A version for these alone would repeat the candidate, activation and buyer checks on both environments.
- What a buyer sees: a clearer first sold-out message ([#1127](https://github.com/optidigi/insignia/pull/1127)); no option name for a product without variants, where a customised old quantity label is not used until the merchant fills in the new text (no store had customised it on 20 December; [#1170](https://github.com/optidigi/insignia/pull/1170)); a translated word instead of "Selection" on older setups with one option ([#1179](https://github.com/optidigi/insignia/pull/1179)); grammatical French, Spanish and Italian names for the − and + buttons ([#1185](https://github.com/optidigi/insignia/pull/1185)); and a Designer that tells screen readers the step, upload progress, quantity and result of each action ([#1187](https://github.com/optidigi/insignia/pull/1187)).
- Cleanup without a visible change: [#1152](https://github.com/optidigi/insignia/pull/1152), [#1158](https://github.com/optidigi/insignia/pull/1158), [#1160](https://github.com/optidigi/insignia/pull/1160) and [#1164](https://github.com/optidigi/insignia/pull/1164).

**Next Shopify review.** Watch purchase discovery as the [#790 reopen criteria](shopify-review-resubmission.md#9-december-review-feedback) say.

**Open issues and PRs** (20 December). Renovate's dashboard [#728](https://github.com/optidigi/insignia/issues/728), with a three-day dependency age gate, and its PRs. [#1169](https://github.com/optidigi/insignia/pull/1169) (Node 26.15.1) stays red until the Docker image passes that gate, around 22 December; then Renovate completes it and it merges by itself. Deferred work is in the [backlog](../backlog/README.md).

**Test stores and test orders stay** (owner, 14 December) on both environments until after the resubmission and its final confirmation. One cleanup follows then; don't remove any before it. It covers:
- **Production stores:** `insignia-produsd-1214`, `insignia-prodfresh-1214`.
- **Staging stores:** `insignia-blind-1214`, `insignia-reg-a-1214`, `insignia-reg-e-1214`, `insignia-v992-1214`, `insignia-embed-1214`, `insignia-s8fresh-1214`, `insignia-free958-1214`.
- **Orders:** those on `insignia-hardening-eu-1125` (the EUR/two-Market fixture), the 15 December ones on both environments, the [16 and 19 December ones](../history/delivery-2026-12-19.md#active-assignment-until-the-cleanup), and the [cleanup rounds' ones](../history/delivery-2026-12-20.md#staging-verification) (#1011 to #1013 on `insignia-staging-u8gmwyhx`, #1004 on `insignia-produsd-1214`), with their test uploads, drafts and published test products.

**Standing owner decisions** (the [dated decision records](../history/delivery-2026-12-12-to-2026-12-14.md#owner-decisions-12-and-14-december-2026) hold the closed ones).
- Fresh installs, creating and allocating development stores, and complete testing are allowed (#790, 12 December).
- The infra CI runner work is owned by another agent. Don't touch it (12 December).
- Keep the free Pro test plan on `insignia-790-repro-1212`: it costs nothing and keeps Pro features testable in production (14 December).
- Test orders on production development stores are allowed, as many as needed, with the test payment method only ([operating model](operating-model.md#effective-resource-scope), 14 December).

**After App Store approval.** Listing visibility, the Dutch listing, the unused billing event and the old review fixtures are tracked in the [submission record](../history/delivery-2026-11-12-to-2026-12-09.md#historical-submission-and-release-records).

### Picking this up

1. **Verify the checkout.** `git fetch origin`, then check branch, `HEAD` and `git status -sb`. Start new work from current `origin/main`. Preserve dirty work and other worktrees.
2. **Find undeployed changes.** Staging runs `:main`. Production runs the commit in [Deployed identities](#deployed-identities). `git diff --stat <deployed commit> origin/main -- <service paths> ':!*.md'` lists a service's undeployed code. Storefront and Designer changes also need a Shopify version release.
3. **Read** this section, [Known behaviour, limits and open follow-ups](#known-behaviour-limits-and-open-follow-ups) and the [checklist](#owneroperator-checklist) rows your task touches.
4. **Find the owner of a fact.**
   - [Operating model](operating-model.md): workflow, permissions, standing approvals and protected resources.
   - [Specification](../architecture/implementation-plan.md): requirements and the owner decisions behind them.
   - [Runtime README](../../deployment/m5-runtime/README.md): deploy mechanics, [release channels](../../deployment/m5-runtime/README.md#release-channels) and the [guarded schema owner](../../deployment/m5-runtime/README.md#apply-a-migration-through-the-guarded-schema-owner).
   - [History](../history/README.md): dated releases, review rounds, deployments, applied migrations and evidence.
5. **Local tests on the dev host:** use the toolchain pins in the [README](../../README.md). For `TMPDIR`, see [Dev host](#known-behaviour-limits-and-open-follow-ups).
6. **Native QA on the dev host:** `~/insignia-qa/RECIPE.md` (outside the repo) drives the Designer iframe with T3 preview tools. `~/insignia-qa/load/loadtest.mjs` is a bounded scripted-buyer load test. All browsers on the host share one visitor address, so new buyer sessions count against the 60-per-hour per-visitor limit. Leave headroom, empty every cart and place no orders unless a task needs a test order.

## Deployed identities

`Optidigi/infra` (`apps/insignia/`) owns the live Compose file, image pins and environment for both environments. A manual production change records its identities here.

**Production**, host alias `prod`, Compose project `insignia-prod`, `app.insigniacustomizer.com`. Released on 20 December 2026. All six images follow `:stable` at `3c47ea2371ef29cf4510c3c48e790cdac89a4d31`, tree `582467389a983f006e8e88b3cc2407f449f794bf`. [Production tracker](https://github.com/optidigi/infra/commit/241b6451807a2310e276f35cc1e5de353b1a335e) · [Release workflow](https://github.com/optidigi/insignia/actions/runs/50637424697) · [Release record](../history/delivery-2026-12-20.md#rollout-of-the-eighth-release). The server rollback is `d101868c` ([digests](../history/delivery-2026-12-20.md#server-identities-of-the-seventh-release)), on the same application and queue schemas. Shopify, the profile and the EUR record stay on v12. Data is on the encrypted volume at `/srv/data/insignia/prod`.

| Component | Identity | Source |
| --- | --- | --- |
| Shopify Active version | v12 `1303231791105`, profile `prod-staging12-4b9fb6c7-20261219`, theme source `4b9fb6c7`, sole Active of 69 since 12:37 UTC on 19 December. `moduleHash` `8df3c2c04d811bf52f67502f50e23a7ac1f31e1f6652ec74cb3fa2d30b47935d`. All 16 registrations and 15 non-theme configs match v11. | [Production Staging 12 binding](../../deployment/m5-runtime/prod-staging12-4b9fb6c7-20261219-release-binding.json), [#1130](https://github.com/optidigi/insignia/pull/1130) |
| Shopify rollback | v11 `1299267125249`, profile `prod-staging11-f6b20fe9-20261216` and matching EUR SHA-256 `c8ffd6bf69bffff5773d1a44332a49c4a7d6b27eaada87dd2aeea916bc5075d4`. v10 is historical. Version `1248762724353` must never be released. | [Production rollback procedure](../../deployment/m5-runtime/README.md#activate-a-production-shopify-version) |
| Functions | Cart transform WASM `81b97308…`, module `85a11ead…`. Cart validation WASM `909fb140…`, module `a3e0f5a9…`. Both retain their registrations, input queries and API 2026-10. | `959c997295e4a395192d77610bc30f29377b94ef` |
| Web | `ghcr.io/optidigi/insignia-web@sha256:ff2f8395e2c96154322cf306f0b6d76c31d36858d29dfe6afb8921f36eda8ea7`. EUR v2 binds `1303231791105` and Function source `959c997295e4a395192d77610bc30f29377b94ef` (SHA-256 `87c7152b63f518ca5b2155577f8d8f2d381a3b3454458bcfccad7288a80f166f`). | `3c47ea23` |
| Worker and signer | `ghcr.io/optidigi/insignia-worker@sha256:87e466feb5c11653a9da0373a4dfb4e20f358870cb97e4191f569cc80d62581f` for both. Automatic shop erasure is enabled. See [production custody](#production-custody) for configuration ownership. | `3c47ea23` |
| Verifier | `ghcr.io/optidigi/insignia-verifier@sha256:ddff78ac6f976cd0fa65d2745755ba68e0d0df5d20f9f9ae552d4cd4a7b5a8ca`, code manifest `186489a0e6716814605684723682b87de7ff2bd1acc4e8d177edefb8c4a7fc0a`, profile `prod-staging12-4b9fb6c7-20261219`. | `3c47ea23` |
| Monitor | `heartbeat` and `snapshot` use `ghcr.io/optidigi/insignia-heartbeat@sha256:f84ed117ef4149474d56076551f517a218dfb1ccf62044e6e8b792ee0ef7ca9b`. State is in `/srv/data/insignia/prod/monitor`. | `3c47ea23` |
| Host inspector | `insignia-prod-inspector.service` from `ghcr.io/optidigi/insignia-inspector-host@sha256:3854c5a03406ece83b4415dc44302eae2c0e46e4b5cae9388b77bb22300226c8`, released as `:stable`. Active since 14:34:11 UTC on 20 December from release tree `58246738`, zero restarts. | `3c47ea23` |
| Database | PostgreSQL 18.7, database and owner `insignia`, container `insignia-prod-db-1`. Application schema 89 through `20261220000100`, queue schema 49 (pg-boss 12.42.1). | [Migration 89](../history/delivery-2026-12-20.md#migration-89-on-staging-and-production), [queue 49](../history/delivery-2026-12-19.md#queue-schema-49-on-staging-and-production) |
| Marketing site | `insigniacustomizer.com` follows `:stable` through the infra tracker. Image `ghcr.io/optidigi/insignia-site@sha256:3a7bf61413e186f273bd83062c8aa0dbe5a213c1802a8e829c76bcda039d8675`. | `3c47ea23` |

Only the owner's development and review stores are installed in production. `insignia-prodfresh-1214` and `insignia-produsd-1214` were installed fresh on 14 December on the Free plan and left installed; they stay until the cleanup after the resubmission ([active assignment](#active-assignment)), so don't uninstall either before it.

One infra tracker commit moves the app and site pins together. The infra deploy then runs in order: the app containers, the host inspector (it restarts only when its unit changes, and the unit path names the release's source tree, so every new commit restarts it), then the site. Both trail the web switch by about a minute.

**Staging**, Compose project `insignia-staging`, `app-staging.insigniacustomizer.com`. Staging follows `:main` automatically; merges move it on. It ran the production commit `3c47ea23` from 14:23 UTC on 20 December, with the six images of the production table. The Shopify theme source is `4b9fb6c75e95e59ccb83636d6fd2a3f8851642e5`. [Staging tracker](https://github.com/optidigi/infra/commit/0714113cf69ed059ef603b91b1ec6e3a3f682e8a) · [Staging check](../history/delivery-2026-12-20.md#rollout-of-the-eighth-release).

Shopify version `1302893035521` (tag `insignia-staging-12-4b9fb6c7`, `moduleHash` `811e7c82…`) is sole Active out of 12 since 02:55 UTC on 19 December. [Infra #81](https://github.com/optidigi/infra/pull/81), merged as `3867ae15`, switched staging to profile `staging-insignia-staging-12-4b9fb6c7` and EUR record SHA-256 `5db6b8eb7d02fe1494d3acfa8e305807de645c0984108b785cb79304d4734776`. The staging rollback target is v11 `1299179339777` (tag `insignia-staging-11-f6b20fe9`, `moduleHash` `2130adf4…`), profile `staging-insignia-staging-11-f6b20fe9` and EUR record SHA-256 `53b28fd1…f628d`. Staging has the same application and queue schemas as production, and no `heartbeat` or `snapshot` containers. The [staging deployment route](../../deployment/m5-runtime/README.md#release-channels) applies pending migrations automatically unless they require manual application.

Long-lived staging development stores: `insignia-staging-us-review` and `insignia-staging-u8gmwyhx`. The 14 December stores are listed in the [active assignment](#active-assignment).

**Staging boundaries.** The Shopify Admin API IP allowlist stays enforced on staging, as on production; manual Admin calls from the host must use IPv4 ([runtime README](../../deployment/m5-runtime/README.md)). Staging and production run the same per-store verifier image with their own release profiles. Reconcile journals before a verifier rollback across journal versions. See the [verifier runbook](../../deployment/release-verifier/README.md).

### Production custody

- Optidigi/infra holds the live configuration: `apps/insignia/compose.yaml`, `prod.env` and `staging.env`, deployed as Compose project `insignia-<env>`. Secrets are under `/srv/secrets/insignia/<env>` (`app.env`, `files/`), data under `/srv/data/insignia/<env>`. The database and its owner role are `insignia`.
- Infra's `bin/insignia-inspector` installs the artwork inspector as the user unit `insignia-<env>-inspector.service`.
- The encrypted volume holds `postgres/`, `runtime-state/`, `monitor/`, and the active artwork inspector package and `inspection.env`. The former `releases/` directory is empty.
- Older docs name release directories on `prod` and the encrypted archive `prod-cleanup-20261127`. Neither exists any more on either machine. Files that were in Git are only in Git history; the rest is gone.
- Run deployment tools from the canonical checkout. See the [artifact custody procedure](../../deployment/m5-runtime/README.md#production-artifact-custody).
- The host has no mutable checkout; services use immutable images and packages.
- The [production cutover record](../history/delivery-2026-11-12-to-2026-12-09.md#production-cutover-16-november-2026) covers the encrypted volume, storage and credentials.

## Known behaviour, limits and open follow-ups

**Native coverage gaps.** These remain unverified natively: the Shopify app-proxy 429 with `Retry-After`, the storefront Renew action on an expired quote, the phone keyboard with the pinned editor canvas, mobile Products scrolling and visible-tab toast timing. German cart messages shipped, but the observed store only published English. See the [dated observations](../history/delivery-2026-11-12-to-2026-12-09.md#launch-hardening-and-merchant-issue-batch).

**Known behaviour.**
- A refused Free publish still saves the draft first, so `draft_version` advances with no content change (seen on `insignia-free958-1214`, 14 December).
- `products/delete` inbox rows read `attempts` 0 even once processed, while order receipts read 1. This is expected: `inbox_messages.attempts` counts only the purchase runner's leases, which are the order receipts' retry budget (`packages/database/src/repositories/purchase.ts`); `productPresence.processDeleteInbox` settles a receipt in one locked transaction without a lease. Read a receipt's `state`, not `attempts`.
- In the 14 December staging USD check, the checkout address defaulted to the Netherlands for the US buyer; the total was correctly in USD.
- A fresh design starts on the product page's selected colour only while it is untouched (#499). After "Continue your design?", Start a new design keeps the discarded draft's colour. The product form is read by theme convention (`form[action*="/cart/add"] [name=id]`, fallback `?variant=`), so a theme without either starts on the first colour.
- The idle editor polls every 25 seconds within the installation refresh-ahead window ([#1014](https://github.com/Optidigi/insignia/pull/1014)). A tab return or poll restart can still make one inline read. The same release clarified the write banner when there's nothing to retry. [#1011](https://github.com/Optidigi/insignia/pull/1011) logs a superseded refresh-ahead 401 while the newer exchange is in flight.
- Market-aware availability ([#962](https://github.com/Optidigi/insignia/issues/962)): a store that has yet to record the staff scope grant still uses the shop-wide Admin check. The locked-channel fallback is unexercised live ([limits](../history/delivery-2026-12-15.md#verification-and-limits)).
- A restored draft labels its artwork with the translated word for artwork ("Artwork", "Ontwerp", …) instead of the file name. Drafts store IDs only (#423).
- On a same-page reopen, an unapplied Designer quantity edit is kept. After a reload the cart quantity is used (#397, #403).
- Cart replacement adds new lines before removing old ones (#353), so it briefly needs extra stock. After a 422 it falls back to `cart/change.js`. That pairing is heuristic and can still refuse when stock is tight ([spec §8.4](../architecture/implementation-plan.md#84-acceptance-and-cart-application)).
- Reinstalled shops follow the same erasure contract as generation 1. Verified app-reading staff can set up the offline credential.
- Installations from before 19 November 2026 may still hold `read_all_orders`. The active release declares `read_orders` ([review items](shopify-review-resubmission.md#other-review-items)).
- First publish takes 6.9–9.3 s median on production, measured from the click to "Published" (#656 target of 10 s met on 13 December; staging is slower). The [measurements](../history/delivery-2026-12-12-to-2026-12-14.md#performance-work-13-december-2026) list the cases.

**Limits.**
- The signer's 120 signatures per minute per shop (burst 60) is the next per-shop throughput cap.
- Emergency revoke (#375) needs a staff session in the embedded admin. The signing page locks itself read-only in a browser after one start, so a second run needs another browser profile or cleared site data. An operator-only path without a staff session would need new owner decisions ([runtime README](../../deployment/m5-runtime/README.md#signing-wrapping-key-kek-custody)).
- A theme release (a new Shopify app version) pauses signing for about a minute. The pause runs from the infra change that switches the release profile and EUR record until web, worker and verifier all run the new profile and a fresh release record is collected. Creating the inactive candidate changes nothing at runtime ([runtime README](../../deployment/m5-runtime/README.md#deploy-next)). The 30–43 minute fail-closed windows measured on rewrite-dev in November came from a check removed on 1 December.
- The production `snapshot` service logs `heartbeat_snapshot_incomplete`. The backup marker is still an owner item ([checklist](#owneroperator-checklist)). `stalledCount` is 0 since the 19 December erasure.
- With unsaved changes, a clicked link is held, and after Discard the merchant clicks it again. Shopify's App Bridge stops link clicks while its save bar is visible, before the app sees them, so this is the same in every embedded app.
- Discovery monitoring assessment closed on 16 December. One scheduled failure and 25 consecutive scheduled failures can leave identical cursor state, and watermark age would produce false positives. Continue using existing worker diagnostics and the #790 review watch. The assessment calls for no new monitor grants or alert. [#1035 findings](https://github.com/Optidigi/insignia/issues/1035).
- **A new store's cart Functions fail open until ready ([#956](https://github.com/Optidigi/insignia/pull/956), [#970](https://github.com/Optidigi/insignia/pull/970), [spec §6.2](../architecture/implementation-plan.md#62-function-installation-and-projections); on staging and production).** Both Functions are created without blocking, so ordinary carts work while Shopify has not yet run them. Nothing is signed or published meanwhile: a publish answers `STORE_PREPARING` with the local time to retry. A publish at least 30 minutes after creation turns blocking on; there is no background promotion. **Residual risk:** if Shopify still has not run the Functions then, every cart on the store fails until it does. [Problem, fix and verification](../history/delivery-2026-12-19.md#cart-functions-fail-open-until-ready).
- **Deleting the chosen product in Shopify frees the Free slot ([#958](https://github.com/Optidigi/insignia/pull/958), part of [#945](https://github.com/Optidigi/insignia/issues/945), on staging and, since 14 December, production).** The next publish of another product replaces the choice. Only Shopify's "no such product" answer frees it; a failed read keeps it held. [Staging evidence](../history/delivery-2026-12-12-to-2026-12-14.md#free-slot-after-the-chosen-product-is-deleted-958).
- `outbox_events` rows stay `pending` by design: there is no dispatcher ([spec §10.3](../architecture/implementation-plan.md#103-atomicity-and-external-work)). Each worker maintenance pass erases their payload once `purge_after` passes (earliest 15 May 2027 in production, 8 June 2027 on staging), so the heartbeat's overdue-deletion count for them returns to zero within a maintenance pass ([#963](https://github.com/Optidigi/insignia/issues/963), migration 85). Migration 85 and the worker change are live on both environments. No payloads were due at the release readback.
- The protected VAT installation (`stitchs-vat-verification`) has no stored credential. The worker logs `lifecycle_credential_unavailable` at warn, once per process start and then at most hourly. It stays `UNRESOLVED_NO_RETRY`. Its leftover per-shop uninstall subscription stays by owner decision.
- Rollback limits are in the [runtime README](../../deployment/m5-runtime/README.md#current-state).
- Production artwork bucket `insignia-production` (EU jurisdiction): CORS allows any origin for GET/PUT/HEAD with `Content-Type`; signed URLs authorize each request. Objects under `artwork/quarantine/` are deleted 1 day after upload, and unfinished multipart uploads after 7 days.
- Cloudflare ends TLS for `app.insigniacustomizer.com` at its edge and reaches the host through its tunnel, which carries plain HTTP to Traefik. Infra's Traefik configuration has no certificate resolver, so the earlier Let's Encrypt certificate (expiry 9 Feb 2027) no longer serves traffic; read from the configuration, not on the host ([runtime README](../../deployment/m5-runtime/README.md#cloudflare-only-origin)).

**Dev host.**
- `frontend/designer/scripts/customer-localization-browser-check.mts` fails two tests locally on this host only (Chromium crash or timeout). They pass in CI.
- `/tmp` is a 10 GB tmpfs in RAM, shared by every agent on the host. Point `TMPDIR` for isolated PostgreSQL and test temp directories at a directory under your home.

Older observations and limits are in the [delivery history](../history/delivery-2026-11-12-to-2026-12-09.md#earlier-continuing-limits), the [deploy history](../history/delivery-2026-11-10-to-2026-11-13.md) and the [rewrite-dev UI review notes](../history/rewrite-dev-through-2026-11-15.md#rewrite-dev-ui-review-notes-november-2026).

## Owner/operator checklist

Each row is an open obligation. Private access uses existing verified SSH and custody, or an owner-approved private channel, never chat or Git. The full rows as of 11 December 2026 are in the [history](../history/delivery-2026-11-12-to-2026-12-09.md#owneroperator-checklist-rows-as-of-11-december-2026).

| Item | Next action | Closes with |
| --- | --- | --- |
| Backups and key custody | **Owner:** back up `/srv/data/insignia/prod`. Keep `/root/insignia-luks.key` and `/srv/secrets/insignia/prod/files/signing-wrap-keys.json` in custody separate from those backups. Make the backup job write `/srv/data/insignia/prod/monitor/backup-marker/insignia-backup.json` (`{"version":1,"completedAt":<ms>,"target":"<label>"}`, UID 1000, 0600, atomic) after each verified backup. | The monitor's backup signal reads `ok`. Until the first marker it reads `unknown`. |
| Complete backup and recovery | **Owner/operator:** allocate off-host credentials, a recipient certificate and separate recovery-key custody. Install daily encrypted backup and do an isolated full recovery. **Agent:** prepare the runbook and rehearse safe parts locally. | An actual off-host database and object restore, erasure and expiry replay before exposure, measured RPO 24 h / RTO 4 h, and signed-off ownership. [Backup runbook](../../deployment/backup/README.md). |
| Before the first real merchant | **Owner:** backups (above), secret rotation, the production backup script reconciliation and the inspector restart decision. The Stitchs and Superfunny pilot waits for these. | Owner confirmation. |
| Monitoring alerts | **Owner:** confirm the alert mails reach `insignia@optidigi.nl`. | Owner confirmation. |
| Reboot recovery | **Owner go, operator:** a second reboot drill. The first (16 Nov) found the database IP clash that was fixed by moving it to `10.0.7.250`. | All containers, the inspector and the database return after reboot. |
| Customer artwork email mode | Production has run customer mode since 16 November 2026 by owner decision ([record](../history/delivery-2026-11-12-to-2026-12-09.md#launch-items-16-november-2026-evening), [integration](../architecture/customer-artwork-integration.md)). It was not re-read after the 30 November infra move. **Agent:** read only the `mode` field of the production email profile under `/srv/secrets/insignia/prod/files/` (shape in `apps/worker/src/customer-artwork-email.ts`). The profile also holds an API token: never print the file. | A recorded readback of `mode`. |
| VAT uninstall/privacy | **Owner/native operator:** reconcile the original VAT dispatch (`998524223812`, generation 1) through actual provider state and genuine callback evidence. It stays **UNRESOLVED_NO_RETRY**: no retry, reinstall or fabricated callback. | Actual settlement plus qualified erasure and reinstall fencing. [Record](evidence/technical-merchant-completion/NATIVE.json), [lifecycle runbook](../../deployment/lifecycle/README.md). |
| Merchant UI and Designer visual acceptance | **Agent:** support review of the deployed UI on wide and narrow screens. **Owner:** accept the native admin and Designer UI. | Explicit owner acceptance of real screens. |
| Paid billing evidence | Free, Standard and Pro are live. Plan changes passed at no charge on development stores. | A paid invoice. See [other review items](shopify-review-resubmission.md#other-review-items). |
| GitHub Actions billing for `Optidigi/infra` | Deferred by the owner. | Owner decision. |
| Overdue development retention | **Retention operator:** verify and record closure of the [expired development captures and records](../history/delivery-2026-11-12-to-2026-12-09.md#time-bound-retention-and-private-custody-deadlines-passed), or **owner:** close it. Deleting the encrypted dev database dump in `~/.local/share/insignia/archive-20261116/` on prod is the owner's call ([cutover record](../history/delivery-2026-11-12-to-2026-12-09.md#production-cutover-16-november-2026)). These records authorize no new deletion. | Recorded closure per record, or the owner's closure. |
| Merchant rollout — not approved | **Engineering lead:** decide on rollout, with a recorded basis, after the applicable gates close. **Agent/operator:** verify the exact source, artifacts, configuration and installations first. | A recorded decision. Native smoke tests and internal review are not rollout approval. |
