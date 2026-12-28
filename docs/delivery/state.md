# Current state and owner/operator checklist

This file owns current status, deployed identities, known limits and open owner/operator actions. Permissions and standing approvals are in the [operating model](operating-model.md#effective-resource-scope).

## Active assignment

Updated 28 December 2026.

**Before changing delivery.** Permanent staging remains assigned to this review. Finish or explicitly transfer it before any cutover ([infra rollout status](https://github.com/optidigi/infra/blob/main/docs/staging-rollout.md)). The fixed release below predates qualification receipts. Before enabling the new release workflow, finish that release and secure a tested recovery path, or arrange reviewed requalification of its exact bytes. Never substitute a later build. This change records no deployment or Shopify approval.

**One hardening round before the resubmission** (owner, 25 December). Everything is built and reviewed on staging first; production gets it in one release with one Shopify app version.

1. **Build: done.** Publishing without the hold, the release verifier or the `read_publications` scope is live on staging. Docs and code comments are shortened.
2. **Review of everything since the last production commit: done** on 26 December, in five parts, with its fixes merged.
3. **Last round on Staging 28: done** on 26 December, as merchant, shopper and Shopify reviewer. Its one fault, the customer's upload page after a refresh ([#1477](https://github.com/optidigi/insignia/pull/1477)), is fixed and works on staging. What was merged after it, up to Staging 29, was tested there on 27 December without faults (order #1046 on `insignia-staging-u8gmwyhx`). #1485 to #1488 passed on Staging 30 the same day (order #1047 on the same store). What the rounds could not check is in the [open checks](#open-checks).
4. **Release**, with company prices (`maxLineFlags` 3; owner, 28 December). Their last check passed that day on `insignia-t3-b2b-1222` (staging): a draft that the company customer had submitted was approved after its signed days and kept its price and design (order #1023, €545.00), with [one extra step for staff](../specification.md#company-buyers-shopify-b2b). The Shopify version is ready and inactive ([deployed identities](#deployed-identities)). The release is one fixed commit on `main`; its [order](../../deployment/m5-runtime/README.md#next-production-release) is fixed too, and a later fix goes into the next release.
5. **The release after it: usage statistics, error reports, features per store and the owners' dashboard** (owner, 28 December), also before the resubmission. All four are on `main` and on in staging. Production has none of them: its [PostHog settings](../../deployment/m5-runtime/README.md#worker-switches-and-triage) are empty and its [dashboard](../../deployment/m5-runtime/README.md#owners-dashboard) is off. The Designer's part needs a new staging Shopify version, which waits for the [expired-cart check](#open-checks) of 2 January. Before production: every installed store must still be ours, or its owner gets 30 days' notice of the new terms, and the "last updated" dates of the privacy page and terms become the release day.
6. **Owner: the resubmission.** Do the owner's steps of the [Shopify review checklist](shopify-review-resubmission.md), and set up the [backups](#what-the-shared-backup-must-do) before it: the public pages and the answers to Shopify already say that they exist. There is no deadline; the last resubmission was on 30 November.

**Optidigi-AK owns** issue [#1428](https://github.com/optidigi/insignia/issues/1428). Both of its parts are merged; closing it is theirs.

The [engineering lead decides](operating-model.md#effective-resource-scope) everything except the resubmission and [visible changes](operating-model.md#ui-state-and-effects), within the limits listed there. Checklist rows that name the owner need the owner's access, custody or acceptance.

**Unverified.**
- **Company buyers:** any company order on production, a visitor's cart that is taken into a company login, and whether staff also need the extra step for a submitted draft within its signed days.
- **Preview in store:** Safari, Firefox and the Shopify mobile app.
- **Reviewer access (4.5.4, 4.5.5):** opening the Shopify admin with a reviewer's own login.
- **Artwork chooser (2.1.1):** the native Safari file panel on macOS and iOS. The owner chose to skip it unless a Mac or iPhone check becomes available. The [WebKit check](shopify-review-resubmission.md#what-the-last-reviewer-found) passed.
- **Translations:** no native speaker has read the newest German, French, Spanish and Italian texts.
- **Accessibility:** NVDA, JAWS and VoiceOver, and any screen reader inside a real store. Orca was run against local pages on 20 December; where the focus goes during an upload and after Open request changed after that. Also a configured sold-out product and missing variant-cell descriptions on live staging.

### Open checks

Merged changes that were not seen working yet. Remove a line once it is done.

**On staging:**
- [#1340](https://github.com/optidigi/insignia/pull/1340): the shipping words of Orders and of Shopify's own list are the same in Dutch, and for a Scheduled order. The other states matched in English.
- **Expired carts**, in `insignia-s5-review-1222` from 29 December. First [#1445](https://github.com/optidigi/insignia/pull/1445): opening the cart page renews its prices without a click. Then [#1383](https://github.com/optidigi/insignia/pull/1383), once the shopper's session is over (from 2 January): the cart says "Can't be ordered anymore", "Remove it" takes only that item out, and checkout opens after that.
- [#1488](https://github.com/optidigi/insignia/pull/1488): "Customization unavailable" in the shop's language in the sticky bar, on a real theme.
- **Owners' dashboard** (`dashboard-staging.insigniacustomizer.com`, on since 28 December): an owner's first login, and a round over every screen and change.
- **PostHog**, project "Insignia staging". An event from an admin page and the mail about a new error arrived on 28 December. Not seen yet: the crash list in the dashboard and the deletion of a store's data, which both wait for the owner's API key, and the Designer's reports.
- [#1414](https://github.com/optidigi/insignia/pull/1414): a variant that the shopper's Market doesn't sell. No test store has one yet.

**Needs the owner:**
- **A real iPhone and Android phone:** choosing artwork opens at once and lands on the chosen position ([#1339](https://github.com/optidigi/insignia/pull/1339)); closing the Designer and leaving at once keeps the design ([#1351](https://github.com/optidigi/insignia/pull/1351)); the row of sides slides ([#1372](https://github.com/optidigi/insignia/pull/1372)). In the Shopify app: Orders and Products show blocks ([#1358](https://github.com/optidigi/insignia/pull/1358)), a change made elsewhere appears on the order page ([#1343](https://github.com/optidigi/insignia/pull/1343)), and a tap on a problem mark opens the settings ([#1385](https://github.com/optidigi/insignia/issues/1385)).
- **Staff logins:** with full rights, with orders and product view, and with orders only ([#1311](https://github.com/optidigi/insignia/pull/1311)); the card on Shopify's order page without owner rights ([#1424](https://github.com/optidigi/insignia/pull/1424)).
- **Paper:** a production sheet with "Hold" and one with "Low resolution" ([#1380](https://github.com/optidigi/insignia/issues/1380), [#1409](https://github.com/optidigi/insignia/pull/1409)).
- **The order note** that a production sheet shows (#1380), before the resubmission: check that the privacy answers saved at Shopify cover it. The privacy page names it from the next release.

**After the release:** don't add `includedProducts`, `name` or `monthlyAmount` to the live plan setting until no older server can come back: the older server refuses them, and then no shopper can open the Designer ([#1344](https://github.com/optidigi/insignia/pull/1344)).

**Next Shopify review.** Watch purchase discovery [as described](shopify-review-resubmission.md#during-the-next-review). Shopify has yet to confirm how it classifies the Cart Transform price under its fee guidance ([1.1.9](shopify-review-resubmission.md#other-review-items)).

**Open issues.**
- Volume prices for companies are not built.
- Renovate's dashboard [#728](https://github.com/optidigi/insignia/issues/728), with a three-day dependency age gate.
- Nine GitHub alerts (three for `css-what`, six for `domutils`) stay until `svgo` and `node-html-parser` update them: they only parse our own files at build time.

All other deferred work is in the [backlog](../backlog/README.md).

**Test stores and test orders stay** (owner, 14 December) on both environments until after the resubmission and its final confirmation. One cleanup follows then; don't uninstall or remove any before it. It covers:
- **Production stores:** `insignia-produsd-1214`, `insignia-prodfresh-1214`, `insignia-review-1220`, `insignia-rv-1221`, `insignia-review-1221b`, `insignia-final-blind-1221`, `insignia-final-nl-1221`, `insignia-final-rv-1221`, `insignia-recheck-rv-1221`, `insignia-recheck-mer-1221`, `insignia-last-rv-1221`, `insignia-last-gbp-1221`, `insignia-prel-gbp-1223`, and the "Philippines" Market added to `insignia-produsd-1214` for a country check.
- **Staging stores:** `insignia-blind-1214`, `insignia-reg-a-1214`, `insignia-reg-e-1214`, `insignia-v992-1214`, `insignia-embed-1214`, `insignia-s8fresh-1214`, `insignia-free958-1214`, `insignia-blind-1221`, `insignia-t2-gbp-1222`, `insignia-t2-jpy-1222`, `insignia-t3-b2b-1222` (its company contact with the owner's mailbox must go in the cleanup too), `insignia-t4-life-1222`, `insignia-t5-review-1222`, `insignia-t7-nl-1222`, `insignia-r4-keep-1222` (uninstalled on 22 December to follow a real erasure), `insignia-r5-review-1222`, `insignia-s2-shop-1222`, `insignia-s3-edit-1222`, `insignia-s4-back-1222`, `insignia-s5-review-1222`, `insignia-r20-home-1222`, `insignia-checks-1224`, `insignia-r21-review-1223` and `insignia-r28-review-1226`.
- **Orders**, with their test uploads, drafts and published test products: every test order on the stores above, on `insignia-hardening-eu-1125` (the EUR/two-Market fixture), `insignia-staging-u8gmwyhx` and `insignia-staging-us-review`.

**Standing owner decisions.**
- Fresh installs, creating and allocating development stores, and complete testing are allowed (#790, 12 December).
- The infra CI runner work is owned by another agent. Don't touch it (12 December).
- Keep the free Pro test plan on `insignia-790-repro-1212`: it costs nothing and keeps Pro features testable in production (14 December).

**After App Store approval.** The [backlog](../backlog/README.md) holds the deferred code work. Outside the code: choose "Make fully visible" for the listing (until then only its direct URL works), add the Dutch listing, ask Partner Support to delete the unused billing event `customized_order_paid`, and let the owner uninstall or delete the November review stores `insignia-demo-20261118`, `insignia-review-20261118-1522` and `insignia-final-20261118-1840`.

### Picking this up

1. **Verify the checkout.** `git fetch origin`, then check branch, `HEAD` and `git status -sb`. Start new work from current `origin/main`; keep unfinished work and other worktrees as they are.
2. **Find undeployed changes.** Staging runs `:main`. Production runs the commit in [Deployed identities](#deployed-identities). `git diff --stat <deployed commit> origin/main -- <service paths> ':!*.md'` lists a service's undeployed code. Storefront and Designer changes also need a Shopify version release.
3. **Read** this section, [known behaviour and limits](#known-behaviour-limits-and-open-follow-ups) and the [checklist](#owneroperator-checklist) rows that your task touches. What the product must do is in the [specification](../specification.md), workflow and permissions in the [operating model](operating-model.md), deploys and migrations in the [runtime README](../../deployment/m5-runtime/README.md).
4. **Try it on the dev host:** `~/insignia-qa/RECIPE.md` (outside the repo) drives the Designer iframe with T3 preview tools; `~/insignia-qa/load/loadtest.mjs` is a small load test with scripted buyers. All browsers on the host share one visitor address, so new buyer sessions count against the limit of 60 per hour. Leave room for others, empty every cart, and place no order unless the task needs one.

## Deployed identities

`Optidigi/infra` (`apps/insignia/`) owns the live Compose file, image pins and environment for both environments. A manual production change records its identities here.

**Production**, host alias `prod`, Compose project `insignia-prod`, `app.insigniacustomizer.com`. Released on 23 December 2026. All six images follow `:stable` at `3ee3ab1da25ed9ad5f90687ff547ffaf1940f035`, tree `1c260b394359bfbfc5ef92ad3a3beba6292f3e01`. [Production tracker](https://github.com/optidigi/infra/commit/69bbb0b7) · [Release workflow](https://github.com/optidigi/insignia/actions/runs/51335066251). A server rollback goes to `c83c37b9` ([digests](../../deployment/m5-runtime/README.md#activate-a-production-shopify-version)), with the same schema, profile and Shopify version. To leave Staging 21b, put the profile and Shopify back on v15; the server images stay. Only after that can the server go further back, to `c9e8f718` (same table). Data is on the encrypted volume at `/srv/data/insignia/prod`.

| Component | Identity | Source |
| --- | --- | --- |
| Shopify Active version | Staging 21b `1308188803073`, profile `prod-staging21b-6dab481b-20261223`, theme source `6dab481b`, `maxLineFlags` 1, sole Active since 10:34 UTC on 23 December. `moduleHash` `14d69da26fc72b6a1f462acf5e38b13b0ba3964c4b97ab1171d89876ad564a22`. All 16 registrations match v15. | [Binding](../../deployment/m5-runtime/prod-staging21b-6dab481b-20261223-release-binding.json), [#1273](https://github.com/optidigi/insignia/pull/1273), [infra #99](https://github.com/optidigi/infra/pull/99) |
| Next Shopify version, inactive | Production Staging 30 `1314793881601`, profile `prod-staging30-ad59f28f-20261228`, created on 28 December. The theme, order card and Functions of Staging 30, `maxLineFlags` 3, without the `read_publications` scope. The 16 registrations match Staging 21b; the order card's is new. | [Binding](../../deployment/m5-runtime/prod-staging30-ad59f28f-20261228-release-binding.json) |
| Shopify rollback | v15 `1305681100801`, profile `prod-staging15-6528984c-20261221`, only while production runs an image that still has that profile, as `3ee3ab1d` does: later images can't sign for its Functions. v14 and older are historical. Versions `1248762724353` and `1308184510465` must never be released. | [Production rollback procedure](../../deployment/m5-runtime/README.md#activate-a-production-shopify-version) |
| Functions | Cart transform module `3426878e…`, cart validation module `6a5496fb…`. Both keep their registrations. | `34019d1b5a61d9e2c9344bba45c21f5510c5d131` |
| Web | `ghcr.io/optidigi/insignia-web@sha256:c8d5804785b319c3918ff6c4ead1f3b28580320ee8972dc5826700da1c7a872a` | `3ee3ab1d` |
| Worker and signer | `ghcr.io/optidigi/insignia-worker@sha256:0b3cb333800f968cfd695753b34fe7e8504e362de80270c8199f5016432f58fb` for both. Automatic shop erasure is enabled. See [production custody](#production-custody) for configuration ownership. | `3ee3ab1d` |
| Verifier | `ghcr.io/optidigi/insignia-verifier@sha256:828734dc5384406c991a51162cd8e03bacd74aec22c1fc1c7809ddc78fa34006`, code manifest `f6e3f207501aeb04029ed496fffbea7520d23a250b80828f04e2ec7becc2e2c3`, profile `prod-staging21b-6dab481b-20261223`. | `3ee3ab1d` |
| Monitor | `heartbeat` and `snapshot` use `ghcr.io/optidigi/insignia-heartbeat@sha256:c3d49f68478a2e6f1c027cf28808b034ed0e2abcce1efe36ae13fa5dbcf2275a`. State is in `/srv/data/insignia/prod/monitor`. | `3ee3ab1d` |
| Host inspector | `insignia-prod-inspector.service` from `ghcr.io/optidigi/insignia-inspector-host@sha256:c291ca9240473a3adfddcf911975adb1b55d6fd762d9fdd81c0f4289b48e7014`, released as `:stable`. Active since 12:46:16 UTC on 23 December from release tree `1c260b39`, zero restarts. | `3ee3ab1d` |
| Database | PostgreSQL 18.7, database and owner `insignia`, container `insignia-prod-db-1`. Application schema 97 through `20261222000500`, queue schema 49 (pg-boss 12.42.1). | [Rollback limits](../../deployment/m5-runtime/README.md#rollback-limits) |
| Marketing site | `insigniacustomizer.com` follows `:stable` through the infra tracker. Image `ghcr.io/optidigi/insignia-site@sha256:61631fe13345a6843e76b9b7c74a740d796c7fc30f05c3974e791b9c431a7b40`. | `3ee3ab1d` |

Only the owner's development and review stores are installed in production, among them the [test stores](#active-assignment).

One infra tracker commit moves the app and site pins together. The infra deploy then runs in order: the app containers, the host inspector (it restarts only when its unit changes, and the unit path names the release's source tree, so every new commit restarts it), then the site. Both trail the web switch by about a minute.

**Staging**, Compose project `insignia-staging`, `app-staging.insigniacustomizer.com`. The server follows `:main` automatically. Application schema 108 through `20261225000500`, queue schema 49. There are no `heartbeat` or `snapshot` containers. The [staging deployment route](../../deployment/m5-runtime/README.md#release-channels) applies pending migrations automatically unless they require manual application.

- **Newest:** Staging 30 `1313831059457`, profile `staging-insignia-staging-30-ad59f28f`, from `ad59f28f`, live since 27 December 21:50 UTC ([infra #118](https://github.com/optidigi/infra/pull/118)). Only the theme differs from Staging 29. [Binding](../../deployment/m5-runtime/insignia-staging-30-ad59f28f-release-binding.json).
- **Before it, and its rollback:** Staging 29 `1313753137153`, profile `staging-insignia-staging-29-409bc3eb` ([infra #117](https://github.com/optidigi/infra/pull/117)), theme and order card from `409bc3eb`. [Binding](../../deployment/m5-runtime/insignia-staging-29-409bc3eb-release-binding.json).
- **Both:** Functions source `f1e6813c`, `maxLineFlags` 3, without the `read_publications` scope. Server images from this binding on no longer have the profiles of Staging 27 and 28.

Long-lived staging development stores: `insignia-staging-us-review` and `insignia-staging-u8gmwyhx`. The test stores are in the [active assignment](#active-assignment).

**Staging boundaries.** The Shopify Admin API IP allowlist stays enforced on staging, as on production; manual Admin calls from the host must use IPv4 ([runtime README](../../deployment/m5-runtime/README.md)).

### Production custody

- Infra holds the live configuration: `apps/insignia/compose.yaml`, `prod.env` and `staging.env`, deployed as Compose project `insignia-<env>`. Secrets are under `/srv/secrets/insignia/<env>` (`app.env`, `files/`), data under `/srv/data/insignia/<env>`. The database and its owner role are `insignia`.
- The encrypted volume holds `postgres/`, `runtime-state/`, `monitor/` and the [artwork inspector's](../../deployment/artwork-inspector/README.md) package.
- The host has no checkout: services use fixed images and packages. Run deployment tools from the canonical checkout ([artifact custody](../../deployment/m5-runtime/README.md#production-artifact-custody)).

## Known behaviour, limits and open follow-ups

**Native coverage gaps.** Not checked on a real store or device: the Shopify app-proxy 429 with `Retry-After`, the storefront Renew action on an expired quote, the phone keyboard with the pinned editor canvas, mobile Products scrolling and visible-tab toast timing. Also German cart messages, because the store that was looked at publishes only English.

**Known behaviour.**
- A refused Free publish still saves the draft first, so `draft_version` advances with no content change.
- `products/delete` rows in `inbox_messages` read `attempts` 0 even once processed: only the purchase runner counts attempts. Read a receipt's `state`.
- A fresh design starts on the product page's selected colour and quantity, only while it is untouched. After "Continue your customization?", Start a new customization keeps the discarded draft's colour. The product form is read by theme convention (`form[action*="/cart/add"] [name=id]`, fallback `?variant=`), so a theme without either starts on the first colour.
- The idle editor polls every 25 seconds within the installation refresh-ahead window. A tab return or poll restart can still make one inline read.
- A store that has yet to record the staff scope grant still uses the shop-wide Admin check for availability, not the Market's. The fallback for a locked channel was never seen working live.
- A restored draft labels its artwork with the translated word for artwork ("Artwork", "Ontwerp", …) instead of the file name. Drafts store IDs only. The same browser tab still knows the name.
- On a same-page reopen, an unapplied Designer quantity edit is kept. After a reload the cart quantity is used.
- Cart replacement adds new lines before removing old ones, so it briefly needs extra stock. After a 422 it falls back to `cart/change.js`. That pairing is heuristic and can still refuse when stock is tight ([spec §8.4](../specification.md#84-acceptance-and-cart-application)).
- Installations from before 19 November 2026 may still hold `read_all_orders`. The active release declares `read_orders` ([review items](shopify-review-resubmission.md#other-review-items)).
- The first publish of a product takes 6.9–9.3 s on production (median, from the click to "Published"); staging is slower.
- While a first publish or **Take off customization** runs, the product page can answer 404 for some seconds, at most about 15 in the tests.
- When Shopify's prices show two rates for one currency, for example during a rate change, shoppers in that currency are asked to try again for up to a minute. The answer is shared for 60 seconds to spare the store's API budget.
- A garment with a price of zero can't confirm an exchange rate, so its rate is accepted unchecked. Refusing it would stop stores that sell a free garment with paid decoration.
- A product with volume prices for a company can't be customized for that company.
- **Buy again** on a past order adds the plain product, without its customization.
- In Shopify's **Edit order**, "+" does nothing on an Insignia line (seen on 26 December); removing units or a line works.
- A merchant's preview photo of 40 to 50 megapixels is refused as unavailable; artwork may have 50.

**Limits.**
- The signer's 120 signatures per minute per shop (burst 60) is the next per-shop throughput cap.
- Emergency revoke needs a staff session in the embedded admin. The signing page locks itself read-only in a browser after one start, so a second run needs another browser profile or cleared site data. An operator-only path without a staff session would need new owner decisions ([runtime README](../../deployment/m5-runtime/README.md#signing-wrapping-key-kek-custody)).
- A new Shopify app version pauses signing only when its Functions' API version or required scopes differ, until the running profile agrees, about a minute ([runtime README](../../deployment/m5-runtime/README.md#signing-pause)).
- The production `snapshot` service logs `heartbeat_snapshot_incomplete`. The backup marker is still an owner item ([checklist](#owneroperator-checklist)). `stalledCount` is 0 since the 19 December erasure.
- With unsaved changes, a clicked link is held, and after Discard the merchant clicks it again. Shopify's App Bridge stops link clicks while its save bar is visible, before the app sees them, so this is the same in every embedded app.
- **A new store's cart Functions fail open until ready ([spec §6.2](../specification.md#62-function-installation-and-projections)).** Both are created without blocking, so ordinary carts work while Shopify has not yet run them. Nothing is signed or published meanwhile: a publish answers `STORE_PREPARING` with the local time to retry. A publish at least 30 minutes after creation turns blocking on; nothing does this in the background. **Remaining risk:** if Shopify still has not run the Functions then, every cart on the store fails until it does.
- **Deleting the chosen product in Shopify frees the Free slot.** The next publish of another product replaces the choice. Only Shopify's "no such product" answer frees it; a failed read keeps it held.
- `outbox_events` rows stay `pending` by design: nothing sends them ([spec §10.3](../specification.md#103-atomicity-and-external-work)). The worker erases their payload once `purge_after` passes, from 15 May 2027 in production and 8 June 2027 on staging.
- The protected VAT installation (`stitchs-vat-verification`) has no stored credential. The worker logs `lifecycle_credential_unavailable` at warn, once per process start and then at most hourly. It stays `UNRESOLVED_NO_RETRY`. Its leftover per-shop uninstall subscription stays by owner decision.
- Rollback limits are in the [runtime README](../../deployment/m5-runtime/README.md#current-state).
- Production artwork bucket `insignia-production` (EU jurisdiction): CORS allows any origin for GET/PUT/HEAD with `Content-Type`; signed URLs authorize each request. Objects under `artwork/quarantine/` are deleted 1 day after upload, and unfinished multipart uploads after 7 days.
- Cloudflare ends TLS for `app.insigniacustomizer.com` at its edge and reaches the host through its tunnel, which carries plain HTTP to Traefik. Infra's Traefik configuration has no certificate resolver (read from the configuration, not on the host; [runtime README](../../deployment/m5-runtime/README.md#cloudflare-only-origin)).

**Dev host.**
- `frontend/designer/scripts/customer-localization-browser-check.mts` fails two tests locally on this host only (Chromium crash or timeout). They pass in CI.
- `/tmp` is a 10 GB tmpfs in RAM, shared by every agent on the host. Point `TMPDIR` for isolated PostgreSQL and test temp directories at a directory under your home.

## Owner/operator checklist

Each row is an open obligation. Private access uses existing verified SSH and custody, or an owner-approved private channel, never chat or Git.

| Item | Next action | Closes with |
| --- | --- | --- |
| Backups | **Before the resubmission.** The [privacy page](../../apps/site/public/privacy.html), the [terms](../../apps/site/public/terms.html) and the saved answers to Shopify's protected customer data questions say that encrypted backups exist. No backup job runs yet. **Owner:** one shared backup system for every app on the server, which does [this for Insignia](#what-the-shared-backup-must-do). | The monitor's backup signal reads `ok` (`unknown` until the first marker), and one complete restore from the other server, database and artwork, has passed: at most 24 hours of data lost, back within 4 hours. |
| Before the first real merchant | **Owner:** backups (above), secret rotation and the inspector restart decision. The Stitchs and Superfunny pilot waits for these. | Owner confirmation. |
| Monitoring alerts | **Owner:** confirm the alert mails reach `insignia@optidigi.nl`. | Owner confirmation. |
| Reboot recovery | **Owner go, operator:** a second reboot drill. The first (16 Nov) found the database IP clash that was fixed by moving it to `10.0.7.250`. | All containers, the inspector and the database return after reboot. |
| VAT uninstall/privacy | **Owner/native operator:** reconcile the original VAT dispatch (`998524223812`, generation 1) through actual provider state and genuine callback evidence. It stays **UNRESOLVED_NO_RETRY**: no retry, reinstall or fabricated callback. | Actual settlement plus qualified erasure and reinstall fencing. [Record](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/delivery/evidence/technical-merchant-completion/NATIVE.json), [lifecycle runbook](../../deployment/lifecycle/README.md). |
| Merchant UI and Designer visual acceptance | **Agent:** support review of the deployed UI on wide and narrow screens. **Owner:** accept the native admin and Designer UI. | Explicit owner acceptance of real screens. |
| Paid billing evidence | Free, Standard and Pro are live. Plan changes passed at no charge on development stores. | A paid invoice. See [other review items](shopify-review-resubmission.md#other-review-items). |
| GitHub Actions billing for `Optidigi/infra` | Deferred by the owner. | Owner decision. |
| Overdue development retention | **Retention operator:** verify and record closure of the [expired development captures and records](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/delivery-2026-11-12-to-2026-12-09.md#time-bound-retention-and-private-custody-deadlines-passed), or **owner:** close it. Deleting the encrypted dev database dump in `~/.local/share/insignia/archive-20261116/` on prod is the owner's call; it also holds the protected VAT installation record. These records authorize no new deletion. | Recorded closure per record, or the owner's closure. |
| Merchant rollout — not approved | **Engineering lead:** decide on rollout, with a recorded basis, after the applicable gates close. **Agent/operator:** verify the exact source, artifacts, configuration and installations first. | A recorded decision. Native smoke tests and internal review are not rollout approval. |

### What the shared backup must do

Insignia has no backup tool of its own (owner, 27 December 2026). The shared system must:

1. **Save the database as a dump** (`pg_dump -Fc` of `insignia-prod-db-1`), never as a copy of the files of a running database, and its roles with `pg_dumpall --roles-only`: a dump doesn't restore on a new server without them.
2. **Save the artwork too, after the database,** so that every file the dump names is in the backup. It isn't on the server but in Cloudflare R2: bucket `insignia-production`, prefix `artwork`. Use a credential that can only read.
3. **Keep the promise of the privacy page:** daily, encrypted, deleted after at most 7 days, on a separate server that Optidigi owns and operates in the Netherlands. After a restore, everything erased or expired since the backup is removed again before Insignia opens ([database restore](../../deployment/m5-runtime/database-restore/README.md)).
4. **Leave two keys out:** `/root/insignia-luks.key` and `/srv/secrets/insignia/prod/files/signing-wrap-keys.json`. Keep them somewhere else, apart from the backups.
5. **Report each verified backup** in the [marker file](../../deployment/alerts/README.md#backup-marker) that the monitor reads.
