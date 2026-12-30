# Shopify review resubmission

This is the live checklist. The owner decides when to resubmit ([active assignment](state.md#active-assignment)); the last resubmission was on 30 November 2026. [Deployed identities](state.md#deployed-identities) has the live releases.

**Left to do (owner):**
1. **Protected customer data answers.** The saved answer about backups still describes a separate server in the Netherlands: replace it with the words of the [privacy page](../../apps/site/src/pages/privacy.astro). Add PostHog and the usage statistics to the answers about third parties, purpose and retention.
2. **Reviewer instructions.** Paste v11 into Shopify ([where it is](#reviewer-instructions)), not the older text that is saved there.
3. **Listing text.**
   - Customized products sell in every active Market and every currency Shopify offers.
   - Company customers (Shopify B2B) buy at their own prices. Volume prices are not supported.
   - Gift cards can't be customized.
   - After an uninstall, the designs and files of orders stay until Shopify asks for erasure (about 48 hours) or at most 72 hours, and are back after a reinstall in that time. A setup's uploaded photos stay until that request, or 30 days. Uploads that were never ordered go at once; a design already in a cart is kept like the design of an order.
4. **Screenshots.** Replace those that show the old **Preview** and **Test** buttons (now **Preview in store**) or the old Products page.
5. **Install requirements and account.** Remove any limit to USD, EUR or a primary Market. Check the emergency contact. If an old approval for `read_all_orders` is still there, give it back.
6. **Reviewer access.** Verify a reviewer-equivalent login and walk through Admin and storefront from an independent session.
7. **Resubmit.** Review the evidence and submit in the Partner Dashboard ([release record](#release-record)). The protected customer data request is complete and saved as a draft; it goes in with the submission.

**Separate from the review (owner): terms update.** The terms promise 30 days' notice, by email or in the app, before any change. The fuller text on deletion and return is ready but not published: the item "Deletion and return" in `terms.html` and `voorwaarden.html` in [`b7ab8cdc`](https://github.com/optidigi/insignia/commit/b7ab8cdcea09212654e1cea97774d36a06ef50ad). Announce it first, then publish it.

## What the last reviewer found

Shopify reported this on 9 December. Every fault is fixed and live in production. Check each again on the version that goes in, as a reviewer would.

| Requirement | The reviewer saw | Check |
| --- | --- | --- |
| 5.1.2 Storefront localization | Starting in the Philippines in USD and switching to the United States, Belgium and Spain: the shop's own buy buttons came back, and **Customize** kept looping | Make those switches with the theme's country selector. In every active Market, **Customize** opens the Designer in that Market's currency, without a redirect, up to checkout. Stock and prices follow the [specification](../specification.md#4-pricing-engine) |
| 2.1.1 Artwork | **Browse files** closed the uploader without a usable file chooser | The chooser opens, cancelling keeps the uploader open, and a chosen file lands on the design |
| 4.5.4, 4.5.5 Reviewer access | | Follow the instructions from an independent session, in the Shopify admin and in the store. Nothing outside Shopify may ask for a login |

**Last full checks:** on 23 December, part A of the instructions and a paid EUR test order on production, and part B with the test app in a new pound store. On 29 December, on production release 31: the table above, part A up to checkout, and part B with a paid test order in a new euro store (`insignia-review-1229`), except a reviewer's own login. Release 32 of the same day changed only the cart lines in Horizon 4.1 to 4.2 and one library; on it, part A up to checkout with the design saved in release 31, and a paid EUR test order with a new upload.

**Not checked:** the native Safari file chooser on macOS and iOS (the same steps passed in Playwright's WebKit; the owner chose to skip Safari unless a Mac or iPhone becomes available), and opening the Shopify admin with a reviewer's own login.

## Reviewer instructions

The text to paste is **v11**, outside Git because it is private: `~/insignia-qa/shopify-review/block-v11.txt` on the operator host. The store password is only in Shopify. Part A uses the product on `insignia-rewrite-dev`, which sells in the United States only and has no country selector: USD 10.00 plus USD 5.00 for a print, two pieces for USD 30.00. Part B uses the reviewer's own store and covers countries, orders and plans.

It describes what production runs since 29 December, with artwork up to 20 MB. The walk-through of 29 December followed v10; v11 corrects the button's name in part A, the method and placement step, the test payment gateway, the country selector and the cart after a currency change.

## During the next review

In the last review, the review stores stopped answering our order reading (HTTP 404) 22–28 minutes after reinstall, and were uninstalled later. That looks like Shopify cleaning up its store; Shopify never confirmed it ([#790](https://github.com/Optidigi/insignia/issues/790)).

Write down when the reviewer reinstalls and watch minutes 15–30. Compare the worker's first `PURCHASE_DISCOVERY_UNAVAILABLE` with the HTTP status in the Dev Dashboard, the reviewer's last activity and the uninstall. The first 404, 401 or 403 is an error at once; a 429, 5xx or timeout is only a warning in the worker's log until it lasts 10 minutes. A 404 after the reviewer left, followed by an uninstall, is fine. Reopen #790 for a 401 or 403, for a 404 while the reviewer is working, or for order reading that goes on after the uninstall.

## Other review items

| Requirement | State |
| --- | --- |
| 1.1.9 Buyer consent | The buyer sees item price, customization and total before **Add to cart**, and cart and checkout charge the same. **Open:** Shopify has yet to confirm how it classifies the Cart Transform price under its fee guidance |
| 1.2.2, 1.2.3 Billing and plan changes | Approve, decline, reinstall and every switch between Free, Standard (USD 49.99 per 30 days) and Pro (USD 69.99) work on development stores, at no charge. **Open:** no invoice was ever paid |
| 3.2.1 Older orders | The app asks for `read_orders`, which covers 60 days, and never `read_all_orders`. `unauthenticated_read_product_listings` only checks whether a Market sells the variant. Evidence for the reviewer: the [public page](https://insigniacustomizer.com/review-943780e899a39a0fa1664d29/order-scopes) ([source](../../apps/site/public/review-943780e899a39a0fa1664d29/order-scopes.html)). Keep it online |
| Speed | Home, product and collection pages stay within Shopify's limit of 10 Lighthouse points on both test stores (version 14, 21 December, in a lab). Real shoppers' loading times are not measured |
| Erasure | Shop erasure runs by itself. What may remain is in the [retention decision](shopify-erasure-retention.md) |

## Release record

1. The `ci` check is green, including the browser and buyer HTTP tests.
2. [Promote to production](../../deployment/m5-runtime/README.md#promote-to-production) and [activate the Shopify version](../../deployment/m5-runtime/README.md#activate-a-production-shopify-version). The Active version matches the release profile, Shopify serves the new theme files, and both Functions are confirmed for the store.
3. Do the [checks above](#what-the-last-reviewer-found). Record the released versions and the products used in [delivery state](state.md#deployed-identities).
4. The owner reviews the evidence and resubmits in the Partner Dashboard.
