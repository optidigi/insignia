# Design: shop erasure for reinstalled shops

Status: proposal, 7 December 2026. No runtime code. It changes an owner-approved privacy contract
([shop erasure and accounting retention](../delivery/shopify-erasure-retention.md)), so the owner
decides before anything is built (§7).

**Problem in one line:** when a shop has installed Insignia more than once, `shop/redact` never
erases it. Six production review shops are stuck now. The first Shopify deadline for them is
**19 December 2026**.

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

### 4.1 Most "blocked" requests were a 3-second race, not a reinstall

12 shop requests have receipts. Five arrived about 48 hours after uninstall and were staged
(`01084ef4`, `2ee148f0`, `49a7e5c1`, `cc6f5640`, `e1839af8`). Six of the other seven arrived
**0.02–0.16 seconds after** the generation's private `app/uninstalled` callback was collected.
For the seventh (`98e7b135`) the callback row was compacted by its erasure. In all seven the
worker deactivated the generation about 2–3.7 seconds after the request arrived. The request was therefore collected while
the generation was still marked active, and it was blocked:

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
generation-2 recovery decision written under schema 72. `4c1737f1` and `8b1dbb84` hold a
generation-2 fence. The retention record keeps those "historical successor fences" on hold.

For comparison, the drained shops `98e7b135` and `cc6f5640` keep only proof rows: the shop row
with cleared identity, generations, receipt, fence(s), scope, recovery, keyed identity, and
`inbox_messages` reduced to compacted receipts. Private objects (R2) were not checked in this
inventory.

Deadlines: Shopify's 30 days from the request (and from the generation-1 uninstall) give
`9931aca5` 19 Dec, `4c1737f1` 20 Dec, `8b1dbb84` 23 Dec, `6252cc38` 29 Dec, and `1a5e8f58` and
`0cb4bd8b` 31 Dec.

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

Bind the request to the newest install using our own facts instead of a header. A recovery decision
for generation *N* is allowed when all of these hold:

1. Generation *N* has a qualified generation-private uninstall proof, as today for generation 1.
2. Generation *N* is inactive now.
3. The request was collected **at or after that uninstall callback was collected** (not after
   deactivation). This closes the 3-second race. A request that arrived while *N* was genuinely
   installed still never grants *N*.
4. *N* is not above the request's frozen generation ceiling (`uninstall_privacy_scopes`).
5. No customer data request is open (unchanged).

Predecessor generations of the same shop that are inactive and have their own uninstall proof
qualify for generation-scoped rows, as generation 1 does today. Shop-wide rows are deleted only
when the qualified *N* is the shop's current generation. The existing ordering converges: the
current generation deletes shop-wide rows first, predecessors then drain, and the current
generation drains last.

Residual risk, accepted on purpose: a late request about generation *N−1* that arrives after
*N* was installed and uninstalled is applied to *N*. *N* is uninstalled, so Shopify's
30-day-from-uninstall duty already requires erasing it. Live data is never at risk, because an
active generation fails condition 2 and the finalizer stops when a reinstall happens.

Changes:

- **Migration** (new, forward-only):
  - New immutable table `shop_privacy_successor_decisions(privacy_inbox_id, shop_id,
    installation_generation, uninstall_inbox_id, capability_digest, external_installation_id,
    decided_at)` with the same immutability trigger and grants as `uninstall_privacy_recoveries`.
    A new table, not new rows in the old one, so the three schema-72 successor recoveries do not
    qualify by accident (decision D4).
  - `recover_successor_shop_privacy(p_privacy, p_uninstall)` with checks 1–5, writing the
    decision and fence and erasing payloads exactly like `recover_uninstall_privacy`.
  - Extend `recover_pending_uninstall_privacy` to select successor candidates.
  - Replace the view `shop_privacy_finalization_targets`: drop `installation_generation=1` and
    admit a fence backed by a matching successor decision. Keep the generation-1 branches
    unchanged.
  - Update the finalizer's identity-compaction step to tokenise `external_installation_id` in the
    new table, and the restore-exclusion list in `scripts/privacy/restore-exclusions.mts` and
    `runtime-grants.sql`.
- **Docs:** update the contract sentence in the retention record and the lifecycle runbook.
- **No staging change.** Receipts stay BLOCKED. The decision table is the grant, the same pattern
  as generation 1.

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

- Smallest code. It unblocks the six shops before 19 December without changing automatic rules.
- Manual for every real merchant who reinstalls. It does not scale and can miss the 30-day window
  when nobody looks. A stop-gap, not a fix.

