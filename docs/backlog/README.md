# Backlog

Open work that nobody has started, unless a section says otherwise. [Delivery state](../delivery/state.md) owns current status and deployed identities. The measurements of the 26 November audit are in [Git](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/technical-audit-2026-11-26.md).

## Dependency updates

Renovate opens dependency PRs daily (lock file maintenance weekly) under the [shared preset](https://github.com/Optidigi/renovate-config/blob/main/default.json) and [`renovate.json`](../../renovate.json).

- PRs that pass CI merge automatically, majors after a 14-day wait. Database engine majors are not proposed.
- Node majors, the Shopify Function build (Rust toolchain and crates) and pg-boss wait for approval on the [Dependency Dashboard](https://github.com/Optidigi/insignia/issues/728) and never merge automatically.
- A security update for the Function build or pg-boss opens at once, without that approval. A person still merges it. pg-boss first needs its [queue schema step](../../deployment/m5-runtime/README.md#upgrade-the-queue-schema-from-48-to-49).
- Merged updates reach staging by themselves. Production gets them with the next [release by hand](../../deployment/m5-runtime/README.md#promote-to-production).

## Server refactor input (Insignia)

The owner plans a server-wide refactor of app and database naming after the App Store review. Fold these leftovers into it; each needs a restart.

- **Old database alias `insignia-rewrite-m5-019-database`.** Pinned in `deployment/release-verifier/artifact.mts` (startup file host), `scripts/release/collector-native.mts`, their tests (`scripts/ci/release-verifier-artifact.test.mts`, `scripts/release/owner-boundaries.test.mts`) and the [verifier README](../../deployment/release-verifier/README.md). The live startup file `/srv/secrets/insignia/<env>/files/verifier-startup.json` uses it. Change code and tests to the new host name, release the new verifier image, change the startup file, then remove the alias from infra's `apps/insignia/compose.yaml`. Removing an alias recreates the database container (about one minute offline with its clients). The owner's `/srv/ops/infra/scripts/backup-server.sh` listed the alias only in its Insignia skip rule (19 November; not re-read since the move to infra).
- **Fixed address `10.0.7.250`** (staging `10.250.7.250`). The host artwork inspector reaches the database by IP from `inspection.env`, which infra installs from `secrets/insignia/<env>.files/`. Keep a fixed address or give the inspector another route.
- **Folder name.** `deployment/m5-runtime` is a historical name for the live runbook and grants.

## Products held for the operator

A gap that the [publication flow](../architecture/publication-flow.md#known-gaps) lists and nobody has hit yet:

- A publish that stopped in `HELD` before its first field write, on a product that was then deleted in Shopify, is skipped by the worker on every pass and never flagged, so `resolve` cannot end it. Let the worker flag it on Shopify's definite answer that the product is gone.

## Rehearsed live restore

The [procedure](../../deployment/m5-runtime/database-restore/README.md) exists and passed on a real production snapshot, in a separate container on the production host ([results](../../deployment/m5-runtime/database-restore/README.md#rehearsals)). Open:

- **Decide what to do when the live database cannot be read**, or its volume is lost. The procedure needs the live database for erasures, access tokens and signing keys, and the deploy snapshots are on the same volume. An encrypted backup off the host, which is still [owner work](../delivery/state.md#owneroperator-checklist), covers the data but not the last day of tokens and erasures.
- **Split the backup archive before stored artwork nears 1 GiB.** It is capped there because OpenSSL can't decrypt much larger ones, and it holds only about 50 of the largest (20 MiB) files, all shops together.
- **Let `backup.mts restore` apply missing migrations** before it imports the erasures. Now it refuses a backup from before a later migration, so after a release the older backups can't be restored with it. Do this, or drop Insignia's own backup tools, when the owner has chosen the backup system.
- **Not provable without a live restore:** that the real services start on the swapped database, that Shopify accepts the carried tokens and keys, that the worker reads all orders again, and that the bucket cleanup removes what was left over.

## Technical audit decisions

The 26 November audit measured several small speed-ups (design opening, price rules, image links, the theme observer) and none was worth its code. Four things stay on purpose: release evidence is at most 30 seconds old at signing (INS-11); stored economics and their verification stay when the generic price evaluator is simplified (15); safe reads retry provider errors (39); calibration uses the base image (43).
