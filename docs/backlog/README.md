# Backlog

Open work that nobody has started, unless a section says otherwise. [Delivery state](../delivery/state.md) owns current status and deployed identities. The measurements of the 26 November audit are in [Git](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/technical-audit-2026-11-26.md).

## Dependency updates

Renovate opens dependency PRs daily (lock file maintenance weekly) under the [shared preset](https://github.com/Optidigi/renovate-config/blob/main/default.json) and [`renovate.json`](../../renovate.json).

- PRs that pass CI merge automatically, majors after a 14-day wait. Database engine majors are not proposed.
- Node majors, the Shopify Function build (Rust toolchain and crates) and pg-boss wait for approval on the [Dependency Dashboard](https://github.com/Optidigi/insignia/issues/728) and never merge automatically.
- A security update for the Function build or pg-boss opens at once, without that approval. A person still merges it. pg-boss first needs its [queue schema step](../../deployment/m5-runtime/README.md#upgrade-the-queue-schema-from-48-to-49).
- Merged updates don't deploy by themselves: production gets them with the next [release](../../deployment/m5-runtime/README.md#release-channels).

## Trying a Shopify version before it goes to merchants

From the first real merchant on, a new Shopify version must first be tried with the test app (`shopify.app.staging.toml`) and a local run of Insignia. There is no recipe for that run yet: write and try one before that merchant. The test app needs a server at `app-staging.insigniacustomizer.com`, its own database, bucket and secrets, and an address that Shopify's [IP allowlist](../../deployment/m5-runtime/README.md#live-layout) accepts.

## Larger orders

Built: 64 customized lines of 500,000 pieces each ([limits](../architecture/CART-LINE-V3.md#limits)). Open:

- **Two leftovers of the earlier limits** (32 lines, 10,000 pieces):
  - Once releases 47 and 55 are neither running nor the rollback, stop answering `limits=1` with `cartCapacity` in the buyer configuration, and then take the field out of `BuyerConfigSchema`. Until then the server needs both: it checks its own answer, and without the field every page of these releases gets a 503. Without the answer their Designer takes only 32 lines.
  - `maxBuckets`, `maxPhysicalQuantity` and `allowNoMarket` in the published configuration. Every server compares a store's copy byte for byte before it signs. So first release a server that accepts both forms. Once every rollback server does too, leave them out and publish every store's copy again.
- **A draft with 65 filled-in fields or 500,001 pieces isn't saved.** The shopper sees the limit, not that.
- **After an interrupted Add to cart, the cart holds the old and the new set.** An exact answer needs a signal from the server.
  - Quantities counts both, so it can say too early that the cart is full. It also does so for one set that a discount split.
  - After the next Add, the cart page says that the replaced lines "can't be ordered anymore", though the same designs are still there.
  - If the shopper removes some of the new lines first, the old ones don't count again: the next Add drops those designs.
- **More lines, only if shoppers really reach the limit.** The dashboard counts it as "Too many designs in the cart". One signed list per cart instead of a proof per line fits 120 to 150 lines, but rebuilds the price protection.

## Website visitors who already use Insignia

After Shopify approves the app, give the app's links to our website one fixed label, so that the website's statistics can tell these visitors from new ones (owner, 1 January). It names no store. Matching a visitor to a store, and asking merchants how they found us, were turned down.

## Server refactor input (Insignia)

The owner plans a server-wide refactor of app and database naming after the App Store review. Fold these leftovers into it; each needs a restart.

- **Old database alias `insignia-rewrite-m5-019-database`.** Only the release verifier used it, and that is gone. Remove the alias from infra's `apps/insignia/compose.yaml`. That recreates the database container (about one minute offline with its clients).
- **Fixed address `10.0.7.250`**. The host artwork inspector reaches the database by IP from `inspection.env`, which infra installs from `secrets/insignia/prod.files/`. Keep a fixed address or give the inspector another route.
- **Folder name.** `deployment/m5-runtime` is a historical name for the live runbook and grants.

## Rehearsed live restore

The [procedure](../../deployment/m5-runtime/database-restore/README.md) exists and passed on a real production snapshot, in a separate container on the production host ([results](../../deployment/m5-runtime/database-restore/README.md#rehearsals)). Open:

- **Decide what to do when the live database cannot be read**, or its volume is lost. The procedure needs the live database for erasures, access tokens and signing keys, and the deploy snapshots are on the same volume. The [nightly backup](../delivery/state.md#the-nightly-backup) covers the data but not the last day of tokens and erasures.
- **Not provable without a live restore:** that the real services start on the swapped database, that Shopify accepts the carried tokens and keys, that the worker reads all orders again, and that the bucket cleanup removes what was left over.

## Technical audit decisions

The 26 November audit measured several small speed-ups (design opening, price rules, image links, the theme observer) and none was worth its code. Four things stay on purpose: release evidence is at most 30 seconds old at signing (INS-11); stored economics and their verification stay when the generic price evaluator is simplified (15); safe reads retry provider errors (39); calibration uses the base image (43).