### Recommendation

Build **A**. It reuses the proven generation-1 recovery and fixes both the reinstall case and the
immediate-redact race. It clears all six stuck shops automatically, because each has an exact
generation-2 uninstall proof and its request was collected after that callback. If A cannot ship
and deploy before 19 December, use C once for `9931aca5` (and any other shop that cannot wait).
Keep B as a later option if the owner chooses to erase without a request (D5).

## 6. Test plan (DB-backed)

Add to `packages/database/test/shop-privacy-finalizer.test.ts` and
`packages/database/test/uninstall-privacy.test.ts`, which use the real migrations on PostgreSQL.
Run locally with `corepack pnpm test:database:isolated`, or filtered:
`DATABASE_URL=… corepack pnpm --filter @insignia/database exec vitest run test/shop-privacy-finalizer.test.ts`.

1. **Race:** generation 2 private uninstall collected; the request collected 100 ms later while
   still active → receipt BLOCKED. After deactivation, recovery writes a successor decision, and
   finalize drains generations 2 and 1 together with shop-wide configs, method catalog,
   preferences, idempotency records and credentials. Identity is compacted. Mirrors the six
   production shops.
2. **Reinstalled then uninstalled, request after uninstall** → drained as in 1.
3. **Request while genuinely active** (no private uninstall yet for *N*) → no successor
   decision, ever, even after *N* later deactivates. Replaces the test that holds a request after
   a reinstall has also deactivated. That test keeps its meaning for requests collected before
   the uninstall callback.
4. **Late request for *N−1* while *N* is active** → generation *N−1* rows drained, generation *N*
   and shop-wide rows untouched, current shop identity intact.
5. **Reinstall during finalization** (generation *N+1* starts between batches) → shop-wide
   deletion stops (`no_authority` or `dependency_pending`) and *N+1* rows are untouched.
6. **Only the generic uninstall callback** for *N* → no decision.
7. **Ceiling:** *N* above the request's frozen `generation_ceiling` → no decision.
8. **Schema-72 successor recovery or fence alone** → not a target (or a target only per D4).
9. **Open customer data request** → `dependency_pending`, unchanged.
10. **Idempotency and restore:** running recovery and finalize twice is a no-op. A pre-erasure
    restore with the restore exclusions does not resurrect rows (extend `privacy-restore.test.ts`).
11. **Grants:** the web and worker roles cannot read or write the new table or call the new
    function directly (extend `web-runtime-grants.test.ts` and the worker role test).

Before enabling it on production: an isolated restore of a production checkpoint, applying the
migration and showing exactly the six shops (plus any D4 rows) drain while other shops' counts stay
equal, the same rehearsal used for #611.

## 7. Owner decisions

- **D1 Contract change.** Approve replacing "a new unqualified request after reinstall stays on
  hold" with design A's rule: a request collected after an exact generation's own uninstall
  callback erases that generation.
- **D2 What stays after erasure.** Today: the tenant row with cleared identity, the generation
  rows with tokenised installation IDs, the receipt, fences, scopes, recovery decisions, keyed
  identity digests (`shop_privacy_identity`) and compacted delivery receipts. Confirm the same for
  successors. Confirm the compacted `inbox_messages` rows and `generic_uninstall_scopes` are
  wanted, or set their expiry.
- **D3 Billing.** Confirm that Insignia's database keeps no billing record of its own after
  erasure (metering rows are erased today) and that invoices live only in Optidigi's accounting
  and Shopify Partner records, as the retention record says.
- **D4 Historical successor rows.** Either let the six current shops qualify only through the new
  rule (recommended: all six pass it), or also accept the three schema-72 generation-2 recovery
  decisions.
- **D5 No request after reinstall.** For inactive generations of reinstalled shops that never get
  a request (`dab03615`, `3a3f2807`, `e9322c8b`), keep their generation-specific data while the
  merchant is installed, or erase it 30 days after that generation's uninstall (design B).
- **D6 Grace period.** Immediate requests (§4.1) mean a merchant who reinstalls minutes later would
  find their configurations gone. Choose whether finalization waits (for example 48 hours after
  the uninstall) before deleting shop-wide data.
- **D7 Stop-gap.** If design A is not live before 19 December, authorize a one-time operator
  erasure (design C) for `9931aca5`, then `4c1737f1` (20 Dec) and `8b1dbb84` (23 Dec).
