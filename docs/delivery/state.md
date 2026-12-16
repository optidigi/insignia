# Current state and owner/operator checklist

This file owns current status, deployed identities, known limits and open owner/operator actions. Permissions and standing approvals are in the [operating model](operating-model.md#effective-resource-scope). Dated records are in the delivery history: [12 November to 11 December](../history/delivery-2026-11-12-to-2026-12-09.md), [12 to 14 December](../history/delivery-2026-12-12-to-2026-12-14.md) and [15 December](../history/delivery-2026-12-15.md).

## Active assignment

Updated 16 December 2026. **Full hardening and optimization before Shopify App Store resubmission.** The owner approved the full hardening round on 16 December and set no resubmission deadline. The last resubmission was on 30 November. **Version 10 is Active on staging and production.** After hardening, the owner will paste the reviewed private v5 instructions into Shopify, verify reviewer access and decide when to resubmit. Reviewer-equivalent login and the independent walkthrough remain unverified. See the [Shopify review checklist](shopify-review-resubmission.md).

- **5.1.2 storefront localization.** On production v10, the USD development-store rehearsal paid a US/USD test order, verified the Belgium and Spain refusals with an unchanged cart, and reopened Designer after switching back to the US. The run did not start in the Philippines or exercise a fresh Designer draft. [Version 10 reviewer checks](shopify-review-resubmission.md#15-december-version-10-reviewer-checks).
- **2.1.1 artwork chooser.** The native Safari file panel on macOS/iOS is unverified. The owner chose to skip it unless a Mac or iPhone check becomes available. The [13 December WebKit check](shopify-review-resubmission.md#13-december-webkit-chooser-check) passed.
- **4.5.4 and 4.5.5 reviewer access.** The separate USD incognito check reached the storefront password gate only. The protected reviewer fixture was untouched. [Private reviewer instructions and access status](shopify-review-resubmission.md#private-reviewer-instructions).
- **Performance.** Production v10 completed 60 accepted mobile Lighthouse runs. Weighted loaded minus blocked was +0.43 points on USD and −0.29 on EUR, within Shopify's 10-point benchmark. [Method, Home outliers and uncertainty](shopify-review-resubmission.md#15-december-production-lighthouse-version-10).
- **Hardening baseline.** The 16 December staging v10 run on main `b0c88cb6` measured merchant navigation, saves and publication, and the USD buyer path through checkout arrival. [Timing boundaries, sample counts, medians and observed maxima](../history/delivery-2026-12-16.md#staging-v10-hardening-baseline).
- **3.2.1 order permissions.** The updated public scope page and linked screenshot were verified through Cloudflare after the #1029 release. [Publication readback](../history/delivery-2026-12-15.md#1029-release-and-scope-evidence).

**Shopify app versions.** Version 10 includes the theme and Designer updates in [#1022](https://github.com/Optidigi/insignia/pull/1022) and the required `unauthenticated_read_product_listings` scope for Market availability ([#1018](https://github.com/Optidigi/insignia/pull/1018)). Functions stay on API 2026-10 from `959c9972`. The two EUR records were rebound with only `activeVersionRef` changed. Staging activated `1296666296321` at 12:48Z, and production activated `1296795500545` at 13:52Z. [Deployed identities](#deployed-identities) · [Release history](../history/delivery-2026-12-15.md).

Pricing (Free, Standard, Pro; 0-day default Standard trial) and the public English and Dutch Terms were [read back on 10 December](shopify-review-resubmission.md#10-december-production-pricing-and-terms). Production checkout and order scopes were [read back on 11 December](shopify-review-resubmission.md#11-december-production-checkout-and-order-scopes).

**Open production privacy hold ([#1032](https://github.com/Optidigi/insignia/issues/1032)).** At 16:04 UTC on 16 December, the read-only check found no newer qualifying Shopify request after the 48-hour grace interval. The current request arrived 61.321 ms before the exact generation 2 uninstall proof. Generation 2 is inactive and generation 1 has a qualifying fence. The conservative planning deadline is **7 January 2027 at 17:19 UTC**, based on the first observed uninstall. On 16 December the owner explicitly approved implementation and isolated rehearsal only for the one-use operator path. Production migration, privilege changes, deployment of the operator path and erasure each require separate explicit approval. Any change to automatic erasure policy is a separate decision. The hold stays in effect and the readback stays in private operator custody. [Operator decision and synthetic baseline](shop-erasure-operator-decision.md#isolated-rehearsal-and-acceptance).

**Production release.** `:stable` runs main `b0c88cb6` on all six images. [#1029](https://github.com/Optidigi/insignia/pull/1029) refreshed the reviewer scope evidence. The Shopify activation and migrations 85–87 belong to the earlier v10 rollout. [#1029 release readback](../history/delivery-2026-12-15.md#1029-release-and-scope-evidence) · [Version 10 rollout](../history/delivery-2026-12-15.md#version-10-rollout).

**Purchase discovery.** [#790](https://github.com/Optidigi/insignia/issues/790) closed after the Dashboard readback found shop-wide 404s consistent with teardown. See the [next-review watch and reopen criteria](shopify-review-resubmission.md#9-december-review-feedback).

**Hardening issue records.** [Mixed variant availability (#1033)](https://github.com/Optidigi/insignia/issues/1033) documents how a shop-wide fallback can lose a confirmed country stock refusal when another selected variant is invisible. [Bounded HTTP status logging (#1034)](https://github.com/Optidigi/insignia/issues/1034) covers purchase discovery failures.

**Open issues.**
- [#978](https://github.com/Optidigi/insignia/issues/978) tracks remaining accessibility checks after [#1020](https://github.com/Optidigi/insignia/pull/1020). [#986](https://github.com/Optidigi/insignia/issues/986) tracks Designer lint coverage after [#1021](https://github.com/Optidigi/insignia/pull/1021) added admin coverage.
- Tab from the Designer's Browse files button lands on a visually hidden file input. Reproduced in the local Chromium fixture. [#1048](https://github.com/Optidigi/insignia/issues/1048).
- [#1015](https://github.com/Optidigi/insignia/issues/1015) tracks an extra installation read during an editor poll. [#1027](https://github.com/Optidigi/insignia/issues/1027) tracks the Designer frame title after a language switch.
- [#728](https://github.com/Optidigi/insignia/issues/728) tracks Renovate updates. The 16 December hardening round supersedes the earlier deferral of [pg-boss #1019](https://github.com/Optidigi/insignia/pull/1019) for assessment and rollout preparation. The three-day dependency age gate still applies.

**Released fixes.**
- [#945](https://github.com/Optidigi/insignia/issues/945): stored setups for products deleted in Shopify. Shipped in [#958](https://github.com/Optidigi/insignia/pull/958) (the Free slot part, [behaviour](#known-behaviour-limits-and-open-follow-ups)), [#974](https://github.com/Optidigi/insignia/pull/974) (the handler and sweep mark setups whose product was deleted, so the Home checklist, Free publish decisions and method changes skip them; live on staging and, since 14 December, production, with migration 84) and [#975](https://github.com/Optidigi/insignia/pull/975) (the `products/delete` subscription; live on both environments since the 14 December activations; one deletion on each was received once and marked its setup). The remaining storage growth is by design: rows are kept and marked deleted, as revisions are immutable and orders may refer to them.
- [#962](https://github.com/Optidigi/insignia/issues/962) (Market-aware availability): v10 is live. A paid EUR path verified the Storefront check in production after the staff scope approval and the next credential refresh. Stores that have yet to record the grant still use the shop-wide Admin check. The staging catalog experiment ended before a quote, and the locked-channel fallback was not exercised live. [Verification and limits](../history/delivery-2026-12-15.md#verification-and-limits).


**Test stores stay** (owner, 14 December) on both environments until after the resubmission and its final confirmation. One cleanup follows then; don't remove test stores before it. Stores from 14 December to remove in it:
- Production: `insignia-produsd-1214`, `insignia-prodfresh-1214`.
- Staging: `insignia-blind-1214`, `insignia-reg-a-1214`, `insignia-reg-e-1214`, `insignia-v992-1214`, `insignia-embed-1214`, `insignia-s8fresh-1214`, `insignia-free958-1214`.

`insignia-hardening-eu-1125` is the EUR/two-Market fixture; its test orders stay until the same cleanup, along with the 15 December test orders on both environments. New bugs from testing follow the [workflow](operating-model.md#work-in-verifiable-increments).

**After App Store approval.** Listing visibility, the Dutch listing, the unused billing event and the old review fixtures are tracked in the [submission record](../history/delivery-2026-11-12-to-2026-12-09.md#historical-submission-and-release-records).

**Standing owner decisions** (the [dated decision records](../history/delivery-2026-12-12-to-2026-12-14.md#owner-decisions-12-and-14-december-2026) hold the closed ones).
- #790: fresh installs, creating and allocating development stores, and complete testing are allowed (12 December).
- The infra CI runner work is owned by another agent. Don't touch it (12 December).
- Keep the free Pro test plan on `insignia-790-repro-1212`: it costs nothing and keeps Pro features testable in production (14 December).
- Test orders on production development stores are allowed, as many as needed, with the test payment method only ([operating model](operating-model.md#effective-resource-scope), 14 December).
- Test stores on both environments stay until after the resubmission and its final confirmation, then one cleanup (14 December).

### Picking this up

1. **Verify the checkout.** `git fetch origin`, then check branch, `HEAD` and `git status -sb`. Start new work from current `origin/main`. Preserve dirty work and other worktrees.
2. **Find undeployed changes.** Staging runs `:main`. Production runs the commit in [Deployed identities](#deployed-identities). `git diff --stat <deployed commit> origin/main -- <service paths> ':!*.md'` lists a service's undeployed code. Storefront and Designer changes also need a Shopify version release.
3. **Read** this section, [Known behaviour, limits and open follow-ups](#known-behaviour-limits-and-open-follow-ups) and the [checklist](#owneroperator-checklist) rows your task touches.
4. **Find the owner of a fact.**
   - [Operating model](operating-model.md): workflow, permissions, standing approvals and protected resources.
   - [Specification](../architecture/implementation-plan.md): requirements and the owner decisions behind them.
   - [Runtime README](../../deployment/m5-runtime/README.md): deploy mechanics, [release channels](../../deployment/m5-runtime/README.md#release-channels) and the [guarded schema owner](../../deployment/m5-runtime/README.md#apply-a-migration-through-the-guarded-schema-owner).
   - Delivery history ([12 November to 11 December](../history/delivery-2026-11-12-to-2026-12-09.md), [12 to 14 December](../history/delivery-2026-12-12-to-2026-12-14.md), [15 December](../history/delivery-2026-12-15.md)): dated roadmaps, review rounds, releases, deployments and evidence.
5. **Local tests on the dev host:** use the toolchain pins in the [README](../../README.md). For `TMPDIR`, see [Dev host](#known-behaviour-limits-and-open-follow-ups).
6. **Native QA on the dev host:** `~/insignia-qa/RECIPE.md` (outside the repo) drives the Designer iframe with T3 preview tools. `~/insignia-qa/load/loadtest.mjs` is a bounded scripted-buyer load test. All browsers on the host share one visitor address, so new buyer sessions count against the 60-per-hour per-visitor limit. Leave headroom, empty every cart and place no orders unless a task needs a test order.

## Deployed identities

`Optidigi/infra` (`apps/insignia/`) owns the live Compose file, image pins and environment for both environments. A manual production change records its identities here.

**Production**, host alias `prod`, Compose project `insignia-prod`, `app.insigniacustomizer.com`. Read back on 15 December 2026 after the #1029 release. The app follows `:stable` at `b0c88cb6ee1afbccc9f8141b3003046ba4dcae4f`. The v10 profile and EUR binding date to the [13:53 UTC profile switch](../history/delivery-2026-12-15.md#version-10-rollout). Data is on the encrypted volume at `/srv/data/insignia/prod`.

| Component | Identity | Source |
| --- | --- | --- |
| Shopify Active version | `1296795500545`, profile `prod-staging10-bc27d511-20261215`, released at 13:52:05–11Z, the only Active version of 67. `moduleHash` `2eda3f07…`. The rollback target is `1295624372225` with its v9 profile and EUR record. Version `1248762724353` must never be released. | [Production release binding](../../deployment/m5-runtime/prod-staging10-bc27d511-20261215-release-binding.json), [#1028](https://github.com/Optidigi/insignia/pull/1028) |
| Functions | Cart transform WASM `81b97308…`, module `85a11ead…`. Cart validation WASM `909fb140…`, module `a3e0f5a9…`. Both retain their registrations, input queries and API 2026-10. | `959c9972` |
| Web | `ghcr.io/optidigi/insignia-web@sha256:af3a6538…`. EUR v2 binds `1296795500545` and Function source `959c9972` (SHA-256 `55d03aef…d8e9c5`, rollback `a25fee8c…`). | `b0c88cb6` |
| Worker and signer | `ghcr.io/optidigi/insignia-worker@sha256:3af1a6b8…` for both. Automatic shop erasure is enabled. The signer mounts the wrapping key from `files/signing-wrap-keys.json` under the secrets directory. | `b0c88cb6` |
| Verifier | `ghcr.io/optidigi/insignia-verifier@sha256:91b143cf…`, profile `prod-staging10-bc27d511-20261215`. | `b0c88cb6` |
| Monitor | `heartbeat` and `snapshot` use `ghcr.io/optidigi/insignia-heartbeat@sha256:fc8da7db…`. State is in `/srv/data/insignia/prod/monitor`. | `b0c88cb6` |
| Host inspector | `insignia-prod-inspector.service` from `ghcr.io/optidigi/insignia-inspector-host@sha256:fb09c643…`, source tree `41d7f37b…`. Startup file is `/srv/secrets/insignia/prod/files/inspection.env`. | `b0c88cb6` |
| Database | PostgreSQL 18.7, database and owner `insignia`, container `insignia-prod-db-1`. Application schema 87 through `20261215000300`, queue schema 48 (pg-boss 12.41.0). | [Migration readback](../history/delivery-2026-12-15.md#migrations-8587) |
| Marketing site | `insigniacustomizer.com` follows `:stable` through the infra tracker. Image `ghcr.io/optidigi/insignia-site@sha256:97613f9a…`. | `b0c88cb6` |

Only the owner's development and review stores are installed in production. `insignia-prodfresh-1214` and `insignia-produsd-1214` were installed fresh on 14 December on the Free plan and left installed; they stay until the cleanup after the resubmission ([active assignment](#active-assignment)), and uninstalling either needs the owner's go.

One infra tracker commit moves the app and site pins together. The infra deploy then runs in order: the app containers, the host inspector (it restarts only when its unit changes, and the unit path names the release's source tree, so every new commit restarts it), then the site. Both trail the web switch by about a minute.

**Staging**, Compose project `insignia-staging`, `app-staging.insigniacustomizer.com`. Staging follows `:main` automatically and synced `b0c88cb6` at the [17:03 UTC readback](../history/delivery-2026-12-15.md#1029-release-and-scope-evidence). The verification round started on `87618f0f` and the buyer checks ran on `4e11dab9` after the Published toast fix deployed. Shopify version `1296666296321` (tag `insignia-staging-10-bc27d511`, `moduleHash` `f0dbf5fd…`) has been the only Active version of 10 since 12:48Z on 15 December. [Infra #71](https://github.com/optidigi/infra/pull/71), merged as `7fc37b7e`, switched staging to profile `staging-insignia-staging-10-bc27d511` and EUR record SHA-256 `3efdf5c4…a6012b` at 12:52Z. The rollback target is Staging 9 `1295623684097` with EUR record `09b10513…ef7a7c`. Both environments have application schema 87 through `20261215000300` and queue schema 48. Staging has no `heartbeat` or `snapshot` containers. The [staging deployment route](../../deployment/m5-runtime/README.md#release-channels) applies pending migrations automatically unless they require manual application.

Long-lived staging development stores: `insignia-staging-us-review` and `insignia-staging-u8gmwyhx`. The 14 December stores are listed in the [active assignment](#active-assignment).

**Staging boundaries.** The Shopify Admin API IP allowlist stays enforced on staging, as on production; manual Admin calls from the host must use IPv4 ([runtime README](../../deployment/m5-runtime/README.md)). Staging and production run the same per-store verifier image with their own release profiles. Reconcile journals before a verifier rollback across journal versions. See the [verifier runbook](../../deployment/release-verifier/README.md).

### Production custody

- Optidigi/infra holds the live configuration: `apps/insignia/compose.yaml`, `prod.env` and `staging.env`, deployed as Compose project `insignia-<env>`. Secrets are under `/srv/secrets/insignia/<env>` (`app.env`, `files/`), data under `/srv/data/insignia/<env>`. The database and its owner role are `insignia`.
- Infra's `bin/insignia-inspector` installs the artwork inspector as the user unit `insignia-<env>-inspector.service`.
- The encrypted volume holds `postgres/`, `runtime-state/`, `monitor/`, and the active artwork inspector package and `inspection.env`. The former `releases/` directory is empty.
- Older docs name release directories on `prod`. Those files are now in the encrypted archive `~/.local/share/insignia/deployment-archive/prod-cleanup-20261127.tEgvx4` on the operator host, under their original paths.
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
- The Designer document title updates when its language changes. The outer iframe title kept the opening language in the staging v10 run.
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
- The production `snapshot` service logs `heartbeat_snapshot_incomplete`. The backup marker is still an owner item ([checklist](#owneroperator-checklist)). `stalledCount` is 1: the known review-store [privacy hold](#active-assignment).
- Discovery monitoring assessment closed on 16 December. One scheduled failure and 25 consecutive scheduled failures can leave identical cursor state, and watermark age would produce false positives. Continue using existing worker diagnostics and the #790 review watch. The assessment calls for no new monitor grants or alert. [#1035 findings](https://github.com/Optidigi/insignia/issues/1035).
- **A new store's cart Functions fail open until ready ([#956](https://github.com/Optidigi/insignia/pull/956), [#970](https://github.com/Optidigi/insignia/pull/970), on staging and production).**
  - **Problem (13 December, staging).** Functions created with `blockOnFailure` on a brand-new store made every cart fail, plain `POST /cart/add.js` included, with "A runtime error occurred while running the validation.", until Shopify first ran them. That took about 18 minutes on `insignia-review-fresh-1213` and about 11.5 minutes on `insignia-fnusd-1213`; on `insignia-fnwindow-1213` they ran after 6 seconds. The cause is on Shopify's side and does not depend on the Function source ([#954](https://github.com/Optidigi/insignia/pull/954)).
  - **Fix (owner decision 13 December, [spec §6.2](../architecture/implementation-plan.md#62-function-installation-and-projections)).** Both Functions are created without blocking at the first product draft create or save by staff, after a fresh online exchange, or at the first publish if that comes first. A half-finished creation is completed the same way. Ordinary carts keep working. Nothing is signed or published while blocking is off, because the verifier still requires it: a publish answers `STORE_PREPARING`, and the admin shows the local time from which the merchant can publish again.
  - **Before the first publish ([#970](https://github.com/Optidigi/insignia/pull/970), released in `53466b93` on 14 December).** While the wait runs, Home and the product editor show an info notice with the local time from which the store can publish. The time comes from this web process's own Function checks, so a restart forgets it until the next draft write or publish checks the store.
  - **Turning blocking on.** It happens on the first publish at least 30 minutes after creation, measured by Shopify's `createdAt` (about 1.7 times the longest window seen). The validation is updated, and the cart transform is deleted and recreated with blocking. There is no background promotion: the merchant publishes again. A publish whose creation or promotion stops part-way asks the merchant to publish again (`STORE_SETUP_INTERRUPTED`).
  - **Existing stores.** Deployments that already block are never changed. Promotion also turns blocking on for any of our deployments that reads non-blocking past the wait, and recreates a missing transform as blocking next to our blocking validation, on any store.
  - **Residual risk.** Carts are safe during the wait only because the Functions do not block. If Shopify has not run them by the time blocking is turned on, every cart on the store fails as before until it does.
  - **Verification.** The staging gate passed on 13 December, and production's existing blocking store was unchanged by the release. On production, the fresh install `insignia-prodfresh-1214` was refused with `STORE_PREPARING` during the wait and logged `PROMOTED` at 11:22:08Z on 14 December; Shopify then showed both Functions blocking, a buyer reached checkout and all 11 Function runs succeeded. On Staging 8 `insignia-s8fresh-1214` was promoted at 16:16:55Z ([records](../history/delivery-2026-12-12-to-2026-12-14.md#cart-functions-fail-open-until-ready-956)).
- **Deleting the chosen product in Shopify frees the Free slot ([#958](https://github.com/Optidigi/insignia/pull/958), part of [#945](https://github.com/Optidigi/insignia/issues/945), on staging and, since 14 December, production).** The next publish of another product replaces the choice. Only Shopify's "no such product" answer frees it; a failed read keeps it held. [Staging evidence](../history/delivery-2026-12-12-to-2026-12-14.md#free-slot-after-the-chosen-product-is-deleted-958).
- `outbox_events` rows stay `pending` by design: there is no dispatcher ([spec §10.3](../architecture/implementation-plan.md#103-atomicity-and-external-work)). Each worker maintenance pass erases their payload once `purge_after` passes (earliest 15 May 2027 in production, 8 June 2027 on staging), so the heartbeat's overdue-deletion count for them returns to zero within a maintenance pass ([#963](https://github.com/Optidigi/insignia/issues/963), migration 85). Migration 85 and the worker change are live on both environments. No payloads were due at the release readback.
- The protected VAT installation (`stitchs-vat-verification`) has no stored credential. The worker logs `lifecycle_credential_unavailable` at warn, once per process start and then at most hourly. It stays `UNRESOLVED_NO_RETRY`. Its leftover per-shop uninstall subscription stays by owner decision.
- Rollback limits are in the [runtime README](../../deployment/m5-runtime/README.md#current-state).
- Production artwork bucket `insignia-production` (EU jurisdiction): CORS allows any origin for GET/PUT/HEAD with `Content-Type`; signed URLs authorize each request. Objects under `artwork/quarantine/` are deleted 1 day after upload, and unfinished multipart uploads after 7 days.
- The `app.insigniacustomizer.com` certificate (Let's Encrypt, HTTP-01 through Cloudflare) expires 9 Feb 2027 and renews the same way. The origin admits only Cloudflare ranges ([runtime README](../../deployment/m5-runtime/README.md#cloudflare-only-origin)).

**Dev host.**
- `frontend/designer/scripts/customer-localization-browser-check.mts` fails two tests locally on this host only (Chromium crash or timeout). They pass in CI.
- `/tmp` is a nearly full per-user tmpfs. Point `TMPDIR` for isolated PostgreSQL and test temp directories at a directory under your home.

Older observations and limits are in the [delivery history](../history/delivery-2026-11-12-to-2026-12-09.md#earlier-continuing-limits), the [deploy history](history-2026-11-12-bug-batch.md) and the [rewrite-dev UI review notes](../history/rewrite-dev-through-2026-11-15.md#rewrite-dev-ui-review-notes-november-2026).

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
| Merchant rollout — not approved | **Owner:** authorize rollout after the applicable gates close. **Agent/operator:** verify the exact source, artifacts, configuration and installations first. | Owner authorization. Native smoke tests and internal review are not rollout approval. |


