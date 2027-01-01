# Current state and owner/operator checklist

This file owns current status, deployed identities, known limits and open owner/operator actions. Permissions and standing approvals are in the [operating model](operating-model.md#effective-resource-scope).

## Active assignment

Updated 1 January 2027.

**Production releases before the resubmission** (owner, 25 December to 1 January). There is no staging environment (owner, 29 December): [how changes are checked now](operating-model.md#work-in-verifiable-increments).

1. **The hardening round, with company prices: live** since 01:19 UTC on 29 December.
2. **Usage statistics, error reports, features per store and the owners' dashboard: live** since 10:51 UTC on 29 December ([deployed identities](#deployed-identities)). Checked in our own stores: two paid EUR test orders with equal amounts in the Designer, cart, checkout and confirmation, signing in a USD and a EUR store, two publishes, the merchant screens, and the first events in PostHog, all marked as a test store. The dashboard's Analytics page and the errors in plain words, there and in the mails, followed at 18:06 UTC the same day. Separate Live and Test views, and test stores as Shopify knows them, followed at 20:26 UTC: Shopify confirmed one of our stores as a development store when it opened the app. The new marketing site followed at 01:20 UTC on 30 December, and the dashboard's new shape at 02:07 UTC.
3. **Staff see only what their Shopify permissions let them use, and events carry the store's features: live** since 18:18 UTC on 30 December. Checked in our own stores: the merchant screens, and an upload, quantities, cart and checkout at the quoted total in a USD and a EUR store. A limited employee was checked too: publishing without "Manage settings", the menu, the notice, **Check access** and the card on Shopify's order page. For up to 5 minutes after a permission is taken away, a page can say that it couldn't be loaded instead of naming the permission; Shopify refuses the data at once. Smaller releases for the privacy page, the landing page, errors and features for a share of stores followed until 00:12 UTC on 31 December. No feature has gone to a share yet.
4. **The owners' dashboard with Analytics, groups of stores and a pause for features: live** since 13:22 UTC on 31 December, with migration 121. Checked: the reads of its own database role and of PostHog, and opening the Designer in a USD store. Not checked: Safari, Firefox and a screen reader.
5. **The landing page with the full Designer, animation, features table and new questions: live** since 16:50 UTC on 31 December; prices per 30 days and a shorter, closed features table followed at 17:51 UTC, and a demo of the product editor with the part about large orders on the help page at 20:53 UTC. Checked in Chromium at phone and desktop size in both languages, and opening and leaving the Designer in a USD store.
6. **Larger orders, 64 customized lines of 500,000 pieces each: live** since 01:17 UTC on 1 January, with migration 122 and a new Shopify version. Checked in a USD and a EUR store: two carts with a line of 10,001 pieces were refused before the new version and accepted after it at the expected totals; 64 lines were paid as a test order in each, with the right total, order page, sheets and ZIP; line 65 gets the message in Quantities; 500,000 pieces reach checkout. Four small fixes followed that day. What is left is in the [backlog](../backlog/README.md#larger-orders).
7. **The owners' dashboard in plain words, and our mark for test stores also on stores that left: live** since 02:21 UTC on 1 January. The mails say the same words.
8. **The website's menu: live** since 12:49 UTC on 1 January. Visitors choose a demo in it, and the bar stays in view.
9. **Statistics of our website, its cookie question and the dashboard's Website page: live** since 13:41 UTC on 1 January, with migration 123. Checked on the live site at phone and desktop size: nothing goes to PostHog before a yes or after a no; with Statistics alone it gets no campaign; it gets a country and city and no IP address; a recording showed neither the visitor's own logo nor a name typed in the editor demo. About ten of that day's visits are ours. Not checked: Safari and a screen reader.
10. **The website's shared buttons and new cookie window: live** since 15:34 UTC on 1 January. Its own page for an address that doesn't exist followed at 17:27 UTC.
11. **More numbers about how Insignia is used: live** since 17:31 UTC on 1 January, with migration 124 and a new Shopify version. We count what shoppers use in the Designer, what merchants use in the app, and how often an error really happens. A mail warns us when statistics stop arriving, or when shoppers get stuck in the Designer. Checked in a USD and a EUR store: a cart from before the new version still works, and the Designer, cart and checkout show the same totals. No order was placed. A real pulse reached the mail Worker.
12. **The dashboard's Analytics in four parts, with the income over time and why stores left: live** since 18:08 UTC on 1 January. History starts that day. A real uninstall stored its reason within a minute. The corrections from a complete review of all this followed at 19:03 UTC, with migration 125: among them, the monitor now warns when a website visitor isn't deleted in time, and a shopper can try again while the store's token is being refreshed. Not checked: the phone's row of numbers on a real iPhone.
13. **Is everything counted that we mean to count: tested for real** on 1 January between 20:18 and 21:36 UTC, on the website and in two of our own stores. All events that could be caused arrived in PostHog, with one exception: of a downloaded file PostHog couldn't read which one it was. That, the photo in **Copy setup to products** and the words of a preview were corrected at 23:35 UTC. The dashboard also has "All time" since 20:11 UTC. Not caused: a full Free plan, demos that fail to load, and visits from search, AI and social media. [`usage-arrivals.mts`](../../apps/dashboard/scripts/usage-arrivals.mts) shows at any time what arrived.
14. **Owner: the resubmission.** Finish the [Shopify review checklist](shopify-review-resubmission.md). There is no deadline; the last resubmission was on 30 November.

The [engineering lead decides](operating-model.md#effective-resource-scope) everything except the resubmission and [visible changes](operating-model.md#ui-state-and-effects), within the limits listed there. Checklist rows that name the owner need the owner's access, custody or acceptance.

**Unverified.**
- **Company buyers:** any company order on production, a visitor's cart that is taken into a company login, and whether staff also need the extra step for a submitted draft within its signed days.
- **Preview in store:** Safari, Firefox and the Shopify mobile app.
- **Reviewer access (4.5.4, 4.5.5):** opening the Shopify admin with a reviewer's own login.
- **Artwork chooser (2.1.1):** the native Safari file panel on macOS and iOS. The owner chose to skip it unless a Mac or iPhone check becomes available. The [WebKit check](shopify-review-resubmission.md#what-the-last-reviewer-found) passed.
- **Translations:** no native speaker has read the newest German, French, Spanish and Italian texts.
- **Accessibility:** NVDA, JAWS and VoiceOver, and any screen reader inside a real store. Orca was run against local pages on 20 December; where the focus goes during an upload and after Open request changed after that. Also a configured sold-out product and missing variant-cell descriptions in a live store.

### Open checks

Merged changes that were not seen working yet. Remove a line once it is done.

**Before the first real merchant, on our own test stores in production:**
- **Deleting a store's data, also at PostHog:** `insignia-erase-1230` installed and uninstalled the app on 30 December at 12:54 UTC. Expected: Shopify's `shop/redact` around 1 January, our request to PostHog a day later, and the store's events gone around 11 January.
- **Deleting website visitors who withdrew:** eleven test visitors withdrew on 1 January between 13:41 and 14:27 UTC. Expected: the worker has PostHog delete them a day later, and every row in `site_visitors` has `deleted_at`.

- **What shoppers do in the Designer, per day:** the totals of 1 January of `insignia-hardening-eu-1125` and `insignia-790-repro-1212` reach PostHog on 2 January and match what the test round did.

**Needs the owner:**
- **Owners' dashboard:** each owner logs in once and sees "Production" and no merchants, and our own stores under Test.

**Next Shopify review.** Watch purchase discovery [as described](shopify-review-resubmission.md#during-the-next-review). Shopify has yet to confirm how it classifies the Cart Transform price under its fee guidance ([1.1.9](shopify-review-resubmission.md#other-review-items)).

**Open issues.**
- Volume prices for companies are not built.
- Renovate's dashboard [#728](https://github.com/optidigi/insignia/issues/728), with a three-day dependency age gate.
- Nine GitHub alerts (three for `css-what`, six for `domutils`) stay until `svgo` and `node-html-parser` update them: they only parse our own files at build time.

All other deferred work is in the [backlog](../backlog/README.md).

**Test stores and test orders stay** (owner, 14 December), of both apps, until after the resubmission and its final confirmation. One cleanup follows then; don't uninstall or remove any before it. It covers:
- **Production stores:** `insignia-produsd-1214`, `insignia-prodfresh-1214`, `insignia-review-1220`, `insignia-rv-1221`, `insignia-review-1221b`, `insignia-final-blind-1221`, `insignia-final-nl-1221`, `insignia-final-rv-1221`, `insignia-recheck-rv-1221`, `insignia-recheck-mer-1221`, `insignia-last-rv-1221`, `insignia-last-gbp-1221`, `insignia-prel-gbp-1223`, `insignia-review-1229`, `insignia-erase-1230` (uninstalled on 30 December to follow a real erasure), `insignia-limits-probe` (installed and uninstalled on 1 January to read a reason), `insignia-790-repro-1212` (Pro; its test payment was turned on with the owner's yes for test order #1001 of 1 January, an order with artwork to follow), `insignia-demo-20261118` (the App Store pictures and video, with test order #1004 of 30 December) and the "Philippines" Market added to `insignia-produsd-1214` for a country check.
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

**Production**, host alias `prod`, Compose project `insignia-prod`, `app.insigniacustomizer.com`. Released on 1 January 2027. All images follow `:stable` at `cddf4ee66c7a345b562ecfc6ea9ca6687d45bdcc`, tree `e332d45bca2e8a0b943838cb765c25999cd32d73`. [Production tracker](https://github.com/optidigi/infra/commit/961cff21) · [Release workflow](https://github.com/optidigi/insignia/actions/runs/53216375935). The server can go back to `5ab15465`, and to `5a8326e2` under the previous profile ([what then changes](../../deployment/m5-runtime/README.md#rollback-limits)). Automatic weekday releases are [on](../../deployment/m5-runtime/README.md#release-channels). Data is on the encrypted volume at `/srv/data/insignia/prod`.

| Component | Identity | Source |
| --- | --- | --- |
| Shopify Active version | `1320695103489`, profile `prod-release55-f5de6c5c-20270101`, source `f5de6c5c`, `maxLineFlags` 3, `maxLines` 64. Sole Active since 17:30 UTC on 1 January; web and worker have run its profile since 17:31 UTC. `moduleHash` `48e981d626df2851637008ad1960c940ade448aebed260b9150985300e51430d`. | [Binding](../../deployment/m5-runtime/prod-release55-f5de6c5c-20270101-release-binding.json), [infra #167](https://github.com/optidigi/infra/pull/167) |
| Shopify rollback | Production release 47 `1320150761473`, profile `prod-release47-15a81e94-20270101`, with the same Functions and limits. Further back: release 37 `1318411436033`, whose Functions read 32 lines and 10,000 customized items. Older versions are historical. Versions `1248762724353` and `1308184510465` must never be released. | [Production rollback procedure](../../deployment/m5-runtime/README.md#activate-a-production-shopify-version) |
| Functions | Cart transform module `78ad9095…`, cart validation module `88b8a9ea…`. Both keep their registrations. | `4cfe9c8d46dba107539ed5ab331c8d707e0bf06d` |
| Web | `ghcr.io/optidigi/insignia-web@sha256:cad66b693adac9e57b39b39b948f5578bc46de1e47fa905a4a7aeebbc772d107` | `cddf4ee6` |
| Worker and signer | `ghcr.io/optidigi/insignia-worker@sha256:cfb6dbaafa8677b606760ce0246ba5ff734052ec05457ebb665584005921a74d` for both. Automatic shop erasure is enabled. See [production custody](#production-custody) for configuration ownership. | `cddf4ee6` |
| Monitor | `heartbeat` and `snapshot` use `ghcr.io/optidigi/insignia-heartbeat@sha256:b86aa35da556d48b2fb3996fcf385851bfedaa02e7ceb26f59540585b9ae5f58`. It also reports trouble with Shopify. State is in `/srv/data/insignia/prod/monitor`. The Cloudflare Worker `insignia-alerts` that mails runs version `059b8aed`. [Don't put an older one back](../../deployment/alerts/README.md#a-pulse-through-posthog). | `cddf4ee6` |
| Host inspector | `insignia-prod-inspector.service` from `ghcr.io/optidigi/insignia-inspector-host@sha256:f21febfe6539915c86ac76b38950026cb2b04d5d2ce1d80d193e80e029060ec8`, active since 23:35 UTC on 1 January. | `cddf4ee6` |
| Owners' dashboard | `insignia-prod-dashboard-1` from the web image, `dashboard.insigniacustomizer.com` behind Cloudflare Access. | [infra #146](https://github.com/optidigi/infra/pull/146) |
| PostHog | EU, organization Insignia, with two projects: App (389261), on since 10:51 UTC on 29 December, and Website (429066), on since 13:41 UTC on 1 January. One server key reads and deletes in both. | [infra #149](https://github.com/optidigi/infra/pull/149), [#166](https://github.com/optidigi/infra/pull/166) |
| Database | PostgreSQL 18.7, database and owner `insignia`, container `insignia-prod-db-1`. Application schema 125 through `20270101000300`, queue schema 49 (pg-boss 12.42.1). | [Rollback limits](../../deployment/m5-runtime/README.md#rollback-limits) |
| Marketing site | `insigniacustomizer.com` follows `:stable` through the infra tracker. Image `ghcr.io/optidigi/insignia-site@sha256:51fce88fa97bcff83d3a95c7df6a192e514daf84a6d05d60f8d8251cbad70d59`. `POST /api/site/events` and `/api/site/choice` go to the web container; Cloudflare allows 30 choices per 10 seconds from one address. The statistics are on through the repository variable `PUBLIC_STATISTICS_KEY` ([turning them off](../../deployment/m5-runtime/README.md#the-websites-statistics-off-or-an-older-worker)). | `cddf4ee6` |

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
| Before the first real merchant | **Owner:** secret rotation (the database passwords of `insignia_signer` and `insignia_dashboard` were replaced on 30 December, [infra #163](https://github.com/optidigi/infra/pull/163)) and the inspector restart decision. The Stitchs and Superfunny pilot waits for these. | Owner confirmation. |
| Reboot recovery | **Owner go, operator:** a second reboot drill. The first (16 Nov) found the database IP clash that was fixed by moving it to `10.0.7.250`. | All containers, the inspector and the database return after reboot. |
| VAT uninstall/privacy | **Owner/native operator:** reconcile the original VAT dispatch (`998524223812`, generation 1) through actual provider state and genuine callback evidence. It stays **UNRESOLVED_NO_RETRY**: no retry, reinstall or fabricated callback. | Actual settlement plus qualified erasure and reinstall fencing. [Record](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/delivery/evidence/technical-merchant-completion/NATIVE.json), [lifecycle runbook](../../deployment/lifecycle/README.md). |
| Merchant UI and Designer visual acceptance | **Agent:** support review of the deployed UI on wide and narrow screens. **Owner:** accept the native admin and Designer UI. | Explicit owner acceptance of real screens. |
| Paid billing evidence | Free, Standard and Pro are live. Plan changes passed at no charge on development stores. | A paid invoice. See [other review items](shopify-review-resubmission.md#other-review-items). |
| GitHub Actions billing for `Optidigi/infra` | Deferred by the owner. | Owner decision. |
| Overdue development retention | **Retention operator:** verify and record closure of the [expired development captures and records](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/delivery-2026-11-12-to-2026-12-09.md#time-bound-retention-and-private-custody-deadlines-passed), or **owner:** close it. Deleting the encrypted dev database dump in `~/.local/share/insignia/archive-20261116/` on prod is the owner's call; it also holds the protected VAT installation record. These records authorize no new deletion. | Recorded closure per record, or the owner's closure. |
| Merchant rollout — not approved | **Engineering lead:** decide on rollout, with a recorded basis, after the applicable gates close. **Agent/operator:** verify the exact source, artifacts, configuration and installations first. | A recorded decision. Native smoke tests and internal review are not rollout approval. |

### The nightly backup

Insignia has no backup tool of its own (owner, 27 December 2026). [Infra's shared backup](https://github.com/Optidigi/infra#backups) includes it since 29 December: every night at 02:30 server time, encrypted, in a private R2 bucket in the EU, and the newest one also on the server. [Open or restore one](../../deployment/m5-runtime/database-restore/README.md#1-choose-the-copy).

- **In it:** a dump of the database, its roles, and the artwork (bucket `insignia-production`, prefix `artwork`), read after the dump so that every file the dump names is there.
- **Never in it:** the deploy snapshots, `/root/insignia-luks.key` and `/srv/secrets/insignia/prod/files/signing-wrap-keys.json`. Infra's repository holds the last one, encrypted.
- **Deadline:** every copy is gone after at most 7 days, as the [privacy page](../../apps/site/src/pages/privacy.astro) promises. Deploy snapshots go after 6 days.
- **Watched:** the job reports each good backup in the [marker file](../../deployment/alerts/README.md#backup-marker). Without a new one for 26 hours the monitor mails.
- **Tested on 29 December:** the first backup, downloaded from R2, loaded in 5 seconds. All 95 tables, 5,274 rows and 10 roles equalled production, and all 504 artwork files were there.
