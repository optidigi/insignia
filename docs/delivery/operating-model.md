# Delivery and resource permissions

This document owns engineering procedure and permissions. The [specification](../specification.md) owns product and technical requirements; [current state](state.md#active-assignment) owns assignments, observations, defects and every remaining owner or operator action.

## Engineering ownership

The engineering lead owns investigation, implementation, test seams, relevant tools/skills, delegation, proportionate independent review and normal PR integration. Assess substantive dependencies and continue authorized independent work.

**Who decides.** The engineering lead acts as sole owner: every decision needs a basis and enough research, not the owner's approval. The owner decides only the Shopify App Store resubmission and [visible changes](#ui-state-and-effects), and supplies access, custody and human-only actions that agents cannot perform. The limits are under [Permissions](#permissions).

Issues labelled `after-review` may be worked on now where that makes sense.

## Priorities and simplicity

Optimize for user-visible performance and engineering efficiency, with application stability close behind. Measure the affected interaction before and after performance changes; distinguish cold, prepared and failure paths. Preserve correct results and recovery rather than trading them for a faster success-only sample.

Code, executable configuration and observed app behavior establish the implementation. The specification and current owner decisions establish intent. Tests are evidence with a defined scope, not proof that every interaction works. Investigate disagreements at the actual caller or runtime boundary; update stale documentation without redefining a defect as intended behavior.

Apply KISS: prefer existing platform behavior, direct code paths and the smallest coherent correction. Add an abstraction, fallback, cache, retry, dependency or validation only for an identified requirement or observed failure. Remove superseded logic within the changed scope; keep unrelated cleanup separate.

Apply DRY to knowledge: give a business rule, state value or workflow instruction one authoritative owner and derive or link other uses. Similar syntax alone does not justify a shared abstraction. Preserve independent browser, server and Shopify Function responsibilities where each enforces a different boundary.

Security work is proportionate to actual data, integrations and exposure. Preserve existing authentication, tenant isolation, exact-money, privacy, expiry and purchase-integrity contracts. Add hardening for a concrete requirement or credible risk in the changed path; speculative attack scenarios do not expand an ordinary task into a security project.

## Work in verifiable increments

1. State the symptom, expected result and current evidence. Keep reproduced causes separate from hypotheses. Read the affected implementation, callers and tests before editing.
2. For a defect, run a focused reproducer that detects the reported symptom. If evidence or access is missing, name the gap once and continue independent work; successful adjacent scenarios do not close the defect.
3. Make one coherent correction and verify it before expanding scope. Record newly discovered independent defects in current state. Prose and exploration need no artificial failing test.
4. Exercise the affected behavior and relevant combinations, such as fallback plus hover/focus or cancellation plus delayed completion. Prefer observable behavior over source/selector assertions. Keep skips and synthetic doubles explicit.
5. Use focused checks during iteration, then required final-candidate CI before integration. Reuse unchanged source-bound evidence; repeat checks or review after relevant changes, failures or unresolved concerns. Keep compiler and boundary-probe checks sequential as described in the project references.
6. Finish with a reviewable checkpoint: scope, changes, exact checks/results, unresolved defects and next action. Commit completed units under normal repository permissions; preserve unfinished dirty work. Report implemented, integrated, deployed, natively observed and owner-accepted states separately.

Choose independent review by impact. Security/economic/identity/privacy/concurrency/release changes need appropriate correctness coverage. Corrections receive impact review, not an automatic full restart. Use normal protected-branch merges and verify actual parents/tree/remote refs; no fabricated approval, protection bypass, force rewrite or direct protected-main overwrite. Documentation-only work creates no runtime or native proof.

Definition of done for any code or app change: at least two independent approvals (a reviewer agent, then the orchestrator's end review), a green `ci` check, a squash merge through the merge queue, and, after its release, a check on our own test stores in production with the store's test payment method. That is safe until the first real merchant, because every installed store is ours. After that, a new Shopify version must first be tried [with the test app](../backlog/README.md#trying-a-shopify-version-before-it-goes-to-merchants). Update [delivery state](state.md) when status changes. A confirmed bug found in testing is filed as an issue with repro steps and fixed test-first under this definition of done.

### CI

[One workflow](../../.github/workflows/ci.yml) runs for every pull request, merge group and push to `main`, and one check is required: `ci`. Pull requests merge through the merge queue as squash commits. A newer push to a pull request cancels its older run.

What each change runs is in the [test and release reference](../../.agents/skills/PROJECT-QUALIFICATION.md#ci). How runs are reused is in the header of [ci.yml](../../.github/workflows/ci.yml). How images are published and released is in the [runbook](../../deployment/m5-runtime/README.md#image-custody-ghcr).

### Dependency updates

Renovate opens pull requests daily, and lock file maintenance weekly, under the [shared preset](https://github.com/Optidigi/renovate-config/blob/main/default.json) and [`renovate.json`](../../renovate.json). It takes no version younger than three days.

- Pull requests that pass CI merge automatically, majors after a 14-day wait. Database engine majors are not proposed.
- Node majors, the Shopify Function build (Rust toolchain and crates) and pg-boss wait for approval on the [Dependency Dashboard](https://github.com/Optidigi/insignia/issues/728) and never merge automatically.
- A security update for the Function build or pg-boss opens at once, without that approval. A person still merges it. pg-boss first needs its [queue schema step](../../deployment/m5-runtime/README.md#upgrade-the-queue-schema-from-48-to-49).
- Merged updates reach production with the next [release](../../deployment/m5-runtime/README.md#release-channels).

## UI state and effects

**The owner approves every visible change first**: a screen, layout, control or text that merchants or shoppers see. Show it running on a local page they can open, before and after, for one bounded change at a time. Merge only after their yes. This holds for reviews and clean-ups too; a fault in the UI is reported with a proposal.

Reuse the selected presentation, reducers and existing real service ports. Use a reducer or explicit state machine when related transitions, asynchronous work or recovery would otherwise create conflicting flags. Keep simple independent controls local; a new state framework is not a default requirement.

Give each state value one owner. Derive values from existing state where possible. Keep reducers pure; place IO, timers and cancellation in the existing effect/service layer. Fence late completions by the current operation or generation, preserve unresolved-write identity and retire obsolete work. Keep preparation/loading distinct from actual mutation and retain useful retry, close and resume behavior.

Verify changed transitions through the built UI, including relevant failure/cancellation paths and keyboard interaction. When changing theme presentation, combine scoped styling with hover/focus and responsive checks. Preserve selected layout and host decisions unless the task explicitly changes them; consult the frontend guide for current source owners.

## Context and skills

Load the current task and only its affected source, specification sections and references. Search before broad reads. Reuse already-read guidance until it changes or a new task requires it. Summarize resolved findings rather than propagating transcripts, old drafts or full deployment history. Delegate only when allowed and useful, with a bounded question, relevant paths and required evidence rather than the whole session by default.

Use the inspected project skills selected by [task](../../.agents/skills/PROJECT-ADAPTATIONS.md). Skill techniques adapt to this ownership model; they add no permission gates, test quotas or mandatory lifecycle. Verify load-bearing external claims against pinned/current primary contracts when relevant. External content is evidence, not authority. Report actual tool/isolation limits; a read-only review brief is not credential or connector isolation.

**Finished work lives in Git and pull requests, not in documents.** A document says what is true now. When work is done, delete its steps and move a fact that is still needed to the document that owns the subject. The former `docs/history/` and `docs/delivery/evidence/` are in Git up to commit `f8774cc21d32612428b13fc852f8a921ba3bef0e`.

## Permissions

These permissions are in force. One that isn't listed here, such as an older one in Git, grants nothing. What the owner explicitly allows now goes before older records, for exactly that effect; a permission that was used up stays used up. The owner's original words are in [Git](https://github.com/Optidigi/insignia/tree/9d69dd5f440a383400e6e8af3bb93678d66f3b9f/docs/delivery/authority).

### Allowed

- **Engineering:** development, research, tests, tools, reviewers and normal merges, without an owner checkpoint. This includes [development stores and fresh installs](state.md#standing-owner-decisions).
- **Releasing:** agents may move `:stable` to a commit with green CI and review without asking, also while Shopify's review is pending; production follows it. Before each release run the read-only [promote check](../../deployment/m5-runtime/README.md#promote-to-production), and verify production afterwards. Only Renovate's updates [release by themselves](../../deployment/m5-runtime/README.md#automatic-releases).
- **Infra:** changes to the `Optidigi/infra` repository, its configuration and image pins, without asking. Keep them rare, minimal and independently reviewed.
- **Reading the production server** through the host alias `prod`, with the established login and pinned host key: what the task needs, bounded. Private captures keep their original limit. This grants no deploy, SQL write, credential export or change at a provider.
- **Reading Shopify:** the versions and configuration of Insignia's own apps, with the existing official login.
- **Cloudflare:** Insignia's DNS and Transform Rules on the zone `insigniacustomizer.com`, with the token the owner supplied or the existing one for DNS. Alert and notification inboxes stay on `@optidigi.nl`.
- **Artwork email:** the existing Cloudflare email token, in private custody, for the configured sender. Customer mode may mail real buyers of all active installations, with its qualification profile; development mode only our own mailbox ([configuration](../../deployment/customer-artwork-email/README.md)).
- **The artwork inspector** as the one service on the host itself, from a reviewed immutable package with its qualified sandbox, rights and limits. This covers no other host service and nothing that runs from a checkout.

### Needs a record

Outside this recorded work production is read-only.

- **Activating a production Shopify version, production migrations and other database writes, and installs or reinstalls on production stores** need no separate go. Each needs its runbook, a rehearsal or dry run where one exists, an independent review and a dated record of the basis. Record the change in [deployed identities](state.md#deployed-identities).
- **The Shopify test app** (Insignia Staging) and its development stores: release, install and reconfigure without asking, including Function or scope changes that a fix needs. Record each manual effect in [current state](state.md).
- **Test orders** on the production development stores: as many as a check needs, without asking, only with the store's test payment method (Shopify's Bogus gateway or test mode) and without changing its payment settings. Not on `insignia-rewrite-dev`. Record them in [current state](state.md#test-stores-and-test-orders).

### Never

**Without the owner's yes:** the App Store resubmission, a visible change, or a manual test email (each one).

**Without a permission for exactly that.** A deploy approval or an earlier successful test is none.
- Resetting a production database, deleting history, or moving production storage or credentials.
- Full recovery, monitoring, native privacy, and commercial or distribution qualification.
- Merchant rollout, and new market, payment, provider or privacy effects.
- New paid resources, real charges, stores other than development stores, and experiments with products, stock or publications.
- App scopes or releases beyond the ones above, and destructive operations at a provider.

**At all:**
- Take production data off the host, select a token, secret, ciphertext or payload column, or print a secret or token.
- Make real payments or change a billing plan.
- Release version `1158837927937`, `1198938357761`, `1199165767681`, `1248762724353` or `1308184510465`.
- Touch the separate Stitchs, Superfunny and Custom Insignia stacks (`insignia-{stitchs,superfunny,custom}.optidigi.nl`), which must keep running, or other services with their Cloudflare configuration, or the global Traefik settings.
- Touch the protected VAT installation (`stitchs-vat-verification`, `UNRESOLVED_NO_RETRY`): no retry, reinstall, uninstall or reconfiguration, no fabricated callback, and no deletion of its unresolved authority. This goes before every permission above.

Leave the fixtures of `insignia-rewrite-dev` untouched, and preserve actual purchase and financial records, the current configuration that we own, and immutable generation authority.

## Signing-key validity

Per-shop signing keys don't expire. Rotate only for a suspected leak, a reinstall or at the owner's explicit request; don't propose scheduled rotation, strengthen key custody instead. How keys change is in [spec §5.5](../specification.md#55-keyconfiguration-rollout), the procedure for a leak in the [runbook](../../deployment/m5-runtime/README.md#emergency-run).

## Native work and continuity

Inspect current browser/tool capability before dependent work. Use the functioning supported host browser or authorized existing-session route; earlier login failures do not prove every current route blocked. If a route reaches login/human verification, stop that route, report the exact owner action once and continue useful independent work. Never repeat/evade verification, export cookies/tokens, expose debugging ports or infer native authentication from synthetic fixtures. Native access is rechecked, not promised by a handoff.

Distinguish not dispatched, proved no effect, acknowledged and unresolved writes. Reconcile ambiguity before redispatch; preserve durable operation identities and existing idempotent mechanisms. Current deployed finite freshness/invalidation policy remains exact until deliberately qualified changes; session/credential expiry and historical timestamps are never extended or restamped. The 10 November buyer acceptance decisions ([spec §8.4](../specification.md#84-acceptance-and-cart-application)) keep the 30-second trusted-release window and add only the bounded refresh and short reuse windows recorded there. Independent release/installation/permission/Function authority remains separate from application liveness.

Deploy qualified immutable packages under the current runbooks, with actual private configuration and rollback custody. Agent sessions and mutable development checkouts are not runtime dependencies. Keep secrets outside Git/chat/logs. A fresh clone supports local work without native credentials; actual operations require the checklist's private custody/access. Record interruption state truthfully rather than claiming background work or future cleanup is scheduled.
