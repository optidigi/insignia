# Current state and owner/operator checklist

This file owns current status, deployed identities, known limits and open owner/operator actions. Permissions and standing approvals are in the [operating model](operating-model.md#effective-resource-scope). Dated records are in the [delivery history](../history/delivery-2026-11-12-to-2026-12-09.md).

## Active assignment

Updated 13 December 2026. **Shopify App Store review.** The last resubmission was on 30 November. Review is paused. The Partner Dashboard says “Resubmit after Dec 12, 2026—check your email for updates”. The [Shopify review checklist](shopify-review-resubmission.md) tracks acceptance and evidence.

Still open before resubmission:
- The exact reviewer localization path (5.1.2) on production. Staging 5 passed the Belgium and Spain secondary-USD refusals and the Spain-to-US Designer return in Chromium ([staging evidence](shopify-review-resubmission.md#10-december-staging-verification)). On Staging 6 the same switches showed Customise disabled as “Sold out”, because Shopify reports the product unavailable in those Markets. [#947](https://github.com/Optidigi/insignia/pull/947) fixes this: on Staging 7 (13 December) Philippines, Belgium, Spain and Canada keep Customise enabled and show the localized explanation, and United States opens the Designer in place ([evidence](shopify-review-resubmission.md#13-december-staging-7-unsupported-market-release)). Production still has the Staging 6 behaviour until the prepared production candidate is activated (below).
- The native Safari file panel on macOS/iOS (2.1.1) is unverified; the owner chose to skip it unless a Mac or iPhone check becomes available. The WebKit engine was [verified on 13 December](shopify-review-resubmission.md#13-december-webkit-chooser-check).
- An independent reviewer walkthrough (4.5.4 and 4.5.5). The [reviewer access audit](shopify-review-resubmission.md#10-december-reviewer-access-audit) used the owner's identity. Revised private reviewer instructions (v2, 13 December) are in private operator custody at `~/tmp/insignia-shopify-review-2026-12-10/reviewer-instructions-v2.md` on the operator host, pending owner review and paste into Shopify ([record](shopify-review-resubmission.md#private-reviewer-instructions)).

**Staging 7 ([#947](https://github.com/Optidigi/insignia/pull/947)), done 13 December; production prepared, not activated.** #947 lets the unsupported-Market refusal win over the sold-out Customise state.
- **Staging.** Staging 7 (`1293462929409`, tag `insignia-staging-7-b9374691`, theme extension rebuilt from `b9374691`, Functions `47527bab` unchanged) was created inactive at 14:28:12Z and released at 14:52:57–58Z, after staging ran the `50274e58` images ([#949](https://github.com/Optidigi/insignia/pull/949) added the profile). It is the only Active staging version. [Infra #63](https://github.com/optidigi/infra/pull/63) merged as `b29f4bd9` at 14:53:01Z and switched staging to `staging-insignia-staging-7-b9374691` and a rebound EUR v2 record (only `activeVersionRef` changed) at 14:54:25Z. The country switches, the #901 sold-out check, a USD checkout ($704.95) and an EUR checkout (€754.95) passed, stopping before payment ([evidence](shopify-review-resubmission.md#13-december-staging-7-unsupported-market-release)).
- **Production, prepared only.** Candidate `1293466009601` (`prod-staging7-b9374691-20261213`, theme extension only) was created with `--no-release`; `1293353353217` is still the sole Active version. The profile and release binding are in draft [#950](https://github.com/Optidigi/insignia/pull/950), and the matching `prod.env` switch is draft [infra #64](https://github.com/optidigi/infra/pull/64). Activating it needs #950 on `:stable`, the promote check with the candidate profile and the owner's go ([runbook](../../deployment/m5-runtime/README.md#activate-a-production-shopify-version)).

**Combined app version release, done 13 December.** [#901](https://github.com/Optidigi/insignia/pull/901) (sold-out Customise; it is the whole fix for the closed [#793](https://github.com/Optidigi/insignia/issues/793)) is live on both environments. The owner chose staging first and an EUR rebind.
- **Staging.** Staging 6 (`1293328842753`, theme extension rebuilt from `3280e251`, Functions `47527bab` unchanged) was the only Active Staging version from 10:34Z until Staging 7 replaced it at 14:52:58Z. [Infra #61](https://github.com/optidigi/infra/pull/61) switched staging to `staging-insignia-staging-6-3280e251` and the rebound EUR v2 record at 11:14Z. A fresh EUR checkout (€754.95) and a USD checkout ($704.95) passed, stopping before payment ([evidence](shopify-review-resubmission.md#13-december-staging-6-eur-rebind)).
- **Production.** `1293353353217` (`prod-staging6-3280e251-20261213`, theme extension only) was released by the owner's go at 12:13:43–49Z and is the sole Active version. [Infra #62](https://github.com/optidigi/infra/pull/62) switched web, worker and verifier to the new profile and the rebound EUR v2 record; applied at 12:14:30Z ([evidence and limits](shopify-review-resubmission.md#13-december-production-staging-6-activation)).
- **Not verified:** a signed USD cart and the exact USD reviewer path (Belgium and Spain) on production, because no USD production store was reachable.

Pricing (Free, Standard, Pro; 0-day default Standard trial) and the public English and Dutch Terms were [read back on 10 December](shopify-review-resubmission.md#10-december-production-pricing-and-terms). Production checkout and order scopes were [read back on 11 December](shopify-review-resubmission.md#11-december-production-checkout-and-order-scopes).

**Open production privacy hold.** Review shop `7aa5d5f5` is separate from the six shops erased on 10 December ([P2 runbook](../../deployment/m5-runtime/privacy-apply-2026-12/README.md)). Shopify's generation 2 uninstall proof arrived 61.321 ms after the privacy request, so that request has no successor authority for shop-wide erasure. Generation 2 is inactive and generation 1 has a qualifying fence. Next: after the normal grace interval, inspect read-only for a genuine newer request. If none arrives, track the uninstall-based policy deadline and prepare the documented operator-authorized path for the owner. Manual erasure, overrides, backdating, callback synthesis and receipt rewrites have no approval. The readback is in private operator custody.

**Production releases, 12–13 December.** `:stable` moved to `d1f9394a` ([release run](https://github.com/Optidigi/insignia/actions/runs/48951642972): [#907](https://github.com/Optidigi/insignia/pull/907), [#911](https://github.com/Optidigi/insignia/pull/911), [#915](https://github.com/Optidigi/insignia/pull/915)), then `79caa5c9` ([release run](https://github.com/Optidigi/insignia/actions/runs/48968464578): adds [#916](https://github.com/Optidigi/insignia/pull/916), [#918](https://github.com/Optidigi/insignia/pull/918), [#919](https://github.com/Optidigi/insignia/pull/919), [#922](https://github.com/Optidigi/insignia/pull/922)), then `57412b12` ([release run](https://github.com/Optidigi/insignia/actions/runs/48975117762): adds [#923](https://github.com/Optidigi/insignia/pull/923), [#925](https://github.com/Optidigi/insignia/pull/925)), then `f449e907` ([release run](https://github.com/Optidigi/insignia/actions/runs/49058568342): adds [#926](https://github.com/Optidigi/insignia/pull/926), [#928](https://github.com/Optidigi/insignia/pull/928), [#929](https://github.com/Optidigi/insignia/pull/929)), then `feb79b9c` ([release run](https://github.com/Optidigi/insignia/actions/runs/49070940647): adds [#930](https://github.com/Optidigi/insignia/pull/930), [#931](https://github.com/Optidigi/insignia/pull/931)), then `3280e251` ([release run](https://github.com/Optidigi/insignia/actions/runs/49096110241): adds [#934](https://github.com/Optidigi/insignia/pull/934), [#935](https://github.com/Optidigi/insignia/pull/935)), then `78ab8d07` ([release run](https://github.com/Optidigi/insignia/actions/runs/49105657923): adds [#938](https://github.com/Optidigi/insignia/pull/938), [#939](https://github.com/Optidigi/insignia/pull/939), [#940](https://github.com/Optidigi/insignia/pull/940); no migrations), then to the current `27b34e9d` ([release run](https://github.com/Optidigi/insignia/actions/runs/49119151738): adds [#944](https://github.com/Optidigi/insignia/pull/944); no migrations, and the profile and EUR record are unchanged). Only the `3280e251` release changed the schema: migration 83, applied by hand before it ([Database](#deployed-identities)).

**#656 first publish, target met on production.** Target: 10 s or less for the merchant, measured from the click to "Published" (since [#931](https://github.com/Optidigi/insignia/pull/931) the editor settles from the 202; the earlier clock stopped at a later background read). Settled runs on `feb79b9c`, 13 December, median / p95 (production on the development store `insignia-790-repro-1212`):

| Product | Production | Staging |
| --- | --- | --- |
| Draft | 6.9 / 8.05 s (was 11.3 s) | 7.8 / 8.5 s |
| Active, 1 channel | 9.1 / 9.4 s (was 14.0 s) | — |
| Active, 3 channels | 9.3 / 9.8 s | 10.3 / 10.9 s |
| Active, 0 channels | 8.1 / 8.1 s | 8.7 / 8.9 s |

Staging is slower than production. The remaining cost is the two hold status writes (about 0.45–0.6 s each with channels). S2 ([#932](https://github.com/Optidigi/insignia/pull/932)) was closed unmerged: it saved about 0.15–0.35 s but widened the false `OPERATOR_HOLD` window 5–10×. The options that relax a rule stay documented in #656 if the target tightens. The combined app version release followed (above).

**Verifier journal archive ([#929](https://github.com/Optidigi/insignia/pull/929)), done with owner approval.** Production's first four collections moved the 1,569-collection history into `settled/` (513, 513, 513 and 34 archived; `archiveFailed` false) and left the journal root empty. `scanned` was 0 from the fifth collection on. Median `release-verification` fell from about 3.15 s to 0.45 s.

**#913 admin latency, closed and released.** [#938](https://github.com/Optidigi/insignia/pull/938) (variant pages) is in `78ab8d07`. [#944](https://github.com/Optidigi/insignia/pull/944) is in `27b34e9d`: a request that reuses an installation check 20 s old or more starts one background re-read, so an active session rarely pays the re-read inline. The 30 s reuse limit is unchanged. Staging measurement, 13 December, 16 repeat saves on `Latency Test Single Variant` about every 5–10 s for about 2.5 minutes. The timer is Traefik's per-request duration, not the earlier click-to-toast client timer, so the numbers are not directly comparable:

| | Median / p90 | Before ([#713](https://github.com/Optidigi/insignia/issues/713), client timer) |
| --- | --- | --- |
| Repeat save, edge | 0.55 / 0.73 s (max 1.11 s) | 0.84 / 1.49 s |
| Repeat save, server `totalMs` | 0.55 / 0.73 s; authentication span 25 ms median | — |

Staging logged 10 `INSTALLATION_REFRESH_AHEAD_SUCCEEDED` (575–622 ms, in the background) and no `_FAILED` or `_REJECTED` stage. One save of 16 still re-read inline (1.10 s, authentication 609 ms). It came after a 17 s gap, so no request fell in the 20–30 s refresh window. The open editor's own 30 s poll alone also alternates a background refresh with an inline re-read. Production was checked by read-only navigation only, which was too short to start a refresh.

**#790.** The recovery fix ([#907](https://github.com/Optidigi/insignia/pull/907)) is released. A 90-minute reproduction on a fresh development store (`insignia-790-repro-1212`) did not reproduce the refusal. The next real check is the next review-store install.

**Open issues.**
- [#936](https://github.com/Optidigi/insignia/issues/936): forced-refresh edge cases left after [#935](https://github.com/Optidigi/insignia/pull/935), which fixed [#912](https://github.com/Optidigi/insignia/issues/912) and is released. Low priority.
- #656 and #790 (above), and #728 (Renovate Dependency Dashboard).

Also open: the dbmate glibc licence notice. #637 is closed: the native availability hint shipped on 26 November, but the full Market-aware stock check was not built ([post-review backlog](../backlog/README.md#after-shopify-app-store-review)). Keep the EUR/two-Market fixture `insignia-hardening-eu-1125`. New bugs from testing follow the [workflow](operating-model.md#work-in-verifiable-increments).

**After App Store approval.** Listing visibility, the Dutch listing, the unused billing event and the old review fixtures are tracked in the [submission record](../history/delivery-2026-11-12-to-2026-12-09.md#historical-submission-and-release-records).

**Owner decisions, 12 December 2026.**
- The App Store resubmission is approved, but it comes last, when the app is in its best state.
- The pre-install test orders get both the fix and a production cleanup. Done: [#898](https://github.com/Optidigi/insignia/pull/898) and the removal under [Deployed identities](#deployed-identities).
- The parked `UNSUPPORTED_ORDER_EDIT` row is cleaned up. Done, as part of the same removal.
- #790: fresh installs, creating and allocating development stores, and complete testing are allowed.
- #656 (faster first publish) may be done before App Store approval, as a separate last phase with its own research, implementation, review and testing.
- "Pro" hints on disabled production-tools actions are OK. Done in [#895](https://github.com/Optidigi/insignia/pull/895).
- The infra CI runner work is owned by another agent. Don't touch it.

### Picking this up

1. **Verify the checkout.** `git fetch origin`, then check branch, `HEAD` and `git status -sb`. Start new work from current `origin/main`. Preserve dirty work and other worktrees.
2. **Find undeployed changes.** Staging runs `:main`. Production runs the commit in [Deployed identities](#deployed-identities). `git diff --stat <deployed commit> origin/main -- <service paths> ':!*.md'` lists a service's undeployed code. Storefront and Designer changes also need a Shopify version release.
3. **Read** this section, [Known behaviour, limits and open follow-ups](#known-behaviour-limits-and-open-follow-ups) and the [checklist](#owneroperator-checklist) rows your task touches.
4. **Find the owner of a fact.**
   - [Operating model](operating-model.md): workflow, permissions, standing approvals and protected resources.
   - [Specification](../architecture/implementation-plan.md): requirements and the owner decisions behind them.
   - [Runtime README](../../deployment/m5-runtime/README.md): deploy mechanics, [release channels](../../deployment/m5-runtime/README.md#release-channels) and the [guarded schema owner](../../deployment/m5-runtime/README.md#apply-a-migration-through-the-guarded-schema-owner).
   - [Delivery history](../history/delivery-2026-11-12-to-2026-12-09.md): dated roadmaps, review rounds, deployments and evidence.
5. **Local tests on the dev host:** use the toolchain pins in the [README](../../README.md). For `TMPDIR`, see [Dev host](#known-behaviour-limits-and-open-follow-ups).
6. **Native QA on the dev host:** `~/insignia-qa/RECIPE.md` (outside the repo) drives the Designer iframe with T3 preview tools. `~/insignia-qa/load/loadtest.mjs` is a bounded scripted-buyer load test. All browsers on the host share one visitor address, so new buyer sessions count against the 60-per-hour per-visitor limit. Leave headroom, empty every cart and place no orders unless a task needs a test order.

## Deployed identities

`Optidigi/infra` (`apps/insignia/`) owns the live Compose file, image pins and environment for both environments. A manual production change records its identities here.

**Production**, host alias `prod`, Compose project `insignia-prod`, `app.insigniacustomizer.com`. Read back 13 December 2026, after the release at 14:04:51Z ([release run](https://github.com/Optidigi/insignia/actions/runs/49119151738); infra tracker commit `a995f5fe` at 14:08:32Z; the services switched at 14:09:50Z). The promote check passed first with the unchanged profile and EUR record. All services are healthy with 0 restarts and no warn or error lines except the two known worker privacy-hold lines. Web `admin_authentication` showed only success stages during read-only navigation of the embedded admin on `insignia-790-repro-1212` and `insignia-hardening-eu-1125`. A read-only storefront product page on `insignia-hardening-eu-1125` showed the enabled Customise button; no Designer, cart or checkout was opened. Production has used `prod-staging6-3280e251-20261213` since 12:14:30Z. The app follows `:stable`, which is main `27b34e9d9f4314655897fdadb43db0e5c869800a`. Data is on the encrypted volume at `/srv/data/insignia/prod`.

| Component | Identity | Source |
| --- | --- | --- |
| Shopify Active version | `1293353353217`, profile `prod-staging6-3280e251-20261213`, released 13 December 2026 at 12:13:43–49Z (theme extension only; the Active modules equal the candidate readback). The version count is 63. Under the documented `moduleHash` method ([verifier README](../../deployment/release-verifier/README.md#app-identity-and-adding-a-release-profile)) it hashes to `3ecf72d6…`; the previous `1291182505985` (rollback target) hashes to `cce095fa2f9c…`, and the 11 December binding's `e954d2b49be1…` used a different method that was not recorded or reproduced. Version `1248762724353` must never be released. | [Production release binding](../../deployment/m5-runtime/prod-staging6-3280e251-20261213-release-binding.json), [#940](https://github.com/Optidigi/insignia/pull/940) |
| Functions | Cart transform WASM `1a37de24…`, module `197e3925…`, query `02ab5bce…`. Cart validation WASM `43d207cc…`, module `3474848a…`, query `5867e61f…`. Both use the existing production registrations and API version 2026-07. | `47527bab` |
| Web | `ghcr.io/optidigi/insignia-web@sha256:e73bcd43…`. EUR v2 binds `1293353353217` and Function source `47527bab` (record SHA-256 `a874d0a7…`). | `27b34e9d` |
| Worker and signer | `ghcr.io/optidigi/insignia-worker@sha256:15fbb147…` for both services. Automatic shop erasure is enabled. The signer mounts the wrapping key from `files/signing-wrap-keys.json` under the secrets directory. | `27b34e9d` |
| Verifier | `ghcr.io/optidigi/insignia-verifier@sha256:2cb338dc…`, code manifest `4a10505d…`, production profile `prod-staging6-3280e251-20261213`. | `27b34e9d` |
| Monitor | Services `heartbeat` and `snapshot` use `ghcr.io/optidigi/insignia-heartbeat@sha256:97aa9800…`. State is in `/srv/data/insignia/prod/monitor`. | `27b34e9d` |
| Host inspector | `insignia-prod-inspector.service` from `ghcr.io/optidigi/insignia-inspector-host@sha256:d226f714…`, source tree `7f438c1d…` (the tree of `27b34e9d`), restarted at 14:10:25Z. Startup file is `/srv/secrets/insignia/prod/files/inspection.env`. | `27b34e9d` |
| Database | PostgreSQL 18.7, database and owner `insignia`, container `insignia-prod-db-1`. The private aliases include `database` and `insignia-rewrite-m5-019-database`. Production has the reviewed 13-column renewal grant. On 12 December 2026 at 03:04:44Z, by owner decision, the reviewed one-time operation `scripts/operations/pre-install-purchase-removal.mts` ([#898](https://github.com/Optidigi/insignia/pull/898)) removed 10 purchase rows that first discovery had stored for pre-install test orders on the owner's development store (9 `AUTHORIZATION_HISTORY_UNAVAILABLE`, 1 `UNSUPPORTED_ORDER_EDIT`), after a checkpoint was kept on the host; the immutability triggers were verified enabled afterwards. | Application schema 83 through `20261213000100` (migration 83, `shop_credentials.forced_refresh_at` (#912, #935), applied 13 December 2026 at about 10:02:26Z by owner decision through the guarded migrator, after a `pg_dump` checkpoint that was deleted once the read-back passed; no grant change; relation ACL digest unchanged, `d61a2aca…`), queue schema 48 (pg-boss 12.40.0) |
| Marketing site | `insigniacustomizer.com` follows `:stable` through the infra tracker ([Optidigi/infra#57](https://github.com/Optidigi/infra/pull/57)). It runs `ghcr.io/optidigi/insignia-site@sha256:2ca77e0e…` from main `27b34e9d`, recreated at 14:10:42Z. | `27b34e9d` |

Only the owner's development and review stores are installed in production.

One infra tracker commit moves the app and site pins together. The infra deploy then runs in order: the app containers, the host inspector (it restarts only when its unit changes, and the unit path names the release's source tree, so every new commit restarts it), then the site. Both trail the web switch by about a minute.

**Operational notes, 12–13 December.**
- Infra Renovate updates recreated the production and staging Postgres containers twice (about 08:02Z and 08:55Z). With [#918](https://github.com/Optidigi/insignia/pull/918) and [#922](https://github.com/Optidigi/insignia/pull/922), the worker now survives or restarts cleanly.
- The production `snapshot` service logs `heartbeat_snapshot_incomplete`. The backup marker is still an owner item ([checklist](#owneroperator-checklist)). Since [#926](https://github.com/Optidigi/insignia/pull/926), `stalledCount` is 1 (was 144): the known review-store [privacy hold](#active-assignment).

**Staging**, Compose project `insignia-staging`, `app-staging.insigniacustomizer.com`. Staging follows `:main` automatically ([release channels](../../deployment/m5-runtime/README.md#release-channels)) and has run the `50274e58` images since 14:52:21Z on 13 December (healthy, no restarts, no warn or error lines). Staging has no `heartbeat` or `snapshot` containers. Shopify version `1293462929409` (Staging 7) has been Active since 14:52:58Z on 13 December. Since [Infra #63](https://github.com/optidigi/infra/pull/63) (14:54:25Z, 13 December) staging uses profile `staging-insignia-staging-7-b9374691` with the [rebound EUR v2 record](shopify-review-resubmission.md#13-december-staging-7-unsupported-market-release) (SHA-256 `8791e78e…4cb490`). Staging has application schema 83 through `20261213000100` and queue schema 48, the same as `main` and production. Migration 83 applied automatically about 07:02–07:04Z on 13 December, the first automatic migration; the staging relation ACL digest is unchanged, `d74898ac…`. Since 11 December (#802, [Optidigi/infra#58](https://github.com/Optidigi/infra/pull/58)), each staging deploy first applies pending migrations; a `transaction:false` or `insignia:manual-apply` migration stops it and is applied by hand ([runtime README](../../deployment/m5-runtime/README.md#release-channels)).

**Staging boundaries.** The staging IP allowlist stays enforced. Staging and production run the same per-store verifier image with their own release profiles. Reconcile journals before a verifier rollback across journal versions. See the [verifier runbook](../../deployment/release-verifier/README.md).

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
- A fresh design starts on the product page's selected colour only while it is untouched (#499). After "Continue your design?", Start a new design keeps the discarded draft's colour. The product form is read by theme convention (`form[action*="/cart/add"] [name=id]`, fallback `?variant=`), so a theme without either starts on the first colour.
- The editor's write banner keeps the generic "could not be confirmed … Retry the original request" wording for a failed write with nothing pending and no Retry button (not a conflict since #506). A precise wording for that rarer state is open.
- A restored draft labels its artwork with the translated word for artwork ("Artwork", "Ontwerp", …) instead of the file name. Drafts store IDs only (#423).
- On a same-page reopen, an unapplied Designer quantity edit is kept. After a reload the cart quantity is used (#397, #403).
- Cart replacement adds new lines before removing old ones (#353), so it briefly needs extra stock. After a 422 it falls back to `cart/change.js`. That pairing is heuristic and can still refuse when stock is tight ([spec §8.4](../architecture/implementation-plan.md#84-acceptance-and-cart-application)).
- Reinstalled shops follow the same erasure contract as generation 1. Verified app-reading staff can set up the offline credential.
- Installations from before 19 November 2026 may still hold `read_all_orders`. The active release declares `read_orders` ([review items](shopify-review-resubmission.md#other-review-items)).

**Limits.**
- The signer's 120 signatures per minute per shop (burst 60) is the next per-shop throughput cap.
- Emergency revoke (#375) needs a staff session in the embedded admin. The signing page locks itself read-only in a browser after one start, so a second run needs another browser profile or cleared site data. An operator-only path without a staff session would need new owner decisions ([runtime README](../../deployment/m5-runtime/README.md#signing-wrapping-key-kek-custody)).
- Each theme release makes quotes fail closed for about 30–35 minutes with the current binding procedure (measured on rewrite-dev).
- The protected VAT installation (`stitchs-vat-verification`) has no stored credential. The worker logs `lifecycle_credential_unavailable` at warn, once per process start and then at most hourly. It stays `UNRESOLVED_NO_RETRY`. Its leftover per-shop uninstall subscription stays by owner decision.
- Rollback limits are in the [runtime README](../../deployment/m5-runtime/README.md#current-state).
- Production artwork bucket `insignia-production` (EU jurisdiction): CORS allows any origin for GET/PUT/HEAD with `Content-Type`; signed URLs authorize each request. Objects under `artwork/quarantine/` are deleted 1 day after upload, and unfinished multipart uploads after 7 days.
- The `app.insigniacustomizer.com` certificate (Let's Encrypt, HTTP-01 through Cloudflare) expires 9 Feb 2027 and renews the same way. The origin admits only Cloudflare ranges ([runtime README](../../deployment/m5-runtime/README.md#cloudflare-only-origin)).

**Dev host.**
- `frontend/designer/scripts/customer-localization-browser-check.mts` fails two tests locally on this host only (Chromium crash or timeout). They pass in CI.
- `/tmp` is a nearly full per-user tmpfs. Point `TMPDIR` for isolated PostgreSQL and test temp directories at a directory under your home.

Older observations and limits are in the [delivery history](../history/delivery-2026-11-12-to-2026-12-09.md#earlier-continuing-limits), the [deploy history](history-2026-11-12-bug-batch.md) and the [frontend review links](../../frontend/README.md#native-development-review).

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
| USD production verification | **Owner:** give access to a USD production store (the owner admin account lacks permission on `insignia-review-qa`; `insignia-790-repro-1212` and the billing QA store are EUR/NL). **Agent:** then run a signed USD cart, stopping before payment, and the USD reviewer path (Belgium and Spain). | Recorded production evidence for both. |
| `insignia-hardening-eu-1125` trial notice | **Owner:** on 13 December its admin showed “Insignia free trial ends in 1 day” (development store). No action was taken. | Owner decision. |
| Paid billing evidence | Free, Standard and Pro are live. Plan changes passed at no charge on development stores. | A paid invoice. See [other review items](shopify-review-resubmission.md#other-review-items). |
| GitHub Actions billing for `Optidigi/infra` | Deferred by the owner. | Owner decision. |
| Overdue development retention | **Retention operator:** verify and record closure of the [expired development captures and records](../history/delivery-2026-11-12-to-2026-12-09.md#time-bound-retention-and-private-custody-deadlines-passed), or **owner:** close it. Deleting the encrypted dev database dump in `~/.local/share/insignia/archive-20261116/` on prod is the owner's call ([cutover record](../history/delivery-2026-11-12-to-2026-12-09.md#production-cutover-16-november-2026)). These records authorize no new deletion. | Recorded closure per record, or the owner's closure. |
| Publish latency test data — removed 13 December | Removed through Shopify admin: 96 products on staging `insignia-staging-u8gmwyhx` (O1, O2, O2ch, O4, A0, O4ch, S6, S6ch, Race, smoke and “#914 check”; 29 products remain) and all 44 products plus the “Print” method on production `insignia-790-repro-1212`. Read-only checks afterwards: no unfinished jobs, no inbox or outbox errors, no new holds. The ten drafts “Publish Latency Test 01–10” on staging (outside that removal list) were removed the same day. Kept: the app's stored setups for deleted products (114 configs on the staging shop and 44 on the production shop before and after the first removal; nothing removes them on product deletion, [#945](https://github.com/Optidigi/insignia/issues/945)). **Owner:** decide whether to cancel the free Pro test plan on `insignia-790-repro-1212`. | Owner decision on the test plan. |
| Merchant rollout — not approved | **Owner:** authorize rollout after the applicable gates close. **Agent/operator:** verify the exact source, artifacts, configuration and installations first. | Owner authorization. Native smoke tests and internal review are not rollout approval. |


