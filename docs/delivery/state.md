# Current state and owner/operator checklist

This file owns current status, deployed identities, known limits and open owner/operator actions. Permissions and standing approvals are in the [operating model](operating-model.md#effective-resource-scope).

## Active assignment

Updated 29 December 2026.

**Two production releases before the resubmission** (owner, 25 and 28 December). There is no staging environment (owner, 29 December): [how changes are checked now](operating-model.md#work-in-verifiable-increments).

1. **The hardening round, with company prices: live** since 01:19 UTC on 29 December ([deployed identities](#deployed-identities)). The store checks after it passed on `insignia-prodfresh-1214` and `insignia-hardening-eu-1125`: two paid EUR test orders, equal amounts in the Designer, cart and checkout for EUR, USD and Canada, the merchant screens, ordering at phone size, the Dutch sticky bar text (#1488) and a variant that a Market doesn't sell (#1414).
2. **Next: usage statistics, error reports, features per store and the owners' dashboard**, all on `main`. Production has none of them: its [PostHog settings](../../deployment/m5-runtime/README.md#worker-switches-and-triage) are empty and its [dashboard](../../deployment/m5-runtime/README.md#owners-dashboard) is off. The Designer's part needs the new Shopify version `1316048896001`, which exists and is inactive ([binding](../../deployment/m5-runtime/prod-release31-1e5940e4-20261229-release-binding.json)). Before production: every installed store must still be ours, or its owner gets 30 days' notice of the new terms, and the "last updated" dates of the privacy page and terms become the release day.
3. **Owner: the resubmission.** Do the owner's steps of the [Shopify review checklist](shopify-review-resubmission.md), and set up the [backups](#what-the-shared-backup-must-do) before it: the public pages and the answers to Shopify already say that they exist. There is no deadline; the last resubmission was on 30 November.

**Optidigi-AK owns** issue [#1428](https://github.com/optidigi/insignia/issues/1428). Both of its parts are merged; closing it is theirs.

The [engineering lead decides](operating-model.md#effective-resource-scope) everything except the resubmission and [visible changes](operating-model.md#ui-state-and-effects), within the limits listed there. Checklist rows that name the owner need the owner's access, custody or acceptance.

**Unverified.**
- **Company buyers:** any company order on production, a visitor's cart that is taken into a company login, and whether staff also need the extra step for a submitted draft within its signed days.
- **Preview in store:** Safari, Firefox and the Shopify mobile app.
- **Reviewer access (4.5.4, 4.5.5):** opening the Shopify admin with a reviewer's own login.
- **Artwork chooser (2.1.1):** the native Safari file panel on macOS and iOS. The owner chose to skip it unless a Mac or iPhone check becomes available. The [WebKit check](shopify-review-resubmission.md#what-the-last-reviewer-found) passed.
- **Translations:** no native speaker has read the newest German, French, Spanish and Italian texts.
- **Accessibility:** NVDA, JAWS and VoiceOver, and any screen reader inside a real store. Orca was run against local pages on 20 December; where the focus goes during an upload and after Open request changed after that. Also a configured sold-out product and missing variant-cell descriptions in a live store.

### Faults on production

Found by the store checks of 29 December; the fixes go into the next release. Remove a line once its fix is live and seen working.
- **Method price:** when a product with its own price is set to follow a method price of the same amount, the editor says "Published" although it still needs a publish. Until someone publishes, the shop doesn't follow new method prices (fix merged: [#1527](https://github.com/optidigi/insignia/pull/1527)).
- **Photo deletion:** a photo that storage refused to delete once is never deleted again (fix merged: [#1523](https://github.com/optidigi/insignia/pull/1523)). One test photo is stuck since 28 December, and the monitor mails about it every six hours.
- **Horizon's sticky bar:** on phones the button text is cut off, and "Customization unavailable" squeezes the bar (fix merged: [#1525](https://github.com/optidigi/insignia/pull/1525)).

### Open checks

Merged changes that were not seen working yet. Remove a line once it is done.

**On our own test store in production:**
- [#1340](https://github.com/optidigi/insignia/pull/1340): the shipping words of Orders and of Shopify's own list are the same in Dutch, and for a Scheduled order. Unfulfilled and In progress matched in English.

**On our own test store in production, right after the release with statistics and the dashboard, and before the first real merchant.** The crash list and the deletion need one PostHog key for production from the owner.
- **Owners' dashboard:** an owner's first login. Look at its screens and changes before that, locally with sample data (`corepack pnpm dev:dashboard`).
- **PostHog:** the crash list in the dashboard, the deletion of a store's data, and the Designer's reports.

**Needs the owner:**
- **A real iPhone and Android phone:** choosing artwork opens at once and lands on the chosen position ([#1339](https://github.com/optidigi/insignia/pull/1339)); closing the Designer and leaving at once keeps the design ([#1351](https://github.com/optidigi/insignia/pull/1351)); the row of sides slides ([#1372](https://github.com/optidigi/insignia/pull/1372)). In the Shopify app: Orders and Products show blocks ([#1358](https://github.com/optidigi/insignia/pull/1358)), a change made elsewhere appears on the order page ([#1343](https://github.com/optidigi/insignia/pull/1343)), and a tap on a problem mark opens the settings ([#1385](https://github.com/optidigi/insignia/issues/1385)).
- **Staff logins:** with full rights, with orders and product view, and with orders only ([#1311](https://github.com/optidigi/insignia/pull/1311)); the card on Shopify's order page without owner rights ([#1424](https://github.com/optidigi/insignia/pull/1424)).
- **Paper:** a production sheet with "Hold" and one with "Low resolution" ([#1380](https://github.com/optidigi/insignia/issues/1380), [#1409](https://github.com/optidigi/insignia/pull/1409)).
- **The order note** that a production sheet shows (#1380), before the resubmission: check that the privacy answers saved at Shopify cover it. The privacy page names it.

**Next Shopify review.** Watch purchase discovery [as described](shopify-review-resubmission.md#during-the-next-review). Shopify has yet to confirm how it classifies the Cart Transform price under its fee guidance ([1.1.9](shopify-review-resubmission.md#other-review-items)).

**Open issues.**
- Volume prices for companies are not built.
- Renovate's dashboard [#728](https://github.com/optidigi/insignia/issues/728), with a three-day dependency age gate.
- Nine GitHub alerts (three for `css-what`, six for `domutils`) stay until `svgo` and `node-html-parser` update them: they only parse our own files at build time.

All other deferred work is in the [backlog](../backlog/README.md).

**Test stores and test orders stay** (owner, 14 December), of both apps, until after the resubmission and its final confirmation. One cleanup follows then; don't uninstall or remove any before it. It covers:
- **Production stores:** `insignia-produsd-1214`, `insignia-prodfresh-1214`, `insignia-review-1220`, `insignia-rv-1221`, `insignia-review-1221b`, `insignia-final-blind-1221`, `insignia-final-nl-1221`, `insignia-final-rv-1221`, `insignia-recheck-rv-1221`, `insignia-recheck-mer-1221`, `insignia-last-rv-1221`, `insignia-last-gbp-1221`, `insignia-prel-gbp-1223`, and the "Philippines" Market added to `insignia-produsd-1214` for a country check.
- **Test app stores:** `insignia-staging-us-review`, `insignia-staging-u8gmwyhx`, `insignia-blind-1214`, `insignia-reg-a-1214`, `insignia-reg-e-1214`, `insignia-v992-1214`, `insignia-embed-1214`, `insignia-s8fresh-1214`, `insignia-free958-1214`, `insignia-blind-1221`, `insignia-t2-gbp-1222`, `insignia-t2-jpy-1222`, `insignia-t3-b2b-1222` (its company contact with the owner's mailbox must go in the cleanup too), `insignia-t4-life-1222`, `insignia-t5-review-1222`, `insignia-t7-nl-1222`, `insignia-r4-keep-1222` (uninstalled on 22 December to follow a real erasure), `insignia-r5-review-1222`, `insignia-s2-shop-1222`, `insignia-s3-edit-1222`, `insignia-s4-back-1222`, `insignia-s5-review-1222`, `insignia-r20-home-1222`, `insignia-checks-1224`, `insignia-r21-review-1223` and `insignia-r28-review-1226`.
- **Orders**, with their drafts, published test products and, in production, test uploads: every test order on the stores above, on `insignia-hardening-eu-1125` (the EUR/two-Market fixture), `insignia-staging-u8gmwyhx` and `insignia-staging-us-review`.

**Standing owner decisions.**
- Fresh installs, creating and allocating development stores, and complete testing are allowed (#790, 12 December).
- The infra CI runner work is owned by another agent. Don't touch it (12 December).
- Keep the free Pro test plan on `insignia-790-repro-1212`: it costs nothing and keeps Pro features testable in production (14 December).

**After App Store approval.** The [backlog](../backlog/README.md) holds the deferred code work. Outside the code: choose "Make fully visible" for the listing (until then only its direct URL works), add the Dutch listing, ask Partner Support to delete the unused billing event `customized_order_paid`, and let the owner uninstall or delete the November review stores `insignia-demo-20261118`, `insignia-review-20261118-1522` and `insignia-final-20261118-1840`.

### Picking this up

1. **Verify the checkout.** `git fetch origin`, then check branch, `HEAD` and `git status -sb`. Start new work from current `origin/main`; keep unfinished work and other worktrees as they are.
2. **Find undeployed changes.** Production runs the commit in [Deployed identities](#deployed-identities). `git diff --stat <deployed commit> origin/main -- <service paths> ':!*.md'` lists a service's undeployed code. Storefront and Designer changes also need a Shopify version release.
3. **Read** this section, [known behaviour and limits](#known-behaviour-limits-and-open-follow-ups) and the [checklist](#owneroperator-checklist) rows that your task touches. What the product must do is in the [specification](../specification.md), workflow and permissions in the [operating model](operating-model.md), deploys and migrations in the [runtime README](../../deployment/m5-runtime/README.md).
4. **Try it on the dev host:** `~/insignia-qa/RECIPE.md` (outside the repo) drives the Designer iframe with T3 preview tools; `~/insignia-qa/load/loadtest.mjs` is a small load test with scripted buyers. All browsers on the host share one visitor address, so new buyer sessions count against the limit of 60 per hour. Leave room for others, empty every cart, and place no order unless the task needs one.

## Deployed identities

`Optidigi/infra` (`apps/insignia/`) owns the live Compose file, image pins and settings. A manual production change records its identities here.

**Production**, host alias `prod`, Compose project `insignia-prod`, `app.insigniacustomizer.com`. Released on 29 December 2026. All images follow `:stable` at `f80eeaa3a9ee343f66af8c839109cd29b1a0be33`, tree `5be489fb1c7644bc62f67eef3caaa6430b65c989`. [Production tracker](https://github.com/optidigi/infra/commit/4bf434b5) · [Release workflow](https://github.com/optidigi/insignia/actions/runs/52422018963). There is [no server rollback](../../deployment/m5-runtime/README.md#rollback-limits) now: fix forward. Automatic weekday releases are [paused](../../deployment/m5-runtime/README.md#release-channels) until someone releases the newest `main`. Data is on the encrypted volume at `/srv/data/insignia/prod`.

| Component | Identity | Source |
| --- | --- | --- |
| Shopify Active version | Production Staging 30 `1314793881601`, profile `prod-staging30-ad59f28f-20261228`, theme and order card source `ad59f28f`, `maxLineFlags` 3, without the `read_publications` scope. Sole Active since 01:17 UTC on 29 December; web has run its profile since 01:19 UTC. `moduleHash` `928e8bc972ce061496b47eb29edd921c7dc62d4b11e038d9fa26e52676324e0b`. | [Binding](../../deployment/m5-runtime/prod-staging30-ad59f28f-20261228-release-binding.json), [infra #141](https://github.com/optidigi/infra/pull/141) |
| Shopify rollback | Staging 21b `1308188803073`, profile `prod-staging21b-6dab481b-20261223`, `maxLineFlags` 1. v15 and older are historical. Versions `1248762724353` and `1308184510465` must never be released. | [Production rollback procedure](../../deployment/m5-runtime/README.md#activate-a-production-shopify-version) |
| Functions | Cart transform module `019b968e…`, cart validation module `253bfdf2…`. Both keep their registrations. | `f1e6813cfb70feebec850fe53e93e1a5c87144c8` |
| Web | `ghcr.io/optidigi/insignia-web@sha256:774dd2c6b796469cf4dd9ed00712067d6f37ac8253726231e3c714702c7bb804` | `f80eeaa3` |
| Worker and signer | `ghcr.io/optidigi/insignia-worker@sha256:912256b0944d605d4337ba7e15e5076b1c2927e2ab550451e39caecc91ae18ff` for both. Automatic shop erasure is enabled. See [production custody](#production-custody) for configuration ownership. | `f80eeaa3` |
| Monitor | `heartbeat` and `snapshot` use `ghcr.io/optidigi/insignia-heartbeat@sha256:dc35d91d0df037a95826316b4d1380131a1493c11b5f5751377683d0e021c6ca`. State is in `/srv/data/insignia/prod/monitor`. | `f80eeaa3` |
| Host inspector | `insignia-prod-inspector.service` from `ghcr.io/optidigi/insignia-inspector-host@sha256:5309e01b74090f1d4ae143af33e4018c36999e7009611f3a8f6cdf7f4351c571`, active since 01:09 UTC on 29 December. | `f80eeaa3` |
| Database | PostgreSQL 18.7, database and owner `insignia`, container `insignia-prod-db-1`. Application schema 108 through `20261225000500`, queue schema 49 (pg-boss 12.42.1). | [Rollback limits](../../deployment/m5-runtime/README.md#rollback-limits) |
| Marketing site | `insigniacustomizer.com` follows `:stable` through the infra tracker. Image `ghcr.io/optidigi/insignia-site@sha256:709907d09667c0f2b858e4c63e84bc3f27a3ba1f28d9f81c54dce0c3726aef11`. | `f80eeaa3` |

Only the owner's development and review stores are installed in production, among them the [test stores](#active-assignment).

One infra tracker commit moves the app and site pins together. The infra deploy then runs in order: the app containers, the host inspector (it restarts only when its unit changes, and the unit path names the release's source tree, so every new commit restarts it), then the site. Both trail the web switch by about a minute.

**The Shopify test app**, Insignia Staging (client `10e4569ab23b399437095bed15d68842`), stays with its test stores and orders until after the resubmission. There is no staging environment any more, so no server is behind it:

- **Active version:** Staging 30 `1313831059457`, profile `staging-insignia-staging-30-ad59f28f`, Functions source `f1e6813c`, `maxLineFlags` 3. [Binding](../../deployment/m5-runtime/insignia-staging-30-ad59f28f-release-binding.json).
- **In its stores** the Insignia pages and the **Customize** buttons don't work. The test orders stay in Shopify, but their designs and print files are gone.

### Production custody

- Infra holds the live configuration: `apps/insignia/compose.yaml` and `prod.env`, deployed as Compose project `insignia-prod`. Secrets are under `/srv/secrets/insignia/prod` (`app.env`, `files/`), data under `/srv/data/insignia/prod`. The database and its owner role are `insignia`.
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
- The first publish of a product takes 6.9–9.3 s on production (median, from the click to "Published").
- While a first publish or **Take off customization** runs, the product page can answer 404 for some seconds, at most about 15 in the tests.
- When Shopify's prices show two rates for one currency, for example during a rate change, shoppers in that currency are asked to try again for up to a minute. The answer is shared for 60 seconds to spare the store's API budget.
- A garment with a price of zero can't confirm an exchange rate, so its rate is accepted unchecked. Refusing it would stop stores that sell a free garment with paid decoration.
- A product with volume prices for a company can't be customized for that company.
- Just after a cart's last valid day, Shopify can still show its saved price, so the first visit to the cart says nothing. Checkout refuses, and the next visit to the cart renews the prices.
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
- `outbox_events` rows stay `pending` by design: nothing sends them ([spec §10.3](../specification.md#103-atomicity-and-external-work)). The worker erases their payload once `purge_after` passes, from 15 May 2027.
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
| Release leftovers | **Operator:** merge [infra #144](https://github.com/optidigi/infra/pull/144), then drop the old database alias ([backlog](../backlog/README.md)). **Owner go:** delete what infra [#120](https://github.com/optidigi/infra/pull/120) and #144 list as left on the server. | Both are gone. |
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
