# Publication flow

How one publish moves through the database and Shopify, who makes each step, and what happens when a step stops halfway. The [specification](implementation-plan.md) (§3.1 and §6.2) owns the rules; this page shows how the code carries them out. To release a product by hand, follow the [runbook](../../deployment/m5-runtime/README.md#release-a-held-product).

## The idea

A first publication, or a change between required and optional, must not leave a product on sale with half-written rules. So Insignia sets the product to DRAFT (the **hold**), writes its fields, activates the new revision, and puts the product back. Publishing again in the same mode takes no hold. During the hold, and until Shopify's storefront shows the restored product, its page is not found; the publish and take-off dialogs say so. Taking customization off is such a mode change too ([below](#taking-customization-off)).

Two records follow one publish. Both belong to the same operation, and each has its own state:

| Record | Table and column | What it tracks |
| --- | --- | --- |
| Progress | `m4_publication_progress.phase` | Which Shopify fields are written and read back |
| Activation | `m5_activation_state.kind`, with the `hold` JSON | The hold, the activation and the restore |

## Who does what

| Who | What | Code |
| --- | --- | --- |
| **Web** | Drives the whole publish inside the merchant's request: up to 16 rounds of one progress step and one activation step | [`merchant-config.ts`](../../apps/web/src/server/merchant-config.ts) `publish` |
| Progress steps | `prepare`, then one field write per step | [`production-publication.ts`](../../packages/database/src/repositories/production-publication.ts) |
| Activation steps | Decides the hold, the activation and the restore | [`application/publication/activation.ts`](../../packages/application/src/publication/activation.ts), stored by [`repositories/activation.ts`](../../packages/database/src/repositories/activation.ts) |
| Product status in Shopify | Reads and the status-only write | [`availability-hold-v3.ts`](../../packages/shopify/src/availability-hold-v3.ts) |
| **Worker** | Every 30 seconds: restores or flags publishes that stopped. Never continues one | [`abandonment.ts`](../../packages/application/src/publication/abandonment.ts) decides, [`publication-abandonment.ts`](../../packages/database/src/repositories/publication-abandonment.ts) acts |
| Worker, after a reinstall or a duplicate | Removes the product fields the earlier installation left ([below](#after-a-reinstall)) or Shopify copied ([below](#a-duplicated-product)) | [`leftover-product-fields.ts`](../../apps/worker/src/leftover-product-fields.ts), its place and fence in [`repositories/leftover-product-fields.ts`](../../packages/database/src/repositories/leftover-product-fields.ts) |
| Worker, every 30 seconds | Puts [method prices](#a-new-method-price) live that waited for a publish or take-off | [`live-prices.ts`](../../packages/database/src/repositories/live-prices.ts) `settleDue` |
| **Operator command** | `inspect`, `restore`, `resolve` | [`operator-hold.ts`](../../packages/application/src/publication/operator-hold.ts) decides, [`publication-hold-operator.ts`](../../packages/database/src/repositories/publication-hold-operator.ts) and [`availability-recovery.ts`](../../packages/database/src/repositories/availability-recovery.ts) act |
| **SQL triggers** | Refuse every transition not listed here and keep the audit. They never move a state themselves | [`20261114000100_publication_abandonment.sql`](../../packages/database/migrations/20261114000100_publication_abandonment.sql) holds the current versions |

Every step locks the shop row first, so web, worker and operator never work on one shop at the same time. Only the same request (the same idempotency key) can continue a publish. The server names it to every tab, so any tab with edit rights can send it again once the publish has been quiet for a minute (the **Continue publication** button). Two tabs at once take turns per activation step, so each status write is sent once.

The full lock order is `shops`, installation, `product_configs`, `publication_operations`, `m4_publication_progress`, `m5_activation_state`. The triggers read across these rows without locking them, so new code that writes one must lock the shop first.

## Progress

```mermaid
stateDiagram-v2
  state "shop-config-written" as shop
  state "pending-written" as pending
  state "policy-written" as policy
  state "ready-written" as ready
  state "activation-pending" as waiting
  state "operator-hold" as operator
  [*] --> prepared: web, prepare
  prepared --> shop: web, shop key registry
  shop --> pending: web, registration pending
  pending --> policy: web, policy
  policy --> ready: web, registration ready
  ready --> waiting: web, all three read back
  waiting --> active: web, activation commits
  prepared --> abandoned: worker or operator, after the restore
  prepared --> conflict: web
  prepared --> operator: web, or operator resolve
```

`conflict` and `operator-hold` can follow every phase before `active`; the diagram draws them once. With a hold, a field is written only while the activation is `HELD` and a fresh read confirms it. A committed phase `prepared` proves that no product field was written, because each write needs a later committed phase; only the shop-wide `public_config` can have been sent, and the restore leaves it alone.

| Step | Crash or unclear answer |
| --- | --- |
| Publish command commits, `prepare` not reached | Nothing was written. After 10 minutes the request counts as abandoned and the merchant can publish again |
| `prepare` | Writes only to the database. It refuses while another publish or hold is open, and with `PUBLICATION_ANCHOR_CONFLICT` when the product's fields are not the ones Insignia last wrote |
| A field write | The phase moves only after an exact read-back. The write compares with the earlier value, so repeating it is safe: the next step reads first and skips a write that already landed. The third unclear or network error gives `operator-hold`; any other refusal does so at once |
| Another request of the same staff session needs a new online token during the publish | They take turns (`call` in [`auth.ts`](../../apps/web/src/server/admin/auth.ts)): the token exchange waits for the publish's Shopify call in flight, and the publish's next call waits for the exchange and uses the newer token. A hold operation (its reads and status write) is one turn. Each waits at most 2 seconds (the web log then has an `admin_authentication` line ending in `_WAIT_LIMIT_REACHED`); after that, or when a deploy overlaps two web processes, Shopify can refuse the call with 401. A refused field write gives `operator-hold` and a refused hold operation can give `OPERATOR_HOLD`. Two slow exchanges in one activation step, at the read before the hold and at the hold itself, can together outlast a release record that had only about 7 seconds left. The hold's status write is then refused after `ACQUISITION_PENDING` was saved: the product stays active, and Retry gives `OPERATOR_HOLD` |
| The field has an unexpected value | `conflict`, without a write |
| Changed fields found after `active` | The phase stays `active` with an operator mark (`adminReconciliation`), and the editor asks for support |
| Keys, installation or a newer publish changed | `operator-hold`, without a write |

## Activation and hold

```mermaid
stateDiagram-v2
  [*] --> WAITING_RELEASE: web
  WAITING_RELEASE --> HOLD_INTENT: web
  HOLD_INTENT --> ACQUISITION_PENDING: web
  ACQUISITION_PENDING --> HELD: web, sets DRAFT
  HELD --> WAITING_RELEASE: web, Functions not ready
  WAITING_RELEASE --> HELD: web, Functions ready
  HELD --> RESTORATION_PENDING: web, activation commits
  WAITING_RELEASE --> RESTORED: web, same mode
  RESTORATION_PENDING --> RESTORATION_CLAIMED: web
  RESTORATION_CLAIMED --> RESTORED: web, original status back, or operator resolve, publish is live
  HELD --> ABANDON_CLAIMED: worker
  ABANDON_CLAIMED --> ABANDON_RESTORED: worker or operator, original status back
  OPERATOR_HOLD --> ABANDON_CLAIMED: operator restore
  OPERATOR_HOLD --> RESOLVED: operator resolve, publish is not live
  OPERATOR_HOLD --> RESTORED: operator resolve, publish is live
  RESTORATION_CLAIMED --> RESOLVED: operator resolve, publish is not live
```

Every state except `RESTORED`, `RESOLVED` and `ABANDON_RESTORED` can also go to `OPERATOR_HOLD`; those arrows are in the table. Triggers also allow `WAITING_HOLD`, which the code returns as an answer but never stores.

Before each status write its claim commits in its own transaction. After a crash, the claim proves a write **may** have been sent, so nobody sends it again.

| State | Product status | If the publish stops here | Goes to `OPERATOR_HOLD` when |
| --- | --- | --- | --- |
| `WAITING_RELEASE`, no hold | Unchanged | Waits for the same request | Only in a race (see below) |
| `HOLD_INTENT` | Unchanged | Waits for the same request | Only in a race |
| `ACQUISITION_PENDING` | Unknown: the DRAFT write may have been sent | Worker flags it after 10 quiet minutes (`acquisition_unsettled`) | The next step finds it, or the read-back is not a clean hold. A product that was DRAFT already needs no write and becomes `HELD` |
| `HELD`, phase `prepared` | DRAFT | Worker claims and restores it after 10 quiet minutes | The product is not exactly as held (`product_changed`) or Insignia cannot prove it took the hold (`hold_not_owned`) |
| `HELD`, later phase | DRAFT | Worker flags it after 10 quiet minutes (`fields_written`) | As above, or the fields no longer match at activation |
| `WAITING_RELEASE`, with hold | DRAFT | Worker flags it after 24 hours (`release_wait_after_writes`) | As above |
| `RESTORATION_PENDING` | DRAFT, new revision live | The same request can still finish it. Worker flags it after 24 hours (`restoration_stopped`) | Only in a race |
| `RESTORATION_CLAIMED` | Unknown: the restore may have been sent | Worker flags it after 2 minutes (`claim_unsettled`) if no receipt followed the last try or the receipt is unclear. With an unused receipt the same request can still finish it, so the worker flags it after 24 hours (`restoration_stopped`) | The Shopify read right after the claim fails, the fields or product changed, or the restored product is not exactly the original. In that last case one write sets it back to DRAFT first |
| `ABANDON_CLAIMED` | Unknown: the restore may have been sent | Worker flags it after 2 minutes (`claim_unsettled`) | The restore was unclear (`restore_ambiguous`) or did not match (`restore_conflict`), or the publish changed (`claim_fenced`) |
| `ABANDON_RESTORED` | Original | Worker finishes it: phase `abandoned`, operation `failed` | Never |

**Reinstall:** a request from before a reinstall is refused with `INSTALLATION_CHANGED`, so nothing finishes its hold. Once the new installation is active, the next worker pass flags every unfinished hold of an older one (`installation_changed`; an abandonment claim gets `claim_fenced`). An `ABANDON_RESTORED` one is finished as usual.

**Race:** an uninstall, key change or newer publish that lands between two steps of a running publish makes the next activation step record `OPERATOR_HOLD`.

The result of a restore is stored as a receipt in the hold:

- `NOT_DISPATCHED` proves nothing was sent. It allows exactly one more try; using it is recorded before that try. After activation only the same request can use it.
- `RESTORATION_PENDING` means the answer was unclear. After activation the state stays `RESTORATION_CLAIMED`; the same request looks again but never writes.

With either receipt on a `RESTORATION_CLAIMED` hold, an operator can also put the product back by hand and run `resolve`, which accepts this state before the worker flags it too.

The worker acts only when `INSIGNIA_PUBLICATION_ABANDONMENT` is `flag` (flags) or `restore` (flags and restores); see the [runbook](../../deployment/m5-runtime/README.md#worker-switches-and-triage).

The product's state before the hold is read only when the hold starts, not ahead alongside the login. Reading it ahead ([#932](https://github.com/optidigi/insignia/pull/932), not merged) saved about 0.15 to 0.35 seconds, but made the moment in which someone's own change to the product causes a false `OPERATOR_HOLD` 5 to 10 times longer.

## How a product leaves OPERATOR_HOLD

| Situation | Way out | Result |
| --- | --- | --- |
| Phase `prepared`, hold owned, no restore started, same installation, product and fields unchanged | `restore`, with the digest from a recent `inspect` | `ABANDON_RESTORED`; the merchant can publish again |
| Any other hold | Put the product back by hand in Shopify admin, then `resolve`. It only reads Shopify and refuses until the product equals its original state | `RESTORED` if this publish is the live one, otherwise `RESOLVED`, operation `failed`, and the product is open for a new publish |
| The product was deleted in Shopify (`inspect` shows `deleted`) | `resolve`. Shopify must answer that this shop has no such product; a failed or unclear read refuses | As for any other hold; the resolution records `PRODUCT_DELETED_OBSERVED` |
| The app was uninstalled | Reinstall first: `resolve` needs the current installation's token, and `restore` refuses a hold from an earlier one | Then put it back by hand and `resolve`, as above |
| `OPERATOR_HOLD` without a hold (`no_operator_hold`) | No command. Insignia never took the product offline | Support |

`resolve` does not touch Insignia's fields. The stopped publish ends in phase `operator-hold`, or stays `conflict` if it was. The next publish never looks at that row. Its `prepare` reads the product's `registration` and `policy` again:

- Still the values of the live publish, or with none live both absent or left by an earlier installation: it goes ahead. This is so when only the shop-wide `public_config` conflicted.
- A finished pair on a product that was never published: a [duplicate](#a-duplicated-product). It goes ahead.
- Half-written, or changed by someone else: it is refused with `PUBLICATION_ANCHOR_CONFLICT` before anything is written to Shopify, and the editor asks the merchant to contact support. That lasts until support corrects the fields.

## Taking customization off

The editor's **Take off customization** (action `take-off`) publishes the live version again with mode `optional`. It is an ordinary publish from there: the same command, hold, field order, read-back and recovery as above. So a stopped one is continued with its own key, an abandoned one is restored to what was live, and nobody can buy the product plain before `optional` is written, read back and activated.

- **Content.** The live version's, not the draft's ([`take-off-customization.ts`](../../apps/web/src/server/take-off-customization.ts)). The saved draft stays, for publishing again. No plan, currency, method or preview check applies, so a merchant whose plan ended can still sell the product plain. The store must be prepared, as for any publish.
- **Refused** with 409 when nothing is live, customization is off already, or another publish or hold is open.
- **Afterwards** the product counts as not published: the editor shows the draft, and Designer and new offers are closed. On Free it stays the chosen product: only the store owner chooses another.
- **Carts and orders.** Off means off ([#1387](https://github.com/optidigi/insignia/issues/1387)): with `optional` live, checkout refuses customized items of the product, also while their price is valid, and accepts plain ones. The cart page says that they can't be ordered anymore and offers to remove them ([cart items that can't stay](implementation-plan.md#cart-items-that-cant-stay)). A design that is not in a cart yet cannot be ordered. When the product is published again, items still in a cart can be ordered until their own last day. Accepted offers and orders keep their own immutable version.
- **Undone.** After `ABANDON_RESTORED` the previous publish is live again: the product is back as it was, its fields still say required, and shoppers can customize and order it. `publication_is_live` in the database decides this for Designer, new offers, renewals and the Products list. It accepts a later request only when that was abandoned, which happens only before any product field was written. The editor says that customers can still customize it only when that version is live, in the shop's currency, and the product may be published now (the plan, for example). After an operator's `resolve` the product needs a new publish.
- **Meanwhile** nobody can order the product, plain or customized: from the hold until it finishes, or until the worker undoes it (10 quiet minutes at phase `prepared`).

### Removing a live product's setup

**Remove setup** on a live product is two existing requests from the merchant's page, `take-off` and then `remove` ([`product-setup-removal.ts`](../../frontend/admin/src/islands/product-setup-removal.ts)); the server has no combined action. The page sends `remove` only after it reads that customization is no longer in effect and no publish is open. `remove` names the draft version the merchant saw; the server compares it under the config's lock and answers 409 `SETUP_CHANGED` for another one. Several products go one after another, and one that fails doesn't stop the others. The take-off is the ordinary one, so the same rule holds for customized items in carts.

| What happens | What the product is then |
| --- | --- |
| Another publish of it is open, or it went live after the merchant opened the page | Not touched |
| The take-off is refused or undone | Published, with its setup |
| A stopped take-off is found | Continued with its own key, then the setup is removed |
| The take-off needs support, or takes longer than 5 minutes | As any unfinished take-off; the setup is kept, and the editor shows what to do |
| `remove` fails after the take-off | Sold plain; the setup is kept as a draft |
| The merchant stops or leaves the page | The setup is kept. A take-off already sent normally finishes on the server, but can stop halfway like any publish: the product can then stay unavailable until someone continues it ([known gaps](#known-gaps)) |
| Someone saved the setup after the merchant opened the page | Not touched. When that shows only after the take-off: sold plain, with the newer setup as a draft |

## A new method price

Saving a method with another price changes that price in the shop at once, for every live product that inherits it ([`live-prices.ts`](../../packages/database/src/repositories/live-prices.ts)). Shopify's fields hold no price, so nothing is sent to Shopify and no product goes off sale.

- **A price version.** Each product gets a copy of its live version with only the amounts of existing, inherited price rules changed, and a publication of its own that is `activated` from the start. It carries over what the live publication wrote and read back. The current request keeps its idempotency key, so sending it again still answers that it is published.
- **Which products.** The live version decides, not the draft. Prices of the product's own, and versions in another currency than the shop has now, stay as they are. Other changes in the draft stay a draft. A save that changes only a name or description, or switches to product-specific prices, changes nothing in the shop.
- **All or nothing.** All versions commit in the save's own transaction. They are read, checked and hashed before the shop's lock; under it, only what changed since is done again. Tested to 100 large or 500 small products; 500 large ones can be too slow for one request.
- **Not a publish.** The version keeps the `created_at` of the version it comes from: the [included products](../../packages/database/src/repositories/included-products.ts) of a plan read that date as the moment of publishing.
- **Carts.** Accepted prices stay valid to the end of their own days. A shopper with the older version open reviews the new price first.
- **While a product is published, taken off or on hold** it gets no version. The price waits in `product_configs.waiting_prices` and goes live when that ends: by the request that ends it, or by the worker's next pass (every 30 seconds) when the worker or support ended it, or when a request that never started lapsed. When nothing is live then, it is dropped; the draft has the price for the next publish.

## After a reinstall

Shopify keeps the product fields through an uninstall. The Functions refuse a field of another installation, so such a product could not be bought, not even plain, until it was published again. The worker removes both fields instead: a product without them is an ordinary product under every shop config, and its next publish starts from nothing.

One row per shop (`leftover_product_fields`) holds the place in the shop's products. A shop gets it with its reinstall or its first publish. The first pass comes 10 minutes after the worker starts, because a web process from before the fence could still be finishing a publish after a deploy. Each pass takes one page (50 products) of up to 5 shops:

1. Read the page. A product is left over only when **every** field it has names an ended installation of this shop. Anything else (the current installation, an unknown value) is not touched, except a [duplicate](#a-duplicated-product).
2. Fence those products in one transaction under the shop lock, leaving out any with an open publish or hold. Until the fence ends, web does not record a publish of them and answers `STORE_PREPARING` with the time.
3. Read again, remove both fields in one request, read back, lift the fence, and store the next page. The last page stays the shop's place and is read again every 5 minutes. Shops whose products were not all read yet go before these checks.

| Stops or fails | What follows |
| --- | --- |
| Before the removal is sent | The fence is lifted, or ends by itself after 2 minutes. The page is read again |
| The answer is lost | Shopify's delete has no compare-and-set, so the fence stays for its 2 minutes: longer than a late request can take. Then the page is read again; a removal that did arrive reads as clean |
| Shopify throttles or fails, or less than half of the shop's Admin API budget is left before a removal | The shop rests 5 minutes; the place is kept. Other shops go on |
| Shopify no longer accepts the stored cursor | The shop starts over at its first product after that rest |
| A product had an open publish or hold | The products are read once more after an hour, then after 2, 4, 8 and 16 hours and from then on daily, until none is left out |
| A worker stalls until after its fence ended | It can lift only its own fence, not the one another worker set since |
| The shop uninstalls | A database trigger removes the row at once, also with the switch off. The next installation needs no fence of it: its first publish waits at least 30 minutes for its new Functions |
| The shop reinstalls again | It starts over for every ended installation. A pass of the older one can no longer fence anything |

A product deleted in Shopify is not in the list, so nothing happens for it. `INSIGNIA_LEFTOVER_PRODUCT_FIELDS=off` turns this off ([runbook](../../deployment/m5-runtime/README.md#worker-switches-and-triage)).

## A duplicated product

Shopify's **Duplicate** copies Insignia's product fields too. They hold no product number, so checkout would ask for customization on the copy, which has no setup. A copy is an ordinary product: the setup is not copied, and Insignia removes the fields.

**The worker** takes a product for a copy only when all of this holds, when it reads the page and again under the fence:

- Both fields are there and are what one finished publish of the current installation leaves: `ready`, and `required` or `optional`, with the same number.
- Neither field was written later than 10 seconds after Shopify created the product (`updatedAt` of the fields, `createdAt` of the product). A publish of the product itself always writes `registration` again, and someone has to set the product up first.
- Insignia has no record of a publish of this product, by any installation. One that was abandoned before any product field was written does not count.

The second rule needs none of our records. So a product whose publish is missing from the database, as after [restoring an older one](../../deployment/m5-runtime/database-restore/README.md), is not taken for a copy and still has to be customized.

| Product | What the worker does |
| --- | --- |
| A copy, a second copy, or a copy of a copy | Removes its fields |
| The original: live, taken off, being published, stopped or on hold | Nothing |
| A copy the merchant is publishing right now | Nothing while the publish is open: it writes the product's own fields |
| A copy made halfway a publish of its original | Nothing: its fields are half-written, so buying and publishing it stay refused until support corrects them |

New products come last in the list, so reading its last page again finds a new copy. That normally takes at most about 6 minutes. It takes longer in the first 10 minutes after the worker starts, while the shop's products are still being read for the first time, when Shopify throttles or fails, with more than about 50 shops to read, or while the products of five or more other shops are being read.

That Shopify dates a copy's fields when it makes the copy was not checked in a store. If it dates them later, the copy keeps its fields and the worker logs `unrecorded_product_fields`.

**A publish** of a copy does not wait for the worker. `prepare` treats a finished pair on a product without a recorded publish like fields an earlier installation left: a first publish, which takes the hold and replaces the values by compare-and-set. It doesn't look at the dates, because it never leaves the product without fields.

## When web stops

On SIGTERM web keeps serving while publishes run, for at most 35 seconds, and then exits ([`publication-drain.ts`](../../apps/web/src/server/publication-drain.ts)). Without a running publish it exits at once, as does a second signal.

- **A publish that arrives meanwhile** starts nothing. Once the running ones are done it gets `resend` with `retryAfterMs` (20 seconds), and the editor sends the same request again after that wait, when the new container is up. If that fails, the merchant still has Retry, or **Continue publication** in another tab.
- **Other requests** are served while web waits, but web waits for none of them by itself.
- **The log** has one `web_publications_drained` line for a stop that waited: how many publishes ran, how long web waited, and `finished` (info) or `cut_off` (warn).

## Known gaps

The server finishes a publish even when the merchant closes the tab, and a deploy or restart lets running publishes finish first ([when web stops](#when-web-stops)). A publish can still stop halfway when web crashes or is killed, when it needs longer than that wait, or when a step fails or the admin session ends between steps and the tab does not send it again.

After such a stop a new publish of the product is blocked. Any tab with edit rights can go on from the last step with **Continue publication**, for the draft version that publish was sent for. What remains:

- **Nothing continues a stopped publish by itself.** Until someone does:
  - `RESTORATION_PENDING` leaves the product DRAFT although the new revision is live. The worker flags it for the operator after 24 hours.
  - `HOLD_INTENT`, `WAITING_RELEASE` without a hold, and a publish that stopped after `prepare` without an activation step leave the product status unchanged. The worker does not flag them; after a reinstall it flags only a `HOLD_INTENT` that has a hold.
  - A publish in the same mode can leave its fields half-written. The worker does not flag it.
- **A stop between a claim and its Shopify answer can need the operator.** Continuing at `ACQUISITION_PENDING` records `OPERATOR_HOLD` unless the product was DRAFT already, because the write may have been sent. At `RESTORATION_CLAIMED` with an unclear or used receipt it only looks again and never writes.
- **Only a flagged hold alerts.** The production monitor counts every `OPERATOR_HOLD` that has a hold as stalled processing and mails about it ([how to find it](../../deployment/m5-runtime/README.md#find-the-held-product-behind-an-alert)). It does not count the states above before the worker flags them, or an `OPERATOR_HOLD` without a hold, where the product was never taken offline. With `INSIGNIA_PUBLICATION_ABANDONMENT=off` nothing flags a stopped publish. Staging has no monitor.
- **A `HELD` publish at phase `prepared` whose product was deleted is not flagged.** The worker needs a clear product read before it restores or flags one, and skips it on every pass (`observation_empty`). Nothing is for sale and nothing alerts, but `resolve` does not accept `HELD`, so the row stays until the shop's erasure or a reinstall. None exists so far.

Background: [#1161](https://github.com/Optidigi/insignia/issues/1161).
