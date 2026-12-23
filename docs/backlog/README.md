# Backlog

Open work that nobody has started, unless a section says otherwise. [Delivery state](../delivery/state.md) owns current status and deployed identities. Finished items and the full audit are in the [26 November technical audit record](../history/technical-audit-2026-11-26.md).

## Dependency updates

Renovate opens dependency PRs daily (lock file maintenance weekly) under the [shared preset](https://github.com/Optidigi/renovate-config/blob/main/default.json) and [`renovate.json`](../../renovate.json).

- PRs that pass CI merge automatically, majors after a 14-day wait. Database engine majors are not proposed.
- Node majors, the Shopify Function build (Rust toolchain and crates) and pg-boss wait for approval on the [Dependency Dashboard](https://github.com/Optidigi/insignia/issues/728) and never merge automatically.
- A security update for the Function build or pg-boss opens at once, without that approval. A person still merges it. pg-boss first needs its [queue schema step](../../deployment/m5-runtime/README.md#upgrade-the-queue-schema-from-48-to-49).
- Merged updates reach staging by themselves. Production gets them with the next [release by hand](../../deployment/m5-runtime/README.md#promote-to-production).

## Split the five largest functions

Tracked in [#1212](https://github.com/optidigi/insignia/issues/1212), which holds the sizes, order and done criteria. The owner deferred it until after the App Store review (21 December).

The product editor, the Designer, the merchant config service, the placement canvas and the setup-copy dialog each keep most of their work in one function of 1,000 to 3,300 lines. They work and are tested, but every change there is slower and riskier. The Designer goes last, because it needs a new Shopify version.

## Small points from the test rounds

Found on [22 and 23 December](../history/delivery-2026-12-22.md#test-rounds) and left until after the App Store review. Two larger wishes have their own issue: a fixed surcharge per currency ([#1222](https://github.com/optidigi/insignia/issues/1222)) and photos over 5 MB ([#1268](https://github.com/optidigi/insignia/issues/1268)).

**Product setup**

- Sizes are in centimetres only; merchants in the United States expect inches.
- With two colours that each have their own print area, dragging artwork follows only the active colour's area.
- **Remove setup** also removes newer edits of a colleague, because the request carries no draft version. The action shows briefly on a product that was just published.
- The publish dialog doesn't say that carts keep their old price for up to three days.
- With two editors open, the message that a product is now the Free product stays in one tab after the other tab switches the choice. Publishing checks it again.

**Orders**

- The order page shows line totals and "Original order total", but not the discount or shipping between them.
- A cut checkout label ends in "+2", which nobody explains.
- Nothing shows whether **Check order updates** succeeded. Web needs a grant on `watermark` and `last_error_class` of `purchase_reconciliation_cursors` for it.
- Staff who change a price in a draft order can get the checkout message meant for shoppers.
- One cart property over 4,096 characters makes [order reading](../../packages/shopify/src/orders/read-order.ts) fail for that order. Only a shopper who tampers with the cart can cause it.

**Storefront**

- Volume prices for companies are refused ([#1228](https://github.com/optidigi/insignia/issues/1228), step C).
- The merchant's own text for an unsupported country isn't used when the refusal comes before the configuration is read.
- When several designs open again together, a product that can't be customized right now doesn't get its own message.
- Two designs on the same placement read the same in the cart and checkout. The cart image shows the product without the artwork.
- **Buy again** on a past order adds the plain product.
- **Preview in store** shows no prices and starts on the first colour, not the one chosen on the page. After the store password it lands on the home page.

## Restore exclusions and a returned shop

Found on 21 December in the review of [#1216](https://github.com/optidigi/insignia/pull/1216); it has not happened. When `shop/redact` and `customers/redact` name the same stored order and the shop is installed again before the finalizer finishes, one order link stays without its fence. The [exclusions export](../../scripts/privacy/restore-exclusions.md) then refuses with `unbound order exclusion`, for all shops, while that shop stays installed. Let the tool accept such a link when the shop's own fence covers the order.

## Server refactor input (Insignia)

The owner plans a server-wide refactor of app and database naming after the App Store review. Fold these leftovers into it; each needs a restart.

- **Old database alias `insignia-rewrite-m5-019-database`.** Pinned in `deployment/release-verifier/artifact.mts` (startup file host), `scripts/release/collector-native.mts`, their tests (`scripts/ci/release-verifier-artifact.test.mts`, `scripts/release/owner-boundaries.test.mts`) and the [verifier README](../../deployment/release-verifier/README.md). The live startup file `/srv/secrets/insignia/<env>/files/verifier-startup.json` uses it. Change code and tests to the new host name, release the new verifier image, change the startup file, then remove the alias from infra's `apps/insignia/compose.yaml`. Removing an alias recreates the database container (about one minute offline with its clients). The owner's `/srv/ops/infra/scripts/backup-server.sh` listed the alias only in its Insignia skip rule (19 November; not re-read since the move to infra).
- **Fixed address `10.0.7.250`** (staging `10.250.7.250`). The host artwork inspector reaches the database by IP from `inspection.env`, which infra installs from `secrets/insignia/<env>.files/`. Keep a fixed address or give the inspector another route.
- **Folder name.** `deployment/m5-runtime` is a historical name for the live runbook and grants.

## Stop asking Shopify for the Market in both Functions

Shopify deprecated `localization.market`. Both Functions still query it for one reason: a cart line signed without its base price is valid only in its own Market ([other countries](../architecture/CART-LINE-V3.md#other-countries-at-the-same-garment-price)). When every environment has run a release profile with `maxLineFlags` 1 or 3 for more than three days, no such line can still be bought. Production has since 23 December, 10:34 UTC. Then remove the field from both queries and let the Functions reject lines without base prices; purchase reconciliation keeps reading them. Drop the value 0 of `maxLineFlags` in the same step.

## Products held for the operator

A gap that the [publication flow](../architecture/publication-flow.md#known-gaps) lists and nobody has hit yet:

- A publish that stopped in `HELD` before its first field write, on a product that was then deleted in Shopify, is skipped by the worker on every pass and never flagged, so `resolve` cannot end it. Let the worker flag it on Shopify's definite answer that the product is gone.

## Rehearsed live restore

The [procedure](../../deployment/m5-runtime/database-restore/README.md) exists and passed on a real production snapshot, in a separate container on the production host ([results](../../deployment/m5-runtime/database-restore/README.md#rehearsals)). Open:

- **Decide what to do when the live database cannot be read**, or its volume is lost. The procedure needs the live database for erasures, access tokens and signing keys, and the deploy snapshots are on the same volume. An encrypted backup off the host, which is still [owner work](../delivery/state.md#owneroperator-checklist), covers the data but not the last day of tokens and erasures.
- **Not provable without a live restore:** that the real services start on the swapped database, that Shopify accepts the carried tokens and keys, that the worker reads all orders again, and that the bucket cleanup removes what was left over.

## Technical audit items

IDs are from the 26 November audit; the [record](../history/technical-audit-2026-11-26.md) holds the measurements behind each. INS-11, 15, 26, 39 and 43 were decided as "keep as is" there: check that decision before changing the signing freshness, historical economics, Rust v2 fixtures, safe-read retries or the calibration basis.

| ID | Open work |
| --- | --- |
| INS-05 | **Measured, deferred.** The production Vite Designer open path changed from 187,989 to 187,967 gzip bytes in an in-memory narrow artwork import experiment. The 40,405-byte [contracts chunk](../../packages/contracts/src/v1/index.ts) remained in both builds because callers also use its schemas. |
| INS-08 | **Measure.** [Trusted-release reader](../../packages/database/src/repositories/trusted-release.ts) queries current privileges and evidence separately. Keep refusal for writable consumers if combining the reads. |
| INS-09 | **Measure.** [Trusted-release reader](../../packages/database/src/repositories/trusted-release.ts) hashes and parses evidence on read. Profile before caching immutable content. Preserve live authority and expiry checks. |
| INS-10 | **Deferred.** [Collection](../../scripts/release/collector.mts) repeats app observations for different shops. Any sharing must preserve the opening and closing agreement and installation-specific evidence. |
| INS-13 | **Measured, deferred.** Synthetic [Lean pricing](../../packages/domain/src/pricing/lean.ts) used 0.35 ms p95 for 12 rules, 4.58 ms for 384 and 25.49 ms for 1,920. Repeated config validation and cloning show up in the CPU profile. Collect live rule counts and quote timings before changing the shared validation path. |
| INS-14 | **Measured, deferred.** The same profile includes [rule selection](../../packages/domain/src/pricing/evaluate.ts). Collect evidence on real rule counts before introducing an index and changing the historical evaluator. |
| INS-19 | **Measured, deferred.** In a local six-image presign fixture, [loading the profile](../../packages/storage/src/profile.ts) per image took 4.165 ms median per request versus 1.813 ms with per-request reuse. The probe used synthetic credentials, no R2 requests and no Orders SQL. On AY, read-only preview queries for 11 USD groups and 5 distinct revisions took 3.28 ms median versus 1.57 ms when deduplicated. The EUR fixture had 5 groups and 5 distinct revisions, with about 1.6 ms either way. Keep the existing reads for this pass. |
| INS-20 | **Measured, deferred.** The [theme observer](../../apps/storefront/src/theme-integration.ts) ran 80 scans for 80 isolated class changes in a local Chromium fixture with 30 unrelated forms. Mutation-to-microtask time was 0.5 ms p95. Check live theme churn before narrowing a path that maintains purchase-control replacement and style. |
| INS-21 | **Retain pending measurement.** [Designer startup](../../apps/storefront/src/designer/frame.tsx) bounds the Latin font wait and loads other faces after open. Measure cold start, fallback and layout shift before changing typography behavior. |
| INS-25 | **Deferred cleanup.** The startup stub is gone ([#719](https://github.com/Optidigi/insignia/issues/719)). Account for historical obligations before retiring the separate durable usage machinery. |
| INS-27 | **Measure.** [Rust decoder](../../crates/cart-authorization/src/line_v3.rs) checks canonical base64 beyond decoding. Require differential rejection tests and Wasm instruction evidence before simplifying. |
| INS-34 | **Deferred cleanup.** [Verifier receipts](../../scripts/release/collector.mts) mark the deployed digest and SDK HTTP attempts unasserted. Clarify legacy OAuth counts without rewriting historical receipts. |
