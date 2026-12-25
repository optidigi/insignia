# Shopify review resubmission

This is the live checklist. The owner decides when to resubmit ([active assignment](state.md#active-assignment)); the last resubmission was on 30 November 2026. [Deployed identities](state.md#deployed-identities) has the live releases. Earlier rounds are in the [review evidence through 16 December](../history/shopify-review-through-2026-12-16.md).

Production has had every market and currency since the [release of 23 December](../history/delivery-2026-12-23.md#production-release-and-staging-21b-activation).

**Left to do (owner):**
1. **Encrypted backups on a separate server.** The privacy page, the terms and the protected customer data answers say that they exist, but no backup job runs yet ([checklist](state.md#owneroperator-checklist)). Set them up first.
2. **Reviewer instructions.** Paste v9 into Shopify ([instructions](#private-reviewer-instructions)). Don't use v8: it describes country limits that no longer exist.
3. **Listing text.**
   - Customized products sell in every active Market and every currency Shopify offers.
   - Company customers (Shopify B2B) buy at their own prices. Say this only once production runs with company prices ([state](state.md#active-assignment)); until then say that customers signed in to a company account can't buy customized products yet. Volume prices are not supported either way.
   - Gift cards can't be customized.
   - After an uninstall, the designs and files of orders stay until Shopify asks for erasure (about 48 hours) or at most 72 hours, and are back after a reinstall in that time. A setup's uploaded photos stay until that request, or 30 days. Uploads that were never ordered go at once; a design already in a cart is kept like the design of an order.
4. **Screenshots.** Replace those that show the old **Preview** and **Test** buttons (now **Preview in store**) or the old Products page.
5. **Install requirements and account.** Remove any limit to USD, EUR or a primary Market. Check the emergency contact. If an old approval for `read_all_orders` is still there, give it back.
6. **Reviewer access.** Verify a reviewer-equivalent login and walk through Admin and storefront from an independent session.
7. **Resubmit.** Review the evidence and submit in the Partner Dashboard ([release record](#release-record)). The protected customer data request is complete and saved (last changed on 9 December). It stays a draft until then and goes in with the submission.

**Separate from the review (owner): terms update.** The terms promise 30 days' notice, by email or in the app, before any change. The fuller text on deletion and return is ready but not published: the item "Deletion and return" in `terms.html` and `voorwaarden.html` in [`b7ab8cdc`](https://github.com/optidigi/insignia/commit/b7ab8cdcea09212654e1cea97774d36a06ef50ad). Announce it first, then publish it.

## 9 December review feedback

Shopify reported the behavior below. The Market switch ([#835](https://github.com/Optidigi/insignia/pull/835)) and Browse files ([#834](https://github.com/Optidigi/insignia/pull/834)) fixes are active on staging and production. Evidence for the current submission:

- [Production checks on Staging 21b](../history/delivery-2026-12-23.md#checks-on-production-stores), 23 December: the Active Shopify version. Part A of the v9 instructions on the reviewer product, Belgium open on the USD store, and a paid EUR test order.
- [Rehearsal of the v9 instructions](../history/delivery-2026-12-23.md#last-checks-on-staging), 23 December: part B on a new pound store on staging, up to a paid order.
- [Production checks on v15](../history/delivery-2026-12-21.md#v15-activation), 21 December: the cart on the Horizon theme, a paid EUR test order, a USD cart up to checkout and the Belgium refusal.
- [Last short round](../history/delivery-2026-12-21.md#last-short-round-and-the-cart-box-on-horizon), 21 December: the v8 instructions on a new store. Every step passed; two cart faults on Horizon are fixed in v15.
- [Last recheck](../history/delivery-2026-12-21.md#last-recheck-before-the-resubmission), 21 December: new testers and a second self-review on production v14, with every finding fixed and released.
- [Final test round](../history/delivery-2026-12-21.md#final-test-round-after-the-fixes), 21 December: new testers on production, and the v7 instructions followed on a fresh install.
- [Production checks on v14](../history/delivery-2026-12-21.md#production-checks-on-v14), 21 December.
- [Self-review against Shopify's requirements](../history/shopify-self-review-2026-12-21.md), 21 December.
- [Reviewer rehearsal on production v12](../history/delivery-2026-12-20.md#reviewer-rehearsal-on-production-v12), 20 December: the full instructions on the live app, a fresh install, all country switches, Browse files and a test order.
- [Country check on the USD production store](../history/delivery-2026-12-20.md#country-check-on-the-usd-production-store), 20 December: the Philippines (USD and PHP), Belgium, Canada and Spain were refused with an empty cart; the United States opened Designer.
- [v14 Lighthouse checks](../history/delivery-2026-12-21.md#production-lighthouse-version-14), 21 December: within the mobile benchmark on both test stores.
- [v12 Lighthouse checks](../history/delivery-2026-12-20.md#production-lighthouse-version-12), 20 December: within the mobile benchmark on both test stores.
- [Staging 11 buyer checks](#16-december-staging-11-buyer-checks): the Philippines start, USD checkout arrival and a paid EUR test order.
- [Production v11 readback](#16-december-production-v11-release-readback): the EUR test order and USD checkout.
- [Production v12 buyer checks](../history/delivery-2026-12-19.md#production-staging-12-activation), 19 December: USD and EUR quote, cart and checkout, and the Belgium refusal, with the gaps listed there.
- [v11 Lighthouse checks](#16-december-production-lighthouse-version-11): within the mobile benchmark on both test stores.
- [Public scope evidence](#16-december-public-order-scope-proof).

Earlier checks of the same paths: [staging, 10 December](../history/shopify-review-through-2026-12-16.md#10-december-staging-verification) and [production v10](../history/shopify-review-through-2026-12-16.md#15-december-version-10-reviewer-checks).

| Requirement | Reviewer finding and resubmission check |
| --- | --- |
| 5.1.2 Storefront localization | The reviewer started in the actual Philippines/USD storefront context and used Shopify's localization selector to switch to the United States, Belgium and Spain. The reviewer observed native buy buttons and a loop when using **Customise**. Repeat those switches with the reviewer product and verify availability against the shop's currency in the buyer's actual country and Market. **Customise** should open Designer and allow the customized purchase path. Every active Market must open; production has done this since 23 December. See the [pricing specification](../architecture/implementation-plan.md#4-pricing-engine). |
| 2.1.1 Designer artwork | The reviewer reports that **Browse files** closes the Designer artwork uploader without a usable file chooser. Repeat the reviewer flow in Designer and verify that the native chooser opens, a file can be selected and the artwork is added to the design. An earlier live native chooser check passed. The [13 December WebKit check](#13-december-webkit-chooser-check) passed; the native Safari file panel on macOS/iOS is unverified. |
| 4.5.4 and 4.5.5 Reviewer access | Verify the current reviewer instructions from an independent session. Walk through Shopify Admin and the storefront using the access a reviewer receives. Include any applicable test credentials in the private Shopify instructions and verify that the flow requires no external authentication. The [29 November rehearsal](../history/shopify-review-through-2026-12-16.md#independent-shopify-owner-rehearsal) is evidence for its own setup. |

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

### 13 December WebKit chooser check

The WebKit engine was verified locally with Playwright WebKit (2.1.1). A genuine user-activated
click on **browse files** inside the sandboxed Designer frame was used. A real browser-generated
cancel no longer closed the uploader, and retrying and choosing an image applied the artwork. A
control build without the [#834](https://github.com/Optidigi/insignia/pull/834) fix closed the
uploader on cancel, reproducing the reviewer's report. The native Safari file panel on macOS/iOS is
unverified; the owner chose to skip it unless a Mac or iPhone check becomes available.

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

The server promotion and version switch verified service health, all 22 theme assets and fresh admission by web and worker. The initial signed-in USD preview verified matching EN, NL and DE titles, chooser cancellation and retry, a decoded upload and the signed cart at $1,409.90 for two units. No native country selector appeared and the password gate blocked checkout. The test line was removed. The follow-up through Shopify Theme Preview reached checkout with a fresh design and the same total. Belgium and Spain showed the refusal with an empty cart. The theme had no native country selector. Selecting the Philippines in the preview toolbar left the product in US/USD, so the production Philippines context remains unverified. The [staging buyer checks](#16-december-staging-11-buyer-checks) and [production v10 rehearsal](../history/shopify-review-through-2026-12-16.md#15-december-version-10-reviewer-checks) cover their respective releases. [Production switch and rollback](../history/delivery-2026-12-16.md#production-v11-promotion-and-switch).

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
- On the Staging 6 USD fixture, choosing Philippines, Belgium or Spain shows Customise disabled as “Sold out”, not the unavailable explanation. Shopify reports every variant unavailable in those Markets. Choosing United States opens the Designer without a redirect. This differs from the [10 December result](../history/shopify-review-through-2026-12-16.md#10-december-staging-verification). [#947](https://github.com/Optidigi/insignia/pull/947) fixes it on [Staging 7](../history/shopify-review-through-2026-12-16.md#13-december-staging-7-unsupported-market-release); production still showed the Staging 6 behaviour on 13 December while its candidate awaited activation.

On 20 December the instructions were followed completely on production v12 ([rehearsal](../history/delivery-2026-12-20.md#reviewer-rehearsal-on-production-v12)),
including the storefront password in a private window, and corrected where they were unclear. On
21 December they were updated for v14 and followed again ([checks](../history/delivery-2026-12-21.md#production-checks-on-v14)).
The [final round](../history/delivery-2026-12-21.md#final-test-round-after-the-fixes) followed them once more and reworded one step.
The [last recheck](../history/delivery-2026-12-21.md#last-recheck-before-the-resubmission) followed them again on a new store and added
where the buyer sees the price. The result was the private v8 text, and the
[last short round](../history/delivery-2026-12-21.md#last-short-round-and-the-cart-box-on-horizon) followed that text without changes.

**Current text: v9**, outside Git at `~/insignia-qa/shopify-review/block-v9.txt` on the operator host. It covers every market and currency.
On 23 December part A was followed literally [on production](../history/delivery-2026-12-23.md#checks-on-production-stores) and part B [on staging](../history/delivery-2026-12-23.md#last-checks-on-staging); every step passed and a few words were made clearer. The store password is only in Shopify. Opening the Shopify admin with a reviewer's own login remains unverified; the November
rehearsal did that with the instructions saved in Shopify at that time.

## Other review items

| Requirement | Verified and remaining evidence |
| --- | --- |
| 1.1.9 Buyer consent | AX showed the item subtotal, customization subtotal and quote before **Add to cart** in USD and EUR. The signed cart and native checkout subtotals matched. The expired quote browser regression requires a new acceptance when terms change. Shopify has yet to confirm how it classifies Insignia's Cart Transform price under the fee guidance. |
| 1.2.2 Billing lifecycle | The [final rehearsal](../history/shopify-review-through-2026-12-16.md#final-reviewer-rehearsal) verified decline, approval, reinstall and reapproval on monthly Standard at no charge. The earlier annual-plan run is retained at `~/insignia-qa/runs/2026-11-26-billing-lifecycle.QJ2UbX/receipt.md`. |
| 1.2.3 Plan changes | BC verified distinct Free, Standard and Pro switches in both directions through Shopify's plan selector, with effective Insignia readback and no reinstall. Shopify marked the approvals no-charge on the dev store. The owner has no billed installation for paid invoice evidence. See [BC billing validation](../history/shopify-review-through-2026-12-16.md#deploy-bc-billing-validation). |
| 3.2.1 Older order scope | The production declaration includes `read_orders`, which provides the standard 60-day order window. `read_all_orders` is absent from both required and optional scopes. Insignia uses the required `unauthenticated_read_product_listings` scope to check buyer-Market variant availability through Shopify's Storefront API. That scope grants product-listing access only. The November fresh-install and access readbacks remain historical proof in the [public reviewer evidence page](../../apps/site/public/review-943780e899a39a0fa1664d29/order-scopes.html). See the [v11 scope readback](#16-december-production-v11-release-readback), [public HTTP and hash proof](#16-december-public-order-scope-proof) and [v10 scope acceptance](../history/shopify-review-through-2026-12-16.md#15-december-version-10-reviewer-checks). |
| 2.1.1 Customized product | The [final rehearsal](../history/shopify-review-through-2026-12-16.md#final-reviewer-rehearsal) verified USD 30.00 in Designer, native cart and checkout on the exact reviewer product. Earlier test orders and the Canada refusal remain in the release history above. |
| 4.5.4 and 4.5.5 Access | QA Optidigi verified the released app with an independent store-owner identity on 29 November. See [current reviewer access status](#private-reviewer-instructions). |

## Release record

1. Run the required `ci` check, including the browser and buyer HTTP regressions.
2. Follow [promote to production](../../deployment/m5-runtime/README.md#promote-to-production) and, for a Shopify
   version, [activate a production version](../../deployment/m5-runtime/README.md#activate-a-production-shopify-version).
   Check that the active Shopify version and runtime release profile match.
   Verify Shopify serves the actual extension assets and obtain fresh Function admission.
3. Complete the [9 December checks](#9-december-review-feedback) and attach current evidence for the
   purchase path, scope, billing and independent reviewer access. Record the exact released versions
   and fixture used in delivery state. Use the Partner Dashboard to resubmit when Shopify allows it,
   the evidence is complete and the owner has reviewed it.

Automatic shop erasure is live. The [delivery state](state.md#deployed-identities) records live
completion and isolated restore evidence. On 23 November 2026, three historical drafts were on hold
because later installations shared those rows ([record](../history/delivery-2026-11-12-to-2026-12-09.md#submission-and-release-evidence)).
On 10 December all six original shops (12 installations) were erased
([record](../history/delivery-2026-11-12-to-2026-12-09.md#production-1011-december-2026)). On 19 December
the last held shop was erased, no other shop was held and the hold warning stopped
([record](../history/delivery-2026-12-19.md#migration-88-and-the-erasure-on-production)). The [retention decision](shopify-erasure-retention.md) defines
what may remain.
