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

## Larger orders, after App Store approval

The owner approved 64 customized lines per cart (now 32) and 500,000 pieces per line (now 10,000 for the whole cart). It needs a new Shopify version, so it waits for the approval. Measured with the production Functions on 31 December:

- **Lines.** 64 customized plus 136 other lines with four keys uses 95% of Shopify's 11 million instructions, after two speed-ups in `crates/cart-authorization/src/line_v3.rs`: compare hashes 8 bytes at a time, and drop the second base64 check. The line format allows 64 already, with a proof of 6 hashes. Shopify stops every cart at 500 lines.
- **First confirm on a development store** that Function output may be 40 kB, as Shopify documents, and not 20 kB, as its runner says (then about 60 lines fit), and whether input is counted as JSON. The heaviest cart is 141 kB of JSON; the limit is 128 kB.
- **Pieces.** Computing doesn't depend on the quantity. The browser and the server must still refuse a total they can't calculate exactly.
- **Where.** Both Functions, `BUYER_CART_CAPACITY` and its copies, the theme's cart files, the Designer, one migration that widens the checks, and a `maxLines` value in the release profile, so that the server only signs what the live Functions accept. Order: database, server with the old limits, Shopify version, profile.
- **Texts.** The limit messages say that the rest can be ordered separately, and the [help page](../../apps/site/src/components/support.tsx) names the new limits.
- **Fix with it:** Validation refuses a cart of more than 200 lines as soon as it holds one Insignia product, even when nothing is customized (`crates/cart-validation/src/main.rs`).
- **Count how often shoppers reach the limit.** Only if they really do: one signed list per cart instead of a proof per line fits 120 to 150 lines, but rebuilds the price protection.

The speed-ups are in signature code and need their own independent review.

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
