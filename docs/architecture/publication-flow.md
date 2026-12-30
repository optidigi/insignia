# Publication flow

How a publish and a take-off move through the database and Shopify, and what happens when one stops halfway. The [specification](../specification.md) (§6.2) owns the rules; this page shows how the code carries them out.

## The idea

Checkout reads three Insignia fields in Shopify: one of the shop and two of the product. A publish writes them, reads them back and then makes the new version live in the database. It never reads or changes the product's status or sales channels.

| Field | Holds |
| --- | --- |
| Shop `public_config` | The public signing keys |
| Product `registration` | The number of the publish, and `pending` or `ready` |
| Product `policy` | The same number, and `required` (only customized) or `optional` (plain) |

While `registration` says `pending`, checkout refuses the product, customized and plain. So nobody can buy it with half-written rules. It takes about two seconds, unless the publish stops there.

## The steps

```mermaid
stateDiagram-v2
  state "shop-config-written" as shop
  state "pending-written" as pending
  state "policy-written" as policy
  state "ready-written" as ready
  state "activation-pending" as waiting
  [*] --> prepared: what the fields hold now is recorded
  prepared --> shop: public_config
  shop --> pending: registration pending, not for sale
  pending --> policy: policy
  policy --> ready: registration ready, for sale again
  ready --> waiting: all three read back
  waiting --> active: live in the database
```

One record follows a publish: `m4_publication_progress.phase`. Web drives it inside the merchant's request ([`merchant-config.ts`](../../apps/web/src/server/merchant-config.ts) `advancePublish`); no worker takes part.

