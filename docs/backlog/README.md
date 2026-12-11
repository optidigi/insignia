# Backlog

Work the owner has deferred, to pick up later. Each item says what to do, why, and what is decided so far.
Current status and deployed identities stay in [state.md](../delivery/state.md).
The [technical audit checklist](technical-audit.md) tracks every item from the 26 November report.

## After Shopify App Store review

Since 11 December 2026 these may be worked on now where it makes sense ([operating model](../delivery/operating-model.md#engineering-ownership)).

- [#711](https://github.com/Optidigi/insignia/issues/711) simplifies the empty product editor guidance.
- [#712](https://github.com/Optidigi/insignia/issues/712) shortens the successful save toast to “Draft saved.”
- [#713](https://github.com/Optidigi/insignia/issues/713) measures first and repeat merchant draft saves and tracks the verified speedup.
- [#656](https://github.com/Optidigi/insignia/issues/656) tracks first-publish performance. See the [benchmark and hold decision](#after-the-hardening-pass-25-nov-2026).

Codebase cleanup after review:

- [#716](https://github.com/Optidigi/insignia/issues/716) gives the Billing API response and merchant UI one shared contract.
- [#717](https://github.com/Optidigi/insignia/issues/717) moves production editor helpers out of the admin examples tree.
- [#718](https://github.com/Optidigi/insignia/issues/718) consolidates the identical quote JSON serializers with byte-for-byte compatibility checks.
- [#719](https://github.com/Optidigi/insignia/issues/719) removes the worker's no-op usage-metering setup while preserving historical usage handling.

## Dependency updates

Updated 25 Nov 2026. There is no update automation: Dependabot was removed, and no workflow merges or opens dependency PRs.
Dependencies, GitHub Actions, Node, the Rust toolchain and pinned tools are updated by hand in one reviewed batch, then
qualified by CI and a fresh-store walkthrough before any deploy. The Astro 7.3 → 7.4 minor update in #575 passed every CI check
and still broke all admin saves in production (403 "Origin denied", 18 Nov), so a green CI run alone does not qualify an update.
Any future automation is an owner decision.

## Admin rough edges from the fresh-store walkthroughs

The November 18 walkthroughs surfaced Shopify status, duplicate titles, calibration, and pricing guidance.
BA shipped the status distinction, duplicate-title labels in Setup Copy and missing-price guidance.
Calibration still uses the base image. The old `chooseMethods` URL parameter remains a cleanup item.
See [technical audit items INS-41 to INS-45](technical-audit.md).

## Server refactor input (Insignia)

Added 19 Nov 2026. The owner plans a server-wide refactor of app and database naming after the App Store review. Insignia's
leftovers to fold into it (each needs a restart, so they were not done during review):

- **Old database alias `insignia-rewrite-m5-019-database`.** Pinned in `deployment/release-verifier/artifact.mts` (startup
  file host), `scripts/release/collector-native.mts`, their tests (`scripts/ci/release-verifier-artifact.test.mts`,
  `scripts/release/owner-boundaries.test.mts`, `scripts/runtime/production-compose.test.mts`) and the verifier README; the
  live `secrets/verifier-startup.json` uses it. Change: code and tests to the new host name, new verifier image, startup file,
  then remove the alias from `deployment/production/compose.yaml`. Removing an alias recreates the database container
  (about one minute offline with its clients). The owner's `/srv/ops/infra/scripts/backup-server.sh` lists the alias only
  in its Insignia skip rule.
- **Database and role name `insignia_rewrite`**: done 30 November 2026. Infra runs the database and owner role as
  `insignia`; the verifier and collector accept both names.
- **Fixed address `10.0.7.250`**: the host artwork inspector reaches the database by IP. Infra keeps the address and
  installs the inspector's `inspection.env` from `secrets/insignia/<env>.files/`; keep a fixed address or give the
  inspector another route.
- **Names (done 30 November 2026):** [Optidigi/infra](https://github.com/Optidigi/infra/tree/main/apps/insignia) runs
  Compose projects `insignia-prod` and `insignia-staging`, with data under `/srv/data/insignia/<env>` and secrets under
  `/srv/secrets/insignia/<env>`. Bucket `insignia-production` is unchanged. The repository folder `deployment/m5-runtime` and the retained `deployment/m5-019*` records are
  historical names only.

## AW validation findings

BA verified that a duplicate with copied app-owned fields receives the support refusal and that the
inherited-defaults review on a blank EUR setup leaves a clean saved draft. See
[BA native validation](../delivery/shopify-review-resubmission.md#ba-validation-round-1).

## After the hardening pass (25 Nov 2026)

Added 25 Nov 2026 from the 24–25 Nov hardening pass ([evidence](../delivery/shopify-review-resubmission.md#remaining-hardening)).

**Shipped fixes.**

- [#637](https://github.com/Optidigi/insignia/issues/637) uses the native product page's Shopify
  availability hint. AX verified the sold-out warning before artwork and cleared it after stock was restored.
  The alternate Storefront API probe was blocked by the store's channel lock.
- #643 Cart messages after compensated partial adds and throttled witness reads were fixed in #659 and released in AV.
- #651 The selected-repair Escape test was fixed in #654 and released in AV.
- [#653](https://github.com/Optidigi/insignia/issues/653) shipped intent-only Designer loading.
  See the [AW USD measurements](../delivery/shopify-review-resubmission.md#deploy-aw-validation) and
  [BB isolated EUR results](../delivery/shopify-review-resubmission.md#deploy-bb-isolated-eur-lighthouse).
- Guest artwork upload admission uses a two-second shop-lock timeout on AY ([#683](https://github.com/Optidigi/insignia/pull/683)).

**Fixed (owner approval 25 Nov 2026).** A publish step that started on a 25–30 s-old release record could be
refused mid-step; #641 and #650 narrowed the window. PR #658 closes it: a step reuses a record only while it
stays fresh for another 7 s (its measured write budget), otherwise it joins or runs a collection first.

**Deferred.**
- [#656](https://github.com/Optidigi/insignia/issues/656) targets first-publish p95 of 10 s or less. The
  isolated four-channel fixture took 69 serial Shopify rounds at 350 ms per round. The 14 availability
  observations alone took 42 rounds (14.7 s). A trial that overlapped the hold and field reads saved five
  rounds but allowed a policy write after the pending registration disappeared. The trial was reverted
  and the registration-drift regression was retained. Owner decision 3 keeps the current hold checks
  through approval. Production p95 remains unverified.
- AZ classifies catalog transport failures as retryable on safe reads ([#686](https://github.com/Optidigi/insignia/pull/686)).
- A persistent Shopify INTERNAL_SERVER_ERROR now shows as BUSY (warn) rather than unavailable (error) since #647.
- The [48-hour journal readback](../delivery/shopify-review-resubmission.md#48-hour-journal-readback)
  verified web and worker log retention across container replacements.
