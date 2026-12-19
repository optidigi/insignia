# Technical audit checklist, 26 November 2026

**Historical record** as of 19 December 2026. Open items are in the [backlog](../backlog/README.md#technical-audit-items). Corrections since the last edit: #719 (INS-25) and #717 (INS-32) closed on 11 December, #656 (INS-36) on 13 December and #962 (INS-35) on 15 December.

The 26 November 2026 audit attachment, `insignia-local-agent-review.md`, assigned these 48 IDs.
The local review compared the attachment's source `f249353d` against `e7420b83`. This checklist
records dispositions and links to the evidence. [Delivery state](../delivery/state.md) owns the
running releases. The [specification](../architecture/implementation-plan.md) owns requirements.

The owner chose to complete the pre-review performance and stability pass before resubmission.
Deploy BA released the performance and stability pass. See the
[review checklist](../delivery/shopify-review-resubmission.md) for the merchant walkthrough,
USD and EUR purchase checks, and the owner's submission step.

| ID | Status | Evidence and next step |
| --- | --- | --- |
| INS-01 | Deployed on AY | [Orders batching](https://github.com/Optidigi/insignia/pull/683) batches hydration and artwork authority before projection. Frozen-preview metadata remains a per-group read. |
| INS-02 | Deployed on AY | [Order query](../../packages/database/src/repositories/purchase.ts) reads only the latest observation for list rows. Detail and privacy export retain history. |
| INS-03 | Deployed on AY | [Artwork-bearing SQL-count regression](../../apps/web/test/purchase-flow.test.mts) observed 17 core statements for one and two displayed orders. Preview queries are outside that count. |
| INS-04 | Deployed on AY | [Built browser check](../../apps/web/test/admin/home-guide-browser.test.mts) verifies English plus the chosen language. Local English Home JavaScript fell from 371,160 to 151,222 gzip bytes. |
| INS-05 | Measured, deferred | The production Vite Designer open path changed from 187,989 to 187,967 gzip bytes in an in-memory narrow artwork import experiment. The 40,405-byte [contracts chunk](../../packages/contracts/src/v1/index.ts) remained in both builds because callers also use its schemas. |
| INS-06 | Deployed on AY | [Merkle issuer](../../packages/cart-authorization/src/line-v3.ts) builds one tree, with byte equality at sizes 1–32. The local 32-line stub-signer measurement fell from 8.606 ms to 0.355 ms. |
| INS-07 | Deployed on AZ | The [settlement scan](../../scripts/release/launch.mts) still visits all phases. A read-only prototype checking four at a time matched all 1,011 live phase results. Median scan time fell from 1,761 ms to 1,317 ms over three alternating samples. The installed AZ scanner measured 1,383 ms median on the same 1,011 phases. Queue and end-to-end collection time remain separate. |
| INS-08 | Measure | [Trusted-release reader](../../packages/database/src/repositories/trusted-release.ts) queries current privileges and evidence separately. Keep refusal for writable consumers if combining the reads. |
| INS-09 | Measure | [Trusted-release reader](../../packages/database/src/repositories/trusted-release.ts) hashes and parses evidence on read. Profile before caching immutable content. Preserve live authority and expiry checks. |
| INS-10 | Deferred | [Collection](../../scripts/release/collector.mts) repeats app observations for different shops. Any sharing must preserve the opening and closing agreement and installation-specific evidence. |
| INS-11 | Retain | The [signing policy](../architecture/implementation-plan.md#84-acceptance-and-cart-application) requires release evidence no older than 30 seconds at signing. |
| INS-12 | Deployed on BA | [Effective revision lookup](../../packages/database/src/repositories/accepted-quote.ts) now reads live publication authority and the immutable revision in one PostgreSQL statement, down from three. The [regression](../../packages/database/test/accepted-quote.test.ts) checks identity, tenant scope and the statement count. The validator still parses the value and recomputes its hash. |
| INS-13 | Measured, deferred | Synthetic [Lean pricing](../../packages/domain/src/pricing/lean.ts) used 0.35 ms p95 for 12 rules, 4.58 ms for 384 and 25.49 ms for 1,920. Repeated config validation and cloning show up in the CPU profile. Collect live rule counts and quote timings before changing the shared validation path. |
| INS-14 | Measured, deferred | The same profile includes [rule selection](../../packages/domain/src/pricing/evaluate.ts). Collect evidence on real rule counts before introducing an index and changing the historical evaluator. |
| INS-15 | Retain Lean policy | [Lean pricing](../../packages/domain/src/pricing/lean.ts) constrains new prices. Preserve stored economics and historical verification when simplifying the generic evaluator. |
| INS-16 | Deployed on AZ | [Discovery lease fix](https://github.com/Optidigi/insignia/pull/684) claims each shop as work starts and retains cursor and installation fences. |
| INS-17 | Deployed on AZ | [Worker reconciliation](../../apps/worker/src/reconciliation.ts) runs two passes on the 30-second tick. A blocked discovery regression verifies another cleanup tick runs and shutdown drains both passes. |
| INS-18 | Deployed on BA | [Artwork restore](../../apps/storefront/src/designer/live-ports.ts) reads up to four descriptors concurrently. A [six-artwork fixture](../../apps/storefront/test/selected-quote-latency.test.mts) went from six sequential reads to two batches and checks ordering, deduplication, expired access and invalid expiry metadata. |
| INS-19 | Measured, deferred | In a local six-image presign fixture, [loading the profile](../../packages/storage/src/profile.ts) per image took 4.165 ms median per request versus 1.813 ms with per-request reuse. The probe used synthetic credentials, no R2 requests and no Orders SQL. On AY, read-only preview queries for 11 USD groups and 5 distinct revisions took 3.28 ms median versus 1.57 ms when deduplicated. The EUR fixture had 5 groups and 5 distinct revisions, with about 1.6 ms either way. Keep the existing reads for this pass. |
| INS-20 | Measured, deferred | The [theme observer](../../apps/storefront/src/theme-integration.ts) ran 80 scans for 80 isolated class changes in a local Chromium fixture with 30 unrelated forms. Mutation-to-microtask time was 0.5 ms p95. Check live theme churn before narrowing a path that maintains purchase-control replacement and style. |
| INS-21 | Retain pending measurement | [Designer startup](../../apps/storefront/src/designer/frame.tsx) bounds the Latin font wait and loads other faces after open. Measure cold start, fallback and layout shift before changing typography behavior. |
| INS-22 | Deferred cleanup | [Shared CSS](../../frontend/designer/src/style.css) contains demo selectors. Move clearly demo-only rules during related work and retain shared responsive behavior. |
| INS-23 | Deployed on BA | Removed the obsolete renderer and its tests, totaling 840 lines. The [active renderer](../../frontend/visualizer/src/renderer.ts) and the [shared geometry](../../packages/visualizer/src/geometry.ts) retain their package entry points. |
| INS-24 | Deployed on BA | The [Konva boundary](../../scripts/boundaries/check.mts) now checks the live renderer source. The [built negative control](../../scripts/runtime/missing-renderer-control.mts) still reaches the expected missing-canvas failure when the real module is blocked. |
| INS-25 | Deferred cleanup | [#719](https://github.com/Optidigi/insignia/issues/719) covers removal of the worker startup stub after Shopify review. Account for historical obligations before retiring the separate durable usage machinery. |
| INS-26 | Retain historical verification | [Rust v2 fixtures](../../crates/cart-authorization/tests/production_vectors.rs) serve as oracles. Separate shared primitives only if worthwhile. [TypeScript v2 reconciliation](../../packages/application/src/purchase/reconcile.ts) remains required. |
| INS-27 | Measure | [Rust decoder](../../crates/cart-authorization/src/line_v3.rs) checks canonical base64 beyond decoding. Require differential rejection tests and Wasm instruction evidence before simplifying. |
| INS-28 | Deployed on BA | Artwork, buyer and Shopify webhook reads share [deadline and cancellation handling](../../apps/web/src/server/request-body.ts). Existing byte limits, raw HMAC input, artwork and buyer JSON rules and retryable webhook failure handling are covered by the focused tests. |
| INS-29 | Measured on BA | [Function replay](../../scripts/functions/replay.mts) passed 315 cases using the deployed Wasm. Peak instructions were 8.51 million of 11 million, and peak linear memory was 1,600 KiB. The runner did not measure stack usage. |
| INS-30 | Resolved | [CI](../../.github/workflows/ci.yml) builds the workspace once for every job and runs each web test file once. Independent restricted-role checks remain. |
| INS-31 | Deferred cleanup | [Editor](../../frontend/admin/src/islands/SelectedProductEditor.tsx) and [publication](../../apps/web/src/server/merchant-config.ts) compose several responsibilities. Extract where a tested change makes state ownership clearer. |
| INS-32 | Deferred cleanup | [#717](https://github.com/Optidigi/insignia/issues/717) tracks live dependencies of `examples/admin/support` after Shopify review. Move shared code incrementally and preserve standalone examples. See [frontend ownership](../../frontend/README.md). |
| INS-33 | Resolved | The [root commands](../../README.md) were corrected earlier. The [visualizer documentation](../../frontend/visualizer/README.md) now matches the pinned dependency. |
| INS-34 | Deferred cleanup | [Verifier receipts](../../scripts/release/collector.mts) mark the deployed digest and SDK HTTP attempts unasserted. Clarify legacy OAuth counts without rewriting historical receipts. |
| INS-35 | Partial | Intent-only Designer loading and scoped stock hints are live. [AW and AX validation](shopify-review-through-2026-12-16.md#deploy-aw-validation) retains the observed limits. Keep independent Market stock and remaining performance evidence open. |
| INS-36 | Owner deferral | A fresh PostgreSQL fixture reached activation in 24.8 s with 69 serial Shopify rounds at 350 ms. The [registration-drift regression](../../apps/web/test/admin/publication-latency.test.mts) still passes. Keep the current hold checks through approval. Production first-publish p95 remains open against the 10-second target. |
| INS-37 | Deployed on AY | [Artwork admission](../../packages/database/src/repositories/artwork.ts) bounds the storefront lock wait at two seconds. A timeout rolls back and returns a retryable 409. Post-order links keep their existing policy. |
| INS-38 | Deployed on AZ | [Catalog transport](../../packages/shopify/src/catalog.ts) types connection and response-stream failures as transient. Safe reads use the existing busy response. Auth, parse and uncertain-write outcomes keep their existing paths. |
| INS-39 | Retain retry contract | [Admin HTTP](../../apps/web/src/server/admin/http.ts) treats provider internal errors on safe reads as retryable. Judge persistent outage copy from bounded retries and telemetry. |
| INS-40 | Measured | [48-hour readback](shopify-review-through-2026-12-16.md#48-hour-journal-readback) verified persistent web and worker records across container replacements. Timing samples cover dev-store traffic. |
| INS-41 | Deployed on BA | The [Products view](../../frontend/admin/src/islands/ProductsOverview.tsx) displays Shopify status alongside Insignia configuration. A built browser regression checks an archived product with a Published configuration. |
| INS-42 | Deployed on BA | The [Setup Copy picker](../../frontend/admin/src/placement/placement-setup-copy-dialog.tsx) keeps product numbers for duplicate titles through selection and confirmation, including accessible labels. |
| INS-43 | Retain calibration basis | [Editor calibration](../../frontend/admin/src/islands/SelectedProductEditor.tsx) uses the base image. Explain the prerequisite where useful. |
| INS-44 | Deployed on BA | The [placement settings](../../frontend/admin/src/islands/SelectedProductEditor.tsx) display the existing price-required message when no assigned method and size has an offer. |
| INS-45 | Deferred cleanup | [Editor return handling](../../frontend/admin/src/islands/SelectedProductEditor.tsx) still consumes `chooseMethods`. Check saved links and preserve independent placement and image parameters. |
| INS-46 | Passed BA round 1 native check | The [built editor fixture](../../apps/web/test/admin/selected-config-rejection-browser.test.mts) reproduces the first preflight refusal when its reconciliation request fails. The client clears unchanged custody for the definite new refusal. Prior, accepted and access-denied writes retain their reconciliation paths. BA showed the definite refusal without Retry or a new publication operation. |
| INS-47 | Passed BA round 1 native check | [Built editor fixtures](../../apps/web/test/admin/selected-config-rejection-browser.test.mts) adopted the saved baseline after inherited defaults changed or eligibility paused publication. BA reproduced the inherited-defaults pause. The unsaved banner cleared and the saved draft survived reload. |
| INS-48 | Owner deferral | [Server refactor inputs](../backlog/README.md#server-refactor-input-insignia) cover aliases, database names and host inspector routing. Preserve deployment history and wait for the planned refactor. |

## Backlog notes closed by 19 December 2026

Moved unchanged from the backlog.

### After Shopify App Store review

Since 11 December 2026 these may be worked on now where it makes sense ([operating model](../delivery/operating-model.md#engineering-ownership)).

- [#962](https://github.com/Optidigi/insignia/issues/962) adds a Market-aware stock check before quoting (the part of [#637](https://github.com/Optidigi/insignia/issues/637) not built).

Other deferred issues carry the [`after-review` label](https://github.com/Optidigi/insignia/issues?q=is%3Aopen+label%3Aafter-review).

### Admin rough edges from the fresh-store walkthroughs

The November 18 walkthroughs surfaced Shopify status, duplicate titles, calibration, and pricing guidance.
BA shipped the status distinction, duplicate-title labels in Setup Copy and missing-price guidance.
Calibration still uses the base image. The old `chooseMethods` URL parameter remains a cleanup item.
See [technical audit items INS-41 to INS-45](#technical-audit-checklist-26-november-2026).

### Server refactor input (Insignia)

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

### AW validation findings

BA verified that a duplicate with copied app-owned fields receives the support refusal and that the
inherited-defaults review on a blank EUR setup leaves a clean saved draft. See
[BA native validation](shopify-review-through-2026-12-16.md#ba-validation-round-1).

### After the hardening pass (25 Nov 2026)

Added 25 Nov 2026 from the 24–25 Nov hardening pass ([evidence](shopify-review-through-2026-12-16.md#remaining-hardening)).

**Shipped fixes.**

- [#637](https://github.com/Optidigi/insignia/issues/637) uses the native product page's Shopify
  availability hint. AX verified the sold-out warning before artwork and cleared it after stock was restored.
  The alternate Storefront API probe was blocked by the store's channel lock.
- #643 Cart messages after compensated partial adds and throttled witness reads were fixed in #659 and released in AV.
- #651 The selected-repair Escape test was fixed in #654 and released in AV.
- [#653](https://github.com/Optidigi/insignia/issues/653) shipped intent-only Designer loading.
  See the [AW USD measurements](shopify-review-through-2026-12-16.md#deploy-aw-validation) and
  [BB isolated EUR results](shopify-review-through-2026-12-16.md#deploy-bb-isolated-eur-lighthouse).
- Guest artwork upload admission uses a two-second shop-lock timeout on AY ([#683](https://github.com/Optidigi/insignia/pull/683)).

**Fixed (owner approval 25 Nov 2026).** A publish step that started on a 25–30 s-old release record could be
refused mid-step; #641 and #650 narrowed the window. PR #658 closes it: a step reuses a record only while it
stays fresh for another 7 s (its measured write budget), otherwise it joins or runs a collection first.
- [#656](https://github.com/Optidigi/insignia/issues/656) met the first-publish target of 10 s or less on production on 13 December
  ([measurements](../delivery/state.md#active-assignment)).
- AZ classifies catalog transport failures as retryable on safe reads ([#686](https://github.com/Optidigi/insignia/pull/686)).
- A persistent Shopify INTERNAL_SERVER_ERROR now shows as BUSY (warn) rather than unavailable (error) since #647.
- The [48-hour journal readback](shopify-review-through-2026-12-16.md#48-hour-journal-readback)
  verified web and worker log retention across container replacements.
