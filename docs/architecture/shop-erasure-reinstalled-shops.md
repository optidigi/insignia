# Design: shop erasure for reinstalled shops

Status: implemented. The owner approved D1 (§7) on 8 December 2026
([record](../history/delivery-2026-11-12-to-2026-12-09.md#review-and-stability-notes)), and design A
runs on staging and production as migration 78. The [uninstall window](#uninstall-window-migration-88)
of migration 88 runs on both since 19 December 2026. From migration 92 a customer data request
counts as open in the rules below only until it is processed, and from migration 93 only while its
body can still be read, at most seven days
([why](../delivery/shopify-erasure-retention.md#implementation-and-remaining-decisions)).
The text below is the proposal of
7 December, revised after independent review; "today" and the dates in it are from before the
change. It changed the privacy contract in
[shop erasure and accounting retention](../delivery/shopify-erasure-retention.md).

**Problem in one line:** when a shop has installed Insignia more than once, `shop/redact` never
erases it. Six production review shops are stuck now. The first Shopify deadline for them is
**19 December 2026, about 02:12 UTC** (30 days after `9931aca5`'s generation-1 uninstall).

## 1. What happens today

Each install of the app on a shop gets a new *installation generation* (1, 2, 3 …). Most data rows
carry their generation. Product configurations, method catalog, merchant preferences and
idempotency records are shop-wide: they have no generation, and a reinstall keeps using them.

Erasure has three steps:

1. **Stage.** The worker processes `shop/redact` with `stage_shop_privacy_inbox`. It writes a
   receipt: `SHOP_ERASURE_STAGED` only if the current generation is 1 and was already
   deactivated when the request was collected. Anything else is `SHOP_ERASURE_BLOCKED`, which the
   code calls a permanent operator hold. A receipt is never rewritten.
2. **Recover.** `recover_pending_uninstall_privacy` can later turn a blocked receipt into an
   erasure decision (`uninstall_privacy_recoveries`) for one generation. It needs that
   generation's own uninstall callback (§2) and refuses any generation above 1 ("generationless
   request cannot qualify a successor installation").
3. **Finalize.** The worker drains rows listed in the view `shop_privacy_finalization_targets`,
   which only lists generation 1. Shop-wide rows are deleted only while finalizing the shop's
   *current* generation (`exact_current`). An older generation whose shop has a newer one returns
   `dependency_pending` while shop-wide rows exist, because a newer install may be using them.

For a shop on generation 2 or higher this deadlocks. Generation 1 waits for the shop-wide rows.
Only the current generation may delete those, and it never becomes a target.

## 2. Why generation 1 only, and why the active-install block

Sources: migration `20261123000100_shop_privacy_finalizer.sql` (`stage_shop_privacy_inbox`,
`recover_uninstall_privacy`, the view comment at about line 155), migration
`20261018000300_uninstall_privacy_recovery.sql`, PR #611, the
[lifecycle runbook](../../deployment/lifecycle/README.md) and the
[retention record](../delivery/shopify-erasure-retention.md). Before #611 (the migration's down
section) staging accepted any generation. #611 narrowed it to generation 1 on purpose.

**The signed request names a shop, not an installation.** The `shop/redact` body has exactly
`shop_id` and `shop_domain`. Its HMAC proves Shopify sent it, but not which install it is about.
Delivery headers such as `X-Shopify-Triggered-At` are not covered by the HMAC. The code
deliberately does not use them as authority.

**An "authority path" is independent proof that one exact generation ended.** Insignia registers a
private `app/uninstalled` webhook address for each generation. A valid HMAC callback on that
address proves that this generation was uninstalled (`uninstall_delivery_authority` joined to
`uninstall_destinations`). The generic app-wide `app/uninstalled` callback cannot prove which
install it ended. A recovery decision binds a privacy receipt to one such proof.

**Generation 1 is safe because nothing came before it.** A request collected after generation 1
started can only be about generation 1. From generation 2 on, a request collected later could be
a late delivery about the earlier install. Shopify sends it 48 hours after an uninstall and
retries failed deliveries. Applying it to the newer install would erase data the merchant did not
ask to erase. The comment "No successor qualifies until a new authority path can prove its exact
scope" means: keep successors on hold until something binds the request to that exact install.

**The active-install block protects a live merchant.** If the current install is active, the
request must be late or about an earlier install. Erasing then would destroy a working shop. The
receipt is made permanent so that a later uninstall can never quietly turn an old request into an
erasure grant. The recovery step decides later, and only with exact proof.

The retention record states the resulting contract: "A new unqualified request after reinstall
stays on hold, even if the successor has since deactivated." DB tests enforce it, for example
`holds a newly delivered generationless request after a reinstall has also deactivated` in
`packages/database/test/shop-privacy-finalizer.test.ts`.

## 3. What Shopify says

- Timing and payload: "48 hours after a store owner uninstalls your app, Shopify sends a payload on
  the `shop/redact` topic with the store's `shop_id` and `shop_domain`." The payload has no
  installation ID or timestamp.
  [Privacy law compliance](https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance)
- Deadline: the API terms "require you to delete all data that your app stores for that store
  (Merchant Data) within 30 days of uninstall, except where applicable law prohibits deletion or
  varies that deadline". Separately: "Complete the action within 30 days of receiving the
  request." Same page. See also [Shopify API terms](https://www.shopify.com/legal/api-terms).
- Legal retention: "if you're unable to comply with a redaction request because you're legally
  required to retain data, then you shouldn't complete the action." Same page.
- Reinstall: Shopify's documentation does not say what happens to a pending `shop/redact` when
  the shop reinstalls. Community and library sources say it is cancelled if the app is
  reinstalled within 48 hours
  ([laravel-shopify GDPR wiki](https://github.com/osiset/laravel-shopify/wiki/GDPR),
  [Shopify Community](https://community.shopify.com/t/behaviour-on-shop-redact-and-uninstall-on-reinstall/418123)).
  An open developer-forum question asks for confirmation
  ([Shopify developer forum](https://community.shopify.dev/t/does-reinstalling-an-app-cancel-a-pending-shop-redact-deletion-request/40038)).
  Another app was hit by a late redact erasing a reinstalled shop
  ([issue](https://github.com/raghavkhanna268/net-terms-receivables/issues/296)). Treat
  cancellation as likely but not guaranteed. The design must stay safe if a late request
  arrives.

Consequence: the duty to erase does not come only from `shop/redact`. Every uninstalled install
must be erased within 30 days of its uninstall, whether or not a redact arrives or names it.

## 4. Production evidence (read-only, 7 December 2026)

Counts and timestamps only. No payloads, domains, tokens or keys were selected.

### 4.1 Blocked requests arrived immediately after the uninstall callback

12 shop requests have receipts. Five arrived about 48 hours after uninstall and were staged
(`01084ef4`, `2ee148f0`, `49a7e5c1`, `cc6f5640`, `e1839af8`). Six of the other seven arrived
**0.02–0.16 seconds after** the generation's private `app/uninstalled` callback was collected.
For the seventh (`98e7b135`) the callback row was compacted by its erasure. In all seven the
worker deactivated the generation about 2–3.7 seconds after the request arrived, so the request
was collected while the generation was still marked active.

For `98e7b135` (generation 1) that race decided the outcome: a request collected 3 seconds later
would have been staged. For the six generation-2 shops it did not. `stage_shop_privacy_inbox`
stages only generation 1, so those requests would have been blocked at any arrival time. The race
matters for design A only because condition 3 (§5) must accept a request collected moments after
the uninstall callback but before deactivation.

| Shop | Generation | Uninstall collected | Redact collected | Deactivated |
| --- | --- | --- | --- | --- |
| `9931aca5` | 2 | 19 Nov 04:14:29.117 | 04:14:29.157 | 04:14:32.844 |
| `4c1737f1` | 2 | 20 Nov 02:15:29.657 | 02:15:29.810 | 02:15:32.256 |
| `8b1dbb84` | 2 | 23 Nov 17:09:29.728 | 17:09:29.821 | 17:09:32.813 |
| `6252cc38` | 2 | 29 Nov 23:50:35.913 | 23:50:36.074 | 23:50:38.041 |
| `98e7b135` | 1 | not retained (compacted after erasure) | 30 Nov 00:11:28.086 | 00:11:30.455 |
| `1a5e8f58` | 2 | 1 Dec 01:10:29.661 | 01:10:29.679 | 01:10:32.517 |
| `0cb4bd8b` | 2 | 1 Dec 20:55:33.503 | 20:55:33.563 | 20:55:36.248 |

Shopify sent these requests immediately instead of after 48 hours. That every one of them is a
Shopify review store, where the store is probably closed with the uninstall, is a hypothesis. It
is not confirmed.

`98e7b135` (generation 1) shows the existing recovery working. The receipt stayed BLOCKED, a
recovery decision was added from its generation-1 uninstall proof, and finalization drained it.
The six generation-2 shops got the same recovery for generation 1. Generation 1 cannot drain,
though, and generation 2 is refused.

### 4.2 What the six stuck shops still hold

Each has generation 1 finalization attempted, not drained, and no generation-2 target. Each has an
exact, registered generation-2 uninstall proof (one `uninstall_delivery_authority` row). None has
orders, artwork, preview assets, quotes, buyer sessions or signing keys left. Row counts:

| Table | `0cb4bd8b` | `1a5e8f58` | `4c1737f1` | `6252cc38` | `8b1dbb84` | `9931aca5` |
| --- | --- | --- | --- | --- | --- | --- |
| `shops` (raw Shopify ID and domain still present) | 1 | 1 | 1 | 1 | 1 | 1 |
| `shop_credentials` (generation 2) | 1 | 1 | 1 | 1 | 1 | 1 |
| `shop_credential_acquisitions` | 1 | 1 | 1 | 1 | 1 | 1 |
| `product_configs` | 1 | 1 | 1 | 2 | 1 | 1 |
| `config_revisions` / `_geometry` / `_presentation` (each) | 1 | 1 | 1 | 2 | 1 | 2 |
| `method_catalog` | 2 | 2 | 0 | 2 | 0 | 0 |
| `merchant_preferences` | 1 | 0 | 0 | 0 | 0 | 0 |
| `idempotency_records` | 8 | 6 | 7 | 10 | 5 | 10 |
| `purchase_reconciliation_cursors` | 1 | 1 | 1 | 1 | 1 | 1 |
| `uninstall_destinations` (generation 2) | 1 | 1 | 1 | 1 | 1 | 1 |
| `inbox_messages` | 5 | 3 | 5 | 6 | 3 | 3 |

Proof and accounting rows (all six): `installation_generations` 2, `customer_privacy_receipts` 1,
`uninstall_privacy_scopes` 1 (generation ceiling 2), `generic_uninstall_scopes` 2,
`shop_privacy_finalization` 1. Shops `4c1737f1`, `8b1dbb84` and `9931aca5` also hold a
generation-2 recovery decision and a generation-2 fence written under schema 72 (before #611);
both reference the same request as the shop's only receipt. The retention record keeps those
"historical successor fences" on hold. Inserting a fence for the current generation fires
`erase_method_catalog_shop_privacy`, which deleted the method catalog of those three at recovery
time (`method_catalog` 0); the other three still hold 2 rows each.

`uninstall_privacy_status()` reports `unrecoveredBlockedReceiptCount` 3, not 6: it treats any fence
as coverage, so the three shops with a non-qualifying generation-2 fence are invisible to the
`ShopPrivacyAuthorityRequired` alert.

Routing still held: `0cb4bd8b` and `1a5e8f58` each keep one pending generic `app/uninstalled`
delivery (generic scope ceiling 2) with live routing. All six have generic uninstall scopes with
ceilings 1 and 2. None has publication operations.

For comparison, the drained shops `98e7b135` and `cc6f5640` keep only proof rows: the shop row
with cleared identity, generations, receipt, fence(s), scope, recovery, keyed identity, and
`inbox_messages` reduced to compacted receipts. Private objects (R2) were not checked in this
inventory.

Deadlines: the earlier of 30 days from the generation-1 uninstall (deactivation) and 30 days
from the request. The generation-1 uninstall is earlier in every case: `9931aca5` 19 Dec ~02:12Z
(uninstalled 19 Nov 02:12:24Z), `4c1737f1` 20 Dec ~00:33Z, `8b1dbb84` 23 Dec ~16:05Z,
`6252cc38` 29 Dec ~22:20Z, `1a5e8f58` 30 Dec ~23:19Z (uninstalled 30 Nov 23:19:32Z) and
`0cb4bd8b` 31 Dec ~19:26Z.

### 4.3 Reinstalled shops without any request

`dab03615` (generation 1 uninstalled 17 Nov, generation 2 active), `3a3f2807` (generations 1–2
uninstalled, 3 active) and `e9322c8b` (generation 1 uninstalled today, generation 2 active) have
no shop request. The 30-day-from-uninstall rule still applies to their inactive generations'
generation-specific data, although the reinstall makes it disputable (decision D5).

## 5. Designs

All three keep: no erasure of an active installation, per-batch locking and the
`exact_current` recheck in `finalize_shop_privacy_generation` (a reinstall during erasure stops
shop-wide deletion), immutable receipts, and the restore-exclusion contract.

### A. Exact-generation recovery for successors (recommended)

Bind the request to an exact install using our own facts instead of a header. A successor decision
for generation *N* ≥ 2 is allowed when all of these hold:

1. Generation *N* has a qualified generation-private uninstall proof, as today for generation 1
   (`uninstall_delivery_authority` joined to a dispatched, registered or retired destination with
   the generation's exact installation ID).
2. Generation *N* is inactive now, and was deactivated at least 48 hours ago (D6).
3. **Any** authority row for *N* was collected at or before the request was collected (not
   before deactivation). The uninstall callback and the redact are separate deliveries, and the
   callback can be retried, so there may be several authority rows; one that precedes the request
   is enough. This accepts the immediate-redact race. A request collected while *N* was installed
   and before any uninstall callback for *N* never grants *N*, even after *N* deactivates.
   Migration 88 adds one exception: the [uninstall window](#uninstall-window-migration-88).
4. *N* is not above the request's frozen generation ceiling. The request must already have an
   `uninstall_privacy_scopes` row; a successor decision never snapshots a new one.
5. No customer data request is open (unchanged).
6. If generation *N* already has a fence, it names the same request (all six production shops do).
   Otherwise the candidate is skipped rather than failing the batch.

Liveness: if the callback for *N* arrives only after the request (reversed order) and outside the
[uninstall window](#uninstall-window-migration-88), or never, the receipt stays held. That hold
remains visible: `uninstall_privacy_status()` keeps counting the
receipt in `unrecoveredBlockedReceiptCount`, which drives the `ShopPrivacyAuthorityRequired`
alert. The operator fallback for such a hold is design C (§5C), decided per case.

Predecessor generations of the same shop that are inactive and have their own uninstall proof
qualify for generation-scoped rows, as generation 1 does today. Shop-wide rows are deleted only
when the qualified *N* is the shop's current generation. The existing ordering converges: the
current generation deletes shop-wide rows first, predecessors then drain, and the current
generation drains last.

Residual risk, accepted on purpose: a late request about generation *N−1* that arrives after
*N* was installed and uninstalled is applied to *N*. *N* is uninstalled, so Shopify's
30-day-from-uninstall duty already requires erasing it. Live data is never at risk, because an
active generation fails condition 2 and the finalizer stops when a reinstall happens.

Known consequence, unchanged from generation 1 today: a request for *N−1* that qualifies while *N*
is active erases *N−1*'s generation-scoped rows, including its order history, for a merchant who
is installed again. Shop-wide rows stay, so *N−1* stays `dependency_pending` while *N* is active
(an older generation never deletes shop-wide rows). A published configuration does not pin *N−1*'s
`publication_operations`: reinstall (`startInstallation`) and deactivation clear every effective
publication pointer, so those rows are erasable once *N−1* qualifies.

Changes:

- **Migration** (new, forward-only):
  - New immutable table `shop_privacy_successor_decisions(privacy_inbox_id, shop_id,
    installation_generation, uninstall_inbox_id, capability_digest, external_installation_id,
    decided_at)` with an immutability trigger that permits only the finalizer's installation-ID
    tokenisation, no runtime grants. A new table, not new rows in the old one, so the three
    schema-72 successor recoveries do not qualify by accident (D4).
  - `recover_successor_shop_privacy(p_privacy, p_uninstall)` with checks 1–6. It writes the
    decision **before** the fence, then fences quotes and assets and erases payloads exactly like
    `recover_uninstall_privacy`.
  - Extend the trigger functions behind `erase_method_catalog_shop_privacy` and
    `erase_merchant_preferences_shop_privacy` (current generation) and
    `erase_purchase_labels_shop_privacy` (any generation), all AFTER INSERT on
    `shop_privacy_fences`. Each raises `qualified inactive shop erasure required` unless an
    `uninstall_privacy_recoveries` row or a STAGED receipt backs the fence, so a new generation-2
    fence for `6252cc38`, `1a5e8f58` and `0cb4bd8b` would fail. They must also accept a matching
    successor decision; hence decision before fence. The three shops with
    an existing generation-2 fence are absorbed by `ON CONFLICT DO NOTHING`, which skips the
    trigger.
  - Extend `recover_pending_uninstall_privacy` to select successor candidates with the same
    conditions, so one ineligible shop cannot abort the batch.
  - Replace the view `shop_privacy_finalization_targets`: drop `installation_generation=1` and
    admit a fence backed by a matching successor decision. Keep the generation-1 branches
    unchanged.
  - `uninstall_privacy_status()`: count a generation as covered only when it is a finalization
    target, not when any fence exists, so a non-qualifying fence stays visible to the
    `ShopPrivacyAuthorityRequired` alert.
  - Update the finalizer's identity-compaction step to tokenise `external_installation_id` in the
    new table together with `installation_generations` (the view compares them).
  - Restore exclusions (`scripts/privacy/restore-exclusions.mts`) export, validate and import the
    new table before fences.
- **Docs:** update the contract sentence in the retention record and the lifecycle runbook.
- **No staging change.** Receipts stay BLOCKED. The decision table is the grant, the same pattern
  as generation 1. No worker code change is needed: the worker already calls
  `recover_pending_uninstall_privacy` and `finalize_pending_shop_privacy` every reconciliation.

### Uninstall window (migration 88)

Owner decision of 18 December 2026 ([record](../history/shop-erasure-operator-decision-2026-12.md)). Shopify
sends one uninstall to two addresses, and `shop/redact` can arrive between them (#1032). Condition 3
is therefore also met when both of these hold. The other conditions are unchanged.

- The private proof for *N* was collected after the request and at most 5 minutes after it.
- Every generation from 1 to *N* has its own generic uninstall: a `generic_uninstall_scopes` row whose
  ceiling is that generation, collected at or after its activation and at or before the request, on a
  receipt that was never bound to a private address.

`shop_redact_follows_uninstall` holds this rule for both callers, the candidate query and
`recover_successor_shop_privacy`.

**What proves the generic uninstall.** Only `snapshot_generic_uninstall_scope` writes a scope row. The
webhook ingress calls it after the HMAC check, and it requires an `app/uninstalled` delivery whose
signed body names the shop's Shopify ID. The row is immutable and freezes the shop's current generation
under the shop lock. `collected_at` is immutable too. Payload expiry, obligation-fact erasure and routing
compaction remove none of this, so the rule gives the same answer weeks later. Shopify's trigger time is
outside the HMAC and is lost at compaction, so it is not used.

**Why every earlier generation counts.** The ceiling says which generation was current when the delivery
arrived, not which one it was about. A late retry for *N−1* can arrive after *N* was installed and would
look like *N*'s. Shopify sends one generic delivery per uninstall, and a retry reuses its delivery ID, so
once each earlier generation has its own, the one counted for *N* is *N*'s. If any is missing, the request
stays held. This is stricter than the owner's wording, on purpose.

**What is not proven.** No stored flag says "HMAC verified". Only the verified ingress code writes these
rows, but the database does not enforce that: the web role stores receipts and may call the function, so it
could technically produce a row for a made-up receipt. The worker cannot. The topic header is outside
the HMAC as well; the shop-object body and the exact private proof, still mandatory within 5 minutes,
back it up.

### Order data between uninstall and erasure (migration 96)

The published policy keeps a store's data until `shop/redact`, and keeps it when the merchant
reinstalls before that. Until migration 96 the designs and artwork of orders were deleted within
seconds of the uninstall. Now two views decide, and no other code may test an installation's end for
order data:

| View | Meaning | Used by |
|---|---|---|
| `order_data_ended` | The installation's order data must be deleted | `cleanup_purchase_payloads`, heartbeat and backup snapshots, the database restore check |
| `order_data_readable` | Not ended, and the shop has an active installation | Order list and detail, artwork download, product photos of an order, the binding of a late order, the export for a customer data request |

An installation's order data has ended when one of these is true:

- It has a shop erasure fence.
- It is uninstalled and a `shop/redact` was collected since, in the sense of the rules above. A request
  from up to 5 minutes before the uninstall counts too, but only when each installation up to this one
  had its generic uninstall callback by then; otherwise it can be a late request about an earlier
  installation. For a first installation, any request since it started counts. This holds for a staged and
  for a blocked request, so order data never waits for an operator or for the 48 hours of a successor.
- The shop then stayed uninstalled for **72 hours**, now or before a later reinstall. This covers a
  request that never comes. The view holds the only copy of the number. Shopify sends the request
  48 hours after the uninstall, so a shorter limit could overtake it; the third day covers its retries.

All three follow from recorded facts, so a restored backup reaches the same answer without a replay
of its own. A reinstall after the limit gives nothing back, also when the worker had not run yet.

The time of the uninstall is the earliest one that is known (view `installation_uninstalls`): when the
installation's private uninstall callback was collected, or its deactivation if that was earlier. The two
differ when the worker was behind. A generic callback does not count, because it does not say which
installation it is about and a wrong early time would delete data too soon.

The worker does two separate things in every pass (30 seconds):

1. `cleanup_purchase_payloads` clears the stored designs and attachments of ended installations. It
   never waits for the second step and takes no lock on a shop or a file.
2. `release_ended_installation_files` marks the files of uninstalled installations that no stored design
   or attachment uses: artwork `DELETING`, product photos `RETIRED`. At the uninstall those are the uploads
   that were never bought and photos no stored setup uses (below). The artwork inspector then deletes marked files from storage, and needs no new
   permission. A call looks at 1,000 files at most and locks the shop before it looks, so an attachment
   that is being added is either seen or refused. `installation_generations.files_checked_through` holds
   where the walk through an installation's files stopped (null when done) and `files_checked_at` when it
   began. A finished installation is looked at again only when something of it was erased since, or when a
   shop erasure fence was added: the erasure deletes the rows that say what was erased. After a
   restore the walk continues or repeats, which changes nothing that is right already.

The second step also takes a replacement that a later installation attached to an erased earlier order,
unless another stored order uses the file. It recognises one by its retention: only an attachment keeps a
merchant's file longer than the 7 days of an upload. A file attached in the last days of a design is not
kept longer, so it goes at its own expiry, at most 7 days after its upload.

#### Uploaded photos of a setup (migration 97)

A product's setup (`product_configs`) belongs to the shop, not to one installation. It stays after an
uninstall until the shop's last installation is erased. The photos the merchant uploaded for it follow
the setup, not the 72 hours of order data: without them the kept setup is useless. Until migration 97 they
went at the uninstall, and a reinstalled shop could not open the product at all.

- `merchant_preview_draft_references` names every upload a stored setup of the shop uses, whichever
  installation received it. While it names a photo, nothing deletes it. That ends at the erasure fence of the
  shop's current installation, or when the shop stayed uninstalled for 30 days. The second is for a
  `shop/redact` that never arrives. The setup itself stays; a shop that comes back later reads which photos
  it needs again.
- Step 2 looks at an ended installation again as soon as one of its uploads is no longer named, and marks it.
  The heartbeat counts it until it is deleted.
- Only the shop's active installation reads such a photo. Publishing makes a copy that belongs to the
  installation that publishes, so orders and revisions never depend on an earlier installation's file.
- A photo taken out of the setup, or never saved in one, goes as before: 7 days after its upload, or at once
  when it belongs to an ended installation.
- Setups that lost their photos before migration 97 stay usable: the editor opens without them, names
  each view and photo group that needs another photo, and publication is refused until it has one.

Accepted costs:

- An accepted price and an order that is not recorded yet look the same. Designs of accepted prices
  therefore stay after the uninstall too, until their own expiry or the limit.
- An order of the earlier installation that is first read after the reinstall stays unbound and in
  "Needs review" (spec §5.5), so it shows no design although the files are still there. The merchant
  reads that Insignia could not match the order to its design.
- Rules for shop-wide data and for the erasure itself do not change. The 72 hours apply to order data
  only; without a request the rest keeps the status quo of D5.

### B. Erase on uninstall age, not on the request

Treat a qualified generation-private uninstall that is at least *X* days old (for example 2 days,
matching the privacy policy's "about 48 hours") as erasure authority by itself. `shop/redact`
becomes a confirmation only.

- Covers reinstalled shops that never get a request (§4.3) and matches Shopify's
  30-days-from-uninstall rule directly.
- Larger change: fences and the view assume a privacy receipt (`source_inbox_id`, FK to
  `customer_privacy_receipts`). They need a new authority source and restore handling. It also
  erases generation-scoped history of merchants who uninstall and reinstall later, which is a
  product change (orders disappear from Home).
- Shop-wide data of a reinstalled shop must still be kept. B alone does not erase a shop that is
  active again.

### C. Operator-authorized generation erasure

Add an owner-run command that records `(shop, generation, operator decision, reason)` in a new
immutable table. The view admits it if the generation is inactive and has an exact uninstall
proof.

- Smallest code. It could unblock the six shops without changing automatic rules, but it also
  needs a production deploy, which the freeze blocks (D7).
- Manual for every real merchant who reinstalls. It does not scale and can miss the 30-day window
  when nobody looks. A stop-gap, not a fix.

### Recommendation

Build **A**. It reuses the proven generation-1 recovery and fixes both the reinstall case and the
immediate-redact race. It clears all six stuck shops automatically, because each has an exact
generation-2 uninstall proof and its request was collected after that callback. Production is
frozen (runs `7dc2d982`), so neither A nor C reaches production without an owner-approved unfreeze
or a one-off owner-run SQL step (D7). Keep B as a later option if the owner chooses to erase
without a request (D5).

## 6. Test plan (DB-backed)

Add to `packages/database/test/shop-privacy-finalizer.test.ts` and
`packages/database/test/uninstall-privacy.test.ts`, which use the real migrations on PostgreSQL.
Run locally with `corepack pnpm test:database:isolated`, or filtered:
`DATABASE_URL=… corepack pnpm --filter @insignia/database exec vitest run test/shop-privacy-finalizer.test.ts`.

1. **Race, as in production:** generation 1 recovered (decision and fence, as today); generation 2
   private uninstall collected; the request collected right after while generation 2 is still
   active → receipt BLOCKED. Seed generic uninstall rows like production: generic scopes with
   ceilings 1 and 2, one still pending with live routing. After deactivation plus 48 hours,
   recovery writes a successor decision, and finalize (with the queue-cleanup confirmation the
   worker performs) drains generations 2 and 1 together with shop-wide configs, method catalog,
   preferences, idempotency records and credentials. Assert `drained_at` for both generations and
   the shop identity compacted. Cover both fence paths: (a) a new generation-2 fence, which fires
   the method-catalog trigger; (b) an existing schema-72 generation-2 fence and recovery row,
   absorbed by `ON CONFLICT`.
2. **Reinstalled then uninstalled, request after uninstall** → drained as in 1.
3. **Request while genuinely active** (no private uninstall yet for *N*) → no successor
   decision, ever, even after *N* later deactivates. The existing test that holds a request after
   a reinstall has also deactivated keeps its meaning: its request precedes any callback for *N*.
   Also the reversed order: the callback for *N* collected after the request → held, still
   counted by `uninstall_privacy_status()`.
4. **Late request for *N−1* while *N* is active**, with a configuration *N−1* published and an
   order → *N−1*'s order and `publication_operations` are erased, *N−1* stays
   `dependency_pending` on the shop-wide rows; generation *N*, the configuration and its revision,
   and the shop identity are untouched.
5. **Reinstall during finalization** (generation *N+1* starts between batches) → shop-wide
   deletion stops (`no_authority` or `dependency_pending`), *N+1* rows are untouched, and the
   state is consistent: each shop-wide table is either fully kept or already empty, and no row
   of *N+1* refers to a deleted row.
6. **Only the generic uninstall callback** for *N* → no decision.
7. **Ceiling:** *N* above the request's frozen `generation_ceiling` → no decision.
8. **Schema-72 successor recovery or fence alone** → not a target (D4).
9. **Open customer data request** → `dependency_pending`, unchanged.
10. **Idempotency and restore:** running recovery and finalize twice is a no-op. A pre-erasure
    restore with the restore exclusions does not resurrect rows (extend `privacy-restore.test.ts`).
11. **Grants:** the web and worker roles cannot read or write the new table or call the new
    function directly (extend `web-runtime-grants.test.ts` and the worker role test).
12. **Grace:** a qualifying generation deactivated less than 48 hours ago → no decision yet.
13. **Alert:** `unrecoveredBlockedReceiptCount` counts a shop with a non-qualifying successor fence,
    and stops counting the shop once its successor decision makes it a target.

### Expected production outcome (read-only preview, 7 December 2026)

Running the successor candidate selection read-only against production selects all six receipts
(request 0.018–0.161 s after the generation-2 callback; the three existing generation-2 fences name
the same request). Five have no open data request. **`6252cc38` does:**
`shop_privacy_has_open_data_request` counts any unprocessed expired transport for the shop, and its
never-processed generic `app/uninstalled` row (29 Nov 23:50, the "pending forever" generic row) has
expired into `shopify_expired_transport`. `0cb4bd8b` and `1a5e8f58` hold the same kind of pending
generic row with live routing; it expires 7 days after receipt (about 8 December) and then blocks
them the same way. `cover_generic_uninstall_cleanup` would process those rows only once every
generation up to the ceiling is fenced, so this is circular. After deploy, therefore, expect
`9931aca5`, `4c1737f1` and `8b1dbb84` to drain automatically and the other three to stay held
(and counted by the alert) until those generic rows are processed. Resolving it needs either the
fix for generic uninstall rows that stay pending, or a decision to count only data-request topics
in the expired-transport branch (a privacy-contract change, not taken here).

Restore exclusions: on `main`, export validation rejects any successor fence
(`shop erasure successor authority unverified`), so an export from production currently stops on
the three schema-72 generation-2 fences. Design A's decisions make those fences valid.

Before enabling it on production: an isolated restore of a production checkpoint, applying the
migration and showing exactly the six shops drain while other shops' counts stay equal, the same
rehearsal used for #611. The same rehearsal covers any D7 stop-gap SQL.

## 7. Decisions

### Owner decisions

- **D1 Contract change (blocks merge).** Approve replacing "a new unqualified request after
  reinstall stays on hold" ([retention record](../delivery/shopify-erasure-retention.md), the
  paragraph on drained tenants and the paragraph on successor evidence) with design A's rule: a
  request collected at or after an exact generation's own uninstall callback erases that
  generation once it has been inactive for 48 hours. Reviewer recommendation: approve.
- **D5 No request after reinstall.** For inactive generations of reinstalled shops that never get
  a request (`dab03615`, `3a3f2807`, `e9322c8b`), keep their generation-specific data while the
  merchant is installed, or erase it 30 days after that generation's uninstall (design B). Not
  blocking; default is the status quo (keep).
- **D7 Stop-gap under the production freeze.** Production runs `7dc2d982` and is frozen, so design
  A cannot reach production before 19 December without an owner-approved unfreeze, and design C
  also needs a deploy. The options are: (a) unfreeze for this migration once D1 is approved; or
  (b) authorize a one-off erasure run as the schema owner (apply this migration's SQL, or a
  single-shop decision insert under the same checks), rehearsed first on an isolated restore. If A
  is not live by about 17 December, authorize (b) for `9931aca5` (due 19 Dec ~02:12Z), then
  `4c1737f1` (20 Dec ~00:33Z) and `8b1dbb84` (23 Dec ~16:05Z).

### Engineering decisions

- **D2 What stays after erasure.** Successors keep the same set as generation 1 today: the tenant
  row with cleared identity, the generation rows with tokenised installation IDs, the receipt,
  fences, scopes, recovery and successor decisions (tokenised installation IDs), keyed identity
  digests (`shop_privacy_identity`) and compacted delivery receipts, under the existing seven-day
  replay window and fingerprint policy of the retention record. No new retention class.
- **D3 Billing.** Insignia's database keeps no billing record of its own after erasure: metering
  rows (`m9_order_usage`, `m9_usage_delivery_intents`) are erased by the finalizer today, and
  invoices live in Optidigi's accounting and Shopify Partner records, as the retention record
  says. This is a fact check, not blocking.
- **D4 Historical successor rows.** Successors qualify only through the new rule and the new
  decision table. The three schema-72 generation-2 recovery decisions do not qualify by
  themselves. All six production shops pass the new rule; the existing generation-2 fences of
  `4c1737f1`, `8b1dbb84` and `9931aca5` are reused through `ON CONFLICT DO NOTHING`.
- **D6 Grace period.** A successor decision waits until the generation has been inactive for 48
  hours, matching Shopify's own 48-hour redact delay. A merchant who reinstalls within that window
  keeps the shop-wide configuration, because the uninstalled generation is then no longer
  current. Generation-1 recovery is unchanged.
