# Backlog

Open work that nobody has started, unless a section says otherwise. [Delivery state](../delivery/state.md) owns current status and deployed identities. Several small speed-ups (design opening, price rules, image links, the theme observer) were [measured](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/technical-audit-2026-11-26.md) and were not worth their code.

## Trying a Shopify version before it goes to merchants

From the first real merchant on, a new Shopify version must first be tried with the test app (`shopify.app.staging.toml`) and a local run of Insignia. There is no recipe for that run yet: write and try one before that merchant. The test app needs a server at `app-staging.insigniacustomizer.com`, its own database, bucket and secrets, and an address that Shopify's [IP allowlist](../../deployment/m5-runtime/README.md#live-layout) accepts.

## Larger orders

Built: 64 customized lines of 500,000 pieces each ([limits](../architecture/CART-LINE-V3.md#limits)). Open:

- **Two leftovers of the earlier limits** (32 lines, 10,000 pieces):
  - Once releases 47 and 55 are neither running nor the rollback, stop answering `limits=1` with `cartCapacity` in the buyer configuration, and take the field out of `BuyerConfigSchema`. Without the answer their Designer takes only 32 lines; without the field, which checks that answer, their pages get a 503.
  - `maxBuckets`, `maxPhysicalQuantity` and `allowNoMarket` in the published configuration. Every server compares a store's copy byte for byte before it signs. So first release a server that accepts both forms. Once every rollback server does too, leave them out and publish every store's copy again.
- **A draft with 65 filled-in fields or 500,001 pieces isn't saved.** The shopper sees the limit, not that.
- **After an interrupted Add to cart, the cart holds the old and the new set.** An exact answer needs a signal from the server.
  - Quantities counts both, so it can say too early that the cart is full. It also does so for one set that a discount split.
  - After the next Add, the cart page says that the replaced lines "can't be ordered anymore", though the same designs are still there.
  - If the shopper removes some of the new lines first, the old ones don't count again: the next Add drops those designs.
- **More lines, only if shoppers really reach the limit.** The dashboard counts it as "Too many designs in the cart". One signed list per cart instead of a proof per line fits 120 to 150 lines, but rebuilds the price protection.

## Simplifications that need their own task

- **Price calculation.** [`evaluate.ts`](../../packages/domain/src/pricing/evaluate.ts) supports setup costs, more kinds of tiers and overrides that [`lean.ts`](../../packages/domain/src/pricing/lean.ts) refuses. It decides money, and its stored result must stay byte for byte the same. Gain: 120 to 200 lines.
- **Product setups from before `selectedSetup`.** The `'legacy'` branches in the [buyer service](../../apps/web/src/server/buyer/service.ts), [`canonical-presentation.ts`](../../apps/web/src/server/customer-artwork/canonical-presentation.ts) and the admin's [`legacy-variant-photos.ts`](../../frontend/admin/src/islands/legacy-variant-photos.ts) serve them. On 1 January 2027 production held 2 published presentations of 156 without it. First check whether an accepted order needs them. Gain: well over 350 lines.
- **The rehearsal of the uninstall window.** `previous-rule.sh`, `practice-run.sql` and `verify.sql` in [its folder](../../deployment/m5-runtime/privacy-uninstall-window/README.md), and most of [its test](../../packages/database/test/shop-privacy-uninstall-window-rehearsal.test.ts), can go. They serve a database from before migration 88 (18 December 2026), and [deploy snapshots](../../deployment/m5-runtime/README.md#restore-the-production-database) and [nightly backups](../../deployment/m5-runtime/README.md#the-nightly-backup) are kept for at most 7 days.

## Website visitors who already use Insignia

After Shopify approves the app, give the app's links to our website one fixed label, so that the website's statistics can tell these visitors from new ones. It names no store. Matching a visitor to a store, and asking merchants how they found us, were turned down.

## Server refactor input (Insignia)

The owner plans a server-wide refactor of app and database naming after the App Store review. Fold these leftovers into it; each needs a restart.

- **Old database alias `insignia-rewrite-m5-019-database`.** Only the release verifier used it, and that is gone. Remove the alias from infra's `apps/insignia/compose.yaml`. That recreates the database container (about one minute offline with its clients).
- **Columns `free_product_id` and `free_product_generation`** of `merchant_preferences`. Since migration 126 only older web images use them. Drop them, with their check, once no rollback target is older.
- **Fixed address `10.0.7.250`**. The host artwork inspector reaches the database by IP from `inspection.env`, which infra installs from `secrets/insignia/prod.files/`. Keep a fixed address or give the inspector another route.
- **Folder names.** `deployment/m5-runtime` and `deployment/m8-journey` are historical names for the live runbook, grants and plan mapping.

## Rehearsed live restore

The [procedure](../../deployment/m5-runtime/database-restore/README.md) exists and passed on a real production snapshot, in a separate container on the production host ([results](../../deployment/m5-runtime/database-restore/README.md#rehearsals)). Open:

- **Decide what to do when the live database cannot be read**, or its volume is lost. The procedure needs the live database for erasures, access tokens and signing keys, and the deploy snapshots are on the same volume. The [nightly backup](../../deployment/m5-runtime/README.md#the-nightly-backup) covers the data but not the last day of tokens and erasures.
- **Not provable without a live restore:** that the real services start on the swapped database, that Shopify accepts the carried tokens and keys, that the worker reads all orders again, and that the bucket cleanup removes what was left over.
