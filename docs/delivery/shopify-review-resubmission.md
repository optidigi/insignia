# Shopify review resubmission

The last resubmission was on 30 November 2026. The [active assignment](state.md#active-assignment)
says when to resubmit. See the [deployed identities](state.md#deployed-identities) for live release status.

## 9 December review feedback

Shopify reported the behavior below. The Market switch and Browse files fixes are active on staging and production.
The [staging verification](#10-december-staging-verification) covers part of the reviewer path.
The [version 10 production rehearsal](#15-december-version-10-reviewer-checks) covered the United States, Belgium and Spain.
The [16 December Staging 11 qualification](#16-december-staging-11-buyer-checks) covered the Philippines start, USD checkout arrival and a paid EUR test order.
The [production v11 release readback](#16-december-production-v11-release-readback) is complete. Production v11 passed the EUR test order and USD checkout checks.
The [v11 Lighthouse checks](#16-december-production-lighthouse-version-11) passed the mobile benchmark on both test stores. The [updated public scope evidence](#16-december-public-order-scope-proof) was verified after the server-only rollout. Reviewer-equivalent login and the independent walkthrough remain unverified.
[#835](https://github.com/Optidigi/insignia/pull/835) · [#834](https://github.com/Optidigi/insignia/pull/834)

| Requirement | Reviewer finding and resubmission check |
| --- | --- |
| 5.1.2 Storefront localization | The reviewer started in the actual Philippines/USD storefront context and used Shopify's localization selector to switch to the United States, Belgium and Spain. The reviewer observed native buy buttons and a loop when using **Customise**. Repeat those switches with the reviewer product and verify availability against the shop's currency, actual buyer country and qualified primary Market. In a supported context, **Customise** should open Designer and allow the customized purchase path. In an unsupported context, verify the localized explanation before artwork collection. See the [pricing specification](../architecture/implementation-plan.md#4-pricing-engine). |
| 2.1.1 Designer artwork | The reviewer reports that **Browse files** closes the Designer artwork uploader without a usable file chooser. Repeat the reviewer flow in Designer and verify that the native chooser opens, a file can be selected and the artwork is added to the design. An earlier live native chooser check passed. The [13 December WebKit check](#13-december-webkit-chooser-check) passed; the native Safari file panel on macOS/iOS is unverified. |
| 4.5.4 and 4.5.5 Reviewer access | Verify the current reviewer instructions from an independent session. Walk through Shopify Admin and the storefront using the access a reviewer receives. Include any applicable test credentials in the private Shopify instructions and verify that the flow requires no external authentication. The [29 November rehearsal](#independent-shopify-owner-rehearsal) is evidence for its own setup. |

Earlier December feedback covered embedded launch under browser restrictions, order scopes and artwork
selection. A fresh dev-store install passed.

**Review-store purchase discovery ([#790](https://github.com/Optidigi/insignia/issues/790), closed).**
The 15 December Dev Dashboard readback found shop-wide Admin API HTTP 404 responses on both examined
review stores about 22–28 minutes after reinstall, with no 401 or 403 during the observed failures.
The timing and later paired `app/uninstalled` and `shop/redact` events suggest teardown. Shopify's
internal reason and the refresh endpoint's response remain unconfirmed. Background purchase discovery
failed. The readback provides no evidence of a failed reviewer checkout.
[15 December readback](https://github.com/Optidigi/insignia/issues/790#issuecomment-7730694119)

**Next review.** Record the review-store reinstall time and watch minutes 15–30. Correlate the first
worker `PURCHASE_DISCOVERY_UNAVAILABLE` with the Dashboard HTTP status, recent reviewer activity (online-token
requests), and confirmed uninstall processing. A 404 after reviewer activity ends followed by uninstall
is consistent with teardown. Reopen #790 for HTTP 401 or 403, a 404 during active reviewer use, or new
discovery attempts after the installation generation becomes inactive.

A synthetic 404 preserved the discovery cursor for retry and triggered no forced refresh.
[#1039](https://github.com/Optidigi/insignia/pull/1039) added bounded HTTP status logging on staging. The [16 December readback](../history/delivery-2026-12-16.md#staging-rollout-and-validation) saw nine cursor advances, zero skips and no natural HTTP failure.
The assessment of sustained discovery lag for active stores closed with no new alerts ([#1035](https://github.com/Optidigi/insignia/issues/1035)).

The 1 December Products/Billing fix is deployed in production and was verified on staging. [#781](https://github.com/Optidigi/insignia/pull/781)

### 10 December staging verification

- **Embedded admin, owner-reported pass.** The owner reported “Did incognito test, all pages
  loaded and worked” in response to the request to open Home, Products and Billing on
  `insignia-staging-u8gmwyhx` in a fresh signed-in Chrome Incognito session with third-party
  cookies blocked. The owner action is complete on that report.
- **Storefront localization.** On the dedicated USD staging store, Shopify’s native selector
  switched Philippines → United States and United States → Philippines. **Customise** displayed
  the unavailable explanation in the unsupported Philippines context and opened Designer in
  the qualified US context. Native purchase controls stayed hidden on the required-customization
  product and were available on the ordinary product checked in the US.
- **Belgium and Spain selector paths (5.1.2).** On the Staging 5 USD dev fixture, the live
  Shopify selector in Chromium switched from both the Philippines and the United States to each
  of Belgium and Spain, configured as secondary USD Markets. All four switches led to config
  HTTP 422 and the unavailable explanation before artwork. Native Add to cart, Buy it now and
  accelerated checkout controls stayed hidden on the required product throughout the refusals.
  Spain → United States restored the `/en-us/` cart root and localized app proxy. Config returned
  HTTP 200 in USD and Designer opened in place. The cart stayed empty, with zero checkouts,
  orders or payments in this run. The separate [EUR qualification](#10-december-staging-5-eur-qualification)
  used the Netherlands fixture. Belgium and Spain in EUR remain unverified.
- **Artwork and checkout.** A pointer click opened the actual Chromium file chooser. Cancel
  kept the artwork dialog open and focus on **Browse files**. Pointer and keyboard retries
  reopened the chooser, and uploading artwork on retry succeeded. A signed USD 704.95 cart
  reached Shopify checkout at the same total. The cart was cleared, with zero payments or orders.
- **Earlier chooser checks (2.1.1).** On the fix candidate in the Designer iframe, Linux Firefox's
  native GTK picker opened, Escape left the uploader open, Enter reopened the picker and an SVG
  attached. Playwright WebKit on Linux passed the automated iframe regression with chooser
  interception, a replayed cancellation event and a fixture upload. The owner confirmed Safari
  was unavailable. The native Safari chooser remains unverified. [#834](https://github.com/Optidigi/insignia/pull/834)

The exact reviewer localization path remains open. The cause of the reviewer's reported chooser
failure remains unconfirmed. The independent reviewer identity and walkthrough remain open.
See the [production checkout and scope readback](#11-december-production-checkout-and-order-scopes)
and the [delivery state](state.md#active-assignment) for the current privacy hold.

### 13 December WebKit chooser check

The WebKit engine was verified locally with Playwright WebKit (2.1.1). A genuine user-activated
click on **browse files** inside the sandboxed Designer frame was used. A real browser-generated
cancel no longer closed the uploader, and retrying and choosing an image applied the artwork. A
control build without the [#834](https://github.com/Optidigi/insignia/pull/834) fix closed the
uploader on cancel, reproducing the reviewer's report. The native Safari file panel on macOS/iOS is
unverified; the owner chose to skip it unless a Mac or iPhone check becomes available.

### 10 December Staging 5 EUR qualification

- **Cutoff rehearsal.** With [#844](https://github.com/Optidigi/insignia/pull/844) deployed and the
  expired provisional setting effective, fresh config on the original NL/EUR fixture returned
  HTTP 422 `UNSUPPORTED_MARKET` and recorded `EUR_PROFILE_UNAVAILABLE`. Scoped EUR proposal,
  acceptance and authorization counts stayed at zero. USD fresh issuance and acceptance replay
  returned HTTP 200. Both carts were verified empty and explicit blank was restored in source and
  the running web. [Infra #34](https://github.com/Optidigi/infra/pull/34) ·
  [Infra #35](https://github.com/Optidigi/infra/pull/35)
- **Timed paid checkout.** On sole Active Staging 5 `1289858547713`, the original Online Store
  publication on generation 3, epoch 0 and primary NL/EUR Market `115496583545` produced one
  signed line for EUR 754.95 (EUR 749.95 base and EUR 5.00 customization). Checkout matched with
  free shipping. One Bogus payment produced Shopify order **#1003** (`19102187651449`) at
  20:04:07 UTC. Shopify and Insignia showed it as paid and in test mode. The durable purchase
  held one customized line, the paid fact and the design payload bound to the accepted quote.
  At 20:06:18 UTC the source and running web were verified blank and healthy, before the 20:38:16
  UTC expiry. The controlled cart was empty, Shopify Admin showed no abandoned checkout, and
  #1003 was retained. Optional validation probes were skipped.
  [Infra #36](https://github.com/Optidigi/infra/pull/36) ·
  [Infra #37](https://github.com/Optidigi/infra/pull/37)
- **Final v2 live proof.** [Infra #38](https://github.com/Optidigi/infra/pull/38) changed only the
  blank staging EUR setting. All three checks passed on head
  `188ae7358b04003964c9fb9edbc9c7a829db55ff` with zero unresolved review threads. Infra
  merged as `b00ed0800f61e2958913ea9ac2b1a89908c0da84` at 20:52:20 UTC and synced
  successfully at 20:53:11 UTC. The synced setting and running web matched SHA-256
  `cd45658225262bfdf71cec9f8e21039b80251f47aa7d8ee91369d0ee0b9cd645` for the
  `eur-qualification-v2` record. Web and verifier matched [#849](https://github.com/Optidigi/insignia/pull/849),
  main `33e9328b097fcec72da4b54abaada3c0a10108f5`. Application schema was 81 and queue schema
  was 48. Shopify reads before and after deployment and after the cart check confirmed sole
  Active version `1289858547713`. The five services were healthy and web and worker health
  probes returned HTTP 200.
- **Fresh v2 buyer check.** The clean profile reached the storefront password page. The operator
  used the existing authorized storefront profile and started a fresh buyer session. The original
  NL/EUR fixture produced one new accepted quote and one signed EUR 754.95 cart line. Shopify's
  carrier matched the persisted authorization member byte for byte. Fresh release observations
  matched the same owned transform and validation and Function source
  `47527babe77a8db745a7f0cb03ad9e0cea787a07` as the paid run. The cart was emptied and
  #1003 remained the sole fixture purchase with the same paid fact and design. This check ended
  at the cart with zero new checkouts, orders or payments.

### 10 December staging USD quote renewal

The [#848 staging grant](https://github.com/Optidigi/insignia/pull/848) committed after a rollback
rehearsal. A separate connection verified exactly 13 column-level INSERT privileges on
`quote_authorization_renewals` for `insignia_runtime`. SELECT and the database-generated
`created_at` default remained in place. Explicit INSERT on `created_at`, table-wide INSERT,
UPDATE, DELETE, TRUNCATE and grant option stayed denied.

The actual US/USD fixture accepted USD 704.95 with one signed cart line. The cart was still valid,
so the operator exercised the normal app-proxy renewal command directly. Renewal and the same-key
retry each returned HTTP 200 with the same accepted quote, replacement set, cart application and
signed bucket. Readback found one new renewal, set and application, with zero extra rows on retry.
The cart was emptied and the fixture order count stayed at zero. The operator retains the staging
reports privately. Production changes then required a separate owner go (since 11 December see the [operating model](operating-model.md#effective-resource-scope)).

### 10 December reviewer access audit

The audit used the same Shopify owner identity to inspect the production listing and confirm
Staging 5 navigation and labels. It confirmed the listing declares that Insignia requires no
separate account. The revised reviewer instructions are prepared in private custody. The
independent Shopify Admin and storefront walkthrough remains open for the current review setup.
The [production installed-scope readback](#11-december-production-checkout-and-order-scopes) was completed after promotion. The Shopify submission remains open.
App version 10 adds a required scope (#962). Stores installed earlier, the review stores included, show Shopify's prompt to approve it. Until their staff approve it they keep the previous stock check, and the release verifier keeps accepting them. The reviewed private v5 draft explains the permission prompt.

### 10 December production pricing and Terms

With the owner's approval, Shopify saved the existing Standard plan with its default trial
changed from 14 to 0 days for new signups. A reload confirmed the saved default, and the pricing
index and English listing showed the same public plans and handles. Individual existing trial
dates were outside the readback.

| Plan | Handle | Price |
| --- | --- | --- |
| Free | `insignia-free` | Free |
| Standard | `insignia-standard` | USD 49.99 per 30 days |
| Pro | `insignia-pro` | USD 69.99 per 30 days |

The active site-only deploy from [Infra #29](https://github.com/Optidigi/infra/pull/29) served
the approved [English Terms](https://insigniacustomizer.com/terms) and
[Dutch Terms](https://insigniacustomizer.com/nl/voorwaarden). Both matched the reviewed source
after normalizing Cloudflare's email-link rewriting. [Insignia #845](https://github.com/Optidigi/insignia/pull/845)
merged that source to `main` as `e8f9007`. The production app remains frozen.

### 11 December production checkout and order scopes

Shopify reported `1291182505985` as sole Active and all 17 served theme assets matched the
qualified build. Web and Worker read the same fresh verifier record. A signed USD 30.00 checkout
and signed NL/EUR 25.00 checkout passed on the two development fixtures. Both carts were emptied
without submitting payment or an order. Production now uses the approved EUR v2 record and tracks
`:stable`. The EUR checkout evidence covers NL within the approved country envelope.

A read-only Shopify Admin API query verified `read_orders` on both production development-store
installations. Both omitted `read_all_orders`. The exact reviewer localization path, native Safari
chooser and independent reviewer-equivalent walkthrough still need evidence.

### 13 December Staging 6 EUR rebind

The staging EUR v2 record for Staging 6 (`1293328842753`) is an **owner-approved rebind** of the
Staging 5 qualification above, not a new native qualification. The [runtime README](../../deployment/m5-runtime/README.md#eur-admission)
asks for a new qualification after any app or theme release. The owner chose the rebind on 13 December
because Staging 6 changes only the theme extension (#901): Functions (`47527bab`), pricing and
signing are unchanged. The record is the Staging 5 record with only `activeVersionRef` changed. It
keeps the Staging 5 `qualifiedAt` and `evidenceRef`. Canonical SHA-256 is `c6e60145…87a6f2`.

- **Switch.** [Infra #61](https://github.com/optidigi/infra/pull/61) set `INSIGNIA_RELEASE_PROFILE`
  to `staging-insignia-staging-6-3280e251` and the rebound record. It had an independent review and
  merged as `1cf580f0` at 11:12:55 UTC, after staging was running the `260b3e29` images. The sync
  applied it at 11:14:18 UTC. Web, worker and verifier ran the Staging 6 profile, and the web
  process held the rebound record. Staging 6 remained the only Active version before and after.
- **Fresh EUR checkout (the evidence for the rebind).** On the original NL/EUR fixture
  (`insignia-staging-u8gmwyhx`, generation 3, primary Market `115496583545`) the storefront served
  `insignia-staging-6-3280e251` assets. Placement 1 (Print Standard, Default Title ×1) produced
  accepted quote `3ee44c69-f4ca-4f13-b76f-abda58c8be6f` at 11:18:15 UTC (NL, EUR, 75495). The quote
  was covered by Staging 6 release records labelled `1293328842753`. One signed line carried
  `_insignia_line_v3`. Shopify checkout showed €754.95 (EUR 749.95 base plus EUR 5.00
  customization) with no validation error. The check stopped before payment, the cart was emptied,
  and #1003 remained the only fixture purchase.
- **USD.** `insignia-staging-us-review` (US) produced a signed $704.95 line, and checkout showed
  $704.95. The check stopped before payment and the cart was emptied.
- Web, worker, signer and verifier logged no warn or error lines from the switch through the checks.

### 13 December production Staging 6 activation

With the owner's go, production version `1293353353217` (`prod-staging6-3280e251-20261213`, theme
extension only, #901 sold-out Customise) was released at 12:13:43–49 UTC. A first attempt without
`--allow-updates` was refused and released nothing. It is the sole Active version, the version count
is 63, and its modules equal the candidate readback (`moduleHash` `3ecf72d6…`; the previous
`1291182505985` hashes to `cce095fa…` under the same method).

- **Switch.** [Infra #62](https://github.com/optidigi/infra/pull/62) set `INSIGNIA_RELEASE_PROFILE`
  to the new profile and the rebound EUR v2 record (only `activeVersionRef` changed, SHA-256
  `a874d0a7…`). It merged as `1960152c` at 12:14:03 UTC and the sync applied it at 12:14:30 UTC.
  Web, worker and verifier ran the new profile and were healthy.
- **Release record and assets.** Fresh release records #1471–1473 were labelled `1293353353217`
  with the `47527bab` Functions (modules `197e3925…` and `3474848a…`). The storefront served asset
  version `01a26f23-cf38-7518-a055-9c09512e486c`, and all 17 asset hashes equalled the build.
- **EUR checkout.** On `insignia-hardening-eu-1125`, checkout showed €25.00. The check stopped before
  payment and the cart was emptied.
- **Sold out.** A fully sold-out product showed Customise disabled with “Sold out”; a partly sold-out
  product kept it enabled. Stock was restored.
- **Reviewer-path equivalent.** Switching to Canada gave the polite `422` refusal before artwork
  collection and returned focus; switching to NL reopened Designer.
- **Not verified on production:** a signed USD cart and the exact USD reviewer path (Belgium and
  Spain). No USD production store was reachable: the owner admin account lacks permission on
  `insignia-review-qa`, and `insignia-790-repro-1212` and the billing QA store are EUR/NL. The
  release changed only the theme extension, so USD signing code is unchanged, and USD passed on
  staging with Staging 6.

### 13 December Staging 7 unsupported-Market release

Staging 7 carries [#947](https://github.com/Optidigi/insignia/pull/947): when a required product is
sold out in the buyer's Market, the storefront still reads the public config on page load, and only a
`422 UNSUPPORTED_MARKET` keeps Customise enabled and opens the localized explanation. Version
`1293462929409` (`insignia-staging-7-b9374691`, theme extension rebuilt from `b9374691`) was created
inactive at 14:28:12 UTC. Its readback has the Staging 6 registrations; only the theme extension
config differs (asset version, 6 assets, `customise-control.liquid`), and the Function WASM hashes
are unchanged. `moduleHash` is `2059c0a5…` (Staging 6: `ce7ef00f…`).

- **Release and switch.** Staging ran the `50274e58` images ([#949](https://github.com/Optidigi/insignia/pull/949),
  the Staging 7 profile) from 14:52:21 UTC. `app release --allow-updates` released Staging 7 at
  14:52:57–58 UTC; it is the only Active version of seven. [Infra #63](https://github.com/optidigi/infra/pull/63)
  set `INSIGNIA_RELEASE_PROFILE` to `staging-insignia-staging-7-b9374691` and rebound the EUR v2
  record the same way as for Staging 6 (only `activeVersionRef` changed; canonical SHA-256
  `8791e78e…4cb490`). It merged as `b29f4bd9` at 14:53:01 UTC and the sync applied it at
  14:54:25 UTC. Web, worker and verifier ran the Staging 7 profile with 0 restarts, and the web
  process held the rebound record. Release records #349–364 are labelled `1293462929409`.
- **Assets.** The USD and EUR storefronts served `01a26fcd-d598-7c24-bd9d-613e948783a6/insignia-staging-7-b9374691`.
  All 17 assets returned HTTP 200 and equalled the build.
- **Country switches (5.1.2).** On `insignia-staging-us-review`, The Complete Snowboard is sold out
  outside the United States. For Philippines (`109439025485`), Belgium (`109473038669`), Spain
  (`109473071437`) and Canada (`109438337357`), the page-load config read returned `422`. Customise
  stayed enabled, and a click showed “Unavailable — Customization isn't available for your country
  or currency. Your cart is unchanged.” with no Designer or artwork step. United States
  (`109438927181`) returned config `200` and opened the Designer in place, with no redirect. Web logged
  exactly these 12 refusals (`UnsupportedMarket`, `MARKET_NOT_PRIMARY`, 3 for each Market).
- **#901 still holds.** All five variants of the same product were set to 0 at the staging shop
  location. In the United States, config returned `200`, and Customise was disabled with “Sold out”;
  a click opened nothing. With only Ice at 0, Customise was enabled and opened the Designer. All
  five variants were restored to 10 available and 10 on hand at 15:06:09 UTC.
- **USD checkout.** Placement 1 (Print Standard, Ice ×1) produced accepted quote
  `02e12f3d-51a6-4c78-bbc7-bffcd28ea010` at 14:59:24 UTC (US, USD, 70495). One signed line carried
  `_insignia_line_v3`, and Shopify checkout showed $704.95 with no alert.
- **EUR checkout.** On `insignia-staging-u8gmwyhx` (NL/EUR, primary Market `115496583545`),
  Placement 1 (Print Standard, Default Title ×1) produced accepted quote
  `4083ddfa-0d30-4107-8629-443a0456b5e0` at 15:07:19 UTC (NL, EUR, 75495). One signed line carried
  `_insignia_line_v3`, and Shopify checkout showed €754.95 (EUR 749.95 base plus EUR 5.00) with no
  validation error.
- Both checks stopped when the checkout page loaded, and both carts were emptied. The signer logged
  two `signer_sign` outcomes `ok`. Web, worker, signer and verifier logged no warn or error lines from
  the switch through the checks. Screenshots are in private operator custody at
  `~/tmp/insignia-staging7-evidence/` on the operator host.

**Production, prepared and not activated.** Production candidate `1293466009601`
(`prod-staging7-b9374691-20261213`) was created with `deploy --no-release` at about 14:32 UTC.
`1293353353217` stayed the sole Active version with unchanged config, and the version count is 64.
The candidate differs from it only in the theme extension; the Function module IDs are unchanged.
Its `moduleHash` is `e6bf24af…`, and its 17 assets under `01a26fd2-4778-77c6-9e65-9a33a98e0ea0`
returned HTTP 200 and equalled the package. The profile and release binding are in draft
[#950](https://github.com/Optidigi/insignia/pull/950). The rebound production EUR record has SHA-256
`03815631…002768`. The `prod.env` switch is draft [infra #64](https://github.com/optidigi/infra/pull/64).
It was activated later the same day (next section).

### 13 December production Staging 7 activation

With the owner's go (activation plus, if needed, a rollback to `1293353353217`), production moved to
Staging 7 in this order:

- **Images first.** The promote check passed with the then-current profile
  `prod-staging6-3280e251-20261213` and EUR record `a874d0a7…`. [Release run
  49129915458](https://github.com/Optidigi/insignia/actions/runs/49129915458) moved `:stable` to
  `d3f7a1b5` (#950). Infra tracker commit `16132748` (15:51:24 UTC) pinned web `cb330cbe…`,
  worker and signer `474eb986…` and verifier `2a2ef78c…`. Production ran them under the unchanged
  Staging 6 profile and record from 15:51:55 UTC, healthy with 0 restarts.
- **Release.** The promote check with `prod-staging7-b9374691-20261213` and the rebound record named
  `1293466009601` and Functions `47527bab`. `app release --allow-updates` released it at 15:52:48–54
  UTC. It is the only Active version among the 20 the CLI lists; `1293353353217` and
  `1248762724353` are inactive.
- **Switch.** [Infra #64](https://github.com/optidigi/infra/pull/64) merged as `a676a939` at 15:52:59
  UTC, and the sync applied it at 15:56:17 UTC. Web, worker and verifier ran the Staging 7 profile with
  0 restarts on the same images, and the web process held record `03815631…002768`. Release records
  #1483–1486 are labelled `1293466009601`.
- **Assets.** The EUR storefront served `01a26fd2-4778-77c6-9e65-9a33a98e0ea0/prod-staging7-b9374691-20261213`,
  and every asset request returned HTTP 200.
- **EUR checkout.** On `insignia-hardening-eu-1125` (NL/EUR, Market `127128240458`), the Designer
  opened. Front print (Screen print, Standard, S ×1) produced accepted quote
  `66995499-8811-4ef9-9733-decc7c604b49` at 15:58:58 UTC (NL, EUR, 2500). The cart line carried
  `_insignia_line_v3`, and Shopify checkout showed €25.00. The check stopped when the checkout page
  loaded, and the cart was emptied. The signer logged `signer_sign` outcome `ok`.
- **Unsupported country.** With Canada (`127128273226`), Customise stayed enabled. The click showed
  “Unavailable — Customization isn't available for your country or currency. Your cart is
  unchanged.”, not “Sold out”. Web logged one `UnsupportedMarket` refusal
  (`EUR_COUNTRY_NOT_QUALIFIED`) for it.
- **Logs.** From the switch through the checks, web, signer and verifier logged no warn or error lines.
  The worker logged only the two known privacy-hold lines.
- **No rollback was needed.** The rollback target is `1293353353217` (re-release
  `prod-staging6-3280e251-20261213` with `--allow-updates`, then revert infra #64).
- **Not verified on production:** a signed USD cart and the exact USD reviewer path (Belgium and
  Spain), for the same reason as for Staging 6: no USD production store was reachable. USD passed on
  staging with Staging 7. Screenshots are in private operator custody at
  `~/tmp/insignia-staging7-evidence/` on the operator host.

### 14 December production USD reviewer path

Passed on the production app (Shopify version `1295160803329`) on `insignia-produsd-1214`, a new US/USD
development store installed with the owner's go. In the United States, Customise opened Designer in
place; $704.95 per item and $1,409.90 for two reached checkout. Belgium and Spain showed the localized
refusal with the cart unchanged, and switching back opened Designer. One paid test order (#1001, Test
Payment Gateway) reached Insignia Orders with its artwork and production sheet. Setup also showed the
new-store wait and refusal. The first US try was refused (`MARKET_NOT_PRIMARY`) until the test store's
primary Market was changed from the Netherlands to the United States. A Philippines start was not
run. Evidence: `~/tmp/insignia-produsd-1214/REPORT.md` in private operator custody.

### 14 December production Lighthouse

Mobile Lighthouse 13.6.0 on production app version `1295160803329`, with Insignia's live CDN prefix
(`…/prod-staging8-959c9972-20261214/assets/`, all 17 files matching the build) loaded or blocked. It ran three
pairs per page in an admin theme-preview session on the `myshopify.com` domain, because both development
storefronts are password protected; the preview bar is in both arms, so this isn't directly comparable
with the 27 November visitor-session series. Accepted runs had a one-minute host load below 4. Scores are
medians.

| Store | Home (17%) | Product (40%) | Collection (43%) | Weighted, loaded minus blocked |
| --- | ---: | ---: | ---: | ---: |
| USD `insignia-produsd-1214` | 88 vs 83 | 90 vs 88 | 92 vs 88 | +3.4 |
| EUR `insignia-hardening-eu-1125` | 75 vs 92 | 46 vs 52 | 94 vs 92 | −4.4 |

Both are within Shopify's 10-point benchmark. The median of paired differences is −0.8 (USD) and −4.7 (EUR).
Runs are noisy: single runs varied by up to 29 points. EUR Home loaded had an LCP above 6 s in 2 of 3 runs
and no blocked run did. That isn't explained yet; it is tracked in
[#999](https://github.com/Optidigi/insignia/issues/999). Evidence: `~/tmp/insignia-lighthouse-1214/` on the
operator host.

### 15 December production Lighthouse (version 9)

The same method on production app version `1295624372225` (`…/prod-staging9-3b5f199e-20261214/assets/`),
14 December 23:53Z to 15 December 00:21Z, with these changes: five pairs per page instead of three, full
Lighthouse reports kept for every run, and Chrome 160 instead of 159. Scores are medians.

| Store | Home (17%) | Product (40%) | Collection (43%) | Weighted, loaded minus blocked |
| --- | ---: | ---: | ---: | ---: |
| USD `insignia-produsd-1214` | 93 vs 91 | 95 vs 94 | 96 vs 95 | +1.2 (95.09 vs 93.92) |
| EUR `insignia-hardening-eu-1125` | 95 vs 92 | 73 vs 73 | 96 vs 96 | +0.5 (86.63 vs 86.12) |

Both are within Shopify's 10-point benchmark. The median of paired differences is +0.2 (USD) and +0.1 (EUR).

None of the 10 v9 EUR Home runs had an LCP above 6 s ([#999](https://github.com/Optidigi/insignia/issues/999)).
Median LCP was 2.72 s loaded and 3.16 s blocked. Lighthouse selected the theme's lazy-loaded hero image
in both arms and identified zero Insignia assets as render-blocking. Several things changed since
14 December, so the cause remained unresolved. The operator holds the evidence in `~/tmp/insignia-lighthouse-v9/`.

### 15 December production Lighthouse (version 10)

From 16:31 to 16:45 UTC, Lighthouse 13.6.0 with Chrome 160 used mobile simulated throttling on
production Shopify app version `1296795500545`. Each store served all 22 packaged assets with
matching hashes. Five alternating loaded/blocked pairs per page covered Home, Product and
Collection on each store, for 60 accepted runs with zero Lighthouse warnings. The weighted
scores use the page medians and the same weights as v9.

| Store | Home (17%) | Product (40%) | Collection (43%) | Weighted, loaded vs blocked | v10 difference | v9 difference |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| USD | 88 vs 88 | 95 vs 95 | 96 vs 95 | 94.24 vs 93.81 | +0.43 | +1.17 |
| EUR | 95 vs 92 | 73 vs 75 | 97 vs 97 | 87.06 vs 87.35 | −0.29 | +0.51 |

Both weighted differences were within Shopify's 10-point benchmark. The medians of the five
paired weighted differences were −0.86 USD and −0.52 EUR. With five pairs per page and
variation between runs, the small weighted differences leave the performance effect uncertain.

One loaded Home run per store exceeded 6 s of simulated LCP, at 6.22 s USD and 6.23 s EUR.
Observed LCP in those runs was 527 ms and 521 ms respectively. All Home runs selected the
theme's lazy-loaded hero image. Only the 1.2 kB Insignia bootstrap was requested before
observed paint in the two outliers. The main module started after paint, and Lighthouse
listed zero Insignia assets as render-blocking across the 60 reports. The timing gap was
mostly in the simulation. The loaded-only pattern leaves any indirect extension contribution
unresolved. The operator holds the report and run evidence in `~/tmp/insignia-lighthouse-v10/REPORT.md` and its sibling files.

### 15 December version 10 reviewer checks

During the 15 December rehearsal, production Shopify version `1296795500545` was Active on runtime profile `prod-staging10-bc27d511-20261215`.
At the time of this rehearsal, staging used `1296666296321`. Both used the v10 theme and API 2026-10 Functions.
[Release and test record](../history/delivery-2026-12-15.md#verification-and-limits).

| Review area | Production v10 evidence and remaining coverage |
| --- | --- |
| 5.1.2 USD and country switches | US/USD opened Designer and completed a $704.95 test payment, with the purchase recorded. Belgium and Spain both got the unavailable explanation (HTTP 422) with an empty cart. Returning to the US reopened Designer. This used a USD development store and a saved draft. A Philippines start was outside this run. |
| EUR purchase | The approved scope appeared at credential refresh. The proposal used the Storefront check and created the token. Acceptance reused it. Designer and cart showed €25.00, and the paid test order totaled €31.95 with shipping. Order webhooks processed on their first attempt. |
| Storefront and Designer | The served bundle matched the packaged assets. “Customize” and the localized Designer title were visible, and Dutch loaded only its own extra language chunk. The production theme had no eligible collection-card forms. The batch endpoint answered a 13-product request directly, and staging showed one page-originated request for 11 products. |
| 3.2.1 permissions | The v10 declaration keeps `read_orders` and omits `read_all_orders` from required and optional scopes. The updated-scope prompt on the two exercised production development stores asked only to view product listings and collections. The revised public scope page and linked screenshot passed the [production publication readback](../history/delivery-2026-12-15.md#1029-release-and-scope-evidence). The November permission proof remains historical. |
| Performance | The [v10 production Lighthouse check](#15-december-production-lighthouse-version-10) completed within Shopify's 10-point benchmark on both stores. |
| 4.5.4 and 4.5.5 reviewer access | Reviewer-equivalent login and the independent v10 walkthrough remain unverified. See the [private draft and access status](#private-reviewer-instructions). |
| 2.1.1 native chooser | The v10 test orders exercised artwork upload. The [WebKit chooser check](#13-december-webkit-chooser-check) predates v10. Native macOS/iOS Safari remains unverified. |

### 16 December staging v10 USD country switches

A signed-in staging storefront preview used Shopify's native country selector in this order. Philippines → United States → Belgium → Spain → United States. All five **Customize** clicks stayed on the product page and native buy controls were hidden throughout. The Philippines, Belgium and Spain showed the unsupported-country explanation with an empty cart. Both US visits opened **Add your artwork** in Designer. The run ended at Designer entry without uploading artwork or entering checkout.

A separate incognito attempt stopped at the storefront password gate. Reviewer-equivalent login and the independent walkthrough remain unverified. A Philippines start on production remains unverified. Production v10 has separate [USD payment and Belgium/Spain refusal evidence](#15-december-version-10-reviewer-checks).

### 16 December Staging 11 buyer checks

Shopify confirmed Staging 11 `1299179339777` as the sole Active version of the staging app. Both buyer checks saw the `insignia-staging-11-f6b20fe9` storefront assets. Production was still on v10 `1296795500545` during these checks. [Activation, EUR rebind and staging v10 rollback](../history/delivery-2026-12-16.md#staging-11-activation-and-verification).

| Review area | Staging 11 evidence |
| --- | --- |
| 5.1.2 USD and country switches | Shopify's native country selector applied Philippines → United States → Belgium → Spain → United States in USD. Philippines, Belgium and Spain returned HTTP 422 with an explanation before artwork and an empty cart. Both US visits opened Designer. All clicks stayed on the product page and native buy controls stayed hidden. The final US visit reached native checkout with one signed Ice line at $704.95. The run ended before payment and the cart was emptied. |
| EUR test order | The Netherlands Market path produced the one owner-authorized paid test order. The reviewed quote, signed v3 cart, Shopify checkout and recorded purchase agreed on €754.95 pre-discount per item, quantity two and €1,509.90 merchandise subtotal. Shopify recorded a €1,509.90 paid total with free shipping. The four order webhooks processed on their first attempt, and the remaining storefront cart line was removed. The operator holds the exact order reference privately. |
| 2.1.1 artwork chooser and keyboard | The hidden input was skipped when tabbing from Browse files ([#1048](https://github.com/Optidigi/insignia/issues/1048)). Enter opened the chooser. Cancel kept the dialog open and returned focus to Browse files. Enter reopened the chooser and the synthetic PNG uploaded on retry. The empty-quantity error was available as the invalid field's accessible description. Native macOS/iOS Safari remains unverified. |
| Designer language and availability | The outer iframe and inner document titles matched in English, Dutch and German and persisted across close and reopen ([#1027](https://github.com/Optidigi/insignia/issues/1027)). The USD fixture offered all five colors. Local Chromium tests on the packaged v11 assets covered fully and partly sold-out selections, available size selection and the unsupported-country explanation taking precedence over sold-out state ([#901](https://github.com/Optidigi/insignia/pull/901)). The six sold-out products checked on staging lacked Insignia configurations. A configured sold-out product and missing variant-cell descriptions remain unverified on Shopify v11. |
| 4.5.4 and 4.5.5 reviewer access | The incognito Product Preview copy stopped at the storefront password gate. The completed checks used signed-in access. Reviewer-equivalent login and the independent walkthrough remain pending. |

### 16 December production v11 release readback

Shopify App Management confirmed v11 `1299267125249` as the sole Active production version. The required and optional scopes matched v10 and the [production manifest](../../shopify.app.prod.toml). The declaration includes `read_orders` and omits `read_all_orders`. The Storefront product-listing scope supports the buyer-Market variant availability check before quoting.

The server promotion and version switch verified service health, all 22 theme assets and fresh admission by web and worker. The initial signed-in USD preview verified matching EN, NL and DE titles, chooser cancellation and retry, a decoded upload and the signed cart at $1,409.90 for two units. No native country selector appeared and the password gate blocked checkout. The test line was removed. The follow-up through Shopify Theme Preview reached checkout with a fresh design and the same total. Belgium and Spain showed the refusal with an empty cart. The theme had no native country selector. Selecting the Philippines in the preview toolbar left the product in US/USD, so the production Philippines context remains unverified. The [staging buyer checks](#16-december-staging-11-buyer-checks) and [production v10 rehearsal](#15-december-version-10-reviewer-checks) cover their respective releases. [Production switch and rollback](../history/delivery-2026-12-16.md#production-v11-promotion-and-switch).

The production NL/EUR test purchase matched the reviewed quote, signed cart and checkout at €25.00 for one customized item. The test gateway confirmed €31.95 including €6.95 shipping. Market availability answered on both proposal and acceptance. All four order webhooks processed on the first attempt.

### 16 December public order scope proof

At 21:21:01 UTC, both the extensionless and `.html` versions of the public order-scope page returned HTTP 200 after the server-only scope release. Each response matched the released HTML SHA-256 `e37f476db10bf4466532e580c58dac0912d98dbb9543a34898543329db46ad34`. The relative screenshot returned HTTP 200 as `image/png` and matched SHA-256 `e7d109b920be5bf6461e3efaa13aa1cb0c140da5518483a68cb32ceecf7e32bf`. Both files matched staging and Git. The page records the v11 scope readback and dates the historical permission evidence. [Public reviewer page](https://insigniacustomizer.com/review-943780e899a39a0fa1664d29/order-scopes) · [Server-only scope release](../history/delivery-2026-12-16.md#server-only-v11-scope-release).

### 16 December production Lighthouse (version 11)

All 22 packaged theme assets for production Shopify v11 `1299267125249` at CDN version `01a28052-78d4-72f5-9463-945ee3064a8b` matched by SHA-256 on each test store. Lighthouse 13.6.0 with headless Chrome 160 used mobile simulated throttling and the v10 theme fixture and routes. Each store completed five loaded/blocked pairs per page, alternating which arm ran first. The runner accepted only attempts with sampled one-minute host load below 4.00 and reran two USD attempts above or at that threshold. Loaded runs transferred the Insignia bootstrap, blocked requests to the extension prefix transferred zero bytes, and neither group recorded cart mutation URLs. All 60 accepted runs had zero Lighthouse warnings and flagged zero Insignia assets as render-blocking. The weighted score uses the page medians and the same weights as v10.

| Store | Home (17%) | Product (40%) | Collection (43%) | Weighted, loaded vs blocked | v11 difference | v10 difference |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| EUR | 91 vs 93 | 73 vs 73 | 97 vs 97 | 86.38 vs 86.72 | −0.34 | −0.29 |
| USD | 93 vs 94 | 97 vs 98 | 96 vs 97 | 95.89 vs 96.89 | −1.00 | +0.43 |

Both stores passed Shopify's 10-point benchmark. The medians of the five weighted paired differences were −0.45 on EUR (range −1.35 to +2.58) and −0.69 on USD (range −9.39 to +3.11). Five pairs per page, the shared host and the reversed store order from v10 limit precision. The broad USD range leaves the size of any performance effect uncertain. These are lab measurements. Field LCP remains unmeasured.

- **EUR Home.** The loaded median score fell from 95 to 91 and simulated LCP rose from 2.84 to 3.37 s. Observed loaded LCP went from 448 to 428 ms. The v10 loaded outlier measured 6.23 s simulated and 521 ms observed. The v11 blocked arm had one outlier at 6.50 s simulated and 417 ms observed.
- **USD Home.** Two loaded runs reached 5.94 and 6.01 s simulated LCP, with observed paints at 468 and 500 ms. The bootstrap was the only Insignia request before either paint. The main module began at 820 and 850 ms. V10 had one comparable loaded outlier at 6.22 s simulated and 527 ms observed. An indirect extension contribution remains unresolved.
- **EUR Product.** V11 loaded and blocked median simulated LCP were 7.23 and 6.69 s. Every loaded run measured the theme image and every blocked run measured the Shopify privacy banner in both versions, limiting what that gap says about the extension.

## 2.1.1 Customized product unavailable

Shopify's earlier review pause ended on 25 November 2026. The release running during the
November failure was Shopify version `1257303638017` with web deploy AL and worker/verifier deploy AK.

On 23 November the web service recorded 42 quote proposal failures at the primary Market check.
On the same shop and product, three Philippines-context quotes reached Shopify carts. Fifteen quotes
immediately following US-context configuration reads returned HTTP 503. Another product on that shop
had 15 more such 503s. A second shop had 11 503s following Philippines-context configuration reads.
The logs do not record the two Market IDs for a failed request.

The old implementation reports an unequal storefront and Admin primary Market ID as a server
outage. A controlled regression reproduces that error even when country and currency otherwise
match. The target behavior is a localized unsupported-Market explanation when opening the Designer.
Quote proposal, acceptance and renewal continue to verify the buyer country, Market and currency.
Compare the actual IDs and response on an owned two-Market development fixture before attributing
the reviewer’s precise request to the mismatch.

For the release proof, use the exact store, product, variant, placement and price you will give the
reviewer inside Shopify. From a clean buyer session, choose quantity 2 and verify the unit price
is the expected Shopify base price plus the customization surcharge. Verify the same line total
in Designer Review, the native cart and checkout. Stop at checkout for the candidate walkthrough.
Use the recorded AW Bogus orders as evidence of order ingestion on AW. Repeat opening the Designer in an unsupported Market and
verify it explains the restriction before collecting artwork. Check that changing Market with an
existing customized cart cannot bypass validation.

### Native country switch on 24 November

On active Shopify release `1263405170689`, the disposable `insignia-network-qa` store started in
the Netherlands (EUR). The Complete Snowboard, Ice variant `54050604384592`, reached the Shopify
cart at €699.95 with one signed customization line. Shopify's localization form changed the
same session to Canada while keeping EUR. Shopify emptied the cart. The Designer config returned
422 and showed the country-or-currency explanation before collecting artwork. Returning to the
Netherlands left the cart empty. The disposable theme's Insignia embed was restored to its
original disabled state.

Shopify offered no stock for this variant in Canada. The native result therefore leaves open
whether a signed line can survive a switch between Markets that both stock it. All 66 local
authorization, transform and validation tests passed, including checkout rejection for the
wrong country or Market.

### Native QA wave on 24 November

The exact review fixture completed a second authorized test-gateway order on active release
`1263405170689`. Designer, cart and checkout agreed on $30.00 for two units. Shopify confirmed
$38.00 with shipping and Insignia recorded #1012, paid, with one binding, quantity 2,
$15.00 per unit and retained design. Double-clicking **Add to cart** produced one signed line.
The narrow browser restored the artwork and quantities after reload. All 15 storefront CDN
assets matched the qualified build.

The independent Canada run returned 422 with the correct explanation in the DOM. A theme rule
that hides empty elements hid the shadow-DOM wrapper, including the explanation and Close button.
The regression applies that rule in a browser and requires the visible message and functional
Close button. The fix was activated in Shopify version `1264361504769` on 24 November.
The live Canada retest showed the explanation and Close button. Closing returned focus to
**Customise**, with no artwork workspace or cart change. The reviewer fixture also verified one
signed line for two items and $30.00 in checkout on the recovered runtime.
All five snowboard variants were unavailable in Canada, so the same-stock check remains open.

The independent reviewer pass reached $30.00 in Designer Review. Shopify's connection verification
screen blocked Admin before sign-in. The merchant walkthrough needs an explicit Admin entry point
and a native rerun. Local billing QA also reproduced loss of **Manage plan in Shopify** while the
subscription read returns 503. The action returned after a successful retry.

In the owner session, Billing showed $0 development terms and opened Shopify's Standard plan
selector. Order #1012 showed $38.00 paid, two items and complete artwork. The billing outage fix
passed in a local browser with a simulated provider failure. The signed-out reviewer journey still
needs independent merchant-admin proof.

The live retest also found that Tab focused the sticky **Customise** button below the viewport.
The storefront regression verifies that Tab skips it off screen and reaches it when visible.
Shopify activated the fix in version `1264667197441` on 24 November. On the exact reviewer
fixture, Tab skipped the off-screen button and reached it after scrolling it into view. Enter
opened the Designer and closing restored focus. Two items at $15.00 each produced one signed
line and a $30.00 checkout subtotal. The tester stopped before payment and emptied the test cart.
An independent pass reached the same $30.00 in Designer Review and verified merchant navigation,
order #1012 and both plan choices in the authenticated owner session. The clean buyer path passed.
Independent access to Shopify Admin remains unverified. The last full paid test order and the
Canada dialog retest are recorded above against their respective earlier releases.

### Remaining hardening

Hardening pass on 24–25 November: done. Keep the USD and qualified EUR primary-Market scope in the
[pricing specification](../architecture/implementation-plan.md#4-pricing-engine). Released in deploys
AS (version `1265206460417`, 24 Nov `23:05Z`), AT (version `1265289363457`, 25 Nov `00:50Z`) and AU
(web `91bc61b5`, 25 Nov `02:31Z`); see [release history](../history/delivery-2026-11-12-to-2026-12-09.md#historical-submission-and-release-records). Evidence
folders are under `~/insignia-qa/runs/` on the dev host.

**Merged PRs.** #631 fault-injection tests; #632 publish timing log `publication_request_timing`;
#633 Vite optimizer cache flake; #634 `UNSUPPORTED_MARKET` refusal reasons and Market IDs in logs;
#635 and #642 cart adapter recovery after a refused add (#642 removed an unsafe single-line exception
after a native add.js 422 "Only 50 items were added…" landed 50 units); #636 Partner transient → 409
BUSY and a bounded acceptance/renewal lock; #638 unsupported-country cart repair (removal-first, a new
string in six languages, Escape closes repair views); #639 all buyer shop-lock waits bounded at 2 s →
409; #640 hourly held-row worker errors; #641 and #650 background release-record refresh during
publish (#650 fixed early timers that could skip it, also on the buyer path); #644 test; #647 provider
failure kind in buyer logs, GraphQL INTERNAL_SERVER_ERROR as BUSY, theme translations escaped once;
#645, #646, #648, #649 and #652 bindings and records.

**Version `1265289363457` on 25 November.** On reviewer fixture product `10645326954779` the storefront
loaded assets from `…/native-escape-once-bcb6cd16/`. Tab skipped the off-screen sticky **Customise**
and reached it when visible; Enter opened the Designer and Escape closed it with focus restored.
Review showed $15.00 per item and $30.00 total (proposal 200). The cart held one signed
`_insignia_line_v3` line, 2 × $15. Checkout showed $30 + $8 shipping = $38. Bogus test order #1015
(`K0ZFDZVTR`) read back in Insignia as Paid, Artwork complete, 2 × USD 15.00
(`2026-11-25-final-fixture.u5XSci`). The Canada cart notice rendered "Customization isn't
available…" with a literal apostrophe.

**Post-release run on `1265206460417` (deploy AS, 24 Nov `23:24–23:37Z`).** Fixture order #1014
(`P0IZPHZKP`). Canada product page: the Designer's 422 explanation before any buyer session.
An NL-signed line viewed from Canada blocked checkout; repair opened straight into removal, Escape
closed the confirmation and then the view, and removal emptied the cart. NL→DE repair re-signed at
€25 and checkout was clean. An over-stock add left no stuck state. USD flow passed. Billing showed
**Manage plan in Shopify**. Publishing an existing product took 9.3–10.1 s
(`2026-11-25-postrelease.Pw7aVc`).

**Fresh stores (24 Nov).**
- USD: on rewrite-dev, new product `qa-hardening-usd-2026-11-25` from setup to order #1013, $58.00
  (`XGJUAQ7PC`; `2026-11-25-usd.j83fWP`).
- EUR: fresh dev store `insignia-hardening-eu-1125` (Shopify test data; primary Market Netherlands
  including Germany; second Market Canada in EUR with a −5% catalog, shipping from
  "My Custom Location"). Insignia installed via OAuth with the €0 test plan; product
  `qa-hardening-eur-2026-11-25` set up and published; order #1001, €56.95 (`UE70GTJ5M`;
  `2026-11-25-eur.yMKsYe`). The owner keeps this store as the EUR/two-Market fixture.

**Market switch (24 Nov).** NL→DE (same primary Market): the cart kept the line, the surcharge
dropped, checkout was blocked and repair re-signed for DE. NL→CA: checkout was blocked and nothing
was signed in Canada (`2026-11-25-market-switch.Gr43af`). A fresh-context reviewer re-ran it
independently (`2026-11-25-independent-market.4tNmc8`). A Market-aware stock check is deferred (#637).

**Recovery R1–R7 (24 Nov, `2026-11-25-recovery.*`).** A dropped acceptance retried with the same key;
409 BUSY retried automatically; a dropped proposal offered Retry; an offline upload offered Try again;
a pre-cutover cart line was removed via repair; a tab closed mid-publish ended Published; a billing
API outage showed its message and Try again. The 13 Nov seeded expired-quote cart predated the
production cutover and was removed via repair, so native renewal of an owned expired quote remains
unverified.

**Performance.** Lighthouse on 25 Nov (`2026-11-25-lighthouse.eVpaqZ`): USD −7.0 points (above the
6-point pass, within Shopify's 10-point limit), EUR −1.5. Causes and fixes are tracked in #653.
Production first publish took 25–38 s before #641; republish 9.3–10.1 s after. Production logs only
reach back to container restarts, so a 48 h latency baseline needs persisted logs.

### Deploy AW validation

Shopify version `1267604848641` became active on 26 November. Deploy AW includes cart repair, storefront
polish, publish recovery, and the one-time dependency update. The app still uses Shopify API 2026-07.
Dependabot configuration is removed. pnpm stays at 12.16.1 for offline packaging, TypeScript stays on
6.0.3 for the compiler API, and pg-boss stays on queue schema 43 pending issue #670.

All 17 live Shopify CDN assets matched the qualified build. Web and the worker role read the same fresh
release evidence. A Netherlands test fixture passed artwork upload, a signed EUR cart, and checkout with
a EUR 50.00 subtotal. EUR v2 binds the exact active Shopify version and Function source. See
[deploy AW in the release history](../history/delivery-2026-11-12-to-2026-12-09.md#historical-submission-and-release-records) for the runtime identities and release receipts.

Both native rounds ran on AW with the same code and runtime profile. Fresh EUR qualification used
Shopify's **Add product** action after the duplicated fixture was diagnosed. Insignia recorded each
Bogus order below as Paid and Artwork complete.

| Round | Store and purchase | Signed cart subtotal | Paid total | Shopify order |
| --- | --- | --- | --- | --- |
| 1 | USD reviewer fixture | USD 30.00 | USD 38.00 | #1018 |
| 1 | USD fresh product | USD 50.00 | USD 58.00 | #1019 |
| 1 | EUR retained product | EUR 50.00 | EUR 56.95 | #1003 |
| 1 | EUR fresh product | EUR 25.00 | EUR 31.95 | #1004 |
| 2 | USD reviewer fixture | USD 30.00 | USD 38.00 | #1020 |
| 2 | USD fresh product | USD 50.00 | USD 58.00 | #1021 |
| 2 | EUR fresh product | EUR 25.00 | EUR 31.95 | #1005 |

**Publish timing.** Times run from the merchant's confirmation to durable activation. Both EUR rounds
first showed an inherited-defaults review warning and a conflicting unsaved-draft banner. Reloading
the current draft verified the saved values. The measurements start at the following confirmation.

| Store | Round 1 first | Round 1 republish | Round 2 first | Round 2 republish |
| --- | ---: | ---: | ---: | ---: |
| USD | 28.1 s | 16.9 s | 25.9 s | 15.2 s |
| EUR | 17.4 s | 12.0 s | 17.1 s | 11.7 s |

**Market switch and recovery.** Both EUR rounds confirmed one stocked variant in the Netherlands
and Germany primary Market and in the Canada Market. Round 1 used variant `64553686040906`.
Round 2 used variant `64580209279306` with 9 available at Shop location and 10 at My Custom Location.
The cart re-signed for Germany and reached clean checkout. Canada refused customization. Escape closed the confirmation and repair view, and confirmed
removal reached a fresh empty cart. Both rounds passed native over-stock retry, lost acceptance
response with same-key retry, 409 BUSY retry, dropped proposal, and upload retry. EUR publishes on blank
products activated about 2.5 s and 2.7 s after the admin tab closed.

**Fixture conflict.** The first EUR round initially used Shopify **Duplicate product**. The duplicate
had the same ready registration and policy metafields as its source and no effective Insignia
publication. Publication preparation returned `422 PUBLICATION_UNAVAILABLE` before a provider write.
The editor showed its unconfirmed-request Retry copy. The unprepared intent lapsed after ten minutes.
Both blank-product trials then passed. See [the recorded follow-ups](../backlog/README.md#aw-validation-findings).

**Coverage limits.** The USD reviewer fixture passed keyboard open, Escape, and focus return. Hover,
the small viewport, quiet ordinary-product eligibility, and the stable Customise control passed both
USD rounds. Native physical touch and renewal of an owned expired quote remain unverified. Chromium
and Firefox touch preparation and expired-offer renewal passed local tests. Normal EUR billing loaded
in both rounds. The automated 503 recovery test passed. T3 Preview could not inject the same fault in
the native cross-origin billing frame. Shopify challenged the round 1 USD fresh-product tab after
checkout. Cart emptiness was unverified in that tab. The other recorded carts were verified empty.

**Evidence custody.** Redacted run records on the dev host are under `~/insignia-qa/runs/`.
USD rounds use `2026-11-26-aw-round1-usd.F6UKBX` and `2026-11-26-aw-round2-usd.2z4FNC`.
EUR round 1 uses `2026-11-26-aw-r1-eur.kPc07W` and `2026-11-26-aw-r1-eur-clean.UMhwWA`.
EUR round 2 uses `2026-11-26-aw-r2-eur.0vRXfN`.

**AW storefront performance.** The idle USD and EUR product pages requested the same three AW
JavaScript files. They total 37,048 decoded bytes and 11,356 bytes when gzipped per file, below the
15,360-byte budget. All 17 CDN assets matched the build.

The USD fixture completed three mobile Lighthouse pairs. The control blocked the exact AW asset
prefix. The theme and the app's inline Liquid markup still rendered.

| USD Lighthouse medians | Score out of 100 | LCP | TBT | CLS |
| --- | ---: | ---: | ---: | ---: |
| AW assets loaded | 62 | 5,508 ms | 642 ms | 0 |
| AW assets blocked | 66 | 5,223 ms | 611 ms | 0 |
| Loaded minus blocked | −4 points | +285 ms | +31 ms | 0 |

LCP was higher with AW assets loaded in all three pairs. Score and TBT moved in both directions.
The samples in the first pair started 5 minutes 9 seconds apart because of the quiet-host wait.
The highest recorded one-minute load during the accepted samples was 3.45. Lighthouse recorded no
slow-load warnings. The receipts are in `~/tmp-insignia/release-AW/perf/runs/aw-4CkaaE/` and
`aw-X99Ox7/`. An isolated EUR Lighthouse series still needs storefront access.

### Deploy AX validation

Shopify version `1268027162625` became the sole Active version on 26 November. See
[release history](../history/delivery-2026-11-12-to-2026-12-09.md#historical-submission-and-release-records) for the runtime and database schema.
All 17 Shopify CDN assets matched the qualified build. The Function modules matched AW.

| Native fixture | Items | Customization | Signed cart and checkout subtotal |
| --- | --- | --- | --- |
| USD reviewer fixture, 2 items | $20.00 | $10.00 | $30.00 |
| Netherlands QA fixture, 2 items | €40.00 | €10.00 | €50.00 |

Both buyers uploaded the same synthetic SVG, reviewed the split price, and added the signed line
to Shopify's cart. Both stopped at checkout without placing an order or paying. Both carts were
verified empty after cleanup. The Netherlands result qualified EUR v2 for AX.

The disposable USD QA fixture returned to **Published** after a placement label change.
The Netherlands QA fixture showed **Unavailable for this selection** before artwork when its M
variant had zero stock. Restoring the original 500 units cleared the sold-out hint.
The USD reviewer storefront opened Designer in a signed-out session using the fixture password.
The owner account opened the embedded merchant editor. Shopify reviewer-account access is still
unverified. The AX receipts are in `/srv/data/saas/insignia/releases/review-readiness-849a38e1`.

### Deploy AY validation

The 27 November backend rollout of `254da5c0` kept Shopify version `1268027162625` and both
Function modules. The Foundation build matched the 17 qualified AX theme assets and both Wasm
files byte for byte. The verifier, web and worker passed startup checks. Web and worker independently
read the same fresh release record for each of the USD and EUR fixtures. Roles, application schema
75, queue schema 48 and purchase facts matched the pre-deploy checkpoint. The web guest artwork
route returned its expected 401 for an unverified request and logged the refusal through journald.
Worker startup records also reached journald. The four error-level startup summaries reflected
held uninstall and privacy obligations reproduced from the pre-deploy checkpoint. Those obligations
remain open.

The native merchant and buyer walkthroughs on AY and the 48-hour logging baseline remain open.
The AX walkthrough above is evidence for its original backend and the same Shopify assets.

### Deploy AZ validation

Main `7c70ae29` kept Shopify version `1268027162625` and both Function modules. The exact
Foundation artifacts matched AY's 17 qualified theme assets and both Wasm files. The verifier,
web and worker were healthy by `11:47:43Z`. Post-deploy roles, ACLs, application schema 75,
queue schema 48 and protected purchase facts matched the restore-verified checkpoint.

Web and quiesced worker-role reads matched fresh release evidence for the USD and EUR fixtures.
An initial extra reader reached the worker's four-connection role limit while the running
worker held its two configured pools. The repeated read while quiesced passed and the worker
resumed healthy. The pre-deploy checkpoint reproduced the worker's four held-obligation
summaries. The AZ verifier scanned the same 1,011 phases in a median of 1,383 ms over
three warm read-only scans. The AY serial scan measured 1,761 ms in the earlier comparison.
These numbers cover settlement scanning.

Stable-name journal queries returned both AY and AZ container records for web and worker.
The query covered roughly eleven hours and contained two guest artwork timing events. The
48-hour baseline and native merchant, duplicate-product, blank EUR Setup, and USD/EUR
checkout walkthroughs remain open before resubmission.

### Deploy BA validation

[#688](https://github.com/Optidigi/insignia/pull/688) merged as `e73f2a69`. The
[#689 binding](https://github.com/Optidigi/insignia/pull/689) merged as `c4375cb3` with the same
tree and parents as Runtime `46004394586`. Production is healthy on the new web, worker and
verifier images. Application schema 75, queue schema 48, roles and protected purchase facts matched
the restore-verified checkpoint. The worker reported the held privacy and uninstall obligations
tracked on AZ.

Shopify confirmed `1269249933313` as sole Active in the 60-version inventory. Both cart Functions
still match AX byte for byte. A live USD product page loaded the new asset prefix. Fetching all
17 assets in that browser returned HTTP 200 and matched the staged SHA-256 for each file. Web and
worker independently read the same fresh release evidence for each of USD and EUR by
`13:25:05Z`, about 19 minutes after candidate creation began. EUR v2 now uses the BA version.

- **USD buyer.** Uploaded the test SVG and reached a $25.00 quote. After reloading, the Designer
  offered the saved design and fetched the artwork preview successfully. One signed v3 line
  reached Shopify checkout at $25.00.
- **EUR buyer.** Uploaded the test SVG, received a €25.00 quote and reached Shopify checkout at
  €25.00 with one signed v3 line.
- **Merchant.** The live Products list showed `Published` and `Shopify: Active` separately
  for the USD test product.

No payment was submitted. Both test carts were empty at the end. The native duplicate-product
refusal and blank EUR Setup checks, the 48-hour log baseline, isolated EUR Lighthouse and
reviewer access remain open.

### BA validation round 1

Round 1 started on 27 November. Shopify readback still showed version `1269249933313` as sole Active.
The running BA image and Compose identities matched the deployment record. Foundation and
Runtime had passed on the release tree.

- A signed-out browser opened the exact USD reviewer product `10645326954779`, added artwork
  and reviewed two units at $15.00 each. Shopify checkout showed $30.00 with one signed line.
  A separate 390-pixel viewport passed keyboard open, Escape and focus return.
- The EUR fixture reached checkout at €25.00. Switching NL to DE retained the signed cart
  line and blocked checkout until review. After the buyer accepted the €25.00 total again,
  the cart carried a replacement authorization and checkout opened normally. Canada returned
  the country-or-currency explanation before artwork entry. No payment was submitted.
  Both test carts were empty at cleanup, and the EUR session returned to NL.
- The retained EUR duplicate `16266402726218` showed the Insignia-field support refusal and
  closed publish review without a Retry prompt. It had no effective publication or durable
  publication operation before or after the test.
- New labelled Shopify Draft fixture `16269466141002` reached the inherited-defaults pause.
  The unsaved banner cleared, and the image measurement, placement and €5.00 price survived
  reload. The first successful publish took 11,644 ms. Republish after a placement label edit
  took 9,202 ms. These are individual native timings. The Shopify product remains Draft.
- Shopify's current-installation readback showed `read_orders` and no `read_all_orders` on both
  the USD reviewer and EUR hardening test shops. The focused local buyer and merchant suites
  passed 40 tests. All 315 Function replays passed against the deployed Wasm. Peak instruction
  count was 8.51 million against 11 million, and peak linear memory was 1,600 KiB.

Receipts are on the operator host under `~/insignia-qa/runs/2026-11-27-ba-round1.J33L9D`.
The Function receipt is in `~/insignia-qa/runs/2026-11-27-ba-functions.0MUegl`.

Round 1 is open. Independent merchant access reached Shopify sign-in. The 48-hour journal window
has yet to elapse, and a dedicated EUR Lighthouse profile still needs storefront access.
Round 2 starts after the required checks close.

### Deploy BB release validation

The combined Designer and merchant fixes passed Foundation and Runtime on main `81434785`.
All 17 staged theme assets matched that qualified storefront build. The inactive version readback
matched BA outside the theme assets, including both Function binaries and scope configuration.
The binding [#695](https://github.com/Optidigi/insignia/pull/695) merged as `658fab8a`, with the
same tree and parents as Runtime `46047054191`. Both isolated checkpoint restores matched
schema 75, queue schema 48, roles, ACLs, protected purchase facts and queue jobs. Live readback
matched the protected facts after the backend rollout.

Shopify showed `1269561884673` as sole Active in the exact 61-version inventory at `18:21:50Z`.
EUR v2 changed only its active-version reference. Web and worker independently agreed on
fresh release records for both test stores by `18:22:12Z`. All seven Insignia containers were healthy.
The rollout used no migrations or grant changes.

### Deploy BB native QA

The focused run exercised the exact USD reviewer fixture. Two signed units reached Shopify
checkout at $30.00. The EUR fixture reached checkout at €25.00. The Netherlands-to-Germany
switch blocked the old authorization until the buyer reaccepted €25.00. Canada showed the
expected restriction before artwork entry. Both carts were verified empty.

Both broad rounds used BB. In each round the USD shopper reached checkout at $69.00 with two
signed lines for three items, and verified an empty cart after cleanup. Both first-time merchants
published fresh, labelled Insignia setups while the Shopify products stayed Draft.
Returning-merchant checks confirmed save and reload, republish, the copy thumbnail fallback,
configured-destination protection, and the expected refusal without stale retry advice.
No payment or order was submitted.

Round 2 reopened the retained refusal fixture before the previous unprepared request had
expired. Publish was disabled for the specified 10-minute window. The reopened editor gave
no reason during that window. After expiry, Publish became available, and the expected refusal
reproduced with no effective publication or durable operation. Track the missing explanation
as a UI follow-up. The existing publication guard behaved as specified.

No 503 or confirmed functional regression surfaced in the sampled traffic. Preview could
not attribute resource 401s or a single stalled checkout reentry click that succeeded on the
next attempt. The live artwork picker name remained unverified in Preview. Four isolated
buyer recovery tests and 14 browser accessible-name cases passed on the exact BB assets.
Native fault recovery, successful copying to a disposable destination and populated method-default
inheritance were outside the demonstrated coverage.

Independent reviewer access, the 48-hour log baseline, and isolated EUR Lighthouse were open
at the end of these BB rounds. See the later [EUR Lighthouse results](#deploy-bb-isolated-eur-lighthouse)
and [BD validation](#deploy-bd-native-validation) for current evidence.
The private receipts are in the operator's BB focused and broad QA run directories.

### Final reviewer walkthrough and billing retest

On 27 November, two more runs on BB took the exact USD reviewer fixture through artwork
upload, one signed line with two $15.00 units, and $30.00 Shopify checkout. Checkout reentry
worked in both runs. One Preview action needed a second click. The available request trace
did not establish a cause. Both carts were verified empty. No payment or order was submitted.
The owner session opened product Setup and the Insignia Orders search. Independent reviewer
access is still unverified. Insignia requires Shopify's store-owner role for Orders and
artwork, so a regular staff invitation would leave those screens untested.

On the disposable billing dev store, Standard switched from annual to monthly and back
to annual. Shopify explicitly marked both approvals free to test. Both the embedded Billing
screen and Shopify's installed-app settings showed the effective cadence at zero cost.
Shopify's current charges page showed a zero running total. The store finished on its
original annual test plan. Paid charge history and Shopify's treatment of same-plan cadence
switches under requirement 1.2.3 remain open.

### Deploy BB isolated EUR Lighthouse

On 27 November, a dedicated signed-out visitor profile on the EUR hardening storefront
completed three mobile loaded/blocked Lighthouse pairs per page. The live CDN matched
all 17 qualified BB assets. All 18 accepted runs completed without Lighthouse slow-load warnings.

| Page | Weight | Loaded | Assets blocked | Difference |
| --- | ---: | ---: | ---: | ---: |
| Home | 17% | 91 | 91 | 0 |
| Product | 40% | 78 | 80 | −2 |
| Collection | 43% | 91 | 91 | 0 |
| Weighted | 100% | 85.8 | 86.6 | −0.8 |

The local comparison was within Shopify's 10-point benchmark. Blocking the exact BB
asset prefix preserved the theme and app's inline markup, so this comparison measures
the loaded assets' impact. Shopify's before-and-after install test can capture other changes.
The private receipt and run summaries are under the final BB QA performance run directory.

### Deploy BC billing validation

Main `9387f43b` supplied the qualified images from Runtime `46076790812`. Foundation's second
attempt passed after the first runner's package-mirror failure. The database checkpoint
restored with matching protected records, and the Free product migration passed on that
restore before it was applied. Application schema 76 and queue schema 48 are live.
Protected purchase facts, ACLs and the Shopify Active app version `1269561884673` matched.

Shopify's plan selector exposed Free, Standard and Pro with monthly paid pricing only.
The draft English listing read back the names and plan features. The disposable
`insignia-billing-qa-1126` store moved from its legacy annual development contract to monthly
Standard, then Pro, Standard, Free and Standard. Approval screens showed no-charge test
terms. Insignia's effective plan and the monthly Standard and Pro amounts matched Shopify.
Free became effective on the test store and the Billing screen exposed the Free product
choice. The store finished on monthly Standard. No payment, reinstall or order was needed.

The exact USD reviewer fixture reached Shopify checkout at $30.00 with two $15.00 units
on one signed v3 line. The cart was verified empty after cleanup. The live transition test
did not exercise publishing on Free, Pro batch production, or a deferred paid-to-Free
change. Those cases have supporting local checks and remain separate from this provider receipt.

### Deploy BD native validation

On 28 November, [#702](https://github.com/Optidigi/insignia/pull/702) replaced only web
with main `f9e09522` from [Runtime run 46151931497](https://github.com/Optidigi/insignia/actions/runs/46151931497).
The CI archive and native image matched manifest `sha256:e400ce77f3d2118e50aadd28fdb759d54f8243215b7937a3b4d644b0611a17ea`.
The restore-verified checkpoint matched live schema 76, queue schema 48, roles and protected
purchase facts after both rounds. Shopify version `1269561884673` and the existing EUR binding
continued to serve signed checkout. The web service was healthy and public liveness returned 200
at 14:05 UTC. The prior web image is in verified off-host custody.

Two sequential owner-session rounds on rewrite-dev opened the exact direct editor URL that had
failed on BC. Direct navigation, reload, Free publication of the selected disposable product
and refusal of the second product all worked. Each round switched Standard → Free → Pro →
Standard through Shopify's no-charge test approval. Each already-signed USD reviewer cart
still reached checkout at USD 30.00 after downgrading to Free. Pro artwork-later reached checkout
at USD 25.00 in both rounds. Both Pro exports prepared two pages for historical test orders #1020
and #1021, and Standard still showed the historical order as Paid with batch tools disabled.
The EUR hardening product separately reached checkout at EUR 25.00 using the same deployed web.

QA restored monthly Standard and the fixture settings, emptied both storefront carts, and
stopped before payment. A sample of 879 structured web records contained no application request
failure events and one expected Free-tier entitlement denial. The two rounds do not verify an
independent Shopify reviewer login or the full 48-hour journal window.

### Deploy BE validation

On 29 November, [#708](https://github.com/Optidigi/insignia/pull/708) replaced web with main
`ef00e33f` from [Runtime run 46295383127](https://github.com/Optidigi/insignia/actions/runs/46295383127).
The archive and deployed Docker image matched manifest
`sha256:704265c0c5f6e5e1b0568aef200f248b338161a262db7f5c3782fc9f8f62a29d`.
All 17 qualified storefront assets matched the staging of Shopify Active `1269561884673`.
The restore-verified checkpoint matched schema 76, queue schema 48, role grants and protected
purchase facts after replacement. Web was healthy and public liveness returned 200.

The built browser regression verified that the merchant can retry an answered publication
failure with the exact request body and idempotency key. Two consecutive independent persona
rounds passed on the same release. Merchant fixtures `10663514800411` and `10663522337051`
saved and survived direct reload, published on the first attempt, and opened the buyer preview.
Both still showed Shopify Draft. The server recorded both publish requests as accepted and active.

Mobile shopper checkouts reached USD 46.00 and USD 69.00 at the displayed prices and quantities.
Both reviewer checkouts on the designated native fixture showed USD 30.00. Both reviewer rounds
verified effective no-charge Standard → Pro → Free → Standard and order #1020 artwork and
production exports. All test carts were verified empty. No further orders were placed in these rounds.

Shopify Preview and console observations had no confirmed app failure. The sticky button opened
Designer on a signed-out native storefront at 390 px. The localized accessible-name tests and
the 390 px Chromium AX probe identified the controls that Preview's snapshot omitted. First-click
Settings rendered without reload in fresh retests after both reviewers noted startup friction.
The sampled web logs recorded no app request-failure events during the BE runs. These are bounded
dev-store observations. The Shopify submission is still a draft for owner review.

### Independent Shopify owner rehearsal

On 29 November, QA Optidigi created `insignia-review-qa` as a US Basic development store
under Optidigi. The Shopify-managed installation opened released Insignia inside Admin.
Shopify CLI showed Active version `1269561884673` with tag `native-qa-guidance-81434785`.
Orders opened and showed the empty Orders state under the independent owner session.

The QA owner set up the fresh fixture `15605075574996`. The editor explained missing
calibration and a missing method before the owner supplied them. A USD 5.00 placement price
on the USD 10.00 product survived draft save and direct editor reload. Insignia published
in about 35 seconds. Shopify read back the storefront embed as Enabled on the published theme.

The temporary Shopify theme preview declined the cart add as sold out. The native storefront
accepted the same product after stock and configuration refreshed. The password-protected
storefront required only visitor access. One v3 signed line held two units at USD 15.00 each.
Shopify checkout showed USD 30.00 and the cart was emptied. QA stopped before payment.

Shopify marked all plan approvals no-charge. Insignia showed Standard, Pro, Free and
restored Standard as effective in order. The rehearsal confirms an independent Shopify
owner's access.

The follow-up used Shopify's Test Payment Gateway for one order on that dev store. Order
#1001 showed Test, Paid and Artwork complete in Insignia. The owner opened the verified PNG
preview and downloaded the original SVG byte for byte. The individual production sheet
downloaded as a valid PDF. With a no-charge Pro contract, the batch ZIP contained the same
original and the batch PDF contained one worksheet. The earlier BD run covers a multi-order
batch. QA restored Standard and verified the buyer cart was empty. The test-only gateway
and order remain on the QA store.

### Private reviewer instructions

On 29 November, the saved English app-testing instructions were updated and verified after
reload in Shopify. They direct reviewers to their Shopify review store's owner session for
Orders and artwork, the normal storefront product page for customization, and Shopify's
test gateway for test orders. They list Free, USD 49.99 every 30 days for Standard and USD
69.99 every 30 days for Pro, with no-charge development-store switches. The existing fixture
and private access instructions were retained, along with the Insignia-account exemption.
The billing step directs reviewers back to Settings → Billing if Shopify returns to Home
after approval.
The listing remained a draft and the submission action was untouched.

On 13 December, a v2 draft replaced the unfilled 10 December template after an independent walkthrough failed it. It stayed in private operator custody. The draft recorded what was verified read-only:

- The reviewer storefront is `insignia-rewrite-dev`. It serves the production `1293353353217` assets, has only a United States Market and shows no country selector.
- On the reviewer product, the Designer labels match the draft, and Placement 1 adds USD 5.00 to the USD 10.00 base.
- On the Staging 6 USD fixture, choosing Philippines, Belgium or Spain shows Customise disabled as “Sold out”, not the unavailable explanation. Shopify reports every variant unavailable in those Markets. Choosing United States opens the Designer without a redirect. This differs from the [10 December result](#10-december-staging-verification). [#947](https://github.com/Optidigi/insignia/pull/947) fixes it on [Staging 7](#13-december-staging-7-unsupported-market-release); production still showed the Staging 6 behaviour on 13 December while its candidate awaited activation.

The private v5 draft was reviewed outside Git on 15 December. The owner still needs to paste it
into Shopify and resubmit. A separate incognito check on the USD development storefront reached
the password gate only. The protected reviewer fixture was untouched. Reviewer-equivalent login
and the independent walkthrough using v5 remain unverified. The November rehearsal used the
instructions saved in Shopify at that time.

### Final reviewer rehearsal

On 29 November, the saved instructions unlocked the USD reviewer storefront on
`insignia-rewrite-dev`. On the exact product, Designer displayed USD 20.00 for two base items
and USD 10.00 for customization before the buyer clicked **Add to cart**. The native cart
and Shopify checkout both displayed USD 30.00. The cart was emptied after the check.

On the disposable `insignia-billing-qa-1126` store, canceling monthly Standard approval
left Free active. Monthly Standard approval, uninstall, reinstall and reapproval all
completed through Shopify. Insignia showed Standard at USD 0.00 per 30 days after
reapproval and cleared the scheduled cancellation.

The English draft was saved and reloaded with the checkout proof and the 27 November Shopify
Admin API result for the exact reviewer store. Shopify returned `read_orders` and omitted
`read_all_orders` in that readback. Active version `1269561884673` uses the same scope configuration.
A fresh CLI query from prod was refused, so the draft dates the scope evidence to the actual
successful readback. The Partner Dashboard showed **Draft · Ready to submit**.

The rehearsal receipt and 43-second checkout clip are in
`~/insignia-qa/runs/2026-11-29-final-review.L35Je0/` on the operator host.

### 48-hour journal readback

The read-only host journal query covered 27 November 01:05 UTC through 29 November 01:05 UTC.
The stable web name returned 5,203 records from 11 container IDs. The worker name returned
305 records from seven container IDs. The window included six recorded admin request failures,
matching the six previously reproduced editor failures on BC. It contained no logged buyer
request failures and six buyer rejections. These are structured event counts, and idle intervals
without entries do not measure availability.

Successful request samples included 63 buyer config requests, 25 proposals and 23 acceptances.
Median acceptance was 873 ms with a 3,683 ms sample p95. The 16 requests that returned an
accepted active publication had a 12,083 ms median, a per-request measure that does not establish
first-publication p95. This is a dev-store baseline.

## Other review items

| Requirement | Verified and remaining evidence |
| --- | --- |
| 1.1.9 Buyer consent | AX showed the item subtotal, customization subtotal and quote before **Add to cart** in USD and EUR. The signed cart and native checkout subtotals matched. The expired quote browser regression requires a new acceptance when terms change. Shopify has yet to confirm how it classifies Insignia's Cart Transform price under the fee guidance. |
| 1.2.2 Billing lifecycle | The [final rehearsal](#final-reviewer-rehearsal) verified decline, approval, reinstall and reapproval on monthly Standard at no charge. The earlier annual-plan run is retained at `~/insignia-qa/runs/2026-11-26-billing-lifecycle.QJ2UbX/receipt.md`. |
| 1.2.3 Plan changes | BC verified distinct Free, Standard and Pro switches in both directions through Shopify's plan selector, with effective Insignia readback and no reinstall. Shopify marked the approvals no-charge on the dev store. The owner has no billed installation for paid invoice evidence. See [BC billing validation](#deploy-bc-billing-validation). |
| 3.2.1 Older order scope | The production declaration includes `read_orders`, which provides the standard 60-day order window. `read_all_orders` is absent from both required and optional scopes. Insignia uses the required `unauthenticated_read_product_listings` scope to check buyer-Market variant availability through Shopify's Storefront API. That scope grants product-listing access only. The November fresh-install and access readbacks remain historical proof in the [public reviewer evidence page](../../apps/site/public/review-943780e899a39a0fa1664d29/order-scopes.html). See the [v11 scope readback](#16-december-production-v11-release-readback), [public HTTP and hash proof](#16-december-public-order-scope-proof) and [v10 scope acceptance](#15-december-version-10-reviewer-checks). |
| 2.1.1 Customized product | The [final rehearsal](#final-reviewer-rehearsal) verified USD 30.00 in Designer, native cart and checkout on the exact reviewer product. Earlier test orders and the Canada refusal remain in the release history above. |
| 4.5.4 and 4.5.5 Access | QA Optidigi verified the released app with an independent store-owner identity on 29 November. See [current reviewer access status](#private-reviewer-instructions). |

## Release record

1. Run the required `ci` check, including the browser and buyer HTTP regressions.
2. Follow [promote to production](../../deployment/m5-runtime/README.md#promote-to-production) and, for a Shopify
   version, [activate a production version](../../deployment/m5-runtime/README.md#activate-a-production-shopify-version).
   Check that the active Shopify version, runtime release profile and EUR qualification match.
   Verify Shopify serves the actual extension assets and obtain fresh Function admission.
3. Complete the [9 December checks](#9-december-review-feedback) and attach current evidence for the
   purchase path, scope, billing and independent reviewer access. Record the exact released versions
   and fixture used in delivery state. Use the Partner Dashboard to resubmit when Shopify allows it,
   the evidence is complete and the owner has reviewed it.

Automatic shop erasure is live. The [delivery state](state.md#deployed-identities) records live
completion and isolated restore evidence. Three historical drafts remain on hold because later
installations share those rows. The [retention decision](shopify-erasure-retention.md) defines
what may remain.
