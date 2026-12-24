# Current state and owner/operator checklist

This file owns current status, deployed identities, known limits and open owner/operator actions. Permissions and standing approvals are in the [operating model](operating-model.md#effective-resource-scope). Dated records are in the [history](../history/README.md), which is evidence, not instruction.

## Active assignment

Updated 23 December 2026.

1. **Done on 23 December: the [production release](../history/delivery-2026-12-23.md#production-release-and-staging-21b-activation).** A [second, server-only release](../history/delivery-2026-12-23.md#second-release-remove-a-live-setup-in-one-step) the same day added the owner's points about the Products page. Production now sells customized products in every active Market and every currency, like staging, and has the admin and storefront changes of [22 December](../history/delivery-2026-12-22.md#what-was-merged). Only company buyers (Shopify B2B) still have to wait: production's release profile has `maxLineFlags` 1.
2. **25 December: the company check.** Does a company order that was submitted as a draft keep its price and design when staff approve it after its signed days? On `insignia-t3-b2b-1222` (staging), approve draft #D19 (one item, €545.00) unchanged, then edit and approve #D20 (two items, €1,090.00).
3. **If it passes: company prices on production.** One PR sets `maxLineFlags` to 3 for `prod-staging21b-6dab481b-20261223` ([spec](../architecture/implementation-plan.md#company-buyers-shopify-b2b)). After staging, [release the server](../../deployment/m5-runtime/README.md#promote-to-production). It needs no Shopify version, profile switch or migration. If the check fails, production stays at 1. The same release brings the [fixes found while testing the second release](../history/delivery-2026-12-23.md#after-the-second-release) to production.
4. **Owner: the resubmission.** Do the owner's steps of the [Shopify review checklist](shopify-review-resubmission.md), and set up the [encrypted backups](#owneroperator-checklist) before it: the public pages and the answers to Shopify already say that they exist. There is no deadline; the last resubmission was on 30 November.

The [engineering lead decides](operating-model.md#effective-resource-scope) everything except the resubmission, within the limits listed there. Checklist rows that name the owner need the owner's access, custody or acceptance.

**Unverified.**
- **Company buyers:** the check of 25 December above, any company order on production, and a visitor's cart that is taken into a company login.
- **Erasure after an uninstall:** Shopify's `shop/redact` for `insignia-r4-keep-1222` is due around 24 December, 13:37 UTC. Check that its orders' designs and files are gone.
- **Preview in store:** Safari, Firefox and the Shopify mobile app.
- **Reviewer access (4.5.4, 4.5.5):** opening the Shopify admin with a reviewer's own login.
- **Artwork chooser (2.1.1):** the native Safari file panel on macOS and iOS. The owner chose to skip it unless a Mac or iPhone check becomes available. The [WebKit check](shopify-review-resubmission.md#13-december-webkit-chooser-check) passed.
- **Translations:** no native speaker has read the newest German, French, Spanish and Italian texts.
- **Accessibility:** NVDA, JAWS and VoiceOver, and any screen reader inside a real store. [Orca was run](../history/delivery-2026-12-20.md#screen-reader-check-with-orca) against local pages on 20 December; where the focus goes during an upload and after Open request changed after that. Also a configured sold-out product and missing variant-cell descriptions on live staging.

**Check before the next production release** (23 December). These changes are merged or about to merge, and staging runs them by itself. Remove a line once it is done.
- [#1307](https://github.com/optidigi/insignia/pull/1307) (trust Shopify's Paid): count the production orders whose newest observation has a payment exception and that still miss artwork. Their customers get no automatic email, so staff may have to share the upload link.
- [#1311](https://github.com/optidigi/insignia/pull/1311) (staff open orders): sign in on staging as real staff with full rights, with orders and product view, and with orders only.
- [#1327](https://github.com/optidigi/insignia/pull/1327) (product names at checkout), only with the Shopify app version that carries these Functions: in a test store, put one plain product that must be customized in the cart and go to checkout. The message names the product and is shown in full.
- [#1325](https://github.com/optidigi/insignia/pull/1325) (duplicated products): duplicate one published product on a staging test store. Within about 6 minutes, and 10 minutes after the worker started, the copy must be sold as an ordinary product while the original still has to be customized. If the worker logs `unrecorded_product_fields`, Shopify dates a copy's fields later than expected: then the copy stays refused, as today. Apply migration 98 to production first.
- [#1316](https://github.com/optidigi/insignia/pull/1316), [#1317](https://github.com/optidigi/insignia/pull/1317) and [#1318](https://github.com/optidigi/insignia/pull/1318) (250 variants): don't merge #1318 before #1316 and the new storefront file of #1317 are live on staging and production, the latter with a new Shopify version. An older storefront file can't open a product with more than 100 variant photos.

**Next Shopify review.** Watch purchase discovery as the [#790 reopen criteria](shopify-review-resubmission.md#9-december-review-feedback) say. Shopify has yet to confirm how it classifies the Cart Transform price under its fee guidance ([1.1.9](shopify-review-resubmission.md#other-review-items)).

**Open issues** (23 December; no open PRs besides documentation).
- Open on purpose until after the review: [#1212](https://github.com/optidigi/insignia/issues/1212) (split the five largest functions), [#1222](https://github.com/optidigi/insignia/issues/1222) (a fixed surcharge per currency) and [#1268](https://github.com/optidigi/insignia/issues/1268) (photos over 5 MB).
- [#1228](https://github.com/optidigi/insignia/issues/1228) (company prices) is on staging and waits for steps 2 and 3 above. Volume prices for companies are not built.
- [#1282](https://github.com/optidigi/insignia/issues/1282) to [#1287](https://github.com/optidigi/insignia/issues/1287), filed on 23 December about the editor, Home and staff rights: not started, the owner decides what comes before the resubmission.
- Renovate's dashboard [#728](https://github.com/optidigi/insignia/issues/728), with a three-day dependency age gate.
- Three GitHub alerts for `css-what` stay until `svgo` and `node-html-parser` update it: it only parses our own files at build time.

All other deferred work is in the [backlog](../backlog/README.md).

**Test stores and test orders stay** (owner, 14 December) on both environments until after the resubmission and its final confirmation. One cleanup follows then; don't uninstall or remove any before it. It covers:
- **Production stores:** `insignia-produsd-1214`, `insignia-prodfresh-1214`, `insignia-review-1220`, `insignia-rv-1221`, `insignia-review-1221b`, `insignia-final-blind-1221`, `insignia-final-nl-1221`, `insignia-final-rv-1221`, `insignia-recheck-rv-1221`, `insignia-recheck-mer-1221`, `insignia-last-rv-1221`, `insignia-last-gbp-1221`, `insignia-prel-gbp-1223`, and the "Philippines" Market added to `insignia-produsd-1214` for the [country check](../history/delivery-2026-12-20.md#country-check-on-the-usd-production-store).
- **Staging stores:** `insignia-blind-1214`, `insignia-reg-a-1214`, `insignia-reg-e-1214`, `insignia-v992-1214`, `insignia-embed-1214`, `insignia-s8fresh-1214`, `insignia-free958-1214`, `insignia-blind-1221`, the [stores of 22 December](../history/delivery-2026-12-22.md#test-orders-and-stores) and `insignia-r21-review-1223`.
- **Orders**, with their test uploads, drafts and published test products: those on `insignia-hardening-eu-1125` (the EUR/two-Market fixture), of 15 December on both environments, of [16 and 19 December](../history/delivery-2026-12-19.md#active-assignment-until-the-cleanup), of the [cleanup rounds](../history/delivery-2026-12-20.md#staging-verification) (#1011 to #1013 on `insignia-staging-u8gmwyhx`, #1004 on `insignia-produsd-1214`, #1001 on `insignia-review-1220`), of [21 December](../history/delivery-2026-12-21.md#test-orders-and-stores), of [22 December](../history/delivery-2026-12-22.md#test-orders-and-stores) and of [23 December](../history/delivery-2026-12-23.md#test-orders-and-stores).

**Standing owner decisions** (the [dated decision records](../history/delivery-2026-12-12-to-2026-12-14.md#owner-decisions-12-and-14-december-2026) hold the closed ones).
- Fresh installs, creating and allocating development stores, and complete testing are allowed (#790, 12 December).
- The infra CI runner work is owned by another agent. Don't touch it (12 December).
- Keep the free Pro test plan on `insignia-790-repro-1212`: it costs nothing and keeps Pro features testable in production (14 December).
- Test orders on production development stores are allowed, as many as needed, with the test payment method only ([operating model](operating-model.md#effective-resource-scope), 14 December).

**After App Store approval.** The [backlog](../backlog/README.md) holds the deferred code work. Listing visibility, the Dutch listing, the unused billing event and the old review fixtures are tracked in the [submission record](../history/delivery-2026-11-12-to-2026-12-09.md#historical-submission-and-release-records).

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

**Production**, host alias `prod`, Compose project `insignia-prod`, `app.insigniacustomizer.com`. Released on 23 December 2026. All six images follow `:stable` at `3ee3ab1da25ed9ad5f90687ff547ffaf1940f035`, tree `1c260b394359bfbfc5ef92ad3a3beba6292f3e01`. [Production tracker](https://github.com/optidigi/infra/commit/69bbb0b7) · [Release workflow](https://github.com/optidigi/insignia/actions/runs/51335066251) · [Release record](../history/delivery-2026-12-23.md#second-release-remove-a-live-setup-in-one-step). A server rollback goes to `c83c37b9` ([digests](../history/delivery-2026-12-23.md#second-release-remove-a-live-setup-in-one-step)), with the same schema, profile and Shopify version. To leave Staging 21b, put the profile and Shopify back on v15; the server images stay. Only after that can the server go further back, to `c9e8f718` ([digests](../history/delivery-2026-12-23.md#server-rollback-images)). Data is on the encrypted volume at `/srv/data/insignia/prod`.

| Component | Identity | Source |
| --- | --- | --- |
| Shopify Active version | Staging 21b `1308188803073`, profile `prod-staging21b-6dab481b-20261223`, theme source `6dab481b`, `maxLineFlags` 1, sole Active since 10:34 UTC on 23 December. `moduleHash` `14d69da26fc72b6a1f462acf5e38b13b0ba3964c4b97ab1171d89876ad564a22`. All 16 registrations match v15. | [Binding](../../deployment/m5-runtime/prod-staging21b-6dab481b-20261223-release-binding.json), [#1273](https://github.com/optidigi/insignia/pull/1273), [infra #99](https://github.com/optidigi/infra/pull/99) |
| Shopify rollback | v15 `1305681100801`, profile `prod-staging15-6528984c-20261221` ([binding](../../deployment/m5-runtime/prod-staging15-6528984c-20261221-release-binding.json)). v14 and older are historical. Versions `1248762724353` and `1308184510465` must never be released. | [Production rollback procedure](../../deployment/m5-runtime/README.md#activate-a-production-shopify-version) |
| Functions | Cart transform module `3426878e…`, cart validation module `6a5496fb…`. Both keep their registrations. | `34019d1b5a61d9e2c9344bba45c21f5510c5d131` |
| Web | `ghcr.io/optidigi/insignia-web@sha256:c8d5804785b319c3918ff6c4ead1f3b28580320ee8972dc5826700da1c7a872a` | `3ee3ab1d` |
| Worker and signer | `ghcr.io/optidigi/insignia-worker@sha256:0b3cb333800f968cfd695753b34fe7e8504e362de80270c8199f5016432f58fb` for both. Automatic shop erasure is enabled. See [production custody](#production-custody) for configuration ownership. | `3ee3ab1d` |
| Verifier | `ghcr.io/optidigi/insignia-verifier@sha256:828734dc5384406c991a51162cd8e03bacd74aec22c1fc1c7809ddc78fa34006`, code manifest `f6e3f207501aeb04029ed496fffbea7520d23a250b80828f04e2ec7becc2e2c3`, profile `prod-staging21b-6dab481b-20261223`. | `3ee3ab1d` |
| Monitor | `heartbeat` and `snapshot` use `ghcr.io/optidigi/insignia-heartbeat@sha256:c3d49f68478a2e6f1c027cf28808b034ed0e2abcce1efe36ae13fa5dbcf2275a`. State is in `/srv/data/insignia/prod/monitor`. | `3ee3ab1d` |
| Host inspector | `insignia-prod-inspector.service` from `ghcr.io/optidigi/insignia-inspector-host@sha256:c291ca9240473a3adfddcf911975adb1b55d6fd762d9fdd81c0f4289b48e7014`, released as `:stable`. Active since 12:46:16 UTC on 23 December from release tree `1c260b39`, zero restarts. | `3ee3ab1d` |
| Database | PostgreSQL 18.7, database and owner `insignia`, container `insignia-prod-db-1`. Application schema 97 through `20261222000500`, queue schema 49 (pg-boss 12.42.1). | [Migrations 94 to 97](../history/delivery-2026-12-23.md#migrations-94-to-97), [queue 49](../history/delivery-2026-12-19.md#queue-schema-49-on-staging-and-production) |
| Marketing site | `insigniacustomizer.com` follows `:stable` through the infra tracker. Image `ghcr.io/optidigi/insignia-site@sha256:61631fe13345a6843e76b9b7c74a740d796c7fc30f05c3974e791b9c431a7b40`. | `3ee3ab1d` |

Only the owner's development and review stores are installed in production, among them the [test stores](#active-assignment).

One infra tracker commit moves the app and site pins together. The infra deploy then runs in order: the app containers, the host inspector (it restarts only when its unit changes, and the unit path names the release's source tree, so every new commit restarts it), then the site. Both trail the web switch by about a minute.

**Staging**, Compose project `insignia-staging`, `app-staging.insigniacustomizer.com`. The server follows `:main` automatically. Application schema 97 through `20261222000500`, queue schema 49. There are no `heartbeat` or `snapshot` containers. The [staging deployment route](../../deployment/m5-runtime/README.md#release-channels) applies pending migrations automatically unless they require manual application.

- **Active:** Staging 21 `1308119007233`, sole Active of 21 since 01:21 UTC on 23 December. Profile `staging-insignia-staging-21-6dab481b` ([infra #98](https://github.com/optidigi/infra/pull/98)), theme source `6dab481b`, Functions source `34019d1b`, `maxLineFlags` 3. [Binding](../../deployment/m5-runtime/insignia-staging-21-6dab481b-release-binding.json).
- **Rollback:** revert infra #98 first, then release Staging 20 `1307969650689` in Shopify. Its theme source is `1ad530ab`, its Functions are the same. [Binding](../../deployment/m5-runtime/insignia-staging-20-1ad530ab-release-binding.json) · [Staging 16 to 21](../history/delivery-2026-12-22.md#staging-16-to-21).

Long-lived staging development stores: `insignia-staging-us-review` and `insignia-staging-u8gmwyhx`. The test stores are in the [active assignment](#active-assignment).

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
- A fresh design starts on the product page's selected colour and quantity, only while it is untouched (#499, [#1227](https://github.com/optidigi/insignia/pull/1227)). After "Continue your design?", Start a new design keeps the discarded draft's colour. The product form is read by theme convention (`form[action*="/cart/add"] [name=id]`, fallback `?variant=`), so a theme without either starts on the first colour.
- The idle editor polls every 25 seconds within the installation refresh-ahead window ([#1014](https://github.com/Optidigi/insignia/pull/1014)). A tab return or poll restart can still make one inline read.
- Market-aware availability ([#962](https://github.com/Optidigi/insignia/issues/962)): a store that has yet to record the staff scope grant still uses the shop-wide Admin check. The locked-channel fallback is unexercised live ([limits](../history/delivery-2026-12-15.md#verification-and-limits)).
- A restored draft labels its artwork with the translated word for artwork ("Artwork", "Ontwerp", …) instead of the file name. Drafts store IDs only (#423). The same browser tab still knows the name ([#1269](https://github.com/optidigi/insignia/pull/1269)).
- On a same-page reopen, an unapplied Designer quantity edit is kept. After a reload the cart quantity is used (#397, #403).
- Cart replacement adds new lines before removing old ones (#353), so it briefly needs extra stock. After a 422 it falls back to `cart/change.js`. That pairing is heuristic and can still refuse when stock is tight ([spec §8.4](../architecture/implementation-plan.md#84-acceptance-and-cart-application)).
- Reinstalled shops follow the same erasure contract as generation 1. Verified app-reading staff can set up the offline credential.
- Installations from before 19 November 2026 may still hold `read_all_orders`. The active release declares `read_orders` ([review items](shopify-review-resubmission.md#other-review-items)).
- First publish takes 6.9–9.3 s median on production, measured from the click to "Published" (#656 target of 10 s met on 13 December; staging is slower). The [measurements](../history/delivery-2026-12-12-to-2026-12-14.md#performance-work-13-december-2026) list the cases.
- While a first publish or **Take off customization** runs, the product page can answer 404 for some seconds, at most about 15 in the tests.
- When Shopify's prices show two rates for one currency, for example during a rate change, shoppers in that currency are asked to try again for up to a minute. The answer is shared for 60 seconds to spare the store's API budget.
- A garment with a price of zero can't confirm an exchange rate, so its rate is accepted unchecked. Refusing it would stop stores that sell a free garment with paid decoration.

**Limits.**
- The signer's 120 signatures per minute per shop (burst 60) is the next per-shop throughput cap.
- Emergency revoke (#375) needs a staff session in the embedded admin. The signing page locks itself read-only in a browser after one start, so a second run needs another browser profile or cleared site data. An operator-only path without a staff session would need new owner decisions ([runtime README](../../deployment/m5-runtime/README.md#signing-wrapping-key-kek-custody)).
- A theme release (a new Shopify app version) pauses signing for about a minute. The pause runs from the infra change that switches the release profile until web, worker and verifier all run the new profile and a fresh release record is collected. Creating the inactive candidate changes nothing at runtime ([runtime README](../../deployment/m5-runtime/README.md#deploy-next)).
- The production `snapshot` service logs `heartbeat_snapshot_incomplete`. The backup marker is still an owner item ([checklist](#owneroperator-checklist)). `stalledCount` is 0 since the 19 December erasure.
- With unsaved changes, a clicked link is held, and after Discard the merchant clicks it again. Shopify's App Bridge stops link clicks while its save bar is visible, before the app sees them, so this is the same in every embedded app.
- **A new store's cart Functions fail open until ready ([#956](https://github.com/Optidigi/insignia/pull/956), [#970](https://github.com/Optidigi/insignia/pull/970), [spec §6.2](../architecture/implementation-plan.md#62-function-installation-and-projections); on staging and production).** Both Functions are created without blocking, so ordinary carts work while Shopify has not yet run them. Nothing is signed or published meanwhile: a publish answers `STORE_PREPARING` with the local time to retry. A publish at least 30 minutes after creation turns blocking on; there is no background promotion. **Residual risk:** if Shopify still has not run the Functions then, every cart on the store fails until it does. [Problem, fix and verification](../history/delivery-2026-12-19.md#cart-functions-fail-open-until-ready).
- **Deleting the chosen product in Shopify frees the Free slot ([#958](https://github.com/Optidigi/insignia/pull/958), part of [#945](https://github.com/Optidigi/insignia/issues/945), on staging and, since 14 December, production).** The next publish of another product replaces the choice. Only Shopify's "no such product" answer frees it; a failed read keeps it held. [Staging evidence](../history/delivery-2026-12-12-to-2026-12-14.md#free-slot-after-the-chosen-product-is-deleted-958).
- `outbox_events` rows stay `pending` by design: there is no dispatcher ([spec §10.3](../architecture/implementation-plan.md#103-atomicity-and-external-work)). Each worker maintenance pass erases their payload once `purge_after` passes (earliest 15 May 2027 in production, 8 June 2027 on staging), so the heartbeat's overdue-deletion count for them returns to zero within a maintenance pass ([#963](https://github.com/Optidigi/insignia/issues/963), migration 85).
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
| Backups and key custody | **Before the resubmission.** The [privacy page](../../apps/site/public/privacy.html), the [terms](../../apps/site/public/terms.html) and the saved answers to Shopify's protected customer data questions say that encrypted backups exist, the two pages on a separate server. No backup job runs yet. The two pages also promise a server that Optidigi owns and operates in the Netherlands, at most 7 days' retention, and earlier deletions applied again before a restored service resumes. **Owner:** back up `/srv/data/insignia/prod` daily in that way, encrypted (next row). Keep `/root/insignia-luks.key` and `/srv/secrets/insignia/prod/files/signing-wrap-keys.json` in custody separate from those backups. Make the backup job write `/srv/data/insignia/prod/monitor/backup-marker/insignia-backup.json` (`{"version":1,"completedAt":<ms>,"target":"<label>"}`, UID 1000, 0600, atomic) after each verified backup. | The monitor's backup signal reads `ok`. Until the first marker it reads `unknown`. |
| Complete backup and recovery | **Owner/operator:** allocate off-host credentials, a recipient certificate and separate recovery-key custody. Install daily encrypted backup and do an isolated full recovery. **Agent:** prepare the runbook and rehearse safe parts locally. | An actual off-host database and object restore, erasure and expiry replay before exposure, measured RPO 24 h / RTO 4 h, and signed-off ownership. [Backup runbook](../../deployment/backup/README.md). |
| Before the first real merchant | **Owner:** backups (above), secret rotation, the production backup script reconciliation and the inspector restart decision. The Stitchs and Superfunny pilot waits for these. | Owner confirmation. |
| Monitoring alerts | **Owner:** confirm the alert mails reach `insignia@optidigi.nl`. | Owner confirmation. |
| Reboot recovery | **Owner go, operator:** a second reboot drill. The first (16 Nov) found the database IP clash that was fixed by moving it to `10.0.7.250`. | All containers, the inspector and the database return after reboot. |
| VAT uninstall/privacy | **Owner/native operator:** reconcile the original VAT dispatch (`998524223812`, generation 1) through actual provider state and genuine callback evidence. It stays **UNRESOLVED_NO_RETRY**: no retry, reinstall or fabricated callback. | Actual settlement plus qualified erasure and reinstall fencing. [Record](evidence/technical-merchant-completion/NATIVE.json), [lifecycle runbook](../../deployment/lifecycle/README.md). |
| Merchant UI and Designer visual acceptance | **Agent:** support review of the deployed UI on wide and narrow screens. **Owner:** accept the native admin and Designer UI. | Explicit owner acceptance of real screens. |
| Paid billing evidence | Free, Standard and Pro are live. Plan changes passed at no charge on development stores. | A paid invoice. See [other review items](shopify-review-resubmission.md#other-review-items). |
| GitHub Actions billing for `Optidigi/infra` | Deferred by the owner. | Owner decision. |
| Overdue development retention | **Retention operator:** verify and record closure of the [expired development captures and records](../history/delivery-2026-11-12-to-2026-12-09.md#time-bound-retention-and-private-custody-deadlines-passed), or **owner:** close it. Deleting the encrypted dev database dump in `~/.local/share/insignia/archive-20261116/` on prod is the owner's call ([cutover record](../history/delivery-2026-11-12-to-2026-12-09.md#production-cutover-16-november-2026)). These records authorize no new deletion. | Recorded closure per record, or the owner's closure. |
| Merchant rollout — not approved | **Engineering lead:** decide on rollout, with a recorded basis, after the applicable gates close. **Agent/operator:** verify the exact source, artifacts, configuration and installations first. | A recorded decision. Native smoke tests and internal review are not rollout approval. |
