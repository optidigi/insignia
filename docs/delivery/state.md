# Current state and owner/operator checklist

## Active assignment

Updated 10 December 2026. **Shopify App Store review.** The last resubmission was on 30 November. Review is paused. The Partner Dashboard says “Resubmit after Dec 12, 2026—check your email for updates”. The [resubmission checklist](shopify-review-resubmission.md#9-december-review-feedback) tracks the open localization switch (5.1.2), Designer artwork chooser (2.1.1) and independent reviewer access (4.5.4 and 4.5.5) checks. The earlier Products/Billing fix is on `main` and verified on staging ([#781](https://github.com/Optidigi/insignia/pull/781)). Production promotion is pending. The signed-in Incognito check with third-party cookies blocked and app storage cleared remains open (owner).

**Production is frozen.** Every production change needs the owner's explicit go until CI/CD is fixed, staging is tested and the owner confirms the app is production-ready ([operating model](operating-model.md#effective-resource-scope)). Production serves `app.insigniacustomizer.com` on host alias `prod`. `Optidigi/infra` (`apps/insignia/`) owns its Compose project `insignia-prod`, image pins and environment. Production data is on the encrypted volume at `/srv/data/insignia/prod`. Production runs images built from main `7dc2d982`, Shopify version `1269561884673`, application schema 79 and queue schema 48 ([Deployed identities](#deployed-identities)). Staging (`app-staging.insigniacustomizer.com`, Shopify app Insignia Staging) runs `main`. Since the production cutover (16 Nov, fresh database) only the owner's dev and review stores are installed in production; no real merchant yet. The first real merchants are the Stitchs/Superfunny pilot, after the owner's backup and secret-rotation items. New issues from testing wait for the owner's review before engineering picks them up. See the [backlog](../backlog/README.md) for deferred work. The [operating model](operating-model.md) owns permissions. The [specification](../architecture/implementation-plan.md) owns requirements.

**Production privacy P2 completed on 10 December.** In the owner-approved database-only window, migrations 77–79 applied and all six original shops (12 installation generations) erased. Step 7 closed exactly three receipts (`aaf547ed`, `3add0252`, `af095ad4`). Readback confirmed all three are processed, erased and shop-less. The worker compacted the receipt after the one separately approved queue flag repair. The worker's read-only grant on the migration ledger version column was verified, and a separate session verified the temporary production checkpoint and its directory were absent. Transport gaps were zero. Production images, Shopify version and queue schema stayed pinned. The [P2 runbook](../../deployment/m5-runtime/privacy-apply-2026-12/README.md) records the procedure. The deployment receipt and supporting readbacks are in private operator custody.

**Open production privacy hold.** Review shop `7aa5d5f5` is separate from the six erased shops and the three Step 7 receipts. Shopify's authentic generation 2 uninstall proof arrived 61.321 ms after the privacy request. The earlier request lacks successor authority for shop-wide erasure. Generation 2 is inactive and generation 1 has a qualifying fence. Inspect read-only for a genuine newer request after the normal grace interval. If none arrives, verify and track the uninstall-based policy deadline and prepare the documented operator-authorized path for the owner. Manual erasure, overrides, backdating, callback synthesis and receipt rewrites have no approval. The hold readback stays in private operator custody.

**Staging erasure passed (S-PRIV phase 2, 10 December).** Read-only verification on application schema 80 confirmed processed privacy and uninstall receipts, both generations drained to retained proof, and zero transport gaps. Archived worker log coverage was partial. The original fixture was uninstalled at generation 2 when phase 2 was verified. Generation 3 reinstall verification is in progress. The owner's signed-in Incognito check remains open. The staging verification report stays in private operator custody.

**Merged on 10 December:** Market switch [#835](https://github.com/Optidigi/insignia/pull/835), Browse files [#834](https://github.com/Optidigi/insignia/pull/834), Node 26.15.0 [#836](https://github.com/Optidigi/insignia/pull/836) and the billing CI flake fix [#838](https://github.com/Optidigi/insignia/pull/838). See [Deployed identities](#deployed-identities) for the recorded runtime readback and the [Shopify checklist](shopify-review-resubmission.md#9-december-review-feedback) for outstanding reviewer-path checks. The Staging 5 profile registration [#839](https://github.com/Optidigi/insignia/pull/839) merged at `2e5ca09`. Shopify version `1289858547713` is inactive. The staging release profile and EUR configuration switch in `Optidigi/infra` still need the owner's approval. Native candidate checks remain pending.

**Other follow-ups:** #790 (observe the next fresh review-store install), #792 (production Function binding and EUR qualification for a future promotion), #793 (Customise on a sold-out variant), #794 (queue and inbox backoff alignment), #802 (automatic staging migrations, deferred to infra), #818 (reinstall marks verified orders “Needs review”) and the dbmate glibc licence notice. The owner retains production unfreeze, backups and secret rotation before the first real merchant. GitHub Actions billing for `Optidigi/infra` remains deferred. Reinstalled shops follow the same erasure contract as generation 1. Verified app-reading staff can set up the offline credential.

The dated notes below record the original assignments and decisions before the 10 December closeout.

**Stability round 3 and the production erasure path, 8 December 2026 (staging only; production unchanged and frozen).** Owner decisions:
- **Erasure path P2 approved:** database-only migrations 77–79 on production, rehearsed first on a production checkpoint. Apply before **17 December 12:00Z**. Shop `9931aca5` must be erased by 19 December 02:12Z; five more shops follow on 20, 23 and 29 December and two on 31 December. The apply waits for the staging erasure check below and the owner's go for the window. Steps: [production apply runbook](../../deployment/m5-runtime/privacy-apply-2026-12/README.md).
- **Go to close the three shop-less pending receipts** (`aaf547ed`, `3add0252`, `af095ad4`) in the same production window, after the drain and after re-checking that no local data exists for their shops (runbook step 7).
- **Production unfreeze** only after the owner confirms; see above.
- **CI/CD and docs plans approved.** CI/CD work stays in this repository; infra automation (issue #802, items 1–2) is deferred as an infra follow-up.
- **Translations:** the new strings of #808 and #817 were reviewed in all six locales; done.

Done in round 3:
- **Rehearsals:** two runs on an isolated restore of a production checkpoint passed (76 → 78, then 76 → 79). The six shops drained in 54 passes (about 27 minutes); other shops were unchanged; no grant errors.
- **Merged to `main`:** a compacted receipt keeps its topic, so it stays in its retention alert category ([#810](https://github.com/Optidigi/insignia/pull/810), migration 79); the restore-exclusions export holds only privacy-erased transport tombstones ([#812](https://github.com/Optidigi/insignia/pull/812)); order webhook facts keep no customer identity ([#814](https://github.com/Optidigi/insignia/pull/814), migration 80); retention alerts count only unresolved receipts ([#815](https://github.com/Optidigi/insignia/pull/815)); erased artwork shows as unavailable, without exports ([#817](https://github.com/Optidigi/insignia/pull/817)); the design for erasing reinstalled shops ([#775](https://github.com/Optidigi/insignia/pull/775)).
- **Staging:** runs main `659d37f2` on schema 80 (79 applied at 12:14:45Z, 80 at 12:35:49Z). The IP allowlist is enforced. Uninstall/reinstall run (S-PRIV phase 1): generation 1 was uninstalled at 11:44:56Z, the reinstall and first screens passed, and the review-store credential rejection (issue #790) did not reproduce in 76 minutes. Generation 2 was uninstalled at 13:05:40Z, so Shopify's `shop/redact` is due about 10 December 13:06Z. The staging app stays uninstalled until the check.

- **CI/CD (this repository only):** Renovate rebases only on conflict, with weekly lock file maintenance ([#819](https://github.com/Optidigi/insignia/pull/819)); every shipped package change builds images, flaky reads retry, duplicate test runs are gone ([#822](https://github.com/Optidigi/insignia/pull/822)); one [CI workflow](../../.github/workflows/ci.yml) builds once and ends in the single required check `ci` ([#824](https://github.com/Optidigi/insignia/pull/824), [#826](https://github.com/Optidigi/insignia/pull/826)). `main` uses a squash merge queue and auto-merge. A PR run takes about 6 minutes (about 9 before, with 6 builds per push instead of 1). The worker logs `schema_ledger_drift` when the database misses migrations its image carries ([#820](https://github.com/Optidigi/insignia/pull/820)); its read grant is applied on staging (no drift logged) and waits for the owner's go on production. The operations image ships dbmate and the migrations for the guarded apply ([#825](https://github.com/Optidigi/insignia/pull/825)). A read-only [promote check](../../deployment/m5-runtime/README.md#promote-to-production-owner) prints and verifies production pins before any promotion ([#823](https://github.com/Optidigi/insignia/pull/823)). Follow-up: dbmate's statically linked glibc licence (LGPL) is not yet shipped in the notices.
- **Docs:** current facts, the production freeze in the operating model, the monthly billing spec and the production apply runbook ([#821](https://github.com/Optidigi/insignia/pull/821)); issues triaged and labelled (`after-review`, `owner-decision`, `infra`, `privacy`). Phase 2 (slim this file to current state, move history to `docs/history/`) follows the production apply.
Next:
1. **10 December, about 14:30Z:** staging erasure check after `shop/redact` (S-PRIV phase 2).
2. **After it passes, with the owner's go, before 17 December 12:00Z:** production apply 77–79 per the runbook, drain watch, then close the three receipts.
3. Reinstall the staging app (generation 3); the owner's Incognito check.

Open: issue #790 (not reproduced; observe the next fresh review-store install), issue #793 (Customise on a sold-out variant), issue #794 (only the queue and inbox backoff alignment is left), issue #802 (automatic staging migrations; infra, deferred), issue #818 (a reinstall marks verified orders "Needs review"; low). Owner actions: the Incognito check, the go for the production window (including the worker's ledger read grant, `deployment/m5-runtime/schema-ledger-grants.sql`), the production unfreeze, and backups and secret rotation before the first real merchant.

**Stability round 2, 8 December 2026 (staging only; production unchanged and frozen).** Owner decisions: reinstalled shops are erased under the same contract as generation 1 (D1, yes); any verified staff member who can read the app may set up the offline credential (issue #800); production stays frozen until the new app is confirmed on staging; `Optidigi/infra` Actions billing is deferred. Merged to `main` (CI green at `b2f69f91`, deployed to staging):
- **Privacy:** erasure of reinstalled shops on an exact successor uninstall proof ([#785](https://github.com/Optidigi/insignia/pull/785)). Staging had never applied #787's migration; staging now has both migrations (ledger 76 → 78) through the guarded schema owner, with a runbook for staging and production ([#803](https://github.com/Optidigi/insignia/pull/803)). Automatic staging migrations are proposed in issue #802 (needs infra and the owner).
- **Admin:** staff offline credential setup ([#801](https://github.com/Optidigi/insignia/pull/801)); Orders and Products show a no-match state with Clear filters instead of the first-run empty state, and Clear filters also clears dates ([#808](https://github.com/Optidigi/insignia/pull/808); the new string was AI-drafted in six locales and reviewed in round 3).
- **Worker:** a job that meets the hourly credential refresh logs at warn while it will run again, and at error on its last attempt or after 5 minutes ([#804](https://github.com/Optidigi/insignia/pull/804)).
- **Dependencies:** npm non-major updates ([#766](https://github.com/Optidigi/insignia/pull/766)), Node 26.14.0 ([#799](https://github.com/Optidigi/insignia/pull/799)) and the CI PostgreSQL 18.7 image ([#798](https://github.com/Optidigi/insignia/pull/798)). pg-boss updates now wait for approval and a reviewed queue migration plan ([#805](https://github.com/Optidigi/insignia/pull/805)); the web packager reads its exact pins from the production manifests ([#806](https://github.com/Optidigi/insignia/pull/806)).
- **Staging browser evidence:** the admin screens and the product editor load without errors (2–4 s); order #1002's artwork view, preview, download, ZIP and PDF, and 10 fast navigation cycles (5 in two tabs) gave no 401, 5xx or error banner; five tampered, forged or unsigned EUR cart lines were blocked. Not covered: the Incognito check with third-party cookies blocked (the browser tools cannot emulate it), a USD checkout (the staging store has only EUR markets), and recovery from a revoked token during these runs.
- **Production erasure deadline:** shop `9931aca5` must be erased by 19 December 02:12Z (a Saturday); five more shops follow on 20, 23 and 29 December and two on 31 December. #785 and #787 are SQL-only and production's `7dc2d982` worker already calls the functions they replace. Paths: a database-only migration on production (recommended; apply by 17 December 12:00Z), a full release from `main` (release by 16 December; it also needs the verifier re-pin and the Function choice), or manual erasure (no tool exists). Either release path first rehearses the migrations on an isolated restore of a production checkpoint (Deploy next, step 2), which needs the owner's go. Decided in round 3: the database-only path.
- **Open at the end of round 2:** issues #790, #793 and #794; owner actions: the staging IP allowlist and the erasure-path decision (both done in round 3), the Incognito check and the production unfreeze.

**Stability round, 7 December 2026 (staging only; production unchanged and frozen).** Merged to `main` and verified on staging (`app-staging.insigniacustomizer.com`, main `8ea052e6`, Shopify app version `insignia-staging-4`):
- **Products/Billing 503 race** (the Shopify reviewer's 1 Dec finding): every admin read now recovers once from a revoked online token, and viewing billing no longer exchanges a fresh token ([#781](https://github.com/Optidigi/insignia/pull/781)). Admin failure logs carry the provider cause, route and correlation id ([#777](https://github.com/Optidigi/insignia/pull/777)); worker job failures name the shop UUID, a fixed failure kind and the credential state ([#778](https://github.com/Optidigi/insignia/pull/778)); webhook failures log a fixed failure kind, at warn while retries remain ([#796](https://github.com/Optidigi/insignia/pull/796)).
- **Staging browser measurement, same method before and after:** hidden 503s 2 → 0, unrecovered 401s 2 → 0, `HTTP_401` log lines 17 → 0. Median time to content: Home 13.2 → 3.5 s, Products 11.8 → 3.6 s, Orders 8.0 → 3.5 s, Billing 6.7 → 2.5 s (the Shopify admin shell was also faster during the second run).
- **Admin UI:** in-app not-found page and `/admin` redirects ([#779](https://github.com/Optidigi/insignia/pull/779), [#786](https://github.com/Optidigi/insignia/pull/786)), one coherent billing status for a scheduled cancellation ([#782](https://github.com/Optidigi/insignia/pull/782)), save feedback and retry for the customer-email setting ([#784](https://github.com/Optidigi/insignia/pull/784)), and a not-found state for a product the shop does not have ([#795](https://github.com/Optidigi/insignia/pull/795)).
- **Privacy:** generic `app/uninstalled` receipts no longer stay pending forever or hold shop erasure ([#787](https://github.com/Optidigi/insignia/pull/787)). Erasure of reinstalled shops ([#785](https://github.com/Optidigi/insignia/pull/785)) waits for the owner's decision; shop `9931aca5` reaches its erasure deadline on 19 December.
- **Functions:** Rust 1.100.1 and curve25519-dalek 5.1.0 ([#783](https://github.com/Optidigi/insignia/pull/783)) were released as staging version `insignia-staging-4` (`1284106977281`) with profile `staging-insignia-staging-4` ([#789](https://github.com/Optidigi/insignia/pull/789)). Staging EUR qualification was moved with it (Optidigi/infra#21, #22); EUR NL Bogus order #1002 (€754.95) passed with signed lines, and checkout blocked a forged and an unsigned line. A production release from `main` now ships these Function bytes and needs its own build entry, profile and EUR qualification move (issue #792).
- **CI:** Renovate grouping and Node-major approval ([#776](https://github.com/Optidigi/insignia/pull/776)); date-independent media fixtures ([#780](https://github.com/Optidigi/insignia/pull/780)).
- **Open at the end of round 1:** issues #790, #793 and #794; owner actions: reinstalled-shop erasure (decided in round 2), the staging IP allowlist (enforced in round 3), GitHub Actions billing for `Optidigi/infra` (deferred) and the production unfreeze.

**Owner decision, 1 December 2026: the release verifier checks each store only.** The app-wide check (which app version is Active, the version list and its released modules, read through a Shopify CLI developer session) is removed, with its developer login, the `verifier-auth` mount and the pinned Shopify CLI in the verifier image. Reason: releases are made only by the owner, a partner or an agent on their behalf; CI catches broken code; main deploys to staging, which catches the rest before a manual promote to production. The per-shop check stays as before: the store's installation, app and scopes, its owned Functions and the tenant row, read with the store's own token, fresh for 30 seconds, and no signing without the record. Spec [§8.4](../architecture/implementation-plan.md#84-acceptance-and-cart-application) states the scope. The new verifier is staging-only until production is promoted after the App Store review; it reads old journals but writes a new journal version, so roll it back only with its journals reconciled ([verifier README](../../deployment/release-verifier/README.md)).

**Hardening pass, 24–25 November 2026: done.** Deploys AS, AT and AU released its code
(records below; PR list in the checklist). On 25 November, version `1265289363457` passed reviewer fixture keyboard
navigation, a $30.00 Designer/cart/checkout total and Bogus test order #1015, read back paid in
Insignia. Fresh USD and EUR setup-to-order runs, the Market switch, recovery cases R1–R7 and a
Lighthouse baseline passed or are recorded with their limits in the
[review checklist](shopify-review-resubmission.md#remaining-hardening). Open items are in the
[backlog](../backlog/README.md#after-the-hardening-pass-25-nov-2026).

**Deploy AW, 26 November.** Deploy AW includes the cart repair (#663), storefront polish (#664),
tooling and dependency refresh (#666, #667, #669 and #671), and the accepted publish deadline (#668).
Shopify activated AW. USD was available in its primary Market. EUR used release-level v2 qualification
after a native Netherlands checkout on the new Functions. Two native USD and EUR rounds used that same
release and recorded seven paid Bogus orders. See the [current review validation](shopify-review-resubmission.md#deploy-aw-validation)
for purchase and recovery evidence, the performance measurements, and the coverage gaps.

**Deploy AX, 26 November.** Shopify version `1268027162625` runs the review-readiness theme and
unchanged AW Functions. The release passed merchant republish, the stock warning, and USD and
EUR Designer → signed cart → checkout checks. EUR v2 is active.
See [AX validation](shopify-review-resubmission.md#deploy-ax-validation).

**Deploy AY, 27 November.** Backend deploy of [#683](https://github.com/Optidigi/insignia/pull/683)
from main `254da5c0`. It reduces cart signing work, bounds guest artwork upload admission,
batches Orders reads and loads the selected admin locale on demand. The qualified theme assets
and both Function modules match AX byte for byte, so Shopify version `1268027162625` remains
Active. Web and worker now log to the host journal. See [AY validation](shopify-review-resubmission.md#deploy-ay-validation).

**Deploy AZ, 27 November.** The backend from main `7c70ae29` combines the discovery lease fix
[#684](https://github.com/Optidigi/insignia/pull/684) and the
[stability pass #686](https://github.com/Optidigi/insignia/pull/686). Shopify remains on version
`1268027162625`. Journal entries from AY and AZ are queryable for both web and worker after
replacement. See [AZ validation](shopify-review-resubmission.md#deploy-az-validation).

**Deploy BA, 27 November.** [#688](https://github.com/Optidigi/insignia/pull/688) released the
performance and stability pass. [#689](https://github.com/Optidigi/insignia/pull/689) bound Shopify
version `1269249933313`. Both cart Functions are byte-identical to AX. Web and worker agreed on fresh
release evidence at `13:25:05Z`. Shopify served all 17 staged assets byte for byte. The native
USD and EUR test stores each reached checkout with one signed line and the expected subtotal, and
both carts were emptied. See [BA validation](shopify-review-resubmission.md#deploy-ba-validation).

**Deploy BB, 27 November.** The Designer close guidance and merchant editor fixes from
[#693](https://github.com/Optidigi/insignia/pull/693) and [#694](https://github.com/Optidigi/insignia/pull/694)
are deployed together. [#695](https://github.com/Optidigi/insignia/pull/695) bound Shopify version
`1269561884673`. Web and worker agreed on fresh release evidence for USD and EUR at `18:22:12Z`.
See [BB release validation](shopify-review-resubmission.md#deploy-bb-release-validation).

**Deploy BC, 27–28 November.** [#700](https://github.com/Optidigi/insignia/pull/700) added
the monthly Free, Standard and Pro plans. Foundation passed on the second main-run attempt
after the initial runner package-mirror failure. The qualified images and additive migration
are live. Shopify's draft listing shows Free, $49.99 monthly Standard and $69.99 monthly Pro.
The billing dev store verified effective Standard → Pro → Standard → Free → Standard at zero
cost. The exact USD reviewer product reached $30 checkout on BC and its cart was emptied.
See [BC billing validation](shopify-review-resubmission.md#deploy-bc-billing-validation).

**Deploy BD, 28 November.** [#702](https://github.com/Optidigi/insignia/pull/702) released
the editor's recovery from a rejected Shopify online grant. Native direct links and reloads
worked, and both subsequent merchant and storefront rounds passed. USD and EUR carts reached
Shopify checkout with signed lines and the expected totals. See
[BD native validation](shopify-review-resubmission.md#deploy-bd-native-validation).

**Independent QA, 29 November.** QA Optidigi installed the released app and opened Orders on
its own disposable dev store, `insignia-review-qa`. The merchant published a fresh setup,
verified no-charge plan changes and reached USD 30.00 checkout on the native storefront.
Test order #1001 verified independent artwork access and Pro exports.
See [independent QA](shopify-review-resubmission.md#independent-shopify-owner-rehearsal).

**Before resubmission.** The isolated EUR Lighthouse check completed with a weighted
0.8-point drop. The [private reviewer instructions](shopify-review-resubmission.md#private-reviewer-instructions)
were updated and verified after reload. The
[48-hour journal readback](shopify-review-resubmission.md#48-hour-journal-readback)
verified retained web and worker records across container replacements. See the
[technical audit checklist](../backlog/technical-audit.md).

**Additional persona QA, 29 November.** Shopper and reviewer checkout and plan switches passed.
The first-use editor guidance left a setup gap, and a catalog-image read timed out on the
second merchant's first publish. Retry succeeded after the merchant closed the modal.
The owner approved correcting publication recovery and guidance before two fresh rounds.

**Deploy BE, 29 November.** [#708](https://github.com/Optidigi/insignia/pull/708) exposes the
existing Retry after an answered publish failure and clarifies the first-use prerequisites.
The qualified web image is live. Two consecutive merchant, shopper and reviewer persona
rounds passed with no new confirmed app failure. The final rehearsal verified the saved reviewer
storefront instructions, the USD 30 checkout and monthly Standard reapproval after reinstall.
The saved instructions include the dated API scope evidence for the exact reviewer store.
See [BE validation](shopify-review-resubmission.md#deploy-be-validation)
and the [final rehearsal](shopify-review-resubmission.md#final-reviewer-rehearsal).

**Next for the owner (29 November; superseded by the December findings above).** The [#656 benchmark](../backlog/README.md#after-the-hardening-pass-25-nov-2026)
supports keeping the existing publish hold checks. The [post-review backlog](../backlog/README.md#after-shopify-app-store-review)
remains deferred. Backups, secret rotation and the shop-erasure purge still come before the first real merchant.

### Picking this up

1. **Verify the checkout.** `git fetch origin`, then check branch, `HEAD` and `git status -sb`; start new work from current `origin/main` and preserve dirty work and other worktrees. The deployed source commit of each service is in [Deployed identities](#deployed-identities); `git diff --stat <deployed commit> origin/main -- <service paths> ':!*.md'` lists a service's undeployed non-Markdown changes (Markdown-only commits are not code drift; storefront and Designer changes need a theme release). `Optidigi/infra` (`apps/insignia/`) owns the live Compose file and image pins; a deploy records its identities here.
2. **Read** this section, [Known behaviour, limits and open follow-ups](#known-behaviour-limits-and-open-follow-ups) and the [checklist](#owneroperator-checklist) rows your task touches.
3. **Find the owner of a fact.**
   - This file: status, deployed identities, known limits and owner/operator actions.
   - [Operating model](operating-model.md): workflow, permissions, standing approvals and protected resources.
   - [Specification](../architecture/implementation-plan.md): requirements and the owner decisions behind them.
   - [Runtime README](../../deployment/m5-runtime/README.md): deploy mechanics.
   - History files (linked at the end of this section): consult them for a specific question.
4. **Staging deployment** follows the qualified `:main` images automatically. The [operating model](operating-model.md#effective-resource-scope) covers manual staging work and the production freeze. Every production change needs the owner's go. Database changes use the runtime README's [guarded schema owner](../../deployment/m5-runtime/README.md#apply-a-migration-through-the-guarded-schema-owner) procedure. A theme or app-version release makes quotes fail closed from candidate creation until fresh admission after the release, about 35 minutes.
5. **Standing approvals** are in the operating model's [effective resource scope](operating-model.md#effective-resource-scope), for example rewrite-dev test-gateway orders (then update the protected facts below; while production is frozen, an order on a store installed in production needs the owner's go). Consumed approvals are not reusable.
6. **Local tests on the dev host:** use the toolchain pins in the [README](../../README.md), and set `TMPDIR` to a directory under your home. `/tmp` there is a small per-user tmpfs that is nearly full.
7. **Native QA on the dev host:** `~/insignia-qa/RECIPE.md` (outside the repo) drives the Designer iframe with T3 preview tools; `~/insignia-qa/load/loadtest.mjs` is a bounded scripted-buyer load test. All browsers on the host share one visitor address, so new buyer sessions count against the 60-per-hour per-visitor limit; leave headroom, empty every cart and place no orders unless a task explicitly needs a test order.

### Remaining work and end shape (owner-agreed roadmap, 12 November 2026)

A dated record; the [active assignment](#active-assignment) has the current status.

**End shape.** Insignia is a public Shopify app on `app.insigniacustomizer.com`:
- The storefront Designer quotes per-line, quantity-independent signed prices (cart-line v3). Checkout Functions verify them.
- Per-shop signing keys never expire; they live only in the separate signer.
- Customer artwork email goes from `noreply@insigniacustomizer.com` to real buyers.
- Shopify Billing offers Free, Standard at USD 49.99 per 30 days, and Pro at USD 69.99 per 30 days. See the [review checklist](shopify-review-resubmission.md#deploy-bc-billing-validation) for qualification.
- Production runs with scoped credentials, off-host encrypted backups (signing wrapping key in separate custody), installed monitoring and alerts to `@optidigi.nl`, a qualified restart and rollback, and a working uninstall/privacy lifecycle.
- Rollout to real merchants happens only after the owner approves.

| Phase | Status | What remains | Needs the owner | Done when |
| --- | --- | --- | --- | --- |
| 1 Storefront flow on the new domain | **Done** 12 Nov | — | — | Owner ran the full flow; no deltas. |
| Signing hardening | **Done** 11 Nov | Automatic: the worker job destroyed key 1 at 12 Nov `00:00:29Z` and destroys key 2 from 16 Nov 00:00Z. | Optional later: HSM/KMS (e.g. AWS KMS Ed25519) instead of the local signer. | Non-expiring key 3 signs via the signer; retired keys hold no private half. |
| 4 Customer email (development) | **Done** 11 Nov | — | — | Received SPF/DKIM/DMARC pass and order #1009 mailed `admin@optidigi.nl` only. |
| Bug batch (#334–#351 and follow-ups) | **Done** 12–13 Nov | — | — | 17 original issues and their follow-ups fixed, deployed in three rewrite-dev deploys and natively verified ([batch summary](#bug-batch-1213-november-2026)). |
| Pre-public fix batch (#406, #412–#417) | **Done** 13 Nov | Follow-up #424 (S4). | — | Fixed, deployed in deploy 4 and natively verified ([batch summary](#pre-public-fix-batch-13-november-2026)). |
| 2 UI acceptance | Open | Agent prepares a review checklist of merchant-admin and Designer screens and states (wide and narrow, both themes); fixes findings. | Review and accept (checklist rows "Merchant UI" and "Selected Designer visual fidelity"). | Explicit owner acceptance recorded. |
| 5 Production foundations | Open | Production storage and credentials cutover **done 16 Nov** (fresh database on an encrypted volume, EU bucket `insignia-production`, new credentials; see [production cutover](#production-cutover-16-november-2026)); off-host encrypted backup plus a full loss-recovery rehearsal (RPO 24 h / RTO 4 h); installed monitoring and alert relay with receiver authentication; restart and rollback qualification. | Allocate credentials and storage. The owner implements server backup in a separate session; it must back up the signing wrapping key (`/srv/secrets/insignia/prod/files/signing-wrap-keys.json` since 30 November; under `/srv/saas/infra/stacks/insignia/secrets/` from deploy AC) in custody separate from database backups. | The matching checklist rows close with their stated evidence. |
| 6 Commercial readiness | Open | Free, Standard and Pro plan changes passed on development stores. Fresh-install order scope and native USD and EUR qualification are recorded. Paid invoice evidence remains open. | Complete final review and resubmit. Approve customer email mode separately before using it for real buyers. | See the commercial eligibility and customer email rows below. |
| 7 Uninstall and privacy | Open | Reconcile the VAT installation's original uninstall dispatch against actual provider state; qualify erasure and reinstall fencing end to end. (#406, batched erasure of a shop's buyer sessions, is done in the pre-public fix batch.) | A concrete allocation for any new effect. | The "Genuine uninstall/privacy" row closes. |
| 8 Rollout | Not approved | First real merchant. | Explicit go. | Owner authorization after the gates above. |

**Small pending checks.**
- Renewal of an owned expired quote, natively: still unverified. The 13 Nov seeded cart predated the production cutover and was removed via repair on 24 Nov.
- **End-to-end purchase after deploy 4 (13 Nov, about `20:05–20:11Z`):** Designer (upload on Linkerborst, typed quantity 2) → Review $34.90 → cart line 2 × $17.45 with a `_insignia_line_v3` carrier (transform priced it; variant $9.95) → checkout loaded without validation errors → test-gateway order `FXUC9QZLM`, $42.90 with shipping. Insignia recorded the order, paid fact, binding and line. No artwork notification, as expected: notifications are planned only for "artwork later" placements.
- 16 Nov: key 2's destruction. Confirm that the worker logs `signing_key_destruction` with count 1, a Designer Add to cart still succeeds and no `public_config_drift` line appears. The published config still lists key 2 until the next owner rotation or publication, and quote readiness tolerates that (#333).
- Per-visitor and shop limits under load: test locally, not by flooding prod.
- Per-visitor 429 through Shopify's app proxy: run `~/insignia-qa/load/limitprobe.mjs` (raise its cap to about 60) at the end of the 16–17 Nov session. It blocks new buyer sessions from this host's visitor address for up to an hour.
- Delete the owner-supplied Cloudflare Rules token when the domain work is final; the owner will say when.

**Owner decisions in force (11–24 November 2026).**
- Hardening pass (24 Nov), numbered as in the PRs: (1) an unsupported-country cart line is repaired removal-first ([spec §8.3](../architecture/implementation-plan.md#83-http-contracts)); (2) proposal and draft shop-lock waits are bounded (2 s, then 409); (3) publish keeps the shop's release record fresh in the background, while relaxing the publish hold-safety steps waits until after App Store approval; (4) held-row worker errors are summarized hourly; (5) #635's specification wording is accepted; (6) the Market-aware stock check is deferred (#637); (7) `insignia-hardening-eu-1125` stays as the EUR/two-Market fixture. #635 was released before resubmission (deploy AS).
- Merchant-issue batch (14 Nov): automatic recovery of an interrupted publish (#446 Option A) could not be built within the schema and operator-resolution rules; the owner accepted shipping the throttling fixes and deciding the operator-hold exit (#466) before rollout. Publish keeps the ≥30 s session-token rule; the server-continuation option is #468. Shopify's contextual save bar is the single save path (its Save is Save draft); Publish stays in Insignia's header (#441). An R2 CORS rule for `app.insigniacustomizer.com` on the Insignia artwork bucket is allowed if #434 needs it. Admin authentication reuses a verified online grant per shop, staff member and session until it expires, with a short per-shop installation cache fenced by generation; staff-sensitive actions keep a fresh exchange (#435).
- Standing grant (13 Nov) for rewrite-dev and the Insignia app: replaced on 8 December by the production freeze and the staging grant in the [operating model](operating-model.md#effective-resource-scope).
- Accepted limits (13 Nov): Review may wait behind an in-flight autosave; two tabs on one cart line, last write wins.
- Signing keys do not expire.
- Insignia lives only on `insigniacustomizer.com`; alert inboxes stay on `@optidigi.nl`.
- The legacy generic `insignia.optidigi.nl` stack is removed. The legacy Stitchs, Superfunny and Custom stacks must keep running untouched.
- The VAT store's leftover old-host uninstall webhook stays.
- The Cloudflare status Worker detects removed services by itself.
- Standing OK for rewrite-dev test-gateway orders.

### Pre-public fix batch, 13 November 2026

Owner-approved 13 November 2026, before the public app. A native keyboard and six-language QA pass on version `1206211837953` (evidence under `~/insignia-qa/runs/2026-11-13/` on the dev host) filed #412–#417; the owner also pulled #406 forward from phase 7. All are fixed, deployed in deploy 4 and closed.

| Issue | Severity | Fix | Native result (13 Nov, about 19:40–19:50Z) |
| --- | --- | --- | --- |
| #416 | S1 | #419: the quantity field is a text input with a numeric keypad; only plain digits count | Typed `1.5` and `1,5` stay as typed, invalid and unpriced; Review stays on Quantities; `2` prices 2 items |
| #412 | S3 | #420: a keyboard open focuses the visible skip link; a pointer open focuses the Designer without showing it | Skip link focused with a 3 px ring |
| #413 | S3 | #420: Tab wraps inside the Designer | Tab from "Add artwork" (last stop) reaches the skip link; Shift+Tab wraps back |
| #414 | S3 | #421: name "+n, All N options" | "+1, All 6 options" |
| #415 | S4 | #421: the trailing action is hidden from the name when the heading already contains it | Named "Choose artwork" |
| #417 | S4 | #423: an unnamed (restored) artwork is labelled at render time in the current language | Restored draft reads "Ontwerp" in Nederlands; the rejected-upload path was not repeated natively |
| #406 | — | #422, migration 63: erasure fences only; bounded cleanup removes the sessions | Readback only: both functions no longer delete sessions; no uninstall run |

**Deploy 4** (13 Nov, standing [dev store and app grant](operating-model.md#effective-resource-scope)): source `9b5dbdee`, binding `1bd804a2` (#425), version `1207622696961` (`native-a11y-quantity-9b5dbdee`), schema 63, fail-closed window `19:05:02Z`–`19:34:38.0Z` (about 30 min, no buyer rows in it). Web's `INSIGNIA_M7_EXPECTED_FUNCTIONS_JSON` is `appKey` only. Record in the [deploy history](history-2026-11-12-bug-batch.md#deploy-4-main-9b5dbdee--deployed-and-released-13-november-2026).

**Follow-up.** #424 (S4): a cart-review row for a product without a title fell back to "Artwork" in the page locale. Fixed on main by #430; ships with the next theme release.

### Bug batch, 12–13 November 2026

**Issues.** All 17 original issues are fixed, merged and deployed: #334–#343 and #345–#351. So are the follow-ups #366–#370, #371 (items 1–6), #374, #375, #381, #382, #386, #390, #392 and #397, plus the session-quota copy (#407). Open: only #406.
- Fix PRs: #333, #352–#365, #372, #373, #376–#378, #380, #384, #385, #387–#389, #391, #394, #395, #398–#405 and #407.
- Deploy binding PRs: #379, #393, #408. Deploy docs PRs: #383, #396, #409.

**Deploys to rewrite-dev.** Each deployed the server side first, then released one theme-only app version; Functions stayed byte-identical. Records are in the [deploy history](history-2026-11-12-bug-batch.md).

| Deploy | Source / binding head | Version (profile) | Schema | Fail-closed window |
| --- | --- | --- | --- | --- |
| 1, 12 Nov | `fb436e16` / `9a577bb1` | `1205760688129` (`native-buyer-fixes-fb436e16`) | 59 | `17:15:23Z`–`17:58:20Z`, about 43 min |
| 2, 12 Nov | `bf512171` / `3ca7b253` | `1205994881025` (`native-repair-messages-bf512171`) | 59 | `20:40:22Z`–`21:13:45.8Z`, about 33 min |
| 3, 13 Nov | `c78a8179` / `04e8a411` | `1206211837953` (`native-session-drafts-c78a8179`) | 62 | `01:06:36Z`–`01:39:37.4Z`, about 33 min |

No buyer traffic arrived in any window, and no deploy made a production resource migration, new scopes or markets, a database reset, history erasure, a protected VAT retry, a checkout, order or payment, or a consumed sender or alert drill. The #333 web-only fix for the 12 November published-config drift incident was deployed at 12 Nov `01:00:35Z`, before deploy 1.

**Result.** Acceptance takes about 0.8 s server-side (777–841 ms in deploy 3; `release-read` 4–7 ms, no `release-collect`). The cold path of #345, which took 3.6–5 s, is gone.

**Owner decisions of the batch** and where each is recorded:
1. Buyer-actionable and transient errors are 4xx; transient ones are 409 `BUSY` with `Retry-After`, and the client retries acceptance automatically. 5xx is only for unexpected errors: [spec §8.3](../architecture/implementation-plan.md#83-http-contracts).
2. Per-visitor session limit: a sliding window of 60 per hour, with `Retry-After` and `SESSION_RATE_LIMITED` copy: spec §8.3 and [§10.4](../architecture/implementation-plan.md#104-retention-and-erasure).
3. After a reload, a saved draft is offered behind "Continue your design?": [spec §8.2](../architecture/implementation-plan.md#82-state-model).
4. Escape does exactly what the close button does; an open nested dialog closes first: [spec §8.1](../architecture/implementation-plan.md#81-bootstrap-and-visual-reference).
5. Deploys per group, then "in whichever shape is sensical", including theme releases with fail-closed windows on rewrite-dev. Used for deploys 1–3 and consumed: [operating model](operating-model.md#effective-resource-scope).
6. Spanish: "personalización" is the whole design and "diseño" the artwork: [translation reference](../../frontend/skills/insignia-translation-review/references/bundled-languages.md).
7. #374: no rollback to a web image from before #348: [runtime README](../../deployment/m5-runtime/README.md#current-state).
8. #366: drafts may have no quantities, and autosave reuses the design's draft ID: spec §8.2.
9. #371: tombstones clear after a successful repair and expire after 3 days ([spec §8.4](../architecture/implementation-plan.md#84-acceptance-and-cart-application)). Lifetime session quotas rise to 100 drafts, 1,000 proposals and 250 cart applications and commands instead of minting a new session; an exhausted quota shows specific copy with no Retry (`SESSION_QUOTA`): spec §8.2 and §8.3.
10. #375: a one-step owner emergency revoke: [spec §5.5](../architecture/implementation-plan.md#55-keyconfiguration-rollout) and the [runtime README](../../deployment/m5-runtime/README.md#signing-wrapping-key-kek-custody).
11. #345: the 10 November rule "refresh at most once per shop per 25 s" is unchanged; only the verifier's reuse condition became stricter: spec §8.4.

### Production cutover, 16 November 2026

Owner decisions (16 Nov): production starts with a fresh, empty database (dev/test data is not imported); the artwork bucket is a new EU bucket; obsolete buckets and dev-era keys are removed so production starts clean.
- **Encrypted data volume.** LUKS2 (aes-xts-plain64, 512-bit) on `/var/lib/insignia-luks.img` (20 GB), unlocked at boot from `/root/insignia-luks.key` (root-only, 0400) through `/etc/crypttab`, mounted at `/srv/insignia` (`nofail`). Postgres data is `/srv/insignia/postgres`. The owner's backups cover `/srv/insignia`; the key file stays out of those backups.
- **Database.** Built from the repository: dbmate migrations 1–70, the pg-boss queue (`scripts/database/install-queue.mts`), then the dev database's roles, memberships and 419 GRANT/REVOKE/owner statements, rehearsed locally until `pg_dump --schema-only` matched the dev database (only pg-boss's dated stats partitions differ), then restored from that verified build (five CHECK constraints differ only in `AND` parenthesis grouping). Seven new login passwords; connection logging on, container logs kept 15 × 20 MB. Compose file `runtime/database.private.json` (project `insignia-production`).
- **Storage.** `insignia-production` (EU jurisdiction), prefix `artwork`, scoped keys `insignia-production-r2-web` and `-inspector` (this bucket only). Web, worker and inspector moved; `insignia-public` (empty), `insignia-assets` (orphaned, 42 objects archived) and `insignia-demo` were deleted, with the R2 tokens `insignia-app`, `insignia-staging` and `insignia-demo`. `insignia-custom-assets` and its token stay for the legacy stacks.
- **Credentials.** New credential key `production-20261116` (web, worker, verifier), new signing wrapping key `signing-production-20261116` (signer; old key removed), new verifier startup file, unchanged Shopify app secrets and email token. Dead `INSIGNIA_M9_*` worker variables removed.
- **Images.** Web and worker from main `6bb407c4` (#528, #529: development email to `insignia@optidigi.nl`); verifier, signer and inspector unchanged.
- **Archive.** `~/.local/share/insignia/archive-20261116/` on prod: the dev database dump (CMS-encrypted to the checkpoint recipient; it holds the protected VAT installation record) and the `insignia-assets` objects. Deleting it is the owner's call.
- **Incidents during the cutover.** The release verifier and collector require the database host name `insignia-rewrite-m5-019-database`; the new container carries it as a network alias (database recreated `17:09Z`). That restart crashed the host inspector, which then could not start again because of a stale readiness socket and `Restart=no`; the socket was removed and the inspector restarted `17:10Z`. Follow-up below.
- **Readback.** All services healthy with no error lines, `/live` 200, legacy sites 200, 70 migrations and no shops. Receipt `production-cutover-20261116/deployment-receipt.json` (sha256 `dcb80c39…`) on both hosts. SSH password login was turned off the same day (key-only).

**Follow-ups.**
- **Staging app: built.** Insignia Staging exists since 30 November ([#725](https://github.com/Optidigi/insignia/pull/725)) and runs `main` on `app-staging.insigniacustomizer.com`; the rest of this item is the 16 November plan. A separate "Insignia Staging" Shopify app with the same features, scopes (`read_all_orders` and protected data requested again for it), Functions and billing, installed only on dev stores, on its own isolated stack (e.g. `staging.insigniacustomizer.com`, own database, bucket, signing keys, signer and verifier). Changes ship to staging first, then the same image to production. Naming: staging follows the conventions of the owner's planned server refactor (after the App Store review); until then its working name is `insignia-staging` (stack, data folder, bucket, containers `insignia-staging-*`) beside production `insignia`. Engineering: the app identity (app ID, client ID) now comes from the selected release profile in the verifier and the web's release-verification check, and a staging profile is added by hand from a released staging version: its version ID, scopes and Function build ([verifier README](../../deployment/release-verifier/README.md#app-identity-and-adding-a-release-profile)); still open: a released staging version, its profile and the web/worker startup check against it (worker admission already takes the app from `SHOPIFY_CLIENT_ID`); plus `shopify.app.staging.toml`, its own extension handles, app proxy path and release bindings. About 2–3 days.
- **Inspector restart.** Done on the host (16 Nov): `ExecStartPre` removes a stale readiness socket and the unit runs with `Restart=on-failure`; the packaged unit template carries them since #569. A code-side cleanup at start would make it independent of the unit file.
- `/srv/saas/infra/stacks/insignia/` was the production stack from deploy AC until 30 November 2026. Since then Optidigi/infra (`apps/insignia`) owns it.

### Launch items, 16 November 2026 (evening)

All on production (`app.insigniacustomizer.com`), proven on the review store `insignia-review-eu` (NL/EUR dev store, Bogus gateway).
- **EUR.** #538: EUR admission is release-level (`eur-qualification-v2` in `INSIGNIA_EUR_NL_QUALIFICATION`): any EUR shop, buyers in the 20 euro-area countries, bound to Active version `1225110192129` and Functions `aa3b6166`. Native proof: test order **#1001** €704.95 (€699.95 + €5.00 Print surcharge applied by the cart transform), paid on the Bogus gateway, recorded in `purchase_orders`/`purchase_paid_facts`; an NL quote also prices under v2. Other euro countries are admitted by the same rule but need a store whose primary Market includes them.
- **Payments before order creation.** #539: a checkout payment stamped up to 1 hour before `order.createdAt` counts, with the paid time clamped to `createdAt` (it caused `INVALID_PAYMENT_TIME` and "needs review" on #1001). Worker deployed; #1001 healed after an `orders/updated` (tag edit).
- **Review flag.** #540: "Order needs review" reflects the newest observation only; a lasting problem is re-flagged by every new observation.
- **Customer artwork email for real buyers.** #537: customer mode with `"tenantScopes": "all-active-installations"` (merchant switch from #528 still applies). Web runs customer mode with qualification profile `~/.config/insignia/production/customer-email-qualification.private.json`. Proof: test order **#1002** with "Provide artwork later": notification PENDING → SENT about 15 s after payment, to the buyer address `insignia@optidigi.nl`.
- **Release image custody (D6).** #536: after each successful runtime run on `main`, CI pushes the exact web, worker, verifier and heartbeat archives to private GHCR (`ghcr.io/optidigi/insignia-*:<sha>`), digest-checked. Owner: confirm the packages are private; a `read:packages` token on the host is needed only for pulls.
- **UI batch (#542, deploy T).** Cart lines carry a "Customized" marker and "Review customized items" sits above checkout; a one-option Designer caption shows the value (was "Selection Selection"); the order page uses the shop time zone like the Orders list. Verified natively on `insignia-review-eu` after deploy T, except that on Dawn the review entry landed in the closed (`visibility: hidden`) cart drawer; #546 (deploy U) requires a visible checkout, verified on `/cart`. Owner decision 17 Nov: a resumed design keeps the "Artwork" label (the file name isn't stored; minimum data). Open, small: the Designer preview image's accessible name still starts with "Selection" for a one-option product.
- **Uninstall and reinstall on production (17 Nov, `insignia-review-eu`).** Uninstall `02:14:32Z`: both `app/uninstalled` deliveries arrived; the generation-private one deactivated generation 1 at `02:14:35Z` (3 s); the generic one froze a generation ceiling (`generic_uninstall_scopes`) and stays pending until a privacy fence exists (Shopify's `shop/redact`, about 48 h later). The generation-1 buyer session was cleaned up. Reinstall `02:17:38Z`: generation 2 active with a new installation ID and its own registered uninstall destination; generation 1 stays deactivated. Home shows the earlier orders with "Artwork unavailable" and the product back at "Draft customization" (Functions removed by uninstall). Not proven by this run: automatic shop erasure. `stage_shop_privacy_inbox` stages erasure only when the current installation was already inactive when `shop/redact` was collected; the reinstall makes any later request for this shop a permanent `SHOP_ERASURE_BLOCKED` operator hold. Proving it needs a store left uninstalled for 48 h. (Home's 30-day tiles read 0 because they exclude test orders by design; the recent list includes them.)

### Deployed identities

Production on host alias `prod`, read back 8 December 2026 from the running containers, infra `apps/insignia/prod.env` and the GHCR tags. Every image is tagged `stable` and `7dc2d982…` in GHCR. Optidigi/infra owns the live `insignia-prod` Compose project and the image pins. Data is under `/srv/data/insignia/prod` and secrets are under `/srv/secrets/insignia/prod`. On 1 December infra deployed `a9878511` and renamed the database and owner to `insignia`; it later deployed `7dc2d982`.

| Component | Identity | Source |
| --- | --- | --- |
| Shopify Active version | `1269561884673`, profile `native-qa-guidance-81434785` (read 1 December: 61 versions in the inventory; the Active version has 15 modules, hash `dbf54e082b28…`; scopes and Function modules match BA). Version `1248762724353` must never be released. | theme `81434785`, Functions `4991bcf9`, binding `658fab8a` (#695) |
| Functions | Cart transform WASM `98f240a8…`, module `30886b08…`, query `02ab5bce…`. Cart validation WASM `9eaf1dcb…`, module `69b6edb6…`, query `5867e61f…`. Both use their existing registration and API version 2026-07. | `4991bcf9` |
| Web | `ghcr.io/optidigi/insignia-web@sha256:7c2accb8…`. EUR v2 binds `1269561884673` and Function source `4991bcf9`. | main `7dc2d982` |
| Worker and signer | `ghcr.io/optidigi/insignia-worker@sha256:27a09a0f…` for both services. Automatic shop erasure is enabled. The signer mounts the wrapping key from `files/signing-wrap-keys.json` under the secrets directory. | main `7dc2d982` |
| Verifier | `ghcr.io/optidigi/insignia-verifier@sha256:4b15c7ad…`, code manifest `6a31f6d2…`. Infra verifies the image and manifest pair before deployment. | main `7dc2d982` |
| Monitor | Services `heartbeat` and `snapshot` use `ghcr.io/optidigi/insignia-heartbeat@sha256:25ee2129…`. State is in `/srv/data/insignia/prod/monitor`. | main `7dc2d982` |
| Host inspector | `insignia-prod-inspector.service` from private `ghcr.io/optidigi/insignia-inspector-host@sha256:f6b8c62a…`. Startup file is `/srv/secrets/insignia/prod/files/inspection.env`. | main `7dc2d982` |
| Database | PostgreSQL 18.6, database and owner `insignia`, container `insignia-prod-db-1`. The private aliases include `database` and `insignia-rewrite-m5-019-database`. | 79 application migrations (last `20261208000200`, verified 10 December), queue schema 48 (pg-boss 12.40.0) |

Staging, read back 8 December 2026: web `ghcr.io/optidigi/insignia-web@sha256:f2d16a31…` from main `659d37f2`, application schema 80 (last `20261208000300`), Shopify app Insignia Staging version `insignia-staging-4` (`1284106977281`), profile `staging-insignia-staging-4`, with EUR qualified on that version.

### Historical submission and release records

**App Store submission (18 Nov 2026, evening UTC):** Insignia was submitted for App Store review after the owner's approval. Status: Submitted, reviewer being assigned; review emails go to admin@optidigi.nl. Listing English (Dutch later); category Selling products › Custom products › Custom file upload; capabilities embedded + online store; protected customer data 16/16 answered; automated, embedded and Online Store checks passed. The app-level event handle `customized_order_paid` (left over from the old hybrid pricing; no plan uses it) carries the display name "Customized order" because the dashboard cannot delete it. After approval the listing is reachable by direct URL only until "Make fully visible" is chosen. Owner items before the first real merchant: encrypted backups of `/srv/data/saas/insignia` and the stack, secret rotation. Demo video served by the site Worker with byte ranges at https://insigniacustomizer.com/demo.mp4.

**Remaining after submission (recorded 18 Nov, evening):**
- **19 Nov `14:00Z`:** scheduled read-only erasure check of `insignia-erasure-test` (Shopify's `shop/redact` due ~`12:05Z`): receipt `SHOP_ERASURE_STAGED`, privacy fence, remaining rows against the pre-uninstall snapshot, R2 artwork gone, `insignia-review-eu` untouched. Report, don't fix.
- **During review:** answer reviewer emails at admin@optidigi.nl quickly. The automatic publish continuation (deploy AF) has not yet been seen live; if a reviewer reports a stuck publish, look there first.
- **Before the first real merchant (owner):** encrypted off-host backups of the Insignia data and secrets (now `/srv/data/insignia/prod` and `/srv/secrets/insignia/prod`) with one restore rehearsal (protected-data answers #10 and #12 assume them); Shopify client secret rotation (it appeared in agent output on 18 Nov) with the wider rotation; decide the inspector service's automatic restart against the backup run's expectation; push the `/srv/ops` commit `b52fbdf` (Insignia excluded from the root backup script; local only on prod).
- **After approval:** "Make fully visible" (owner choice); ask Partner Support to delete the unused `customized_order_paid` event; Dutch listing; uninstall or delete the test stores `insignia-demo-20261118`, `insignia-review-20261118-1522` and `insignia-final-20261118-1840`; Dependency updates: Renovate is active since 30 November (Dependency Dashboard issue #728).
- **Issues:** #573 (renaming a colour drops its photo, closed 19 Nov) and #549 (closed by #592) are closed.
- **Shop erasure gap (erasure check 19 Nov 14:00Z):** after `shop/redact` for `insignia-erasure-test` (12:25Z, receipt `SHOP_ERASURE_STAGED`, fence) the artwork objects are deleted, but 42 tables still hold the shop's rows (orders, design payloads, product configs, credentials, signing key). No code deletes them after staging. The privacy policy promises deletion about 48 h after uninstall and Shopify requires erasure within 30 days of `shop/redact` (here by ~19 Dec). Must be built before real merchants; decide which records are kept (receipts, fences, billing). Built: deploy AO (23 Nov) added shop erasure; [#787](https://github.com/Optidigi/insignia/pull/787) and [#785](https://github.com/Optidigi/insignia/pull/785) cover generic uninstall receipts and reinstalled shops (production apply: see the active assignment).
- **Review resubmission:** done 19 Nov about `20:50Z` after a fresh-store test (`insignia-fresh-20261119`, all seven reviewer steps with third-party cookies blocked); both items marked resolved with proof pages under insigniacustomizer.com/review/. Watch admin@optidigi.nl. Test stores `insignia-final-20261118-1840` and `insignia-fresh-20261119` hold test data; `insignia-final-20261118-1840` has test order #1002, a method "QA blocked storage", per-colour photos on The Complete Snowboard and colour value Ice renamed to Glacier.
- **Owner's server refactor (after review):** renames app and database conventions across the server, Insignia included. Insignia's inputs (old database alias pinned in code, database name `insignia_rewrite`, fixed address) are listed in the [backlog](../backlog/README.md#server-refactor-input-insignia). Done 30 November 2026: infra owns the stack and the database and owner role are `insignia`; the alias and fixed address remain.

**Deploy AO** (23 Nov): applied migration `20261123000100` and its lifecycle grants, then deployed web
and worker from the qualified tree at `8c6e7555`. Encrypted checkpoints restored at schemas 72 and 73.
The latter restored the exact proof key. Production is healthy on Shopify version `1263125463041`.
The owner authorized only `insignia-erasure-test`, generation 1. Its first erasure transaction rolled
back because the trusted release table uses a separate custodian role. No finalization record was
committed. Automatic worker erasure remains disabled. A rehearsal of the custody correction on an
isolated production copy drained exactly one installation.

**Live shop erasure proof** (23 Nov): after #614 passed CI, migration `20261123000200` applied over
a restore-verified schema-73 checkpoint. The owner-authorized `insignia-erasure-test` generation 1
committed erasure at `21:23:31Z` in 41 batches and removed one completed, exact-scope webhook job. Readback shows
zero fixture orders, artwork, product configuration, credentials, raw webhook routing and trusted
release records. The raw store identity was cleared and its keyed reinstall fingerprint remains.
Protected counts for other installations stayed equal within the transaction. A schema-74
post-erasure restore retained the proof key and did not restore the deleted records. Temporary
pre-erasure backup was removed after verification. The automatic worker grant was withheld
at the end of the scoped fixture test. Four historical rows remained outside that test scope. The worker's SQL selection
includes three first-generation recoveries from reinstalled review stores and one inactive
installation with a staged receipt. Their presence in the SQL selection is not operator
authorization. Do not enable the worker without reconciling those rows. An isolated production
restore confirmed that the automatic worker would remove five release records and three credential
rows before reporting all four still pending. Production was read only during this rehearsal.
Receipt folder on prod is `erasure-8c6e7555-preflight`.

**Automatic shop erasure** (23 Nov): the owner authorized verified requests beyond the fixture.
An encrypted schema-74 restore matched the live proof key and contained the four pending targets.
The reviewed worker grant was enabled at `22:55:44Z`. The runtime role cannot execute the scope-specific
finalizer or read the proof key. Live readback at `23:01:57Z` shows two completed installations
including the original fixture. On the three remaining earlier generations, the worker removed
the five scoped release records, three credential rows and old uninstall destinations. Three
generationless product drafts are still shared with later installations and remain on hold.
Completion requires independent authority for that shared data.

**Deploy AM** (23 Nov, web only): main `6967baed`, CI run `45236726941`. The database checkpoint restored to schema 72 in an isolated container. Web replaced at `18:32:46Z`; Compose delta `services.web.image`, exact digest verified and `/live` returned 200. Shopify Standard lists $49.99/30 days and $449.99/year. On rewrite-dev both $0 cadence changes were approved natively and returned to Insignia. The production Partner reader confirmed the same `insignia-standard` handle, non-metered entitlement and effective cadence in both directions. Merchant charge history proof and the reviewer purchase path are open.

**Deploy AN** (23 Nov): Shopify CLI activated `1263125463041` after Phase B installed the qualified web, worker and verifier images. Runtime run `45241023378` built tree `4735b14c…`, identical to main `fee9927c`. The encrypted checkpoint restored all 72 migrations. The sole Active version matches the merged 51-version binding. The EUR profile was rebound at `19:20:57Z`. Web and the quiesced worker-role read agreed on fresh scoped release record `8a8f4de9…` at `19:21:04Z`. The development storefront loaded the new theme URL, and all 15 CDN asset bytes match the qualified build. The old development product has no published configuration in the current database. A native customized cart and test checkout on a current fixture, signed-out reviewer access, and complete shop erasure remain open.

**Native Shopify review checkout, 23 Nov:** Version `1263125463041` on rewrite-dev. The published
QA product is `10645326954779`, variant `54801578623259`, revision
`d33970d7-0d79-4267-89f2-b4988117f139`. Placement 1, Review QA Print, Standard. Designer Review, cart
and checkout each showed two units at $15.00 ($10.00 product + $5.00 surcharge), or $30.00 before
shipping. The cart used `_insignia_line_v3`. Test order #1011 (`DAZ15F0CZ`) paid $38.00 including
$8.00 shipping, was recorded with one purchase binding, and showed complete artwork in Insignia.
After that order, the production rewrite-dev protected facts were 11 orders, 1 paid, 2 refunds, 1 binding and
1 line. The cart was empty after checkout. In a browser-only Market-ID simulation, the live config
route changed from 200 to 422 and the localized explanation appeared before artwork collection.
A native country switch on an existing cart remains unverified. The previously published demo is
historical. During setup, reloading after a draft conflict preserved the saved method and allowed
publication.

Shopify's private testing instructions were saved and read back with the prepared fixture, access
details, expected total and both Standard billing periods. A fresh signed-out browser passed the
storefront password page and opened the Designer with config HTTP 200. Shopify remained paused on
23 November. Independent reviewer-admin access and shop erasure qualification were pending at that time.

**Shopify Admin API allowlist:** Shopify's security settings showed enforcement disabled. Prod
web, worker and verifier all egress through the same static IPv4 address. A dashboard test of
that single address reported no recently blocked API requests. After account verification,
enforcement saved as Enabled. A fresh signed-out storefront test for the published QA fixture
returned config HTTP 200 and opened the Designer after enforcement. The merchant app detail
showed Standard at $0/month on the development store, and Shopify's current billing total was $0.
Both cadence changes have native no-charge evidence.

**Storefront network declaration:** Shopify requires `network_access.allowed_sources` for public
storefront apps from December 1, 2026. The live Designer loaded private preview assets from the
exact configured production R2 origin. A local staging copy of the active app manifest declares
that origin, preserves every other setting, and passed Shopify CLI validation. The authorized
disposable `insignia-network-qa` dev store was created with the Network access testing preview.
Shopify CLI started the preview with existing app URLs. In the disposable store, the Designer
uploaded a synthetic PNG to the declared R2 origin with HTTP 200 and decoded its private preview.
The same-origin proxy returned 202 for upload completion and 200 for preview. No undeclared-source
warning appeared in the captured diagnostics. The dev preview was cleaned from that store.
Shopify activated version `1263405170689` with the tested declaration on 23 November.

**Deploy AW (26 Nov).** Shopify staged candidate `1267604848641` at about `11:22Z`.
Source `4991bcf9` supplied 17 theme assets and both rebuilt Functions. Foundation run `45805199245`
qualified the same tree. A local rebuild and the live Shopify CDN matched the artifact bytes. Shopify preserved
the Function registration identities, queries, scopes, and API version. Binding #672 merged as `1fe7377d`.
Runtime run `45810224212`, attempt 1, qualified the matching tree.

The DB-only checkpoint restored under isolated PostgreSQL 18.6. It verified schema 74, protected purchase
facts, and Function privileges. The rollout replaced signer, verifier, web, worker, and both monitor containers
between `11:42:17Z` and `11:42:43Z`. The release command was sent at `11:43:35Z`. Shopify readback at
`11:43:43.675Z` confirmed AW as the sole active version in the inventory of 58. Web and the quiesced worker
role read the same fresh release record
at `11:44:21Z`. Quotes failed closed for about 23 minutes between candidate creation and fresh admission.
The artwork inspector passed the host sandbox check and readiness on the new package.

The Netherlands test fixture passed SVG upload, a EUR 25.00 unit quote, a two-item signed cart, and a EUR 50.00
checkout subtotal on AW. The checkout was left unpaid and the cart was emptied. The web-only promotion restored
EUR v2 at `11:53:58Z` with evidence `aw-eur-nl-bridge-20261126`. The final readback matched the database ledger,
privileges, purchase facts, and router rules. The temporary encrypted checkpoints were disposed after readback.
The production receipts are in `/srv/data/saas/insignia/releases/dependency-refresh-4991bcf9`. After the two native rounds,
rewrite-dev had 21 test orders, 11 paid facts, 2 refund facts, 11 bindings, and 11 lines. The retained EUR
fixture had 5 test orders, 5 paid facts, 0 refund facts, 5 bindings, and 5 lines.

**Deploy BA (27 Nov).** Main `e73f2a69` passed all three required workflows and supplied the
first backend roll. Binding [#689](https://github.com/Optidigi/insignia/pull/689) merged as
`c4375cb3`, identical in tree and parents to the qualified Runtime run `46004394586`.
The Phase B checkpoint restored application schema 75, queue schema 48, roles, memberships,
protected purchase facts and queue jobs. Live post-replacement protected facts and ACLs matched.
Shopify confirmed sole Active version `1269249933313` at `13:24:28Z`. The EUR v2 binding
changed only the version reference, and the USD and EUR web and worker reads agreed by
`13:25:05Z`. The staging and deployment receipts are under
`/srv/data/saas/insignia/releases/pre-review-performance-e73f2a69`.
No migration or grant change was needed. Temporary image uploads filled the Insignia volume during
Phase B. Removing those upload copies and streaming verified archives into Docker restored
1.7 GiB of free space. The database and rollback images were preserved.

**BA production storage cleanup (27 Nov).** Historical deployment files and inactive operator
tools were copied to encrypted off-host custody and verified before cleanup. The rollback
stack copy and retired inspector packages are preserved in the same custody. All 70 exported
Insignia tags matched their Docker manifest digests. Removed 65 superseded tags and retained the
five active Insignia tags. Insignia's encrypted volume went from 91% to 3% used, with about
19 GiB available. The host root filesystem had about 90 GiB available after the image cleanup.
Container identities and the live Compose digest matched the pre-cleanup snapshot. All seven
containers and the active artwork inspector were healthy.

**Deploy AZ (27 Nov).** Main runtime run `45991554687` qualified the verifier, web and worker
from `7c70ae29`. All three were replaced and healthy by `11:47:43Z`. The encrypted checkpoint
restored with matching roles, ACLs, schema 75, queue schema 48, and protected purchase facts. The
post-deploy snapshot matched. The AY images and Compose file remain the application rollback.
The production state and receipts are under `/srv/data/saas/insignia/releases/stability-7c70ae29`.

**Deploy AY (27 Nov).** Runtime run `45918466760` on main `254da5c0` supplied the verifier,
web and worker. All three were replaced and healthy by `01:03:19Z`. An encrypted checkpoint
restored in isolated PostgreSQL 18.6 with matching schema and queue versions, roles, ACL, and
purchase facts. Post-deploy readback matched the protected facts. Web and worker agreed on fresh
AX release evidence for the USD and EUR fixtures. The old AX backend images and Compose file
remain the application rollback. Production receipts are in
`/srv/data/saas/insignia/releases/perf-254da5c0`.

**Deploy AX (26 Nov).** Source `849a38e1` includes #675 and #676. Binding #677 merged as
`1c40efb9`. Runtime run `45860347143` qualified the same tree and parents. The inactive candidate
`1268027162625` kept all non-theme module identities from AW. The final quiesced encrypted checkpoint
restored application schema 74, queue schema 43, database ownership and ACLs, and matching purchase
and queue facts. Both the isolated rehearsal and the live cutover reached application schema 75
and queue schema 48 with five valid indexes and unchanged queue jobs and purchase facts.

Verifier, web and worker were replaced by `16:57:52Z`. Shopify readback confirmed the new sole
Active version at `16:58:24Z`. Web and quiesced worker-role admission reads agreed for both stores.
The Netherlands checkout qualified EUR v2, promoted at `17:03:09Z`. Signer and monitor stayed on
AW. The artwork inspector was stopped for the checkpoint and restarted on its existing artifact.

Queue grant replay revoked two pre-existing purchase lease grants. They were restored at
`17:12:05Z` to the exact retired checkpoint baseline. The replay script now preserves the grants
and its regression test exercises purchase recovery under the restricted worker role.
Production receipts are in `/srv/data/saas/insignia/releases/review-readiness-849a38e1`.

**Deploy AV** (25 Nov): main `8e69c5ef` (#654, #658, #659, #660) was staged as Shopify version
`1266368151553` (`native-designer-intent-8e69c5ef`) at `15:04:56Z`. In the theme extension only
`customise-control.liquid` and the assets changed: 17 assets from foundation run `45638468980`,
including the new `insignia-designer-font-latin.css` and `insignia-designer-font-other.css`. Theme
check and `shopify app config validate` passed on the frozen staging. The Function wasm stayed
byte-identical to the pins, and there was no migration. Binding #661 merged as `df556e09`; images from
runtime run `45641620333` (tree `53465dd4`, equal to `df556e09`) replaced verifier, web and worker at
`15:27:30Z`–`15:27:33Z` under the new profile, before Shopify activation at `15:27:39Z`. Shopify
reported one Active version among 57, and all 15 modules matched the binding. EUR qualification moved
to the new version. Web and the quiesced worker role agreed on release record `e5ced3c1…` at
`15:28:06Z`. **Quotes failed closed from `15:04:56Z` to `15:28:06Z` (23 min)**, with no reviewer
traffic in the preceding 24 h. All 17 CDN assets returned 200 and matched the build, and a buyer
config request on rewrite-dev returned 200. A product page now loads only `insignia-storefront.js`,
`insignia-element.js` and the buyer-session chunk (37 KB decoded, about 11 KB compressed) and no
Designer CSS. Before the release it loaded about 1.47 MB of JavaScript and the Designer CSS without
interaction. Hovering Customise loaded the Designer, a click opened it in 0.4 s, and Escape closed
it. Purchase facts, schema and privileges matched the restore-verified checkpoint baseline. The only
error-level lines were the worker's #640 held-row summaries. Legacy sites returned 200. No orders
were placed, and the cart was left empty. Receipt directory `designer-intent-release-8e69c5ef` is on prod.

**Deploy AU** (25 Nov, web only): main `91bc61b5`, #650. A background release refresh no longer
starts before it is due: an early timer waits out the remainder, and the refresh is rescheduled
1 ms past the 22 s reuse age. This fixes the decision 3 CI flake. Only `apps/web` code changed, so
worker and verifier stay on deploy AT. The web image from runtime run `45531277374` (tree
`e733512e`) is the one release image custody pushed to `ghcr.io/optidigi/insignia-web:91bc61b5`.
Web was replaced at `02:31:09Z`. The compose delta is `services.web.image` only, and the profile
and EUR binding to `1265289363457` are unchanged. No reviewer traffic appeared in the preceding 24 h.
Web and the quiesced worker role agreed on release record `21c1aeda…` at `02:31:21Z`. Shopify
still reports `1265289363457` as the sole Active version, with 56 versions and 15 modules equal to
the binding. Purchase facts, schema and privileges matched the restore-verified checkpoint
baseline. Web, worker and legacy sites returned 200. The only error-level lines were the worker's
#640 held-row summaries. Receipt directory `web-deploy-AU-91bc61b5` is on prod.

**Deploy AT** (25 Nov): #647 was staged from main `bcb6cd16` as Shopify version `1265289363457`
(`native-escape-once-bcb6cd16`) at `00:33:58Z`. Its theme change escapes translations once in
`cart-repair.liquid` and `customise-control.liquid`; it also names the failed provider read in
buyer diagnostics and treats Shopify INTERNAL_SERVER_ERROR as transient. Only those two theme files
changed. The 15 assets and the Function wasm stayed byte-identical, and there was no migration.
Binding #648 merged as `9cdd3eba`, and images from runtime run `45519145847` match it. Verifier,
web and worker resolved the new profile at `00:49:40Z`, before Shopify activation at `00:49:45Z`.
Shopify reported one Active version among 56, and all 15 modules matched the binding. EUR
qualification moved to the new version. Web and the quiesced worker role agreed on release record
`592449e8…` at `00:50:01Z`. **Quotes failed closed from `00:33:58Z` to `00:50:01Z` (16 min)**, with no
reviewer traffic. All 15 CDN assets returned 200 and matched the build, and a buyer config request
on rewrite-dev returned 200. Purchase facts, schema and privileges matched the restore-verified
checkpoint baseline. The only error-level lines were the worker's #640 held-row summaries. On
`insignia-hardening-eu-1125`, an NL-signed line was viewed from Canada. The cart showed
"Customization isn't available for your country or currency…" with a literal apostrophe and no
HTML entities. The repair view removed the line, and the store was then set back to NL. On
rewrite-dev, the reviewer fixture (`10645326954779`) returned a 200 Designer proposal for quantity 2
at $15.00 each, $30.00 total. No orders were placed and the carts were left empty. Receipt
directory `escape-once-release-bcb6cd16` is on prod.

**Deploy AS** (24 Nov): the cart adapter recovery (#635, #642) and the unsupported-Market cart
repair (#638) were staged from main `2ed66ade` as Shopify version `1265206460417`
(`native-cart-repair-2ed66ade`) at `22:48:42Z`. Only the theme extension changed: 15 assets, the
`cart-repair.liquid` block and six locales. The Function wasm stayed byte-identical to the pins.
The same images carry the server changes #632, #634, #636, #639, #640 and #641; there was no
migration. Binding #645 files are named `native-unsupported-repair-*` because the 10 Nov
`native-cart-repair-eb386d22` profile owns the older names. Images from runtime run `45504610446`
match main `324f6582`. Verifier, web and worker resolved the new profile at `23:04:56Z`, before
Shopify activation at `23:05:03Z`. Shopify reported one Active version among 55, and all 15 modules
matched the binding. EUR qualification moved to the new version. Web and the quiesced worker
role agreed on fresh release record `db0e5fd1…` at `23:05:19Z`. **Quotes failed closed from
`22:48:42Z` to `23:05:19Z` (17 min)**, with no reviewer traffic in the Traefik logs. All 15 CDN
assets returned 200 and matched the checked bytes at the URL rendered by a rewrite-dev product page.
A buyer config request on that page returned 200. Purchase facts, schema and privileges matched the
restore-verified checkpoint baseline. Web, worker and legacy sites returned 200. The only
error-level lines were the worker's held-row summaries from #640, one batch per worker start.
`INSIGNIA_PUBLICATION_RELEASE_REFRESH` stays unset. Receipt directory
`cart-repair-release-2ed66ade` is on prod.

**Deploy AR** (24 Nov): the keyboard fix was staged as Shopify version `1264667197441` around
`15:03Z`. The images from runtime run `45424441764` match main `a22f8125`. Both web and
worker resolved the exact new profile before Shopify activation at `15:36:34Z`. Shopify
reported one Active version and all 15 modules matched the binding. All 15 CDN assets matched the
checked bytes at the URL rendered by the reviewer fixture. EUR qualification moved to
the new version. Web and the quiesced worker role agreed on fresh release record `17da70aa…`
at `15:36:49Z`. Web and worker health returned 200. Purchase facts, schema and privileges
matched the verified checkpoint baseline. Native keyboard and buyer retests are tracked in
the [review checklist](shopify-review-resubmission.md). Receipt directory
`sticky-release-1127c3e2` is on prod.

**Deploy AQ** (24 Nov): Shopify activated version `1264361504769` at `13:51:02Z`. All 15
CDN assets matched the checked build. The first runtime rejected the profile because the binding
omitted the shared resolver, verification protocol and worker admission registries. The corrective
build from runtime run `45409968822` matches main `1ae8dede` (#625). Verifier, web and worker
recovered by `14:22:02Z`. At `14:22:19Z`, web and the quiesced worker role agreed on release
record `15aa595e…`. Both health checks returned 200, and purchase facts, schema and privileges
matched the pre-release baseline. Quote admission was held from the candidate creation around
`11:52Z` through recovery. Receipts are in the prod release directories
`market-dialog-d78bde07` and `market-dialog-runtime-b2e0928e`.

**Deploy AP** (23 Nov): Shopify CLI activated `1263405170689` after Phase B installed the qualified
web, worker and verifier images. Runtime run `45287950908` built tree `c3fceae5…`, identical to main
`656faf1d`. An encrypted checkpoint restored all 74 migrations and the exact erasure proof key.
The sole Active version matches the 52-version, 15-module binding. At `23:39:09Z`, web and the
quiesced worker-role read agreed on fresh scoped release record `3d261c1a…`. The signed-out review
fixture loaded the new CDN assets, returned config HTTP 200 and displayed its private R2 image.
All 15 Shopify CDN asset bytes match the qualified build. Phase B's protected facts matched.
Automatic erasure retained its reviewed worker grant.

**Native QA wave (24 Nov):** on active version `1263405170689`, repeat test-gateway order #1012
(`8I8WLXCMV`) confirmed 2 × $15.00, $30.00 merchandise and $38.00 including shipping.
An exact-store readback showed the paid fact, signed purchase binding and retained design.
The rewrite-dev protected facts are 12 orders, 2 paid, 2 refunds, 2 bindings and 2 lines.
The live Canada pass reproduced a blank restriction dialog on the disposable theme.
See the [review checklist](shopify-review-resubmission.md#native-qa-wave-on-24-november).

**Deploy AL** (19 Nov, web only): main `e930b8be` — #606 the Methods page keeps `shop`/`host`/`embedded` when it updates its own URL (found in the cookie-blocked browser test after #604). Web replaced `19:03:55Z`; compose delta `services.web.image` only; readback clean; database baseline identical. Receipt folder `methods-deploy-AL` on both hosts.

**Deploy AK** (19 Nov, owner go "do B"; fixes deploy AJ): the Dev Dashboard version `1248762724353` carried the theme module config but its files were never uploaded: `insignia-storefront.js` answered 404 on Shopify's CDN, so from `15:09:30Z` no store showed Customise (found by the storefront browser test; admission had passed). The frozen stagings were lost in the 19 Nov host cleanup, so a staging was rebuilt: theme files from a build of main `9b677033` (all 24 byte-identical to the baseline; a build of current main differs), Function wasm built locally with Rust 1.98.1 (equal to the pins `5c8708b5…`/`6c362b36…`), queries equal to the pins, native manifests (uids) from the 9 Nov staging, app config generated from the `native-noallorders` baseline. Version `1257303638017` (`native-scope60-9b677033`) created once by CLI 4.9.4 (`app deploy --no-release --no-build`), read back inactive with all 14 modules deep-equal to `native-noallorders`. Binding #605 (`41194ad5`, also carrying #604: in-app navigation keeps `shop`/`host`/`embedded`). Phase B `18:13:38Z`, `app release` `18:13:48Z`, EUR rebound `18:14:06Z`, admission `7c35e9dc…` `18:14:37Z`; CDN serves the new version's storefront files (200). **Storefront outage `15:09:30–~18:14Z`** on all installed stores (dev stores and the reviewer's store only). Readback 7× image-ok, 0 error lines, other sites unchanged. New release rule: after every app release fetch the storefront script from the CDN (expect 200) before declaring it done. Browser tests after AK/AL with third-party cookies and storage blocked (logged-in Chromium): admin navigation, create method, edit/save/publish a product (per-colour photos), order detail; storefront Designer upload → quote → Add to cart → test-gateway order #1002 recorded paid with artwork; #573 colour rename (Ice→Glacier) keeps its photo and publishes; the publish auto-continuation (deploy AF) observed live. Receipt folder `scope-deploy-AK` on both hosts.

**Deploy AJ** (19 Nov, owner go, App Store review item 3.2.1: remove `read_all_orders`): version `1248762724353` (`native-noallorders-fc8f9e08`) created and released `15:09:30Z` from the Dev Dashboard, pre-filled from `native-batch-9b677033` with only `read_all_orders` removed; read back: 14 modules, only `app_access.scopes` differs, 49 versions. Binding #601 (`099c07ef`). Phase B `15:34:53–58Z` (verifier, web, worker; profile `native-noallorders-fc8f9e08`), EUR v2 rebound to `1248762724353` `15:35:17Z`. Admission failed: the collector refused `insignia-review-eu`, which still holds the earlier `read_all_orders` grant ("nothing beyond the reviewed set"). #602 (`0c773b59`) accepts a granted scope beyond the profile only if it is in `OPTIONAL_GRANTS`. Images from #602's runtime run 44566598627 (tree `8c644a97` = main `0c773b59`) replaced `16:48:59Z`; admission `1ee0f8e9…` at `16:49:34Z`. **Fail-closed window `15:09:30–16:49:34Z` (100 min)**, no merchant or reviewer traffic (dev stores and the reviewer's store only). Readback 7× image-ok, 0 error lines, database facts unchanged, other sites unchanged; cookie-blocked admin check passes. Receipt folder `scope-deploy-AJ` on both hosts.

**Deploy AI** (19 Nov, web only, owner go, App Store review item 1.1.1): main `fc8f9e08` — #599 the embedded admin works with third-party cookies and Web Storage blocked (Chrome incognito: `SecurityError` on `sessionStorage`/`localStorage` broke Methods and the product editor; reproduced in a real Chromium with blocked third-party cookies on `insignia-final-20261118-1840`), Home plan banner offers Shopify plan selection directly, HSTS + `nosniff` on every response, `/admin/signing` 404 without a signing owner, privacy page CSP hash; #600 (#573) a renamed colour keeps its photo. Web replaced `15:02:10Z`; compose delta `services.web.image` only; readback clean; database baseline identical. Every admin page re-checked with cookies and storage blocked: all load, all API 200, no page errors. Receipt folder `storage-deploy-AI` on both hosts.

**Deploy AH** (19 Nov, web recreate only; owner go for the canonicalization): #598 makes `deployment/production/compose.yaml` equal the live stack again and renames the Traefik router `insignia-canonical-m5-019r` and service `insignia-rewrite-m5-019` to `insignia-web` (`insignia-uninstall-private` kept). Same image, profile and environment; config hashes changed for web only. Web recreated `01:27:18Z`, healthy `01:27:25Z`, public `/live` 200 at `01:27:26Z`; routes identical before and after (`/live` 200, `/` 302, uninstall POST 401); readback 7× image-ok, 0 error lines, other sites unchanged. The old compose is kept as `compose.yaml.pre-AH` (rollback: restore it and recreate web). The old database alias stays until the owner's server refactor (pinned in verifier and collector code; [backlog](../backlog/README.md#server-refactor-input-insignia)). Receipt `routing-deploy-AH/receipt.json` on both hosts.

**Deploy AG** (18 Nov, web only, same profile): main `7c7dbf8a` — #594 a new method's URL becomes `/admin/methods/<id>` (query kept) after its first save, so a reload reopens it; billing money always shows two decimals (`USD 0.00`); unused `suspended` dialog mode and Shopify `productTags` reader removed. Web replaced `20:35:27Z`; compose delta `services.web.image` only; readback clean; database baseline identical. Receipt `admin-deploy-AG/receipt.json` on both hosts.

**Deploy AF** (18 Nov, web only, same profile `native-batch-9b677033`): main `ad4c01e8` — #591 an accepted publication left in progress is re-sent automatically by the editor (same idempotency key, every 5 s, bounded at 5 min, then Retry; found on a fresh store where the first publish needed a manual Retry), Home counts test orders (cancelled excluded) and ticks "Test a customization" once an order exists, Download ZIP closes with a toast; #592 every live library method is available on every product (assignment and tag rules ignored and hidden, stored fields kept; editor "Add method" creates a library method; `unassigned` reviews no longer block publish; no migration). Owner decisions 18 Nov; spec §15 updated. Image from main runtime run 44369958173 (tree `d920d812`). Web replaced `18:38:32Z`; compose delta `services.web.image` only; readback clean; database baseline identical. Fresh-store walkthrough on `insignia-final-20261118-1840` (US/USD, test data): all seven reviewer steps and the extra checks pass; its first publish completed in one request (23.5 s), so the automatic continuation was not exercised live (covered by client and browser tests). Receipt `methods-deploy-AF/receipt.json` on both hosts.

**Deploy AE** (18 Nov, web only, same profile `native-batch-9b677033`): main `68a60e2c` — #588 `security.allowedDomains` for the public app hosts. Astro 7.4.12 (#575, deploy AD) uses `Host`/`X-Forwarded-*` only for listed hosts; without the list every request URL was `http://localhost:<port>` and `mutationOrigin` refused every admin save, delete and artwork write with `403 Origin denied` from `04:33Z` until this deploy (reads worked; storefront and checkout unaffected; only the demo store `insignia-demo-20261118` saw it, while preparing the screencast retake). Regression test `apps/web/test/forwarded-origin.test.mts` runs the pinned Astro request builder and ties the list to `APP_URL` in `deployment/production/compose.yaml`. Image from main runtime run 44308079016 (tree `7fd9a3f7`). Web replaced `13:24:12Z`; compose delta `services.web.image` only; no app release, no fail-closed window, no migration; readback 7× image-ok, 0 error lines, other sites unchanged; database baseline identical before and after. Receipt `origin-deploy-AE/receipt.json` on both hosts.

**Deploy AD** (18 Nov, owner go for the submission shape; migration, inspector, app release and Phase B): main `9b677033` — #571 guest artwork session returns only `{token, expiresAt}`; #572 admin `frame-ancestors` from the request shop (live: valid shop → `https://{shop} https://admin.shopify.com`, else `admin.shopify.com` only); #574 Designer modal loaded lazily (product-page eager Insignia JS 257 KB → 35 KB raw); #575 sharp 0.35.5, astro 7.4.12, Dependabot; #576 migration 72 (paid-order artwork retention six months, 72 h accepted-quote grace, attach lock; independently reviewed); #577 one storefront setup task, exact variant counts, refused colour-photo assignment, whole-mm production sheet; bound by #586 (`f25333ad`). Migration 72 dry-run on a restore-verified checkpoint (function ACL `23f1aba8…` → `27ca22c6…`: 7 owner-only functions; columns/relations/memberships/schema ACL unchanged; readback 2/2 → 0/0), applied `04:08:49Z` first attempt (`APPLIED_READ_BACK`). Inspector handover `04:09:29Z` to `19c6dc66…` (sandbox and text probes pass). Candidate `1234668191745` (`native-batch-9b677033`) created once `04:09:48Z` from the `native-names-b8616d2a` staging, theme assets only (Function wasm byte-identical; 48 versions). Images from PR runtime run 44235528986 (tree `5c87dcf6` = main `f25333ad`). Phase B `04:33:07–09Z`; one `app release` `04:33:16Z` (sole Active, modules equal the binding); EUR v2 rebound; admission `47aa2cd3…` `04:33:43Z`. Fail-closed window `04:09:48–04:33:43Z` (24 min). No error lines, facts unchanged, other sites unchanged, checkpoint shredded. Lighthouse after AD on `insignia-review-eu` (3 runs, Insignia loaded vs blocked): product page drop 3.3 (was 5.0), total blocking 358 vs 247 ms (was 1555 vs 817), eager Insignia transfer ≈10 KB; home −1.0 (noise). First deploy with the canonical template. Receipt `batch-deploy-AD/receipt.json` (prod `/srv/data/saas/insignia/releases/`).

**Deploy AC** (18 Nov, owner-locked step 4; root steps run by the owner): canonical production layout, same images, environment, networks, labels and limits. Checkpoint restore-verified and shredded. Running images tagged `insignia/<service>:<commit>` (web/worker/verifier `0cac53b0`, signer `afc3c1da`, heartbeat `c54c7820`; database stays digest-pinned). Stack `/srv/saas/infra/stacks/insignia` (project `insignia`): `compose.yaml` (now [deployment/production/compose.yaml](../../deployment/production/compose.yaml)), `.env` with 9 variables, 8 secret files in `secrets/`; state, monitor and inspector releases copied onto the volume. Cutover C1 `00:31:38Z`, all 7 containers healthy `00:32:32Z` (about 1 min downtime); database facts identical before and after. Volume remounted at `/srv/data/saas/insignia` with fstab and the docker drop-in updated and `chattr +i` on the bare mountpoint. Readback clean: 0 error lines, `/live` 200, other sites unchanged, inspector active from the new path. Fresh release read `6335a860…` at `00:34:23Z`. The heartbeat snapshot is still `incomplete` as before (no backup marker yet; `stalledCount` 11 pre-existing). A mis-quoted sudo step briefly created four empty directories at `/`; they were removed with `rmdir`. Old `runtime/*.private.json`, home-directory state and `/srv/insignia` stay until the production cleanup pass.

**Deploy AB** (17–18 Nov, owner-locked step 3; app release and Phase B): #566 (`b8616d2a`: Functions renamed "Insignia cart transform"/"Insignia cart validation" with merchant descriptions, handles/module ids/wasm/queries unchanged; repo theme extension name "Insignia" (staged name already was); Designer preview image of a one-option product named by its option instead of "Selection"; Storefront setup "Add the customization block" deep link with `addAppBlockId`) bound by #567 (`0cac53b0`). Candidate `1234277105665` (`native-names-b8616d2a`) created once `23:50:50Z` from the `native-reinstall-eb2ce476` staging with only the Designer theme asset and the two Function toml name/description lines changed (47 versions; `moduleIdUnchanged`). Images from PR runtime run 44203038759 (merge ref `ca99ca12`, tree `56c70776`, identical to main `0cac53b0`'s). Checkpoint restore-verified (schema 71) and shredded. Phase B `00:12:22–24Z`; one `app release` `00:12:28Z` (sole Active, modules equal the binding); EUR v2 rebound to `1234277105665` by the new `rebind-eur.py`, web recreated; admission `91c2459a…` at `00:12:55Z`. Fail-closed window `23:50:50Z–00:12:55Z` (22 min). No error lines, facts unchanged, other sites unchanged; review-eu checkout settings list "Insignia cart transform". Receipt `names-deploy-AB/receipt.json` on both hosts.

**Deploy AA** (17 Nov, web only, same profile): main `8adf7399` — #563 (Home opens Shopify's managed pricing page once per session when a fresh billing read finds no plan; banner stays; never on unverified/failed reads) and #564 (the six remaining unexpected 503s record one reduced diagnostic: guest artwork session and customer-link artwork `buyer_request_failed`, purchases `admin_request_failed` route `purchases`, webhook handler/setup and internal metrics new `system_request_failed`). Image from main runtime run 44190930207 (tree `0922f7b0`). Web replaced `22:43:40Z`; no app release, no fail-closed window; checkpoint restore-verified and shredded; facts unchanged; no error lines. `insignia-review-eu` (active plan) opens Home without a redirect. Receipt `planprompt-deploy-AA/receipt.json` on both hosts.

**Deploy Z** (17 Nov, web only, same profile): main `6798e2ab` — #561 unexpected 503s on merchant artwork routes (`admin_request_failed`, route `merchant-artwork`), the staff artwork-link action (`artwork-link`, after sign-in only) and guest App Proxy artwork routes (`buyer_request_failed`, stage `artwork`, correlation id shared with the guest timing line). A throwing inspection-readiness check now logs one error per upload attempt. Image from main runtime run 44173631111 (tree `18067cc4`). Web replaced `21:00:54Z`; no app release, no fail-closed window; checkpoint restore-verified and shredded; facts unchanged; no error lines. Receipt `logging-deploy-Z/receipt.json` on both hosts.

**Deploy Y** (17 Nov, owner go; web only, same profile): main `1e9b1e00` — #558 (`admin_request_failed` for preferences and merchant-media unexpected 503s) and #559 (methods dialog shows only the loading state until the catalogue arrives and ignores toggles while loading; reproduced in the browser harness: rows moved 22.5 px when "Add method" appeared and swallowed the first click). Web replaced `19:34:51Z`; no app release, no fail-closed window; checkpoint restore-verified and shredded; facts unchanged. Receipt `logging-deploy-Y/receipt.json` on both hosts.

**Deploy X** (17 Nov, owner go; Phase B only, same profile): main `f4302391` — #555 publish after reinstall (product registration/policy anchors left by one of the shop's own deactivated generations are replaced by compare-and-set like a first publication, including interrupted `pending` states; any other anchor conflict is a typed 422 `PUBLICATION_UNAVAILABLE`, not 503; a committed publish that never reached `prepare` lapses after 10 minutes by the database clock, so a closed tab no longer wedges the product; race guarded under the config row lock), independently reviewed; #556 `admin_request_failed` (route template, method, error class/code and own-code site only; no message) instead of a silent 503. Images from main runtime run 44142430303 (tree `539ad09a`). Checkpoint restore-verified at schema 71 and shredded. Phase B `18:07:21–23Z`; admission `ba94b1c6…` at `18:07:47Z`; no app release, no fail-closed window. No error lines, facts unchanged. Verified natively on `insignia-review-eu` (real clicks): the stale 16:33Z request showed "Publishing didn't finish…", Publish succeeded (Published, about `18:10Z`); storefront Designer renders SVG lettering as real letters from the server preview (R2 `artwork/previews/…`); Logo methods dialog shows one Print row after untick/re-tick. Receipt `publishfix-deploy-X/receipt.json` on both hosts.

**Deploy W** (17 Nov, owner go; migration 71, theme release, Phase B, key cleanup): #552 reinstall fixes (independently reviewed: discovery needs release evidence only for orders that go through admission; automatic signing replaces an earlier generation's shop public config by CAS, also when resuming; gen-1 customized orders seen under gen 2 record `CHECKOUT_ENFORCEMENT_UNVERIFIED` and never block the window; migration 71 trigger destroys a generation's signing keys at deactivation; operator command `scripts/database/destroy-generation-signing-keys.mts`), #553 (one row per method name in the placement dialog; plain "not available" copy in the storefront Designer), bound by #554 (`415a48ef`). Candidate `1232902225921` (`native-reinstall-eb2ce476`) created once `16:08:43Z` (only theme assets changed; 46 versions). Migration 71 dry-run on a restore-verified checkpoint (trigger/function owned by the schema owner, no grants, web/worker cannot execute it), applied `16:10:31Z`. Phase B `16:29:59–16:30:01Z`; one `app release` `16:30:21Z`; EUR v2 profile rebound; admission `be87661f…` at `16:31:48Z` (attempts deployW–W3 stopped before collection: missing proof file, proof still targeting gen 1; recorded). Fail-closed window `16:08:43–16:31:48Z` (23 min). Owner-approved key cleanup: review-eu generation 1's signing key destroyed (private half removed) through the guarded schema owner; erasure-test's key deliberately untouched until its `shop/redact` test. Facts unchanged. The publish on review-eu then still failed (fixed in deploy X). Receipt `reinstall-deploy-W/receipt.json` on both hosts.

**Deploy V** (17 Nov, owner go; web + host inspector): #551 (dialogs hide Shopify's overlay before unmounting, so Save/Publish are no longer blocked after picker "Select"; leave-page helper hides the save bar before navigating; no variant line for single-variant products) and #550 (bundled Liberation/DejaVu fonts, read-only in the inspection sandbox; external fonts still rejected). Web replaced `13:56:12Z`; inspector handover `13:56:17–23Z` to `96726b31…` (drained, graceful restart, sandbox isolation probe pass, SVG text probe: new package real glyphs, old package boxes). Receipt `adminfix-deploy-V/receipt.json` on both hosts.

**Deploy U** (17 Nov, owner go "do all 4"; theme release and Phase B): #546 (`3075eac9`) bound by #547 (`1e5e5839`). Candidate `1227332452353` (`native-cartfix-3075eac9`) created once `01:34:02Z` from the `native-uifix-565679f7` staging with only `insignia-element.js` changed (45 versions). Images from PR runtime run 43996741104 (merge ref `e736c089`, tree `58efd92b`, identical to main `1e5e5839`'s). Checkpoint restore-verified and shredded on both hosts. Phase B `01:52:08–10Z`; one `app release` `01:52:22Z`; EUR v2 profile rebound to `1227332452353`, web restarted; admission `0fcabd3c…` at `01:52:46Z`. Fail-closed window `01:34:02–01:52:46Z` (19 min). No error lines, database facts unchanged, other sites unchanged. Receipt `cartfix-deploy-U/receipt.json` on both hosts. Also 17 Nov: #545 makes the image-custody workflow fail if any `insignia-*` GHCR package is publicly pullable (per package, so Optidigi's public packages are unaffected); the dev store `insignia-live-demo` was deleted (owner go 16 Nov).

**Deploy T** (17 Nov, owner go "deploy the UI fixes"; theme release and Phase B): #542 (`565679f7`, UI batch) bound by #543 (`c50df594`). Candidate `1226879205377` (`native-uifix-565679f7`) created once `00:18:28Z` from the `native-allorders-c0bb261a` staging with only theme assets, `blocks/cart-repair.liquid` and six locales changed (Functions and `shopify.app.toml` unchanged; 44 versions; only the theme module differs). Images from PR runtime run 43986745564 (merge ref `5cbf3922`, tree `562a07a7`, identical to main `c50df594`'s). Checkpoint restore-verified and shredded on both hosts. Phase B `00:40:53–55Z` (verifier, web, worker; profile `native-uifix-565679f7`); one `app release` `00:41:10Z` (sole Active, modules equal the binding); EUR v2 profile rebound to `1226879205377`, web restarted; admission `7e8d2560…` at `00:42:48Z`. Fail-closed window `00:18:28–00:42:48Z` (24 min). No error lines, database facts unchanged, other sites unchanged. Receipt `uifix-deploy-T/receipt.json` on both hosts.

**Deploy S** (16 Nov, standing grants plus owner decision D7 and go; migration and web): main `60e420a5` (#528). Settings gains "Customer emails" with "Email customers about missing artwork" (on by default, saved through the store-preferences command with its own version and a reducer-driven switch); while a store has it off, its waiting artwork notices settle `SUPPRESSED` and are never sent, and the merchant copies the upload link from the order instead. Migration 70 dry-run on a restore-verified checkpoint, then applied `15:57:27Z` through the guarded schema owner (schema 69 to 70; function, normalized relation, membership and schema ACL digests unchanged, protected facts unchanged); web replaced `16:08:39Z`; admission `45908053…`; no error lines, other sites unchanged, database difference only the migration ledger. CI runtime 43901761546, foundation 43901761687, durable-core 43901762078. Receipt `60e420a5-deploy-S/deployment-receipt.json` (sha256 `9fe81ea6…`) on both hosts.

**Deploy R** (16 Nov, dev-store/app grant and owner go; scope release): Shopify approved the `read_all_orders` request (submitted by the agent in the owner's Partner Dashboard session, about `14:49Z`). Candidate `1225110192129` (`native-allorders-c0bb261a`) created once `15:13:56Z` from the `native-scopes-e896db0a` staging with only `shopify.app.toml` changed (`read_all_orders` added to the required scopes; theme and Functions unchanged; 43 versions). #526 (`d9cecc72`) binds it and makes `read_all_orders` an optional grant for verification, so a store keeps verifying until its staff accepts the new scope; the images came from the PR's runtime run 43895097558 (merge ref `00d12a3a`, tree `2963ec88`, identical to the merge commit's). Checkpoint restore-verified and shredded. Phase B `15:40:09–11Z` (verifier, web, worker; profile `native-allorders-c0bb261a`); one `app release` `15:40:26Z` (sole Active, modules equal the baseline); admission `24afd34b…` at `15:40:50Z`. Fail-closed window `15:13:56–15:40:50Z` (27 min). A live-demo collection completed (`13f852ba…`). No error lines, database identical before and after, other sites unchanged. Open: each store's staff accepts the new scope on next admin open; neither dev store has an order older than 60 days, so the older-order read is checked when one exists. Receipt `readall-deploy-R/deployment-receipt.json` (sha256 `452c43db…`) on both hosts.

**Deploy Q** (16 Nov, standing grants plus owner approval of #523; web only): main `32f33235` (#523). Home's "Test a customization" step offers an explicit **Mark as done** next to **Test a product** (same merchant acknowledgement as the step's checkbox); testing stays available once done; the storefront setup page is unchanged. CI runtime 43875382939, foundation 43875382974. Config delta: web image only. Checkpoint restore-verified (protected facts matched) and shredded on both hosts; web replaced `13:37:12Z`; fresh admission `de2cfe86…`; readback: zero error lines, `/live` 200, other sites unchanged, database identical before and after. Receipt `d0b82cd1…` on both hosts.

**Deploy P** (16 Nov, standing grants; verifier only): main `758d609a` (#521), fixing a deploy O regression. The verifier asked the credential store for a token valid until the collection deadline plus 10 s; a buyer request's deadline is up to 300 s away and the store refuses more than 300 s, so collections stopped at the token step and quotes failed with `ReleaseEvidenceMissing` (an Add to cart on `insignia-live-demo`, 10:52–10:54Z; it passed only when the token's own expiry shortened the deadline). The window is now capped at 300 s, which still outlives every collection. CI runtime 43855797722, foundation 43855797767, durable-core 43855797669. Checkpoint restore-verified and shredded; verifier replaced `11:26:53Z`; a live-demo collection with a 299 s deadline appended a fresh record (`a095d94c…`), rewrite-dev admission `17e3647d…`; readback clean, DB pre/post identical. Receipt `758d609a-deploy-P/deployment-receipt.json` (sha256 `eb147285…`) on both hosts. Web and worker carry the bridge's new bound in source only; they pass no window, so they were not redeployed.

**Deploy O** (16 Nov, standing grants plus owner go for the full multi-store fix; verifier, web and worker): main `af3aabdb` (#520). After deploy N, publishing on `insignia-live-demo` still failed: the release verifier, signing-key provisioning, the worker's checkout admission and its release preparation were all pinned to rewrite-dev, and the editor showed a refused publish (403) as *Product could not be loaded*.
- The verifier now verifies the store a request names, from its active installation records, reading it with that store's own offline token (claim-fenced refresh, 90 s lease, 15 s kept after a refresh reply) instead of a client-credentials token, which Shopify only issues inside the app's organization; collections for different stores queue; the optional `read_product_listings` grant may be absent.
- With `INSIGNIA_STORE_SETUP_ENABLED=1` (web), a store's first publish deploys its cart transform and validation when it has neither and no fresh release record, and creates its first non-expiring signing key; partial or foreign Functions, revoked or retired keys and an owner's pending rotation are left to the owner.
- The worker admits orders from any store with its own release record and Functions.
- Publish refusals are coded 422 rejections (`PLAN_FEATURE_REQUIRED`, `PUBLICATION_UNAVAILABLE`, `INSTALLATION_CHANGED`) with translated text; a 403 means lost access only.

CI runtime 43782937757, foundation 43782937795, durable-core 43782937749. Verifier startup file gained `credentialKeyId`/`credentialKeyBase64` (equal to web and worker; prior file kept in the deploy folder); config deltas: three images, the verifier manifest, the one web setting. Checkpoint restore-verified, shredded `01:08:30Z`; replaced `01:07:57Z`; admission `8f55bd02…` collected for rewrite-dev with its offline token and read by web and the quiesced worker; readback clean, DB pre/post identical. Native: the live-demo T-shirt published from the editor (operation activated, key 1 active, one release record); no error lines in any service. Receipt `af3aabdb-deploy-O/deployment-receipt.json` (sha256 `12aca975…`) on both hosts.

**Deploy N** (15 Nov, standing grants plus owner go for removing the plan shop pin; web only): main `a5a8d148` (#518). The entitlement policy's only plan entry was pinned to rewrite-dev's shop, so `insignia-live-demo`'s own Insignia Standard trial read as *Not verified*, Home kept *Review your plan* and publishing was refused (the plan check; deploy O fixed the store pins behind it). A plan entry no longer has `shopId` (one that still carries it is invalid configuration); any shop with its own bound subscription to a listed plan handle is recognized, and development terms follow a recognized plan at USD 0. New client plans still need their own handle added to the policy. Image `sha256:b33e43d6…` plus one setting delta (`INSIGNIA_M5_ENTITLEMENT_POLICY_JSON` without `shopId`, asserted equal to `deployment/m5-runtime/entitlement-policy.json`), installed `21:18:58Z`; admission `537769a7…`. Checkpoint restore-verified, shredded `21:19:23Z`; readback clean, DB pre/post identical. Native: live-demo Billing shows *Trial active* (development test terms, trial ends 29 Nov) and Home has no plan banner; rewrite-dev Billing unchanged. Receipt `a5a8d148-deploy-N/deployment-receipt.json` (sha256 `c9ab8a12…`) on both hosts.

**Deploy M** (15 Nov, standing grants; web only): main `13048568` (#516). Right after an install, Home's second wave of reads raced the offline-token exchange and answered 503 (`OFFLINE_BOOTSTRAP_UNRESOLVED`) until a reload. A dispatched exchange of the same authorization inside its 30 s lease is now `busy` (callers carry on); an exchange that ends without a known outcome settles its lease at once, so it is `unresolved` immediately; no path reserves a second issuance. Home retries its first read twice, 2 s apart. CI runtime 43748260581, foundation 43748260501, durable-core 43748260602. Checkpoint restore-verified, shredded `18:58:41Z`; web replaced `18:57:37Z`; admission `5dfacb3f…`; no errors; digests and protected facts unchanged. Native: on `insignia-live-demo` uninstall (generation 2 deactivated `18:59:22Z`) and reinstall (generation 3) open Home on the first try; every read 200 (6 `OFFLINE_BOOTSTRAP_BUSY` carried on, 1 installed, 0 unresolved). Receipt `13048568-deploy-M/deployment-receipt.json` (sha256 `d12dca5f…`) on both hosts.

**Deploy L** (15 Nov, dev-store/app grant and owner go; scope release): a fresh install on the new dev store `insignia-live-demo` showed "Open Insignia in Shopify" because only `write_app_proxy,read_orders` were required, so every admin read answered 403 (spec §6.1 lists the baseline as required). #513 (`e896db0a`) makes Home explain a missing product permission; #514 (`f91073a2`) binds candidate `1222703742977`, created once `17:15:59Z` from the designer staging with only `shopify.app.toml` changed (theme and Functions unchanged). Checkpoint restore-verified, shredded `17:46:13Z`. Phase B `17:44:53–58Z` (verifier, web, worker; runtime 43741414198); one `app release` `17:45:10Z`; admission `e26d9293…` at `17:45:20Z`. Fail-closed window `17:15:59–17:45:20Z` (29 min). No error lines; digests and protected facts unchanged. Native: rewrite-dev's admin opens without a new scope prompt; on `insignia-live-demo` uninstall (generation 1 deactivated `17:47:55Z`) and reinstall (prompt lists products, orders, Functions, Online Store; generation 2) reach the fresh Home (Review your plan; Get started 0 of 3) after one reload. Receipt `scopes-deploy-L/deployment-receipt.json` (sha256 `8e731b99…`) on both hosts.

**Deploy K** (15 Nov, standing grants, owner go for the QA batch; theme release): theme from main `d2002a28` (#509: #502 step focus, #499 product-page colour, #503 design identity, #501 artwork-later next step), binding `413fe864` (#510). Candidate `1222232834049` created once `15:02:25Z` from the frozen `native-merchant-batch-a03b41ba` staging with only the 15 theme assets replaced (foundation run 43726377630); Functions byte-identical. Checkpoint restore-verified `15:21:23Z`, shredded `15:41:35Z`. Phase B `15:40:01–06Z`: verifier, web, worker on binding-head images (runtime 43729375769) and profile `native-designer-d2002a28`; one `app release` `15:40:23Z`; fresh admission `1359a786…` at `15:40:37Z`. Fail-closed window `15:02:25–15:40:37Z` (38 min, one extra binding CI cycle). No error lines; ACL digests and protected facts unchanged. Native (one incognito session, `15:41–15:43Z`): Navy/M/8 on the product page opens Navy with an empty grid (#499); Tab after Enter reaches the first quantity and then the review content (#502); Review shows the next-step sentence (#501); Add to cart applied Navy/M $17.45 and a second Wit/L design's Design totals reads "Navy / M" and "Wit / L" (#503); cart cleared. Receipt `designer-deploy-K/deployment-receipt.json` (sha256 `3166045f…`) on both hosts.

**Deploy J** (15 Nov, standing grants; web only): main `d284cfe4` (#508: #504 publish confirmation busy, #505 preview guidance, #506 draft-saved-elsewhere banner). CI runtime 43722491892, foundation 43722491957. Checkpoint restore-verified `14:23:24Z`, shredded `14:25:01Z`. Web replaced `14:23:33Z`; admission `8b40c046…` at `14:23:46Z`; no errors; digests and protected facts unchanged. Native: #505 on the copied QA legacy import draft and #506 with two tabs on QA merchant P3 (renamed and restored, no publication); #504 not exercised natively (needs a publication; covered by the lifecycle browser test). Receipt `d284cfe4-deploy-J/deployment-receipt.json` (sha256 `7e661322…`) on both hosts.

**Deploy I** (15 Nov, standing grants; worker only, during another agent's UI testing): main `3c5c2698` (#497: #495 recovery selection shares `hint()`'s SQL condition with bounded paging and closes body-unusable receipts as `failed` `RECEIPT_BODY_UNUSABLE`; #496 closes expired-lease receipts at the attempt cap as `failed` `ATTEMPTS_EXHAUSTED_AFTER_LEASE`; the purchase runner refuses to start if the JSON parser can't return exact numeric id text). CI durable-core 43665938454, runtime 43665938429, foundation 43665938421. Checkpoint restore-verified `02:16:56Z`, shredded `02:19:42Z`. Worker replaced `02:17:02Z` (healthy `02:17:09Z`; admission read `02:17:09–17Z`, record `32619183…`); web and verifier not restarted. First passes closed no receipts; no errors; digests and protected facts unchanged. Receipt `3c5c2698-deploy-I/deployment-receipt.json` (sha256 `6fc835b9…`).

**Deploy H** (15 Nov, standing grants; worker only): main `69cd8baa` (#494, #491: order receipts back off 5 s doubling to 15 min, 12 attempts, per §11). CI durable-core 43662195277, runtime 43662195328, foundation 43662195288. Checkpoint restore-verified `01:27:59Z`, shredded `01:30:58Z`. Migration 69 (`inbox_messages.next_attempt_at`) `01:28:06.9Z`, grant delta `deployment/m5-runtime/order-receipt-backoff-grants.sql` `01:28:07.2Z` (column ACL changed by `next_attempt_at` only), worker replaced `01:28:07–14Z` (admission read `01:28:22–29Z`); web and verifier not restarted. No errors; #488 alert absent; protected facts unchanged. Receipt `69cd8baa-deploy-H/deployment-receipt.json` (sha256 `46442771…`).

**Deploy G** (14 Nov, standing grants; migration only): main `d4c84588` (#490, #488). CI durable-core 43653771975, runtime 43653771875, foundation 43653771873. Checkpoint restore-verified `23:45:24Z` with a dry run of migration 68 (only the body of `pending_shopify_webhook_obligations()` changes; owner, SECURITY DEFINER, search_path and EXECUTE unchanged; the three 7 Nov receipts drop out), shredded `23:48:22Z`. Migration 68 applied `23:45:31.8Z` (ledger 68); all ACL digests unchanged (the function digest hashes signature/ACL/owner, not the body). The worker's `UnsupportedPayloadRetentionBlocked` error (every 30 s since 19:35Z) last logged `23:45:09Z`; five clean passes after. No images changed; protected facts unchanged. A failed erased order receipt now stops alerting only on proof of its own effect (processed, or for orders/create a recorded order, orders/paid a paid fact, orders/updated a later observation; refunds/create only when processed); the 180-day fact erasure may reopen it. Receipt `d4c84588-deploy-G/deployment-receipt.json` (sha256 `e3d18735…`) on both hosts.

**Deploy F** (14 Nov, standing grants; inspector only, no theme): main `d7f304ea` (#486 #474 cleanup backoff, #487 grant delta). A first attempt on `9da8e3b9` stopped in its dry run because re-applying `scripts/database/artwork-runtime-grants.sql` aborts once the inspector holds the merchant-preview grants (record `9da8e3b9-deploy-F/STOPPED-20261114.json`); #487 added the idempotent delta `deployment/m5-runtime/artwork-cleanup-backoff-grants.sql`. CI runtime 43641155244 (foundation/durable-core path-filtered; last green on `9da8e3b9`). Checkpoint restore-verified `21:18:57Z` with a dry run of migration 67 and the delta, including each inspector package's own startup role check (new package passes only with the delta and `INSIGNIA_M8_MERCHANT_PREVIEW_CLEANUP_ENABLED=1`; the old one is refused after the delta); shredded `21:23:30Z`. Migration 67 `21:19:10Z`, delta `21:19:11Z` (column ACL changed by the six columns only); inspector handover `21:19:15–17Z` to package `5662e423…`, ready, graceful restart passed. Web, worker, verifier, signer unchanged. Readback: 0 review rows, cleanup churn 0, protected facts unchanged. Receipt `d7f304ea-deploy-F/deployment-receipt.json` (sha256 `6dd76c1b…`) on both hosts.

**Deploy E** (14 Nov, standing grants; no theme): main `43519b4c` (#484, #466 part A); CI durable-core 43626473910, runtime 43626473904, foundation 43626473944. Checkpoint restore-verified `18:39:28Z` (dry run of migration 66, the role and the grants), shredded `18:42:05Z`. Applied `18:39:35–44Z`: migration 66 (ledger 66), LOGIN role `insignia_publication_hold` per the runbook (password generated on prod into the 0600 URL file `~/.local/share/insignia/runtime/publication-hold-database-url`, sent only as a SCRAM verifier), `deployment/m5-runtime/publication-hold-command-grants.sql`; wrapper `publication-hold.sh` (0700) installed beside it. Verifier, web, worker `18:39:51–53Z` (worker stays `restore`); inspector and signer unchanged; admission `c11c486b…` at `18:40:06Z`. **First operator restore** (owner-confirmed): `QA cover B – Tee` — `inspect` `19:04:06Z` safe, `restore` `19:04:12Z` restored (one status-only Shopify write, readback `available`; audit CLAIMED/RECEIPT/RESTORED; operation `failed`, `publication-abandoned`); the editor shows the approved "back as it was" notice with Publish enabled. No `OPERATOR_HOLD` rows remain. B's automatic trigger has not fired natively yet. Receipt `43519b4c-deploy-E/deployment-receipt.json` (sha256 `3109b8b2…`) and `restore-qa-cover-b-20261114.json` on both hosts.

**Deploy D** (14 Nov, standing grants; no theme, no fail-closed window): main `8bb1b9a4` (#479 #466 part B, #482 #480 grant refresh); CI runtime 43617805222, foundation 43617805201, durable-core 43616520361 (on `ca4a1c25`, migration 65). Checkpoint restore-verified `17:05:56Z` with a dry run of migration 65, the operator-role script and the grant delta under the real roles; shredded `17:08:15Z`. Applied `17:06:12–48Z`: migration 65 (ledger 65), `scripts/database/publication-operator-role.sql`, `deployment/m5-runtime/publication-abandonment-grants.sql`; ACL digests equal PR #479's expected values. Verifier, web, worker `17:06:54–56Z` with the abandonment worker `off`; inspector and signer unchanged (import-closure check); admission `ae6a53ad…` at `17:07:14Z`. Native (`~/insignia-qa/runs/2026-11-14/deployD-verify/`): Home 6/6; 83 admin requests, 9 hit a just-replaced token (401) and all recovered, 0 failed (#480 fixed); smoke publish P2 requested `17:13:40Z`, active `17:13:45Z`; `QA cover B – Tee` shows the new support notice with Publish disabled. Worker rollout: `flag` at `17:15:18Z` and `restore` at `17:18:59Z`, each observed for ≥5 passes with no candidates, no writes and no Shopify call (QA cover B stays `OPERATOR_HOLD`; B never touches it). The restore write itself has not run natively yet (no abandoned publish has occurred). Receipt `8bb1b9a4-deploy-D/deployment-receipt.json` (sha256 `7fac1711…`) plus `mode-flag-20261114.json` and `mode-restore-20261114.json` on both hosts.

**Deploy C** (14 Nov, server-only under the same profile and version; no migration, no theme, no fail-closed window): main `06223b8e` (#472 #465 artwork cleanup, #473 removed server copy action, #475 #454 + preview expiry + idle polling, #476 #468 publish resend); CI runtime 43608694697, foundation 43608694672. Checkpoint restore-verified `15:25:28Z`, shredded `15:46:26Z`; verifier, web, worker `15:25:40–43Z`; inspector handover `15:25:47Z`–`15:26:02Z` (one `ARTWORK_RUNNER_ABORTED` line from the planned stop cancelling the first poll); admission `8c5650da…` at `15:26:14Z`. No error lines; ACL digests and protected facts unchanged. Artwork churn natively: 0 re-sweeps per minute after ~8 minutes (all 68 tombstones and 339 usable rows settled). Native editor checks (`~/insignia-qa/runs/2026-11-14/deployC-verify/`): publish requested `15:52:09Z`, active `15:52:34Z` with one `resend` (202) and no reload; idle status reads every ~30 s; #454 not reachable natively (no uncalibrated view with appearances). Home 503 race found: #480. Receipt `06223b8e-deploy-C/deployment-receipt.json` (sha256 `25e47cba…`) on both hosts.

**Deploy B** (14 Nov, standing grants): main `a03b41ba`; CI runtime 43572894659 and foundation 43572894686. DB checkpoint restore-verified `08:05:39Z`, shredded `08:49:49Z`; no migration. Stage 1 `08:06:09–11Z` (admission record `2289237c…`); host inspector switched to package `782f474c…` at `08:06:42Z` (socket ready; #445 probe: 12001×1 and 7000×6000 PNGs return `DIMENSIONS_TOO_LARGE`). Candidate `1211378860033` created once `08:07:28Z` (only the 15 theme assets, 8 changed; Functions byte-identical). Binding #464 merged `08:22:40Z` as `2afc1883` (main foundation attempt 1 failed on the known "Escape routes every close" flake; attempt 2 passed). Phase B `08:48:43–45Z`; one `app release` `08:48:55Z`; fresh admission `ec5fe957…` at `08:49:07Z`. Fail-closed window `08:07:28Z`–`08:49:07Z` (about 42 min) with no buyer activity. No error lines; ACL digests and protected facts unchanged. Receipt `a03b41ba-deploy-B/deployment-receipt.json` (sha256 `448effd1…`) on both hosts.

`1bd804a2` is the binding of application source `9b5dbdee`. Fresh web and quiesced worker reads matched release record `0e335396…` at `19:34:37.985Z`; that proof is finite, and every purchase still needs live checks. Deploy receipt: `/home/serveradmin/.local/share/insignia/recovery-release-20261110/9b5dbdee-deploy-1/deployment-receipt.json` on prod (copy at the same path on the dev host). The later server-only signer deploy (#431: migration 64 and the signer image) has its receipt in `afc3c1da-signer-1/`. **Deploy A** (14 Nov, server-only under the same profile and version; no migration, app version or fail-closed window): CI runtime 43553114370 and foundation 43553114398 on `42bf0615`; DB checkpoint restore-verified `03:59:38Z` and shredded `04:01:04Z`; verifier, web and worker replaced `03:59:51–54Z`; fresh admission record `52306f38…` at `04:00:23Z`; no error lines; ACL digests and protected facts unchanged; receipt `42bf0615-deploy-A/deployment-receipt.json` (sha256 `ed0954f2…`) on both hosts. Prior images stay loaded.

**Protected facts:** orders 10, paid 9, refunds 2, bindings 9, lines 12 (after the 13 November post-deploy test order, confirmation `FXUC9QZLM`, recorded `20:11:26Z`). Every preflight expects these; update them after each test order.

**Signing keys** (epoch 0; no rotation scheduled or due):

| Key | State | Days | Private half |
| --- | --- | --- | --- |
| 1 | destroyed 12 Nov `00:00:29Z` | 20736–20767 | none |
| 2 | retiring; destroyed from 16 Nov 00:00Z | 20766–20771 | none |
| 3 | active, non-expiring | 20768–2147483647 | wrapping key `signing-20261111`, held only by the signer |

The signing wrapping key lives only in `runtime/signer-secrets/signing-wrap-keys.json` (owner 10101, mode 0400); see the [runtime README](../../deployment/m5-runtime/README.md#signing-wrapping-key-kek-custody). The worker still needs the old shared KEK `m5-runtime-20261011` (`INSIGNIA_CREDENTIAL_KEY_*`), because it is the shop-credential ring for offline tokens; it no longer protects any signing key. [Key 2 rotation receipt](evidence/technical-merchant-completion/native-signing-rotation-development-2026-11-09.json).

**Customer artwork email** runs in development mode since 11 Nov `23:45:02Z`: recipient fixed to `admin@optidigi.nl`, no backfill (the two earlier PENDING notices stay untouched). Customer mode for real buyers stays disabled.

**Production custody for an authorized operator.**
- Optidigi/infra holds the live configuration: `apps/insignia/compose.yaml`, `prod.env` and `staging.env`, deployed as Compose project `insignia-<env>`. Secrets are installed under `/srv/secrets/insignia/<env>` (`app.env`, `files/`), data under `/srv/data/insignia/<env>`. The database and its owner role are `insignia`.
- Infra's `bin/insignia-inspector` installs the artwork inspector as the user unit `insignia-<env>-inspector.service`.
- Before 30 November 2026 the stack `/srv/saas/infra/stacks/insignia/` held installed `compose.yaml`, `.env` and `secrets/`.
- The encrypted volume holds `postgres/`, `runtime-state/`, `monitor/`, and the active artwork
  inspector package and `inspection.env`. The former `releases/` directory is empty.
- Historical references to release directories on `prod` record where the files were created.
  Their current custody is the encrypted archive under
  `~/.local/share/insignia/deployment-archive/prod-cleanup-20261127.tEgvx4` on the operator host.
  It preserves the original paths of the releases, retired inspector packages, and moved operator tooling.
- Run deployment tools from the canonical checkout. See the
  [artifact custody procedure](../../deployment/m5-runtime/README.md#production-artifact-custody).
- Cleanup after deploy AC (18 Nov `01:1xZ`): removed the old `runtime/` (split-project JSON, inline secrets, signer copies, `.pre-*` copies), old `monitor/`, all earlier deploy folders and dated work folders under `~/.local/share/insignia`, `~/insignia-artwork-releases`, all `~/insignia-*` run folders (incl. an October dev `database.dump`), the duplicated files in `~/.config/insignia/` and `production/`, the empty `/srv/insignia` mountpoint and the temporary `/etc` copies. Root disk 85% → 68%. The legacy stacks and the root backup script were not touched.
- The host has no mutable checkout; services use immutable images and packages.

### Known behaviour, limits and open follow-ups

**Open from 17 Nov (launch hardening):**
- #549 (research): library methods aren't offered in the product editor until assigned to the product; first-setup UX to decide.
- Review readiness (owner-locked shape, 17 Nov): step 1 done (deploy AA). Polaris stays on `polaris-2.0-rc.js`: the stable `polaris.js` URL serves Polaris 1.1 (a downgrade; every admin screen differed), so it was not switched. Step 2 Lighthouse on `insignia-review-eu` (3 runs, Insignia assets loaded vs blocked): drop home 4.7, product 5.0, collection −4.0 (noise), about 1 point weighted — within the 10-point limit. Step 3 done (deploy AB). Step 4 done (deploy AC, 18 Nov): canonical prod layout (`/srv/saas/infra/stacks/insignia/compose.yaml`, encrypted volume remounted at `/srv/data/saas/insignia`).
- The guest artwork session endpoint returns the issued guest scope (`shopId`, `installationGeneration`, `ownerHash`) besides `{ token, expiresAt }` (found in #564; not changed).
- Erasure test: `insignia-erasure-test` uninstalled `12:04:38Z` with order #1001, artwork and keys; `shop/redact` expected about 19 Nov `12:05Z`; scheduled check 19 Nov `14:00Z` (fence staged, rows and R2 objects gone, review-eu untouched).
- The #406 batch bound failed on PR #566 and again on PR #675. A PostgreSQL nested-loop plan could rescan the locking subquery and delete more than 10 sessions. Deploy AX fixed the bound in migration `20261126000100`, which selects each batch once.

**Merchant-issue batch #434–#446 (14 Nov 2026): merged, deployed and natively verified** in deploy A (`42bf0615`, server-only) and deploy B (`a03b41ba`, version `1211378860033`). Evidence: `~/insignia-qa/runs/2026-11-14/deployA-verify/` and `deployB-verify/` on the dev host; each issue has the native result in a comment.
- Fixed: #435 (#451: grant and installation reuse; authentication 0–25 ms per request, was 1–1.5 s), #437 (#449: decimal comma), #438 (#450, #457: incomplete placements save; coded 422s with reasons, no Retry, edits kept), #443 (#453), #436 (#458: server publish work about halved; "Publishing…" progress and settlement without reload; ~21 s click to Published natively), #439 and #440 (#455: DB-only setup status), #441 (#462: Shopify save bar is the single save path), #442 (#463), #444 (#461), #445 (#459: `DIMENSIONS_TOO_LARGE` from the new host inspector), #454 filed (checklist calibration with an active appearance photo).
- #434 fixed: code side #460; the owner added `https://app.insigniacustomizer.com` to the `insignia-demo` R2 bucket CORS rule (14 Nov; preflight now 204 from the app origin, store origin unchanged, other origins 403), and an Add views upload was natively verified at 11:45Z. The same-origin route (#469) was closed unmerged. The browser-clock limit on preview descriptors is fixed by #475 (deploy C). Open: #446 — throttling fixed (#451, #452); an existing `OPERATOR_HOLD` has no exit because operator recovery is not wired and Option A is blocked by the schema and operator-resolution rules: #466. `QA cover B – Tee` was restored with the operator command on 14 Nov. #465 fixed and natively verified in deploy C (#472); its §11 backoff follow-up #474 is deployed (deploy F).
- Owner decisions (14 Nov): ship #451/#452 for #446 and decide #466 (operator-hold exit) before rollout; #468 built and deployed (#476). #466 done: part B (deploy D, `restore` mode) and part A (deploy E, operator command; runbook in the runtime README); `QA cover B – Tee` restored. #480 fixed in deploy D. #474 fixed (deploy F). #478 fixed (#492, test-only: waits on observable focus; watch CI for residual flakes under extreme load). #488 fixed (deploy G). #491 fixed (deploy H); #495 and #496 (from its review) fixed (deploy I). Open: `read_all_orders` request scheduled for phase 6 (checklist row).
- Not natively verified: phone keyboard with the pinned editor canvas at 390 px, horizontal scroll inside the Products table in the mobile app, the host toast duration in a visible tab (a hidden test tab kept it >60 s; 8 s is passed).
- The unused server copy action was removed (#473, owner 14 Nov); Copy setup runs in the editor over create and save.
- Merchant QA: two concurrent merchant sessions triggered #446; with #451 the per-request Shopify reads are gone, but keep one merchant session at a time until #466 is decided. QA products on rewrite-dev are Draft or published test products (titles `QA merchant P1–P3`, `QA repro A – …`, `QA cover B – Tee`).

**Released in deploy B:** #430, which fixes #424 (untitled cart-review rows read "Customized product" in the Designer language; unnamed artwork gets its own singular label) and makes autosave stop only on `SESSION_QUOTA`, pausing until `Retry-After` for other 429s.

**Released but not visible to buyers.**
- German theme cart messages: the *Sie* text (#391) is released, but the store publishes English only (`/de/cart` returns 404), so buyers don't see it.

**Not natively verified.**
- The per-visitor 429 arriving through Shopify's app proxy with `Retry-After` (#348); planned for 16–17 Nov (small pending checks).

**Natively verified since deploy 3.** A brand-new visitor session: fresh incognito sessions on 13 Nov created buyer sessions at `19:48:17Z` and `20:09:30Z`, and the visitor-admission row holds both issue times in its sliding window, so the trusted Cloudflare client-chain header works end to end.
- Renewal of an expired quote (from 14 Nov, see small pending checks).

**Noted in the #405 review.**
- Accepted (owner, 13 November 2026): Review can wait behind an in-flight autosave. Saves to one draft run in order at acknowledged versions, which is what prevents CAS conflicts; it costs one short request.
- Accepted (owner, 13 November 2026): two tabs editing the same cart line overwrite each other; the last write wins, bounded. Detecting it would need a new buyer-facing conflict step.

**Known behaviour.**
- A fresh design starts on the product page's selected colour only while it is untouched (#499). After "Continue your design?", Start a new design keeps the discarded draft's colour; the product form is read by theme convention (`form[action*="/cart/add"] [name=id]`, fallback `?variant=`), so a theme without either starts on the first colour as before.
- The editor's write banner keeps the generic "could not be confirmed … Retry the original request" wording for a failed write with nothing pending and no Retry button (not a conflict since #506); a precise wording for that rarer state is open.
- A restored draft labels its artwork with the translated word for artwork ("Artwork", "Ontwerp", …) instead of the file name: drafts store IDs only (#423).
- On a same-page reopen, an unapplied Designer quantity edit is kept; after a reload the cart quantity is used (#397, #403).
- Cart replacement adds new lines before removing old ones (#353), so it briefly needs extra stock. After a 422 it falls back to `cart/change.js`; that pairing is heuristic and can still refuse when stock is tight ([spec §8.4](../architecture/implementation-plan.md#84-acceptance-and-cart-application)).

**Limits.**
- The signer's 120 signatures per minute per shop (burst 60) is the next per-shop throughput cap, now that #381 removed the acceptance-fence starvation.
- Emergency revoke (#375) needs a staff session in the embedded admin. The signing page locks itself read-only in a browser after one start, so a second run needs another browser profile or cleared site data. An operator-only path without a staff session would need new owner decisions ([runtime README](../../deployment/m5-runtime/README.md#signing-wrapping-key-kek-custody)).
- Each theme release makes quotes fail closed for about 30–35 minutes on rewrite-dev with the current binding procedure.
- The protected VAT installation (`stitchs-vat-verification`) has no stored credential. Since #361 the worker logs `lifecycle_credential_unavailable` at warn, once per process start and then at most hourly. It stays `UNRESOLVED_NO_RETRY`; its leftover old-host per-shop uninstall subscription stays by owner decision.

**Dev host.**
- `frontend/designer/scripts/customer-localization-browser-check.mts` fails two tests locally on this host only (Chromium crash or timeout). They pass in CI.
- `/tmp` is a nearly full per-user tmpfs. Point `TMPDIR` for isolated PostgreSQL and test temp directories at a directory under your home.

### Continuing limits and custody

- Rolling back to a pre-PR298 image would also need the prior app version re-released and a qualified v2/v3 cart decision; neither is authorized, and since #374 no web image up to `bf512171` is a rollback target.
- Q1 terminal-decline recovery is integrated. Unavailable, lost and postcommit acknowledgements retain exact operation identity. With schema52 terminal markers, use compatible recovery/fix-forward; schema51 or old acceptance writers are not a valid rollback. The original same-tab cart report remains unattributed; its time/browser/error ID is unavailable and must not be requested again or assigned a shared cause without evidence.
- Native Copy discovery/review and Cancel/scrim removal with pointer reopening passed on the earlier startup artifact. Fields not displayed, precise chooser timing, busy-copy and native early-aftershow are not qualified by that result. QA009 early-aftershow/leave-resume and uncancellable late-response limits remain scoped in [history](https://github.com/Optidigi/insignia/blob/25329819c6f5c280b55da927c9a681db89e022db/docs/delivery/history-2026-11-09-precutover.md). New close/upload behavior is covered by built-UI/CI checks; deploys 1–3 observed Escape and the close confirmation natively, not the unfinished-upload warning.
- Retention reconciliation recorded ten expired capture paths disposed after 388 guards, four minimal projections retained, 363 operation records and five metadata inventories unchanged. Four local auth files remain held behind exact process-read access. Pathname absence does not prove physical erasure. Nov9 checkpoint payload was disposed before its deadline; Nov6 custody is not a fresh verified backup. Preserve active configurations, permanent inspector/verifier custody and minimal unresolved authority.
- Production artwork bucket `insignia-production` (EU jurisdiction): CORS allows any origin for GET/PUT/HEAD with `Content-Type` (signed URLs authorize each request), so new stores need no rule change. `insignia-demo`, `insignia-public` and `insignia-assets` were deleted on 16 Nov.
- `insignia-production` lifecycle: objects under `artwork/quarantine/` are deleted 1 day after upload (backstop for upload staging the cleanup misses), unfinished multipart uploads after 7 days.
- The `app.insigniacustomizer.com` certificate (Let's Encrypt, HTTP-01 through Cloudflare) expires 9 Feb 2027; renewal uses the same path. The origin admits only Cloudflare ranges ([runtime README](../../deployment/m5-runtime/README.md#cloudflare-only-origin)).
- Owner visual acceptance, native EUR and complete off-host/object recovery remain separate.

[Frontend review links](../../frontend/README.md#native-development-review) identify the retained fixtures. Deploys and observations of 10–13 November, including the canonical host, signer, key 3 and the 12 November incident, are in the [deploy history](history-2026-11-12-bug-batch.md). [Integration history](https://github.com/Optidigi/insignia/blob/25329819c6f5c280b55da927c9a681db89e022db/docs/delivery/history-2026-11-10-integration.md) records the combined-source result. [History through 8 November](https://github.com/Optidigi/insignia/blob/25329819c6f5c280b55da927c9a681db89e022db/docs/delivery/history-through-2026-11-08.md) and [9 November preparation history](https://github.com/Optidigi/insignia/blob/25329819c6f5c280b55da927c9a681db89e022db/docs/delivery/history-2026-11-09-precutover.md) retain original observations and authority context; they are not current commands.

## Owner/operator checklist

Earlier selected-UI transfer and qualification results are in [delivery history](https://github.com/Optidigi/insignia/blob/25329819c6f5c280b55da927c9a681db89e022db/docs/delivery/history-through-2026-11-08.md#selected-admin-test-transfer). Their synthetic/local limits remain; owner visual acceptance and production qualification are separate.

This checklist retains outstanding owner/operator obligations from their dated source observations; active engineering work is above. The responsible-party columns identify missing resources, human actions or production allocations. Source links retain exact grants/observations; consumed allocations are not reusable. Private access uses existing verified SSH/custody or an owner-approved private credential channel, never chat/Git secrets.

| Item / status | Responsible party and exact next action | Resource, prerequisite and evidence needed to close |
| --- | --- | --- |
| Merchant UI — owner-unaccepted | **UI/integration engineer:** support review of the deployed candidate and any explicitly allocated remaining native-write qualification; **owner:** final judgment on wide/narrow screens and meaningful state behavior. | Rewrite-dev → insignia-1. Use spec inventory and local preview; native reads require rechecked access. Source/type/rendered controls, reviewed real screens and explicit owner acceptance; tags/HTTP200/canvas counts alone do not close it. |
| Selected Designer visual fidelity — owner-unaccepted | **Agent:** qualify the selected PR223 Designer on wide/narrow native storefronts, including retained production choices, geometry and artwork/review state. **Owner:** accept the resulting native UI. | The latest §15 instruction selects the new UI for every customer flow. PR223 and the retained selected components/reducers are the current presentation reference. The older S24 legacy-modal asset is historical context, not a prerequisite or fallback for this selected integration. Local browser proofs do not establish native visual acceptance. |
| Automatic customer artwork email — enabled on rewrite-dev in development mode (admin recipient only); arbitrary-recipient sending proven 16 Nov | **Agent:** prepare customer mode (qualification profile, protected order-email read, tenant scopes) for the owner's go; keep development mode until then. **Owner:** go for customer mode. | 16 Nov `14:44:23Z`: one owner-approved send to an owner-supplied Gmail address outside the verified destinations was accepted (`queued`, no bounce or suppression) and received with SPF, aligned DKIM and DMARC (`p=reject`) pass: [evidence](evidence/technical-merchant-completion/customer-email-arbitrary-recipient-2026-11-16.json). Earlier: received authentication for `<lubIW02KieKU8MqVGX0zxlsoqHosdDYpQhoH@insigniacustomizer.com>` (Inbox, SCL 1); development mode since 11 Nov `23:45:02Z` with a no-backfill cut-off; test order #1009 mailed `admin@optidigi.nl` only. Customer mode, real-buyer recipients and backfill are not enabled. |
| Genuine uninstall/privacy — unresolved | **Owner/native operator:** reconcile the original VAT dispatch through actual provider state and genuine generation-bound callback evidence; obtain a new concrete allocation only for genuinely new effects. **Agent:** continue offline qualification and preserve the existing decision. | VAT installation `998524223812`, generation1, original intent `2026-10-18T22:19:55.728Z`: **UNRESOLVED_NO_RETRY**. No retry/reinstall/fabricated callback; protect rewrite-dev, receiver/worker and minimal immutable authority. Close with actual settlement plus qualified erasure/reinstall fencing, not failed calls. [Record](evidence/technical-merchant-completion/NATIVE.json), [lifecycle runbook](../../deployment/lifecycle/README.md). |
| Production storage/credentials — done 16 Nov 2026 | **Agent:** done: fresh production database on the LUKS2 volume, EU bucket `insignia-production` with scoped keys, new role passwords, credential key and signing wrapping key; old dev passwords refused (6/6 over the app network); dev database archived encrypted. **Owner:** back up `/srv/data/insignia/prod` (`/srv/data/saas/insignia` from deploy AC to 30 November, `/srv/insignia` before) and keep `/root/insignia-luks.key` and `/srv/secrets/insignia/prod/files/signing-wrap-keys.json` in custody separate from those backups. | Receipt `production-cutover-20261116/deployment-receipt.json` (sha256 `dcb80c39…`) on both hosts. |
| Complete backup/recovery — unqualified | **Owner/operator:** allocate source/off-host credentials, recipient certificate and separate recovery-key custody; install daily encrypted backup/replication and perform isolated complete loss recovery. **Agent:** prepare/review the runbook and rehearse safe boundaries locally. | Current database and private artwork/preview objects, seven-day maximum archive retention capped by existing promises. Close with actual off-host DB+object restore, erasure/expiry replay before exposure, measured **RPO24h/RTO4h**, rollback and signed-off recovery ownership. Local/DB-only results do not close it. [Backup runbook](../../deployment/backup/README.md). |
| Monitoring/email authentication — installed 16 Nov 2026 (backup signal waits for the owner's marker) | **Agent:** done: relay Worker `insignia-alerts` on `https://alerts.insigniacustomizer.com` (wrangler 4.163.0, private config `~/.local/share/insignia/relay/wrangler.private.toml` on prod, secret `RELAY_SECRET`), sender `alerts@insigniacustomizer.com`, fixed recipient `insignia@optidigi.nl` (verified Email Routing destination, 17:37Z); producer services `heartbeat` and `snapshot` of the production stack since deploy AC (before: `~/.local/share/insignia/monitor/compose.private.json`, project `insignia-heartbeat`; operations image from main `c54c7820`), SELECT-only role `insignia_monitor` with the `monitor-grants.sql` column grants, worker readiness on host loopback `127.0.0.1:9464`. Outage drill 18:13–18:20Z: outage notice, then recovery notice. **Owner:** confirm the alert mails arrived; make the backup job write `/srv/data/insignia/prod/monitor/backup-marker/insignia-backup.json` (`{"version":1,"completedAt":<ms>,"target":"<label>"}`, UID 1000, 0600, atomic) after each verified backup of `/srv/data/insignia/prod`. | Signals: availability, processing, deletion `ok`; backup `unknown` until the first marker (reminders at most every 6 h; problem once older than 26 h). Mailbox proof: test mail to `insignia@optidigi.nl` 17:36Z received in the inbox (Microsoft 365) with SPF, aligned DKIM, DMARC and compauth pass, SCL 1. |
| Native/commercial eligibility — USD and qualified EUR primary Markets | Free, Standard and Pro are live. Standard → Pro → Free → Standard passed at no charge on development stores. EUR qualification is bound to the active release. | Paid invoice evidence remains open. See the [BE validation](shopify-review-resubmission.md#deploy-be-validation) and [other review items](shopify-review-resubmission.md#other-review-items). |
| Fixture/test-gateway disposition — bounded USD test order complete; retain review fixture | **Native operator:** read current owned fixture and gateway/test settings, compare original baseline/consumed allocation, prepare exact cleanup disposition; act only within a valid specific grant. | Owned product `10519322493211`, variant `54211066986779`, marker `insignia-m5-acceptance-1f443da8-75c4-44d1-99be-27c397e10c26`, retained test orders/purchase history. Preserve the fixture needed by current UI and all financial/history facts. Preserve the original fixture and the separately allocated demo product10585669959963. Its publication, paid native test order#1005, original artwork and current native cart handoff are qualified above. No automatic archive, change to existing stock, gateway toggle or reuse of a consumed payment budget. The new one-order allocation is consumed; no second checkout, gateway change or history deletion is authorized. Close with exact settings readback and retained-history/cleanup evidence. [Journey](evidence/lean-v1/native-lean-purchase-original-2026-10-17.json). |
| Runtime promotion/restart/rollback — partly qualified 16 Nov 2026 | **Agent:** done: verifier `restart: unless-stopped` (its journals fence crash/replay; one container name means one receiver), inspector unit `Restart=on-failure` with a stale-socket `ExecStartPre` (kill -9 drill: back within 10 s), database restart drill (web and worker exit and restart, signer reconnects, inspector restarts; no errors). Docker drop-in `/etc/systemd/system/docker.service.d/insignia-volume.conf` (`Wants`/`After=srv-data-saas-insignia.mount` since deploy AC, order only; every data bind has `create_host_path: false`, so an unmounted volume fails container creation). **Reboot drill 16 Nov 20:17:51Z (owner go):** host back in about 100 s; LUKS volume unlocked and mounted, all 43 containers and the legacy sites (200) back, Insignia web, signer, verifier, heartbeat back; **the production database did not start**: its fixed IP `10.0.7.2` was taken at boot by a container with an automatic address (web). Fixed by moving the database to `10.0.7.250` (top of the subnet; automatic addresses count up from `.2`) and pointing the two host-side clients (inspector env, monitor database URL) at it; the monitor reported the outage and the recovery. A second reboot drill would prove the fix. Durable image custody (D6): CI now pushes each `main` run's qualified web, worker, verifier and heartbeat images to private GHCR (`ghcr.io/optidigi/insignia-*:<commit>`, digest-identical to the archives; [image custody](../../deployment/m5-runtime/README.md#image-custody-ghcr)); pending the first `main` run and the owner's one-time check that the packages are private. | Database, web, worker, signer, verifier and heartbeat containers `unless-stopped`; user services start at boot (linger on). |
| Review order scopes — `read_all_orders` removed 19 Nov 2026 | The active release declares `read_orders`. A fresh installation verified the grant and recent orders. | Older installations may retain the historical grant. See the [review checklist](shopify-review-resubmission.md#other-review-items). |
| Rollout — not approved | **Owner:** authorize controlled merchant rollout only after applicable checklist/spec gates close; **agent/operator:** verify exact source/artifact/configuration/installation envelope before allocated effects. | Production rollout remains unallocated. The separately approved §16 bounded development fixture and app/theme updates continue under their exact limits; they do not authorize new scopes, real charges or merchant rollout. Native smoke and internal review are not rollout approval. |

### Time-bound retention and private custody

**Past cutoff:20October2026 at00:00UTC** for explicitly timed private captures, safety snapshots and retained cleanup-operation copies. The exact deploy217 dump and two redundant deploy219 captures were disposed after their original deadlines. The [dump disposal receipt](evidence/technical-merchant-completion/development-expired-dump-disposal-2026-11-09.json) proves pathname absence and protected-configuration identity, not physical erasure. Later reconciliation recorded ten expired paths disposed and four minimal projections retained, with 363 operation records and five metadata inventories unchanged. Four auth files remain held behind exact process-reference access. Further disposal is not scheduled. Reconcile remaining overdue custody against original manifests and active references, preserving sole minimal unresolved authority. A handoff extends no deadline and does not convert an expired copy into a new recovery arrangement.

Some older source records say only `2026-10-20` without a time/zone; preserve that distinction and resolve them from their private manifest/source promise rather than inventing a timestamp. They do not extend the explicitly earlier midnight cutoffs. Native/private indexes: `~/.local/share/insignia/cleanup-20261019/{FINAL.json,RESTORE.md}` locally; VPS cleanup subdirectories `vps-r2`, `vps-r3`, `vps-cache`, `vps-cache-all`; current development handover/recovery packets `~/insignia-deploy217-20261019` and `~/insignia-deploy219-20261019`; current native capture index under the private `insignia-canonical-native-20261019` directory. Owner/operator must inspect the actual mounted paths and original manifests; these are locators, not deletion globs. Permanent verifier/inspector/configuration custody is distinct from disposable captures and does not extend any credential or personal-data expiry.

The original/design rows below were reconciled against the current rewrite fixture's database in a bounded **read-only** observation at `2026-10-19T16:43:47.586Z`; no database writes/provider calls or cleanup occurred. Current metadata is not new proof of physical object absence. All listed October deadlines have passed as of this update; this read-only review did not verify cleanup or extend any deadline. The **retention operator** verifies ordinary cleanup, original/derivative/quarantine absence and payload erasure as applicable, preserves financial facts, and records closure. If a row is already erased/deleted, verify that narrower outcome instead of repeating a mutation. Exact grant and worker-runbook boundaries remain binding.

| Record / last metadata | Exact original deadline (UTC) | Source |
| --- | --- | --- |
| Artwork `bf5e68d1-2213-44df-a3da-5d9c155b749b`, USABLE | `2026-10-21T17:11:18.009Z` | [Retention facts](evidence/m8-context-runtime/pr131-native-retention-facts-2026-10-14.json) |
| Artwork `a4d401a0-1f50-4431-a9f0-19db938246b3`, USABLE | `2026-10-21T17:29:58.544Z` | Same retention facts |
| Artwork `949a9e43-b3ee-4afc-b34d-f9a37ed099a3`, USABLE | `2026-10-21T18:30:57.729Z` | Same retention facts |
| Artwork `a02c0a73-dd68-4144-8030-11324da9675c`, USABLE | `2026-10-21T19:13:36.526Z` | Same retention facts |
| Artwork `7cb3c29b-a525-4e07-8631-bc8d8255f63d`, USABLE | `2026-10-21T19:53:52.426Z` | Same retention facts |
| Design purchase `e3a74311-4323-4ea0-ba1a-154a9e65cd49`, unerased | `2026-10-21T19:53:52.136Z` | [Replacement record](evidence/m8-context-runtime/pr140-native-merchant-replacement-2026-10-15.json) |
| Replacement artwork `b01c6980-c17d-409a-b1f9-4ae97ea0d0d8`, USABLE | `2026-10-22T00:53:38.690Z` | Same replacement record |
| Artwork `75cbd361-d5c4-4b59-99b4-dab45bff9da1`, USABLE | `2026-10-22T10:23:38.721Z` | [Artwork record](evidence/m8-context-runtime/pr156-native-artwork-quote-cart-2026-10-15.json) |
| Design purchase `61065563-ab4b-4261-9fe6-0ad5a3d8b58e`, unerased | `2026-10-22T10:23:38.381Z` | [Purchase record](evidence/m8-context-runtime/pr156-native-test-purchase-2026-10-15.json) |
| Artwork `f56527e5-480e-4509-be38-693c11d0ce97`, USABLE | `2026-10-24T10:07:20.522Z` | [Lean journey](evidence/lean-v1/native-lean-purchase-original-2026-10-17.json) |
| Design purchase `675e9dfa-d81a-4aa1-a17b-3faf98a97be8`, unerased | `2026-10-24T10:07:20.206Z` | Same Lean journey |
| Incomplete artwork `b92a171d-e23e-4bad-a174-81e1d5edcad7`, already DELETED | Tombstone retains `2026-10-22T00:31:47.899Z`; no new original-deletion task | [16October physical-absence closure](evidence/lean-v1/incomplete-asset-cleanup-2026-10-16.json) |

These specific development deadlines do not replace the product's absolute retention rules or authorize new manual deletion. Keep minimal immutable VAT/generation/economic authority while erasing disposable/private payloads under their actual policy. Gates and obligations close only with their required evidence, not a handover statement.