1. **Before it starts.** Web checks the plan, the shop's currency, the previews, the [store](../specification.md#store-check) and its signing key, and records the new version with the request's key. These are asked once: a publish that has started can always be finished, also when the plan ended meanwhile.
2. **`prepare`** reads the fields and accepts only values Insignia knows: those of the live publish, of the latest publish when that ended halfway, of an earlier installation, or of a [duplicate](#a-duplicated-product). Anything else is refused with `PUBLICATION_ANCHOR_CONFLICT`.
3. **Four writes, one per step** ([`production-publication.ts`](../../packages/database/src/repositories/production-publication.ts)). Each step locks the shop, checks that the keys, the installation and the newest publish are still the same, reads the fields, writes one by compare-and-set, and moves the phase only after an exact read-back. No step starts without a fresh store check.
4. **Going live** ([`activation.ts`](../../packages/application/src/publication/activation.ts)) reads all fields once more and checks the store. In one transaction it then stores the phase `active` and the version buyers get. A SQL trigger refuses a phase that skips a step.

## When a publish stops

Every step reads before it writes, so repeating one is safe: a write that already arrived is recognized and not sent again. Two tabs at once take turns under the shop's lock.

The server gives every tab the key of the current request. When nothing was recorded for 20 seconds, the editor says that the publish stopped and offers **Continue publication** to anyone who may edit. That sends the same request again and goes on from the last step. The tab that published keeps its own Retry, which sends the same request.

| It stops | Product meanwhile | What follows |
| --- | --- | --- |
| Before `prepare` | As it was | Continue. After 10 minutes the request lapses and a new publish can start |
| At `prepared` or `shop-config-written` | As it was | Continue |
| At `pending-written` or `policy-written` | **Can't be bought** | Continue, or repeat it when it had ended |
| At `ready-written` or `activation-pending` | Follows the new rules, but the new version isn't live. After a first publish it can't be bought yet: customizing opens when it is live, and plain is refused | Continue |
| A write gets an error or no answer | As above | The next step reads what arrived. After three tries without progress the request ends and the merchant can continue |
| The store's app, scopes or Functions don't match the release, or can't be read | Before the first write: as it was. Later: as above | The same request sets the Functions up again, as a new publish does, and goes on. If that doesn't help, it is refused with the reason and the merchant can continue |
| Shopify refuses a write to the store's Functions, because this staff member lacks the right | As in the row above | Refused with `STORE_SETUP_PERMISSION_REQUIRED`. The store owner publishes |

Two things end a publish instead. It then says so, and the merchant publishes again:

- **`failed`, `publication-premise-changed`:** a key was revoked, the app was reinstalled, or a newer publish exists. Nothing more is written.
- **`conflict`, `publication-field-conflict`:** a field holds something Insignia didn't write. It is never overwritten. A new publish works once the fields are Insignia's again; until then it is refused with `PUBLICATION_ANCHOR_CONFLICT`, and support has to correct them.

Nothing continues a stopped publish by itself. The production monitor mails about every publish or take-off that is not live 10 minutes after its last step ([runbook](../../deployment/m5-runtime/README.md#unfinished-publishes)).

## Taking customization off

**Take off customization** (action `take-off`) publishes the live version again with `optional`. It is an ordinary publish: the same steps, the same **Continue**, the same alert.

- **Content.** The live version's, not the draft's ([`take-off-customization.ts`](../../apps/web/src/server/take-off-customization.ts)). The draft stays, for publishing again. No plan, currency, method or preview check applies, so a merchant whose plan ended can still sell the product plain.
- **Refused** with 409 when nothing is live, customization is off already, or another publish is running.
- **Afterwards** the product counts as not published: the editor shows the draft, and Designer and new offers are closed. On Free it stays the chosen product.
- **When it stops.** It counts as off only when it is live in the database. One that ended is asked again.
- **Carts and orders.** With `optional` live, checkout refuses customized items of the product, also while their price is valid, and accepts plain ones. The cart page offers to remove them ([cart items that can't stay](../specification.md#cart-items-that-cant-stay)). When the product is published again, items still in a cart can be ordered until their own last day. Orders keep their own version.

### Removing a live product's setup

**Remove setup** on a live product is two requests from the merchant's page, `take-off` and then `remove` ([`product-setup-removal.ts`](../../frontend/admin/src/islands/product-setup-removal.ts)). The page sends `remove` only after it reads that customization is off. `remove` names the draft version the merchant saw; the server answers 409 `SETUP_CHANGED` for another one, and 409 while a publish or take-off is unfinished. Several products go one after another, and one that fails doesn't stop the others.

| What happens | What the product is then |
| --- | --- |
| Another publish of it runs, or it went live after the page was opened | Not touched |
| The take-off is refused | Published, with its setup |
| A stopped take-off is found | Continued, then the setup is removed |
| The take-off ends, or takes longer than 5 minutes | An unfinished take-off; the setup is kept |
| `remove` fails after the take-off, or someone saved the setup meanwhile | Sold plain; the setup is kept as a draft |
| The merchant stops or leaves the page | The setup is kept. A take-off already sent normally finishes on the server |

## A new method price

Saving a method with another price changes it at once for every live product that inherits it ([`live-prices.ts`](../../packages/database/src/repositories/live-prices.ts)). Shopify's fields hold no price, so nothing is sent to Shopify.

- **A price version.** Each product gets a copy of its live version with only the inherited amounts changed, and a publication of its own that is `activated` from the start. It keeps the `created_at` of the version it comes from, because the [included products](../../packages/database/src/repositories/included-products.ts) of a plan read that date as the moment of publishing.
- **Which products.** The live version decides, not the draft. A product's own prices, and versions in another currency than the shop has now, stay as they are.
- **All or nothing.** All versions commit in the save's own transaction. Tested to 100 large or 500 small products.
- **Carts.** Accepted prices stay valid to the end of their own days.
- **While a publish or take-off is open** the price waits in `product_configs.waiting_prices`. It goes live with the request that finishes it, or at the worker's next pass (every 30 seconds). When nothing is live then, it is dropped; the draft has the price for the next publish.

## After a reinstall

A request from before a reinstall is refused with `INSTALLATION_CHANGED`. Shopify keeps the product fields through an uninstall, and checkout refuses fields of another installation. So the worker removes both product fields, and the product is an ordinary one again until its next publish ([`leftover-product-fields.ts`](../../apps/worker/src/leftover-product-fields.ts), with its fence in the [repository](../../packages/database/src/repositories/leftover-product-fields.ts)).

`leftover_product_fields` holds each shop's place in its products. The first pass comes 10 minutes after the worker starts. Each pass takes one page (50 products) of up to 5 shops:

1. Read the page. A product is left over only when **every** field it has names an ended installation of this shop.
2. Fence those products under the shop's lock, leaving out any with an open publish. Until the fence ends, web answers a publish of them with `STORE_PREPARING` and the time.
3. Read again, remove both fields, read back, lift the fence and store the next page. The last page is read again every 5 minutes.

| Stops or fails | What follows |
| --- | --- |
| The answer is lost | Shopify's delete has no compare-and-set, so the fence stays for its 2 minutes: longer than a late request can take. Then the page is read again |
| Shopify throttles or fails, or refuses the stored cursor | The shop rests 5 minutes, and with a refused cursor starts over |
| A product had an open publish | The products are read again after an hour, then at growing intervals up to a day |
| The shop uninstalls or reinstalls | The row goes with the old installation; the new one starts over |

`INSIGNIA_LEFTOVER_PRODUCT_FIELDS=off` turns this off ([runbook](../../deployment/m5-runtime/README.md#worker-switches-and-triage)).

## A duplicated product

Shopify's **Duplicate** copies the product fields too, so checkout would ask for customization on a copy that has no setup. The same worker removes them when all of this holds, on the page and again under the fence:

- Both fields are what one finished publish of the current installation leaves.
- Neither was written later than 10 seconds after Shopify created the product. A publish always writes `registration` later than that. So after [restoring an older database](../../deployment/m5-runtime/database-restore/README.md) a product whose publish is missing is not taken for a copy.
- Insignia has no record of a publish of this product.

A new copy is normally found within about 6 minutes. A publish of a copy does not wait for that: `prepare` treats it as a first publish and replaces the values by compare-and-set. A copy made halfway a publish of its original has half-written fields: buying and publishing it are refused until support corrects them. That Shopify dates a copy's fields when it makes the copy was not checked in a store. If it dates them later, the copy keeps its fields and the worker logs `unrecorded_product_fields`.

## When web stops

On SIGTERM web keeps serving while publishes run, for at most 35 seconds, and then exits ([`publication-drain.ts`](../../apps/web/src/server/publication-drain.ts)). A publish that arrives meanwhile starts nothing: it gets `resend` with `retryAfterMs` (20 seconds), and the editor sends it again when the new container is up. The log has one `web_publications_drained` line for a stop that waited, with `finished` or `cut_off`. A publish that was cut off can be [continued](#when-a-publish-stops).
