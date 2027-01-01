# Insignia specification

What Insignia must do, and why. Engineering procedure and permissions are in the [operating model](delivery/operating-model.md), current work and open follow-ups in [current state](delivery/state.md), and the exact bytes of a signed cart line in the [cart-line v3 contract](architecture/CART-LINE-V3.md).

## 0. Scope

Insignia is a public Shopify app for product customization. The merchant chooses which products can be customized, with which decoration methods, placements, sizes and prices. The buyer picks those on the product page, uploads artwork or, where the merchant allows it, sends it later, chooses quantities across the product's variants, and pays in Shopify's normal checkout.

**Supported:** one-time purchases from the Online Store cart, for stores on any Shopify plan, in every active Market and every currency Shopify offers. A company buyer pays the company's own Shopify garment price ([§5.3](#company-buyers-shopify-b2b)).

**Not supported:** Buy-now and other express buttons on the product page, POS, headless storefronts, subscriptions, quote requests, volume prices or quantity rules for companies, and new prices after an order was edited. An unsupported route must never sell a product that requires customization without it, or at another price than the signed one.

Shopify owns payments, fulfillment, cancellations, refunds, returns and inventory. Insignia has no production management.

## 1. System architecture

### 1.1 Parts

| Part | Built with | Does |
|---|---|---|
| Merchant app and HTTP API | Astro Node SSR, Preact islands, Polaris web components | Admin pages and commands, App Proxy endpoints, webhook intake, health |
| Worker | Node, pg-boss | Orders, reconciliation, recovery, cleanup, artwork inspection |
| Owners' dashboard | Astro Node SSR, a second program in the web image | Shows the owners how stores are doing, and lets them give features and handle problems ([§13.4](#134-the-owners-dashboard)) |
| Storefront | Theme app extension, Preact, Designer in an isolated iframe | Customize button, Designer, uploads, cart review and cart changes |
| Cart Transform | Rust Function | Verifies the signed lines and applies the approved prices |
| Cart and checkout validation | Separate Rust Function | Verifies the same lines again, and the price that actually resulted |
| Signer | Private container behind a Unix socket ([§5.1](#51-signing)) | Holds the wrapping keys and signs |
| Artwork inspector | Sandboxed host service ([§12.2](#122-verification-policy)) | Checks uploads and writes safe derivatives |
| Storage | PostgreSQL, private R2 | Records, inbox and outbox; original artwork and derivatives |

### 1.2 Dependencies

- `packages/domain` holds pure rules and pricing, `packages/visualizer` pure geometry. Neither knows Shopify, a framework, SQL, the network, a clock or randomness.
- `packages/application` holds the use cases and the ports they need. Database, storage and Shopify packages implement ports and never call each other; `apps/web` and `apps/worker` put them together.
- Only `packages/shopify` imports the Shopify SDK. Only `frontend/visualizer` imports Konva, and it is a renderer, never the owner of a state.
- Browser bundles must not contain the database, Shopify, artwork, signer or logging packages.
- There is no all-purpose `shared` package, service locator, event bus or workflow engine.

### 1.3 Who owns which data

| Information | Owner |
|---|---|
| Products, variants, stock, garment prices per country, tax | Shopify |
| Customization rules, published revisions, artwork, accepted quotes | Insignia's database |
| Prices in the cart and the result of checkout | Shopify, constrained by Insignia's Functions |
| Private signing keys | Insignia's encrypted storage only |
| Public keys and the policy "customization required or optional" | App-owned Shopify metafields |
| Subscription and invoices | Shopify App Pricing |
| What the plan allows | Insignia, checked against Shopify's subscription |
| Screen state and cart contents | The browser: untrusted proposals |

Signing in to the admin isn't permission for every action. A valid App Proxy signature proves the shop, not who owns an artwork or whether a request body is right; those need the buyer's own capability and a tenant check. A line property or a mark left by Cart Transform never proves a paid customization. Only a verified signature that matches the actual product, context, quantity and price does.

### 1.4 Main flows

- **Configure:** edit a draft, validate it, record an immutable revision, write the policy to Shopify, and activate the revision only once Shopify shows it. New quotes use the active revision, never one that was only requested.
- **Buy:** read the public configuration, get a guest session, upload and inspect the artwork, send the complete set of customized items of the cart, review the quote, accept it, receive the signed set, add the real variant lines, and let both Functions check it at checkout.
- **Order:** store the verified webhook, read the actual order from Shopify, match it to the signed set, and record what was bought and what artwork is still missing.
- **Renew:** when the signed days are over, compare everything with what the buyer accepted. If nothing changed, sign a new set; otherwise ask for a review ([§5.4](#54-expiry-replay-and-renewal)).

## 2. Repository rules

[README](../README.md) and the [frontend ownership map](../frontend/README.md) show where the code is.

- Packages export explicitly. Zod 4 validates at the boundaries; it is no reason to pass database rows around.
- `packages/database/migrations`, run by dbmate, is the only source of the application's schema. pg-boss manages its own.
- `.node-version`, the root `package.json`, `rust-toolchain.toml` and the lockfiles fix every version. Actions are pinned by commit, and nothing that runs uses `latest`.
- `shopify.app.prod.toml` and `shopify.app.staging.toml` are the two apps: production's, and the test app "Insignia Staging". There is deliberately no default `shopify.app.toml`.

## 3. Domain model and invariants

### 3.1 Configuration and publication

**ProductConfig.** One per Shopify product (unique `shop_id`, `product_id`). It owns one draft and points to one current published revision. Copying a setup makes an independent one.

**ProductConfigDraft.** Editable JSON with a schema version, an optimistic `draft_version`, and who edited it when. Stable IDs identify views, placements, methods and steps; an array index never does.

**ProductConfigRevision.** An immutable publication with a content hash: prices, geometry, photos, allowed combinations, the required or optional policy and the logo-later permission. It freezes the complete final price table of method × placement × size. Changing a method in the catalog never changes an existing revision; [a new method price](architecture/publication-flow.md#a-new-method-price) makes a new one.

**DecorationMethod.** A merchant's label, optional storefront labels and limits on artwork. A placement has one method; several placements in one order may use different ones when the revision allows it.

**Placement, view and step.** A placement belongs to a product view. A step is a decoration size with its scale, dimensions and prices; the garment's own S, M and L are variants, not steps. Photos can differ per variant or colour, and geometry can be shared or set per variant.

**What a publish checks:** IDs, references, geometry, complete step schedules, currency, prices, what the plan allows, and photos. Every view needs its customer preview photo (§15); measuring a photo is optional (§3.2).

**Trust in Shopify's fields.** Checkout trusts the app-owned policy in Shopify and correct Function inputs, never a mark from the buyer. A policy that is incomplete, malformed, pending, contradictory or of another installation refuses that product, and only that product. If all of a product's Insignia fields disappear, or go back to older values together, outside a publish, a required product can be sold plain until that is noticed. Accepted: such an incident is prevented, detected and contained, but a sale isn't undone. Asking for a publish, recording it, Shopify's acknowledgement, the read-back and going live are separate states; only the last makes a revision effective, and prices already accepted keep their terms.

### 3.2 Geometry

A placement is stored as a rectangle in normalized image coordinates: its center and its largest width and height, never pixels or Konva nodes. The whole rectangle must fit in the image. Invalid geometry is refused when it is written, never silently corrected.

A decoration size is scaled to fit inside the rectangle, per view and variant, and then the artwork is fitted with its own aspect ratio.

**Measuring is optional.** A view without a measurement, or whose image changed after it was measured, publishes no physical size, and nothing shows or claims one. The Designer, the upload page and the order page then show position and relative size on the photo, and the production sheet gives the size's name and says that the photo wasn't measured. A physical size is never kept from an earlier draft or publication.

The renderer tells a missing image, missing geometry and a valid empty placement apart.

### 3.3 Artwork

**Artwork revision:** the private original with its verified type, hash and size, its safe derivatives and the inspection version. A revision never changes. The upload goes through `UPLOADING`, `QUEUED`, `INSPECTING` and `PROMOTING` to `USABLE` or `REJECTED`, and later `DELETING` and `DELETED`. That says nothing about whether an order is ready ([§3.6](#36-purchased-customizations)).

**Artwork selection:** a verified revision, or an explicit choice to send the artwork later. The buyer can use one artwork for all placements and another one per placement. A merchant's sample artwork is only for display and never a production original.

### 3.4 Which designs are the same

A **customization group** is one product, one published revision and one production specification (placements, method and size per placement, artwork or "later" per placement), with a quantity per compatible variant. Colors and sizes of the garment share one design.

The identity of a design contains everything that changes production, and not the quantity. It is a hash over a canonical, versioned form with sorted IDs. Another photo of the same variant isn't another design, but the photo's revision is recorded.

Identical groups in one cart may be joined. Two designs whose artwork comes later must not be joined, because they can turn out different, so each gets its own random value. Using an existing group on purpose keeps that value.

Quantities are positive integers per variant; zero removes the variant. A garment counts once, however many placements it has.

### 3.5 Money and pricing records

**Money** is a currency and a whole number of its smallest unit, as `bigint`, never floating point. JSON and exchange rates use decimal strings. One table holds every currency Shopify offers a store, with Shopify's number of decimals (0, 2 or 3): once in TypeScript (`packages/contracts/src/v1/currency.ts`) and once in the Functions, tested equal. An unknown currency is refused. An amount with too many decimals is refused, never rounded; Insignia only rounds amounts it converts itself ([§4.1](#41-decoration-prices-in-another-currency)).

**Decoration price:** one final amount per unit, in the store's currency, for each allowed combination of method, placement and size. No price means not available; zero is a real price. The highest price is 99,999,999,999 smallest units (999,999,999.99 with two decimals).

**Typing a price:** price fields take no thousands separators, because "1,500" is 1500 to one reader and 1.500 to another. In a currency with three decimals, exactly three digits count as decimals only after the decimal separator of the admin's own number format. After the other separator the field refuses the price and names both readings. The server checks every limit again.

**Showing money:** Designer, storefront and admin share one formatter (`@insignia/ui-localization/money`). The reader's language decides the separators and where the sign stands, also when the texts themselves fall back to English. Shopify's `cart.js` and Liquid give hundredths in every currency (¥1500 is 150000), so they are converted before a comparison. A third decimal doesn't fit in hundredths, so in those currencies the cart notice allows a difference below one hundredth; the Functions compare the exact price.

| Record | What it is |
|---|---|
| Quote proposal | What the buyer reviews: groups, configuration versions, price evidence, conversion, totals and a hash. Short-lived, and no permission to buy |
| Accepted quote | The complete set of customized items of one cart as the buyer accepted it. Never changes. Ordinary cart lines aren't in it. A later acceptance doesn't revoke an earlier one |
| Quote line | One real variant of one group at one unit price |
| Authorization set | One signing or renewal of an accepted quote, with its own ID, key, last valid day and epoch. One cart can't combine sets |

### 3.6 Purchased customizations

A purchase snapshot holds what was made and paid, tied to one Shopify order and its real lines: quantities from the order, and the photos, geometry, artwork and prices as they were, not links to today's configuration. A design without an ordered line is not part of the purchase. One signed set can lead to several orders.

Amounts and quantities that identify nobody are kept apart from the design and the artwork, which can be erased. Erasing leaves a mark and never changes the amounts, nor asks for new artwork.

An order's design is `PENDING_ARTWORK` until every placement has usable artwork, then `READY`. `ARTWORK_LOCKED` exists only on old orders: they refuse new artwork, nothing locks an order anymore, and there is no unlock.

Customers can add missing artwork, and change what they sent until the store has taken it, through a [private link](architecture/customer-artwork-integration.md). Later replacements are the merchant's. A replacement never overwrites: earlier originals stay visible until they are deleted ([§10.4](#104-retention-and-erasure)).

## 4. Pricing engine

The price of one unit is the garment's Shopify price plus the decoration price of every chosen placement, all in the buyer's currency. Ten garments of €20 with a €3 front and a €6 back cost €290, before Shopify's discounts, tax and shipping. There are no setup costs, quantity tiers or prices per currency.

**Every active Market and currency is allowed.** Which countries a store sells to is Shopify's business. The garment price is Shopify's price for the buyer's country; country, Market and currency are signed with it. The browser only claims a country: a set for another country is refused at checkout unless the garments cost the same there ([§5.4](#54-expiry-replay-and-renewal)). A currency Insignia doesn't know, or one without a rate, fails clearly and leaves ordinary lines alone.

**Shopify's price is never guessed.** If it can't be read, there is no quote. Prices from the browser, zero and an old Market's price are not alternatives. The customized line is an ordinary line of the real variant, so Shopify's discounts, tax and shipping work normally on it.

An accepted quote freezes every price and production detail. A renewal prices the quantities that were accepted, not those in the cart, and compares the result with the original. The Functions use the signed amounts and convert nothing.

### 4.1 Decoration prices in another currency

The merchant enters decoration prices in the store's currency. A buyer who pays in another currency pays them converted exactly as Shopify converts the store's own prices, its conversion fee included.

**The rate** is Shopify's own. It comes from the `auditTrail` of a contextual price, which lists how Shopify made that price: the Market's percentage, then the conversion, then the conversion fee, then a rounding. Only that order is accepted.
- The conversion is the one multiplication that changes the currency.
- The fee is the multiplication directly after it, from 1 up to 1.05. No such step means no fee.
- Any other shape gives no rate. Neither does a rate that doesn't explain the converted amount beside it, apart from rounding: Shopify then shows the rate itself rounded.
- A Market's percentage and its rounding apply to Shopify's price only, never to a decoration price.

**Where it is read.** First from the price that the quote or configuration reads anyway. A garment with a fixed price in the buyer's currency shows no rate, and a company's prices are skipped because a catalog markup looks like the fee. Then one more read looks at up to 50 other products for the same country. Its answer is shared for 60 seconds per installation and country, also when it shows no rate, because the read is expensive and any visitor can cause it.
- **No rate:** the buyer gets `UNSUPPORTED_MARKET`, and the log says `CURRENCY_RATE_UNAVAILABLE`.
- **Different rates in one read:** the rate just changed, nothing is chosen and the buyer gets the retryable `BUSY`.
- **A failed read** is a temporary failure, never a missing rate.

There is no other source, no stored rate and no rate for the merchant to enter.

**Rounding.** Each decoration price is converted by itself (price × rate × fee, exactly) and rounded once, half up, as Shopify rounds. After that amounts are only added, so what the Designer shows adds up to what is signed and paid. Zero stays zero. Example: €5.00 and €3.50 at 0.837687 with a fee of 1.02 are £4.27 and £2.99; with a garment of £105.48 the unit costs £112.74.

**One calculation.** The public configuration already holds converted amounts, by the same function as the quote; the Designer never converts. They are reused with the prices for 30 seconds per product, country and Market. Acceptance and renewal read price and rate again and compare the resulting amounts: a new rate that changes no amount needs no new review. A signed line keeps its price until it expires.

**The record.** A quote and its order keep both currencies, each decoration price as entered and as paid, the rate, the fee and where the rate came from. The order page shows a conversion as "Customization: EUR 5.00 at 0.854441 = GBP 4.27".

## 5. Signed cart authorization protocol

### 5.1 Signing

[Cart-line v3](architecture/CART-LINE-V3.md) is the only format. It is signed, not encrypted, so a cart line never holds artwork, personal data or price rules.

One Ed25519 signature covers a header that commits to all lines of the set. Every customized cart line carries the header, its own record and the proof that it belongs to the set, so each Function can check every line by itself. Keys belong to one installation. Insignia uses Node's and a maintained Rust implementation of Ed25519, never its own arithmetic.

**The signer is separate.** Only its process holds the wrapping keys and reads private keys. It is a container of its own, reachable only through a Unix socket that web mounts read-only.
- It signs only an exact v3 header, for the installation's active key within that key's window, issued within one day of today (UTC).
- It creates pending keys and returns only the public half, and wraps stored keys again under a new wrapping key.
- It limits the rate per shop, and logs only scope, key, outcome and duration.
- When it is unavailable there are no quotes: the buyer gets an error that can be retried.

### 5.2 Adopted v3 wire contract

[CART-LINE-V3.md](architecture/CART-LINE-V3.md) alone defines the bytes, lengths and encoding. TypeScript and Rust test against the same vectors. Anything unknown, padded or not canonical is refused, and a changed format needs its own version.

A signed line can also carry a [readable label](architecture/CART-LINE-V3.md#readable-label), such as "Customized: Front, Left chest". It is unsigned, only informs, and never overrides the signed facts. Links to artwork never go into cart properties.

### 5.3 Per-line verification

Both Functions check every customized line:

1. **Which rule applies.** The product's own policy fields and the reserved markers say whether a line is ordinary or customized. If the fields say that the product's customization is off (complete, from one publish of the current installation, `optional`), a customized line is refused with a message that names the product, after every other reason to refuse. Its ordinary lines pass.
2. **The header:** key, signature, installation, epoch, last valid day and currency. The country binds as [§5.4](#54-expiry-replay-and-renewal) says.
3. **One set per cart.** Every customized line carries the same header.
4. **The line:** exact encoding, an index within the set and proof of membership. An index repeats only when checkout [split one line](architecture/CART-LINE-V3.md#split-lines).
5. **The variant** must be the signed one, without a selling plan.
6. **Bounds:** at most 64 customized lines, 500,000 units of each, and 200 cart lines once one is customized, with checked arithmetic. While the live Functions are earlier ones, the [earlier limits](architecture/CART-LINE-V3.md#limits) hold.
7. **The price.** Validation also compares the price that actually resulted, before discounts, with the signed price.

Quantity isn't signed: any part of the set, at any quantity within the bounds, is valid at the signed unit prices. A buyer who removes the marker from an optional product simply buys it plain. A required product can't be bought without a signature.

A required product that was added plain, by a theme's quick add for example, has its own message: remove it and customize it on its product page. The message [names up to three products](architecture/CART-LINE-V3.md#product-names-in-the-checkout-message) and counts the others. A product whose status is uncertain, and every other refused line, gets the general message to review the customized items in the cart.

#### Company buyers (Shopify B2B)

A customer who buys for a company pays the company's own garment price from Shopify plus the normal decoration price. The merchant sets nothing extra.

- **The Functions decide.** A set is signed for one company location, or for buyers without one, and is refused for anyone else ([company prices](architecture/CART-LINE-V3.md#company-prices)).
- **The server** asks Shopify for the price at the location the storefront names. That name proves nothing, so the storefront also sends the garment prices the page showed, and the server quotes only when they equal Shopify's exactly. Otherwise it refuses without saying why. A right guess is confirmed, so a session gets at most 20 refusals ([limits](#82-state-model)).
- **The storefront** gets `company-location` from the theme's Liquid, never who the customer or company is. The prices come from Shopify's `/products/<handle>.js` in the company's own session. The configuration names the handle only when the page asks for it (`company=1`) and the release profile's `maxLineFlags` is 3.
- **Refused:** a product with volume prices or a quantity rule for that company, a product outside its catalog, and every product while the handle is missing. Customize then explains it in its own sentence, before any session; Settings doesn't offer that sentence for editing. The product editor doesn't name this limit (owner, 25 December 2026: no rare cases there). When such a product is already in the cart, the Designer names it as the item to remove, because the whole cart is signed together.
- **Cart.** Items signed for another location, or added before logging in as a company, need a review, which signs them at the right prices. They are never renewed.
- **Limits.** Shopify's page gives hundredths, so a company price with a third decimal counts as shown when it is less than one hundredth away; quote and checkout use the exact price. A product sold only to companies stays unavailable, because the stock check asks as a visitor.
- **Payment terms.** The order is recorded with its design at creation. The automatic email about missing artwork waits for full payment; the merchant can share the upload link before that.

**Orders submitted as drafts for approval.** A company location can send every order as a draft that the merchant's staff approve, or that the customer pays through a link. Such an order gets its design like any other.
- **Which orders:** only those of Shopify's own Draft Orders app that also have source `shopify_draft_order` and a checkout token; `isStaffDraftOrder` owns the rule. It holds for every signed set, not only a company's, because only staff or an installed app can approve or reprice a draft.
- **What is looser:** the order may be created after the set's last day, because that date is the approval, and staff may agree another price or quantity. The purchase then records the order's price, and the page says that it differs from what the customer saw and to check that it includes the customization. Every other check stays.
- **After the last signed day** Shopify shows our message at the approval, and staff must choose **Ignore and create order**. What else happens depends on the draft's price in Shopify:
  - **Submitted by the customer:** Shopify has locked its price, but the first approval makes no order and says that the price has changed. Staff choose **Review draft order**, press **Save** and approve again. Then **Ignore and create order** appears, and the order keeps its price and design.
  - **Locked by staff** (**Lock product pricing**): it keeps its price and its design.
  - **Not locked, unchanged:** it can't be approved. Shopify says that the order total has changed.
  - **Not locked, then edited:** it falls back to the bare garment price. The order keeps its design, without the decoration's price.
- **Too late:** an order approved after the accepted design was deleted ([§10.4](#104-retention-and-erasure)) is recorded with lines and amounts but says "Artwork unavailable". The page says to check the earlier order if this is a copy, and otherwise to ask the customer. The upload link can't collect the artwork, because the placements are gone too. A web order that is first matched that late says the same.
- **Known gap:** if Shopify ever dropped the `_insignia_` line properties of a draft, the order would look ordinary and nobody would be told.

### 5.4 Expiry, replay and renewal

A set issued on day D, in the shop's time zone, is valid **through D+2**. It is not a rolling 72 hours. The Functions use Shopify's shop-local date.

Within those days a set can be used again, for several orders. Nothing marks it as used, and a newer quote doesn't revoke it.

**Renewal.** An expired set can be signed again without a review only when nothing the buyer accepted has changed (prices, production, currency, company), the artwork is still usable, the plan still allows quotes and both Functions are healthy. The new set has its own ID; the accepted quote stays as it was. Any other change needs a review. The storefront never renews a set that hasn't expired. On opening the cart page, it can renew an eligible expired set once per tab and reload the page. A buyer interaction before the write stops the automatic attempt. If it cannot finish, the buyer can renew manually or review changed items.

**Another country or Market.** Checkout accepts a set in every country where Shopify's price for each customized garment is the signed one, to the last smallest unit; the Market isn't compared. [Other countries at the same garment price](architecture/CART-LINE-V3.md#other-countries-at-the-same-garment-price) owns this rule and its one accepted gap. Elsewhere checkout refuses and the cart asks for a review. An expired set may be renewed for the new country if the currency and everything else are unchanged and the items are available there. The new header then records the new country, and the order is matched against that.

**The cart notice** names the country or currency when the cart's currency isn't the signed one, because checkout then refuses at any price. Otherwise it looks at the price in the cart: when that isn't the signed one and the buyer is in another country, it names the country as the likely cause. A set whose days are over in every time zone gets the notice too.

When the browser shows a page as it was left, such as with Back from checkout, the storefront reads the cart again and reloads the page if it needs a review, because the page may still have the old country. It doesn't while the Designer is open or a renewal runs.

### 5.5 Key/configuration rollout

The shop's public configuration holds a schema version, the installation generation, the epoch, and the public keys with their windows. The Function release defines the cart-line version, not the configuration. A new key is first published and read back, and only then used for signing. Old keys stay in the configuration at least as long as offers signed with them.

Publishing, renewal, billing and plan changes never raise the epoch, because old offers must keep working. Only a suspected leak or a security reset does. A new installation gets a new generation with its own keys.

**Keys don't expire.** A key's last valid day is the sentinel `0x7fffffff`. It changes only in three cases:

- **Suspected leak.** One emergency run revokes the affected keys, including a pending one, can raise the epoch, and publishes the stricter configuration by compare-and-set with an exact read-back. The Functions then refuse the revoked keys and every other epoch. If no active key is left, the run must say so, and there are no quotes until a rotation follows.
- **Rotation**, for example to a new wrapping key or algorithm. It first shortens the old key to the shop-local day + 3, publishes that with the new key, and only then activates the new one.
- **Reinstall**, below.

Windows only ever get shorter. Activation caps a retiring key at UTC day + 4 as a backstop, and revoking caps it at UTC day + 3.

**The private half exists only while a key signs.** When a key retires or is revoked, its private half is erased in the same transaction, and the database refuses to bring it back. The public key stays until its window closes, so carts keep working; after that the worker marks the key destroyed. Custody of the wrapping keys is in the [runtime README](../deployment/m5-runtime/README.md).

**Interrupted runs.** PostgreSQL and Shopify can't change in one transaction, so there are no quotes while they disagree. A stopped rotation or emergency run continues when the same plan is run again, and never raises the epoch twice. Both accept only a published configuration that the database has since made stricter. An emergency run needs no private key, never creates or activates a key, and stops if it would publish a pending key that it doesn't revoke. A Shopify write is never assumed to be visible to every Function at once.

#### After a reinstall

An uninstall destroys the generation's keys and removes the Functions. The shop's public configuration and the products' fields stay behind in Shopify.

- **The configuration.** A new generation that has no key, or only its first pending one, may replace the configuration of another generation by compare-and-set. A configuration that claims the current generation while it has no keys stops provisioning.
- **Accepted window.** The new Functions are deployed before that replacement. Until it succeeds they still accept carts signed by the old generation, within those carts' three days. The order of such a cart is never matched to its design, because the old installation was inactive when it was placed.
- **Product fields.** The first publish of the new generation may replace fields that belong to a proven earlier, ended installation of the same shop, or that Shopify's Duplicate copied, and what the latest publish left when it ended halfway. Other or half-written fields are refused with `PUBLICATION_ANCHOR_CONFLICT` before anything is written, and need support. The worker removes leftover and copied fields, so that the product is an ordinary one until it is published. [After a reinstall](architecture/publication-flow.md#after-a-reinstall) and [a duplicated product](architecture/publication-flow.md#a-duplicated-product) own the exact rules.
- **Orders.** An order that the earlier installation matched keeps its match, and its design stays readable ([§10.4](#104-retention-and-erasure)). An order that wasn't read before the uninstall, normally a matter of seconds, is recorded without a match (`CHECKOUT_ENFORCEMENT_UNVERIFIED`), because the installation that signed it has ended.

**Orders without a match** show "Needs review" and "Artwork unavailable", never "Artwork needed". The order page and the artwork download say that Insignia couldn't match the order to its design and that the merchant should check it in Shopify. While the first read of a new installation's orders can't be finished yet (at most ten minutes), the orders list and Home say that recent orders are still being looked for.

### 5.6 Exact decimal boundary

The Functions read prices as text, convert them to checked integers and write exact decimal text. The `f64` decimal type of Shopify's SDK must not compare or add prices.

## 6. Shopify integration and billing

### 6.1 Installation and authentication

Shopify manages the installation, with the scopes from the app TOMLs. The embedded admin verifies App Bridge session tokens and uses token exchange. The tenant always comes from the verified token, never from a request body.

#### Who may do what

- Staff actions use the staff member's own online token. An action that changes a store setting or publishes always gets a fresh one.
- Any staff member whose grant has `read_orders` reads customized orders, their artwork and production sheets. With `write_products` too they add or replace artwork and create upload links. Without product rights they learn from the plan only whether it has the tools for several orders at once (`GET /api/admin/billing?for=orders`, which also says that product rights are missing).
- Only the account owner reads customer privacy requests, and chooses which products a limited plan includes.
- **A publish never writes with the shop's offline token.** Every write to Shopify uses the staff member's own. The offline token only reads the store for the [store check](#store-check) and the setup of its Functions, after that staff member's own grant showed `write_products`: Shopify can refuse that read to staff without the "Manage settings" permission. While the offline token can't be used, the staff member's own token does that read. A 401 on it counts against the offline token ([below](#the-shops-offline-token)), never against the staff member's grant.
- A publish needs a valid session and a fresh online exchange, and starts no new Shopify write or activation later than 60 seconds after the request was accepted. Longer work is sent again as a new request ([§7.1](#71-secure-ssr-boundary)).

**The worker changes products in one way only,** with the offline token and without extra scopes: it deletes Insignia's own fields that an ended installation or a duplicate left on a product ([§5.5](#55-keyconfiguration-rollout)). It never writes a value.

#### Reusing a check of the installation

A web process may reuse an online grant for one staff session for at most five minutes, and only while at least 30 seconds of it remain. It may reuse what it knows about the installation for less than 30 seconds, so an uninstall or scope change in Shopify works within that time. Every reuse is also compared with the installation in the database, and a difference drops both. A staff-sensitive (`fresh`) request reuses neither.

A request that reuses a check of at least 20 seconds old also starts one new check in the background, so an active session rarely waits for it. A failed background check changes nothing and isn't taken as an uninstall, because Shopify can refuse a token for other reasons. A request past the 30 seconds always checks for itself. Nothing runs without requests.

#### The shop's offline token

The offline token expires and is refreshed. Access and refresh token are stored encrypted, and one claim per shop makes sure that only one process refreshes. A new pair is stored before anyone uses it, also when the claim's lease has run out. Shopify keeps the old refresh token usable until the new one is used, for at most 30 days after its first use and never past its own expiry.

- **Getting one.** When any staff member who can use the app opens it, a missing token is exchanged, once per shop at a time. It carries the app's scopes, not that person's permissions.
- **An exchange with an unknown result** blocks a new one until five minutes after its lease. After that a new exchange is safe, because it makes Shopify retire the app's other refresh tokens for the store.
- **A final refusal** marks the credential `reauth-required`: the next admin visit exchanges a new one. Final are Shopify's documented `401 invalid_grant` and any other 400, 401 or 403 with a readable OAuth error code that isn't about the app's own credentials. An empty or unreadable answer isn't final, because a proxy answers like that for every shop.
- **The fleet guard** prevents a wrong deploy from marking every shop. When at least three shops are refused within 15 minutes, further refusals are held for 15 minutes and then tried again. A shop is held for at most six hours in total; after that its next refusal marks it. An admin visit can always replace a held credential.
- **Other failures.** An answer without a clear cause keeps the claim for 60 seconds, so that Shopify isn't called again at once. Network errors, 429 and 5xx release it immediately.
- **A 401 on a token that should still work** forces one refresh. If the new token is refused as well within an hour, more refreshes can't help, and the credential is treated as refused, through the same guard. A 401 in the last five minutes of that hour doesn't count, because the clocks may differ. So a broken shop costs at most about two forced refreshes, not one per pass of the worker.

#### The Storefront token

Each installation can hold one Storefront API token, sealed on the credential's row. It is only for the check whether a garment is for sale in the buyer's country ([§8.4](#84-acceptance-and-cart-application)).

Web creates it when it is first needed and the scope is granted, at most once per 10 minutes and five times per UTC day. It first looks for a usable token of its own under the title `Insignia Market availability`, and deletes the others, so the shop never reaches Shopify's limit of 100. A token that Shopify rejects is replaced once within that request. Without a token the shop-wide Admin check decides. The token doesn't expire; an uninstall, a new generation and shop erasure remove it.

#### Scopes

| Scope | For |
|---|---|
| `write_products` | Product fields, and reading products |
| `read_orders` | Recording customized orders |
| `write_cart_transforms`, `write_validations` | Installing both Functions |
| `write_app_proxy` | The storefront's connection to the server |
| `unauthenticated_read_product_listings` | The stock check per country. Until a store's staff approve it, the shop-wide Admin check is used |

There are no optional scopes. Insignia doesn't ask for scopes that write orders, inventory, fulfillment, themes or subscriptions. It doesn't ask for `read_all_orders` either: the normal access covers the last 60 days, which is enough for webhooks and the catch-up read. Later events on an older order therefore depend on the webhook alone, and a refused read never means that the order was deleted. Access to protected customer data is a separate Shopify approval.

### 6.2 Function installation and projections

Every store has one Insignia Cart Transform and one independent validation, both created by handle and both with `blockOnFailure` once Shopify runs them. `blockOnFailure` covers a Function that fails; it doesn't prove that apps don't collide.

**Fail open until ready.** On some new stores Shopify doesn't run new Functions for up to about 18 minutes, and with `blockOnFailure` every cart then fails, plain ones too. Ordinary carts must never break, and a customized line must never be sold unprotected.

- **Created early, non-blocking.** A store without either Function gets both with `blockOnFailure: false` at the first screen that staff who can edit open: Home while nothing is published, or the editor of a product that isn't published. Saving a draft, opening the publish review and the first publish do the same when that didn't succeed. No other path creates them.
  - Before anything is created, the same staff member is confirmed with a fresh online exchange. A check that creates nothing doesn't pay for that.
  - After a check that failed, the early checks rest a minute for that store; a publish always checks at once.
  - A store with another app's cart transform or validation is left to the owner. When only one of ours is missing, as after an interrupted creation, it is created non-blocking.
- **Nothing customized meanwhile.** Without `blockOnFailure` a Function reads as `non_blocking`, and the [store check](#store-check) refuses to sign or publish. The publish is refused with `STORE_PREPARING` and no effect.
- **What the merchant sees.** Home and the product editor say that the store is getting ready, why, and from what local time it can publish. The publish window then opens and also lists what is left to set up, but can't be confirmed. The time is the newest `createdAt` plus the wait; while the creation runs, a provisional time that is never earlier. The review of a product that isn't published also waits while fields of an earlier installation are being removed.
- **The wait is 30 minutes** (`FUNCTION_BLOCKING_WAIT_MS`), from the newest non-blocking Function's own `createdAt` in Shopify, so it survives restarts. Shopify gives no signal that a Function runs.
- **Blocking is turned on by the next publish** after the wait, never in the background, because the offline token makes no Function change (§6.1). Every write follows a fresh read and is read back:
  1. `validationUpdate` sends title, `enable: true` and `blockOnFailure: true`, because omitted fields become false.
  2. There is no `cartTransformUpdate` (§6.10), so the transform is replaced: `cartTransformDelete`, then `cartTransformCreate(blockOnFailure: true)`. Its ID changes, the Function's ID doesn't.

  When this stops halfway, the publish is refused with `STORE_SETUP_INTERRUPTED` and no effect. Publishing again goes on from what the store shows.
- **Staff who may not set up the store.** To create or replace these Functions, Shopify also asks for the "Manage settings" permission in the staff member's role. When it refuses, the early check stops quietly, and a publish is refused with 403 `STORE_SETUP_PERMISSION_REQUIRED` and a message to ask the store owner to publish. Only an answer in which the write's own result is null counts as that refusal; any other is unclear and stops as above. For the owner it always stops as above, because the owner has every right.
  - Creating: the cart transform comes first, so a refusal leaves nothing behind.
  - Turning on blocking: `validationUpdate` can succeed before `cartTransformDelete` is refused. That is safe: the transform stays and the validation is only stricter. The owner's next publish goes on from there.
  - Once both block, staff with product rights publish normally.
- **On every store, also an old one:** ours that doesn't block and is older than the wait gets blocking turned on, and our blocking validation without a transform gets one. A Function that already blocks is never changed. Every other partial, double or foreign state is the owner's.
- **Residual risk.** The wait is based on measurements, not on proof. If Shopify still doesn't run the Functions when blocking is turned on, every cart on that store fails until it does.

**The fields in Shopify** hold only what the Functions need: installation generation, public keys, epoch, and the policy `required` or `optional`. No private keys, artwork, rules or quotes. Both Functions must be able to read the configuration's version. Ending or lowering a plan never clears a required policy or a key to make checkout easier.

**One route for every plan.** The Cart Transform expands a line to one child: the same real variant, quantity one per parent, with the authorized fixed unit price. There is no separate Plus route and no fee product. The child carries the 23-character `_insignia_ref_v3` (set and line index), and the line's [readable label](architecture/CART-LINE-V3.md#readable-label) when it has a usable one. Reading an order takes the full carrier from the parent and requires the reference to match.

**Publishing.** [Publication flow](architecture/publication-flow.md) owns the steps, what each stop leaves behind and what ends a publish. The rules it carries out:
- **It never reads or changes the product's status or sales channels.**
- **Refusing is safer than selling half-written rules.** From `pending` to `ready` nobody can buy the product, and a publish that stops in between leaves it so until someone continues it. Accepted.
- **A shopper already in checkout** can still buy by the previous rules for the few seconds that Shopify needs to apply new fields. Accepted.
- **A publish that has written something is never refused for the plan or the currency.** New quotes check the plan themselves.
- **A value that Insignia didn't write is never overwritten,** and only an exact read-back counts as written.

### 6.3 Function behavior during cart mutations

Replacing the customized items of a cart can take several requests, so a half-changed cart must stay repairable.

- **Cart Transform** sets prices only when every customized line verifies against one signed set. A line without a carrier isn't customized and changes no price. Whether a product may be bought plain is for Validation alone.
- **In the cart** the buyer can always remove or replace a stale or malformed line, and change quantities: the other lines keep their signed prices without a request to Insignia. The storefront shows that the cart needs a review and never presents a bare garment price as an accepted customization.
- **During and at the end of checkout** Validation enforces everything. An unknown step of the buyer's journey counts as checkout, never as a way around it.

### 6.4 Context and cart integration

The storefront changes the cart through Shopify's Ajax Cart API, and reaches Insignia through the App Proxy. The country, Market and cart it reports are claims; the Functions compare the checkout's own currency and country.

Application code reaches Shopify only through narrow ports with typed answers, time limits, paging and typed errors. Every Shopify API version is pinned ([§6.10](#610-shopify-api-versions)).

### 6.5 Webhooks and reconciliation

The app TOMLs own the webhook list: orders created, paid and updated, refunds created, products deleted, app uninstalled and the three privacy topics. Changes to scopes, products, the shop's currency and its time zone have no webhook, on purpose: the installation check ([§6.1](#61-installation-and-authentication)) and the fresh reads before publishing, quoting and signing notice them.

**Receiving.** The signature over the raw body is checked first, against the current and the previous app secret. The receipt is stored before Insignia answers, and each delivery counts once. The signature covers the body only, so headers such as topic, time and delivery ID prove nothing: an old body never gets authority over a newer installation.

**Uninstall** is proven by a private webhook address that belongs to one installation generation. A general `app/uninstalled` alone never ends an installation. See [lifecycle operations](../deployment/lifecycle/README.md) and [shop erasure](architecture/shop-erasure-reinstalled-shops.md).

**An event is a reason to read the order,** never the truth itself, so late or repeated events can't undo newer facts. A read takes every page of lines and refunds.

**Recording orders:**
- An order is recorded at creation, matched to its signed set by the signature, the line's membership and the real product, variant and price. If Shopify gives no country, that is recorded as unknown beside the signed country. Another country or Market is fine; the currency must match. For a [set without base prices](architecture/CART-LINE-V3.md#sets-without-base-prices) all three must match.
- The order itself is enough: no live look at the store follows a payment. The match verifies the signature, the set, the variant, the unit price, the currency, the signed days, the installation's window and the key's revocation on the order that Shopify stored. The store's Functions as they are now would say nothing about that checkout.
- An order that Shopify returns without its Market is matched only when the online store's checkout created it (app 580111, source `web`) or staff did from a draft. Any other origin is recorded without a match (`CHECKOUT_ORIGIN_UNVERIFIED`).
- A new installation looks back 60 days. An order from before the shop's first installation is not recorded unless it matches an offer in the database. An unmatched order from between two installations is recorded for review.
- The order lines are the truth for quantities. Purchase pages, sheets and artwork use only designs that have an ordered line.

**Payment.** Only Shopify's status `PAID` means paid, not a sum of payments. The first read that finds it stores the time of first full payment once: the last successful payment between the order's creation and that read, or else the creation. That time plans the one email about missing artwork. An order first read after a refund therefore has none.

**Refunds and edits.** Refunds add facts and never change recorded prices or lines. A staff edit that keeps every recorded line is stored with the current count per line. Any other edit, and an order edited before it was matched, needs review. An edit never counts as a newly approved customization.

#### 6.5.1 Product presence marking

A setup whose product was deleted in Shopify is marked, not erased (`product_configs.shopify_deleted_at`). The mark is never cleared, because Shopify doesn't reuse product numbers. The setup, its history and its orders stay as they are; privacy erasure removes them like any other. Marked setups don't count as live and aren't changed by a new method price.

Three things mark a setup:

- **The `products/delete` webhook,** for the current active installation. Every receipt ends processed, also when it means nothing, so none holds back privacy erasure. An older worker doesn't know this topic, so a worker rollback must keep its support.
- **A worker sweep:** per pass at most 5 shops with 100 setups each, of those never checked or not for 7 days. It acts only on an error-free answer for the right shop and the current installation. A failure rests that shop for an hour. `INSIGNIA_PRODUCT_PRESENCE_SWEEP=off` turns it off.
- **A publish** that takes the plan's place of a product that Shopify says no longer exists ([§6.6](#66-recurring-only-commercial-contract)).

### 6.6 Recurring-only commercial contract

Insignia sells three monthly plans through Shopify App Pricing. There are no usage charges, order allowance or cost per order.

| Handle | Plan | Price | Includes |
| --- | --- | --- | --- |
| `insignia-free` | Insignia Free | Free | One live customizable product |
| `insignia-standard` | Insignia Standard | USD $49.99 every 30 days | All products |
| `insignia-pro` | Insignia Pro | USD $69.99 every 30 days | Standard plus artwork after checkout, copying a setup and batch production tools |

Downloading original artwork and a production sheet per order are on every plan. There is no trial, because Free is the way to try the app.

Shopify's managed pricing holds the prices and listing texts. The repository holds which plan has which features ([entitlement policy](../deployment/m8-journey/monthly-plan-entitlement-policy-candidate.json)) and the shown names and prices ([Billing reader](../apps/web/src/server/admin/billing.ts)), so a new price must change in both places ([rollout](../deployment/m8-journey/monthly-plan-rollout.md)). The merchant changes plan on Shopify's own page, opened from Settings → Billing. The current subscription counts until Shopify says that the change is effective; coming back from that page proves nothing. An older contract, such as a yearly one, keeps its terms.

#### Features given or taken per store

Insignia's owners can give or take artwork after checkout, copying a setup, batch production tools and the number of included products. One function decides, and says why ([`decideFeature`](../packages/application/src/entitlement/provider-policy.ts)), for the Designer, prices, publishing, Billing, the admin's screens and the dashboard alike:

1. The store's own exception, on or off, until its end date if it has one. The number of products is only set this way: a number or no limit.
2. Otherwise the plan, when it has the feature.
3. Otherwise who else gets the feature: nobody (the default), the stores we marked as test stores, a share of stores, or everyone.

- **Paused.** The dashboard names who loses a feature before it is paused, and who gets it back before it is resumed. While a feature is paused, only a plan gives it: a store that has it by its own exception, a share, everyone or our mark doesn't have it then. Nothing else is changed, so resuming it gives it back to exactly the stores that would have it now. An exception that takes the feature away still does.
- **Nothing without a plan.** This changes what a current, recognized subscription gives. An inactive, unknown or outdated one still gives nothing.
- **A share** is a whole percentage from 1 to 99. Each store has a fixed place from 0 to 99 per feature, calculated from the feature's name and the store's internal ID, and has the feature when its place is below the share. So a larger share only adds stores, each feature picks others, a new store can fall into it, and a store that leaves the plan has the same place as before. The stores we marked have the feature too. A store that only Shopify calls a development store is never part of a share.
- **Taking a feature away is a downgrade.** Live products, signed carts and orders behave as after a smaller plan. A change counts from the next request, because only the subscription is read from memory. An end date gives merchants no notice beforehand.
- **Many stores at once.** The dashboard gives a feature to at most 100 chosen stores, changes its end date, or takes it back. One function says beforehand what that does to each store ([`storeOutcome`](../packages/application/src/entitlement/feature-stores.ts)). It is one transaction over all of them, refused as a whole when a store, the feature or the group is no longer as it was shown.
  - Giving writes one exception per store. It leaves alone a store that has the feature by its plan, that has its own exception, that has no plan or whose plan we don't know, and one that removed Insignia.
  - Taking back ends what was given. An exception that takes the feature away stays.
  - An end date is proposed when the feature belongs to a plan, two months ahead. The stores get no message.
- **Groups.** A group is a name on hand-picked stores, for the dashboard only (`store_groups`, `store_group_members`). It gives nothing by itself: a store that joins or leaves one keeps what it has. The dashboard only offers to give a new store what the others in the group have from us. Changes of a group aren't in the log, and groups never go to PostHog. A store's erasure takes it out, but doesn't delete a group that it leaves empty, so a group's name should not name a store or a person.
- **Since when** a store has a feature, and with which group it was given, is read from `operator_changes` ([`featureStart`](../packages/application/src/entitlement/feature-stores.ts)). Another end date doesn't start it again, and a pause in between is told apart. Earlier plans aren't kept with their features, so for a feature by plan nobody knows, nor when the log doesn't lead to what is stored now.
- **Billing** names the plan and its price only, never a feature given on top. Its answer to the admin's screens says what the store may use.
- **Records.** `feature_settings`, `store_exceptions` and `test_stores` are changed only from the dashboard, never by web or worker. Each change adds a line to `operator_changes`: who, what, the old and new value, why, and the group when stores were given a feature by group. The line has only the group's ID: a new name shows there too, and a deleted group shows none. No reason is asked for what we do about a problem, nor for giving a feature, its end date and taking it back: there the stores or their group say enough. What is about a store goes with its [erasure](architecture/shop-erasure-reinstalled-shops.md).
- **Test stores.** A store is a test store when we marked it (`test_stores`) or Shopify says it is a development store. Shopify tells this each time the app reads its installation (`shop.plan.partnerDevelopment`), and the newest answer counts, because a store built for a client can become a real one. No answer changes nothing and stops nothing. Shopify says no for some development stores and for its reviewers' stores, so our mark stays needed. Only our mark gives early access to a feature: other agencies' development stores don't get it.
  - `installation_generations.development_store` holds Shopify's answer. An erasure deletes our mark and keeps one yes/no there: whether the store was a test store. After a reinstall that counts until Shopify's next answer.
- **Last known plan.** `store_plans` keeps the last plan Shopify told us per store and when, for the dashboard and usage events. Web writes it when Billing, publishing or the buyer path asks Shopify: a change at once, the same plan once a day. A store that nobody asked about for a day is looked at in the background, one store every 30 seconds per web process and each store at most once a day. It also keeps whether the plan costs money: not with a price of zero or a full discount without an end, but yes during a trial of a paid plan. It grants nothing, and usage statistics being off doesn't stop it. While it isn't known, also after a reinstall until Shopify answers again, the dashboard says so and never shows a feature as on.
  - *Until when it pays.* `stops_at` is the end of the period when Shopify says that a paid plan is cancelled (`cancelAtEndOfCycle`) or becomes Free (`pendingUpdate`). It is empty again once the store goes on.
- **Plan changes.** `plan_changes` keeps one row per real change, for the income of the past: when, from and to which plan, and whether each costs money. The database adds it in the transaction that saves the plan. A paying store that uninstalls gets one to no plan; one that returns starts again from no plan. A store that had a plan when counting began, with migration 124, has a first row without a "from". Erasing the store empties its ID in these rows and leaves the day and whether it was a test store, so the sums stay.
- **Why a store left.** `installation_generations.uninstall_reason` holds the merchant's choice in Shopify's list as one of [our codes](../packages/contracts/src/v1/uninstall-reason.ts). What the merchant wrote is never asked for. Web asks Shopify's Partner API within a minute after the uninstall, and then every 6 hours until it knows, the store is erased or 30 days passed. That is apart from the uninstall and the erasure, which never wait for it. Words that we don't know count as "other".

The server enforces this at publishing, new quotes, acceptance and renewal. Copying a setup and batch exports are conveniences that only the admin's screens limit. Signed carts, orders and stored artwork keep working after a plan change.

#### Plans with a limited number of products

A plan can include a limited number of customizable products (`includedProducts`; Free has one). One server function says which products are included, for the Designer, prices, publishing and the admin. It uses the same subscription answer as the check itself: no answer from Shopify never counts as a smaller plan or as none, and never changes a choice.

- **The choice** is stored per installation and per number of products, so a choice for a later plan changes nothing now, and returning to a bigger plan sells everything again without publishing. Once every published product fits and no smaller plan is coming, earlier choices are over.
- **Without a choice** the first publishes take the places. If published products are left over while there is room, the best sellers stay: most orders in the last 30 days (test orders count, cancelled ones don't), then most items, then published first, then product number. The result is stored once and doesn't follow later sales.
- **One lock.** A publish takes its place under the shop's lock, so two publishes never take the last one.
- **What holds no place:** a product deleted in Shopify, and one whose customization was taken off, once nothing of it is running. This is worked out on every read. A failed product read keeps the place. The next publish that needs the place of a deleted product takes it over and marks that product.
- **When every place is taken,** publishing another product is refused with its own reason, `FREE_PRODUCT_TAKEN`.

**What the merchant sees.** Home and Products show one message while the plan leaves published products out: before a smaller plan starts, with the day in the store's time zone, and afterwards until the store owner has chosen, or again when a chosen product was deleted or taken off. Without a plan it offers one. When everything fits, or Shopify didn't answer, nothing is shown. The Products list says "Stays available", "Available until" with the day, or "Unavailable".

**Choosing.** One window lists the published products, best sellers first, with a search over all. It opens from the message, from a selection on Products, and from the publish dialog when the plan is full, with the editor's product in it. Only the store owner sees it and can choose. A save names the choice it started from, so a choice made meanwhile is never overwritten.

#### Order counts and the production sheet

**What is counted.** The order page and the sheet count what was ordered minus the units Shopify refunded or removed, per line and variant. Shipped units still count, because Insignia doesn't read them; so the number is called "items". The orders list and Home show the same from the worker's last read. A line or design with nothing left is marked as not to be made and asks for no artwork. The sheet and the card on Shopify's order page leave out a color or design with nothing left; only when nothing is left at all do they stay complete, marked as such. An order under review shows no counts.

**Edited orders.** When staff edited an order in Shopify and every recorded line is still on it, Shopify's current counts are shown. The order page and every page of the sheet name the day of the last edit.

**No sheet.** The order page asks Shopify for counts and edits on every read. When Shopify doesn't confirm them there is no sheet: a failed read, a missing line, an unknown edit date, or an edit that the worker hasn't checked. An order older than 60 days, which Shopify no longer returns, keeps the stored counts unless an edit is known.

**Hold for a payment check.** The sheet says so until Shopify calls the order paid, and after a refund unless three things hold: the first full payment was stored, the counts include exactly the refunded units, and Shopify calls the order partially refunded (or refunded with nothing left). An edited order is held again once money went back. A refund of only an amount changes no count; the sheet says "Refunded" with the sum. Two things are accepted: a later refund whose money is still pending doesn't bring the hold back, and neither does one that returns more than its units cost. An artwork ZIP has no counts, so it keeps the warning while one of its designs has nothing left to make.

**The sheet's layout.** Each product starts on its own page with its variants, quantities and total. Then follows each side: the photo with its prints, and for each print the place, method, "Decoration size:" and "Artwork size:". The artwork size is the logo's own, in centimetres, or "Not measured. Check the size." A side isn't split over pages unless its prints don't fit. Product numbers match the artwork files, and a hold or edit is named on every page. In the ZIP, one logo used on several placements of a design is one file that names each of them.

**The order note** of the customer stands on the first page, as plain text. After 300 characters or 12 lines it says "Read the full note in Shopify." The note is read for each sheet and never stored or logged. When that fails, the sheet still prints and says "Order note not loaded. Check Shopify."

**Low resolution.** A PNG or JPEG that prints below 72 pixels per inch gets a yellow **Low resolution** label on the order page and a line on the sheet, with its own pixels and those for a sharp print (100 per inch). It is judged on the size that is really printed. There is none without a measured size or for a vector file. It blocks nothing.

### 6.7 Trial, inactive contract and historical access

A trial that Shopify still reports on an old contract follows Shopify's dates and is never restarted.

**When Shopify doesn't answer,** shoppers can open, accept and renew designs on the last good answer for the same app, shop and installation, for at most 24 hours and never past the end of the paid period in that answer. A clear "not paid" ends it at once. Publishing and Billing always need a current answer.

**Without an active plan** there are no new quotes or renewals. Offers that were already signed stay valid until their last day, and orders and artwork stay readable. A required product never silently becomes a plain one.

An uninstall cancels the subscription at the end of its period, and a reinstall doesn't undo that. Home therefore says when a plan ends, that selling customization and publishing stop then, and where to choose a plan, unless a change is already pending.

### 6.8 No usage billing

No usage billing exists. The empty tables `m9_order_usage` and `m9_usage_delivery_intents` remain because migrations are immutable.

### 6.9 A trial that ended but is still reported

Shopify's Partner API can return an ended trial beside the current billing cycle, although its documentation excludes that. Insignia accepts this shape only when `trialEnd ≤ cycleStart ≤ observedAt ≤ now < cycleEnd`. Overlapping or future trials, expired cycles, unknown plans, extra items and other billing periods stay refused. Billing shows a trial only while it runs. The [recorded answer](../packages/shopify/fixtures/partner-subscription/expired-trial-current-cycle.json) is a test fixture.

### 6.10 Shopify API versions

- **Admin requests** use 2026-10 (`SHOPIFY_ADMIN_API_VERSION`), as do the app TOMLs and the extensions.
- **Stored and received data** may be from any accepted version (`ACCEPTED_SHOPIFY_API_VERSIONS`: 2026-07 and 2026-10). Never compare with one literal. New records keep the version they were read at; old ones aren't rewritten.
- **Functions:** a release profile names the version its build was made at, and Shopify must report exactly that. Without a release build, any accepted version is owned.
- **The Partner API** stays on 2026-07 until [§6.9](#69-a-trial-that-ended-but-is-still-reported) has been checked at a newer version.

## 7. Admin application

Astro owns routing, authorization and rendering: every page is a file, and there is no client router. Polaris web components are used for ordinary controls and page layout, Preact islands for what has real state, and App Bridge directly.

### 7.1 Secure SSR boundary

**Private data.** Never return merchant data because a URL has `shop` or `host`. A request without valid credentials gets only a public shell; App Bridge then obtains a session token for the private requests. Read-only sections arrive as HTML fragments without scripts, changes go through explicit endpoints. Framing is limited to Shopify's admin and the verified shop, private answers are never cached, changes must come from the same origin, and tokens in URLs aren't logged. The Polaris version is pinned in `apps/web/src/layouts/AdminLayout.astro`, with matching types in the web package.

**Time limits.** An ordinary request has ten seconds in the browser, a publish ninety-five. These limits never extend what the server allows.

**Publish deadline.** A publish runs with the rights of the staff member who sent it: a valid session token and a fresh online exchange. It may then use up to 60 seconds, also when the session token has ended meanwhile, and stops at the latest 30 seconds before the online grant ends. After the deadline no new Shopify write or activation starts. Accepted: someone who loses access during a publish can still finish that one, unless Shopify revokes the grant itself. A step starts only with at least 15 seconds left (`PUBLICATION_STEP_MARGIN_MS`), and a store's first signing key also needs 15 seconds of the session token itself.

**Resend.** When too little time is left, the publish stops between two stored steps and answers `202 {kind:'resend', minimumValidityMs}`, with the `revisionId` once the publish is recorded. The editor sends the same request again, with the same key and a new token, at most three times, and then offers Retry. A resend checks the person's rights again and never repeats a write whose result is unknown.

**Continuing a stopped publish.** [Publication flow](architecture/publication-flow.md#when-a-publish-stops) says when a publish counts as stopped and what continuing does. In the editor:
- **Continue publication** is always a click, because it can put a product live. Staff who can only read see that it stopped.
- It sends the original request. A newer draft isn't published and unsaved edits stay.
- A refusal is shown with its reason beside the offer, because most can pass. Only one that needs a reload or support replaces the offer.
- A publish that ended isn't continued: the editor says so, and the merchant publishes again.

**Reading ahead.** While the online exchange runs, a publish already starts reads that change nothing: the subscription, and the first photos for the preview. They count only when the exchange confirms the same person with edit rights, for the same shop, installation, product and draft version. A subscription read is used for at most 30 seconds. A refusal can wait up to about 13 seconds for a read that can't be cut short. A read-ahead never makes another photo inspection fail as busy.

**Saving and publishing in the editor.** Publish sends the save and then the publish, without a read between them. The save asks for the saved view (`X-Insignia-Save-Result: view`), and the editor checks in it the draft version, the stored setup and whether publishing is allowed. Only the answer `202 {kind:'accepted', state:'ACTIVE', revisionId}` settles the publish at once. After any other answer the editor reads the state first, so it never shows Published too early.

**One look at the store per publish.** Before its first write a publish makes the [store check](#store-check), with the shop's offline token (§6.1). That look serves every step that starts while it stays valid for another 7 seconds (`PUBLICATION_STEP_RELEASE_LEAD_MS`), more than the largest step takes; the latency test enforces that. A later step looks again first. Without a good look nothing is written: the request prepares the store once more and tries again, and if that doesn't help the merchant gets the reason.

**Timing log.** A publish logs count, total and longest time per kind of Shopify call, and nothing else about the calls.

### 7.2 Screens and use cases

**Limited staff.** What someone can't use at all is left out, and what they may see but not change is grey. The screens only follow the server's answers and are never the security boundary; while a right is unknown, everything shows as for full staff.
- **Without the Products permission** (403 `READ_PERMISSION_REQUIRED`) Home, Products, the product editor, Methods, Translations and Billing show one calm notice (`ProductAccessNotice`): which permission is missing and that the store owner can give it. Home has no storefront setup, and Settings has only the personal language and Help. There is no retry and no way to start a product setup.
- **Without the Orders permission** (403 `ORDERS_PERMISSION_REQUIRED`) Home, Orders and the order page show the same kind of notice.
- **With permission to view but not edit products** Configure product is grey on Home, with the reason above it, and on Products, where copying and removing a setup are gone.
- **The app menu** leaves out Products and Methods, or Orders, once the server refused that right. The browser remembers this per shop for the session, and forgets it when such a read succeeds. Until the first refusal the links show.

A lost session (401) and any other 403, such as an ended installation, still ask to reopen or retry.

**Product setup.** One setup per product: methods, placements, sizes, prices, photos, positions and whether artwork may come later. The price table has one final amount per choice; empty means not available and zero is a price. A setup can be copied to another product (Pro), as an independent draft without a link. Starting a draft changes nothing for shoppers; after the first publication the product requires customization.

**Publishing.** Save, check, preview, publish. A stale editor gets a conflict (409), never a silent overwrite. A publish that ended without going live says so, and the merchant can publish again ([§6.2](#62-function-installation-and-projections)).

**Orders.** The list shows the artwork status, Shopify's own shipping status in Shopify's words, and Shopify's current total after an edit. Without an answer from Shopify the shipping status stays empty and the recorded total is shown. The order page shows the original total and names it so.
- Orders of an earlier installation of the same shop work like the current ones while their designs are kept, but have no customer upload link.
- An order whose designs were deleted because of an uninstall says so. Designs deleted for privacy or by age keep the general text.
- The page reads the order again every minute while its tab is visible, and at once when the merchant comes back. News waits while a window or an upload is open, but deleted artwork disappears at once and lost access hides the order. Names and the time zone stay as last known. Only after three failed reads in a row does it say that it is behind and offer **Try again**.
- If a webhook is lost, the worker's read of changed orders every 5 minutes finds the change.

**Card on Shopify's order page** (`extensions/insignia-order-card`). It shows the first three designs with photo, the quantity without refunded or removed units, and per placement the logo, name, method and size, in the words of our own order page, with **Open in Insignia**. It never shows customer data or the order note. It reads one route, `GET /api/purchases/v1/order-card/{Shopify order number ID}`, with the same rights as the order page; only this route answers Shopify's extension origin. An order that isn't recorded yet but has `_insignia_` properties says that it isn't ready. An order that needs review says so without designs. An unknown order gives 404. Each store adds and pins the card itself; Shopify shows it on desktop only and cuts it at about 300 pixels with "Show more".

After a temporary failure the card asks once more, then shows its error; a refusal shows the error at once.

**Billing and settings.** The current contract, its dates and the technical limits, with a button to Shopify's own plan page. There is no usage screen.

**Settings** has two switches for the whole store, saved at once: emails to customers about missing artwork, and [usage statistics](#133-usage-events). Staff who can't edit see them but can't change them.

**Narrow screens.** Where the Orders or Products table is at most 760 px wide, each order or product is a block that never scrolls sideways, and an order's artwork status is its first label.

### 7.3 Admin behavior that spans screens

The [frontend ownership map](../frontend/README.md) shows which component belongs to which screen.

**Home** shows the setup guide and order statistics of 30 days. It has one red message when shoppers can't customize: a product is live, the installation's first one went live more than a day ago, and Shopify surely reports both the app embed and the manual block off in the published theme. An unclear answer never shows it, and without a plan only the plan message shows.

The **App permissions** page is not listed in Settings; Home links to it when access is refused for another reason than a missing permission of the account. **Translations** in Settings are saved at once, apart from publishing products. **Turning Insignia on** in the theme is the merchant's own step and publishes no theme. **`/admin/signing`** is for the operator and answers 404 where the deployment has no signing owner.

**Requests.** The browser never decides the tenant, the staff member or a private file name. The server derives production data and prices itself instead of trusting what the page sends. A 401 is tried once more with a fresh token. A failure without an answer is held back for up to 5 seconds while the page is leaving, because a navigation cancels its requests.

**Saving.** Leaving or discarding with unsaved work asks first. A save whose result is unknown stays tied to its exact request until that is settled, and discarding can't clear it. Version checks and idempotency keys keep this right across reloads, conflicts and lost answers.

**Look.** New ordinary controls use Polaris. The approved editor, table and chart controls keep their own HTML. The storefront and Designer never import Polaris.

**Known limit.** Two clicks in Shopify's app menu within about 0.3 seconds can leave the app on the first page, because Shopify sends the second navigation while the page is changing. Clicking again repairs it.

## 8. Storefront

The [Designer README](../frontend/designer/README.md) owns the parts, the ports, the frame and how the screen adapts. The [theme extension's README](../extensions/insignia-theme/README.md) owns the blocks and their settings.

### 8.1 Bootstrap and visual reference

The app embed places Customize automatically for every published product that requires customization, and shows cart review and repair. The merchant turns it on once; the theme's code isn't edited. The section block is an optional other place for the button. Neither gives permission to buy: the server and the Functions decide.

#### When Customize is available

- **Sold out:** when Shopify reports no variant for sale in the page's country, Customize is disabled like the theme's own sold-out button, with the reason "Sold out". It can still get the focus.
- **Country not supported:** Shopify also reports everything unavailable in a Market that can't buy the product. So a sold-out product makes one public configuration read, without a session, at page load. Only `422 UNSUPPORTED_MARKET` enables Customize, which then opens the explanation. Any other answer keeps "Sold out". Until the answer, such a product briefly says "Sold out" too.
- **Not in the plan:** Customize turns into a disabled "Unavailable" when the configuration read on intent answers `403 ENTITLEMENT_DENIED` with reason `NOT_IN_PLAN`. The server gives that reason only on a recent answer from Shopify. Every other or missing answer keeps Customize. After a tap the Designer opens at once and explains it.
- A product with any variant for sale stays available, also when it is untracked or may be oversold; cart and checkout enforce the real stock. None of this applies to repairing a cart or editing an item.

**Variants.** A new design offers only the variants in the theme's list (`variant-ids`), because Liquid leaves out a variant that isn't on the Online Store. The list counts only below 250 entries, where Liquid stops, and when it holds a published variant; otherwise every published variant is offered. The selected variant gets a warning before artwork when it is unavailable. Editing an item from the cart has no such list.

#### What a page loads

- **Product page:** only the small theme entry, at most 15 KB of JavaScript transferred. It loads at once where Insignia is needed now: a manual button, a product that requires customization, a form or card that may be replaced, a cart that isn't marked clean, or the theme editor. Elsewhere it waits for an idle moment after `load`, at most 5 seconds. Accepted: a product card that the theme inserts before that can show its own purchase controls for that time; checkout still blocks the purchase.
- **Clean cart:** the embed's Liquid marks a cart without Insignia properties, and the first cart read is then skipped. Later cart changes and going back in history still cause a read.
- **On intent** (pointing at, focusing or pressing Customize) the Designer's code, styles, the buyer's language and the configuration load in parallel. Nothing loads ahead because the button is visible or the page is idle. The build makes the list of files.
- **Languages:** English is always there; a buyer downloads only their own language beside it. If that fails, the Designer reads English.
- **Fonts:** they are inside stylesheets, because Shopify's CLI deploys no font files. The Designer shows after the Latin font has loaded or after 3 seconds. Other alphabets load when it is opened and never delay it.
- **Load failure:** a product that requires customization keeps the theme's purchase controls hidden. "Customization unavailable", in the shop's language, then shows below the button. In the sticky bar the button itself reads "Unavailable" instead, screen readers hear the full message, and a click tries again. The exception is when the first script itself didn't load: then Customize does nothing.

**The manual block** renders its button in Liquid in its final form, so it doesn't shift when the script arrives. With the embed on as well, the embed can restyle the button like the theme's own and hides the purchase controls; a Liquid rule already hides them before the first paint. That rule covers only certain cases (this product's own form, outside quick add and dialogs, with a visible manual button), and the script decides once it runs.

Several product sections, and sections that the theme editor replaces, get one set of handlers each. The cart address and proxy path come from Shopify and the settings, never hardcoded.

#### Closing the Designer

Escape does exactly what Close does. An open dialog closes first. An edited design asks "Close without adding to cart?" ("Close without updating your cart?" for an item from the cart), with the focus on Keep customizing. An unedited design closes, as does a new design without artwork: that isn't saved but stays until the page is left. The focus returns, the page behind doesn't scroll, and errors are announced.

**Browser Back** does what Escape does. The page holds one extra history entry while the Designer, its loader, a refusal or the repair view is shown. Without unsaved work the first Back closes and the second leaves. With unsaved work Back asks, and a second Back closes that question and keeps the design. Closing another way removes the entry.
- A browser may skip an entry that was added without a click in between, so repeated Back can still leave the page. If Safari refuses the entry, Back leaves the page.
- Closing goes through `history.back()`, so the theme's `popstate` listeners may run, with the state from when the Designer opened. A theme that reloads on every `popstate` does so. The saved draft is then offered again.

**On the marketing site** the same Designer opens with an example product and example prices, and says so. Closing never asks: the page shows the design. The window keeps what only it shows, the quantities and the artwork on the sleeves, until the design, the language or light and dark changes on the page. Add to cart shows the order on the page. Nothing is sent, and no choice made in the window is stored.

#### In the Designer

**Start.** A new design starts with the variant and quantity from the product form: 1 when the theme has no readable quantity, 0 when no variant is chosen or it isn't for sale. The quantity stays within the theme's `min` and `max`. Until the buyer changes it, it isn't unsaved work, follows the product page, and moves along to another colour. A resumed design or one from the cart keeps its own quantities.

**Sold out in Quantities.** A choice says **Sold out** only when Shopify reports the variant unavailable for the whole store. One that only the theme reports as unavailable may just not be offered in this Market: it shows a dash, or "Unavailable" in the short list. A combination that doesn't exist shows a dash.

**Cart limit in Quantities.** A cart holds 64 customized lines ([32 with earlier Functions](architecture/CART-LINE-V3.md#limits)), and each option with a quantity is one. Over that, Quantities says what there is too much of and how many fields to clear, counting the designs already in the cart. It says colors, sizes or both when only those differ between the filled fields, options for anything else, and that the cart is full when this product alone would fit. It never blocks a step. One option takes at most 500,000 pieces, typed with or without the thousands separators of the page's language.

**Printed size.** When the product was measured, the Designer shows the printed size of the buyer's artwork ("30 × 18 cm"), or "Up to 30 × 24 cm" without artwork. It is the same calculation as the production sheet (`@insignia/visualizer/fit`), rounded to half a centimetre; "Up to" rounds down. A size below half a centimetre and a product that wasn't measured show nothing.

**Print quality.** A PNG or JPEG below 72 pixels per inch at its printed size gets the note **Low resolution**, with the pixels needed for a sharp print (100 per inch). It stands at the placement and once per image in Review, is announced when it first applies or changes, and blocks nothing. There is none for a vector file, a product that wasn't measured or on the page where a customer uploads after ordering.

**Texts that Settings doesn't offer yet:** the "Sold out" and "Low resolution" texts. If a merchant saves an own text for a new key before the matching app version is live, the older script drops all of that language's own texts.

A decoration that costs nothing says **Included**, not zero.

#### Editing from the cart

**The link.** Under each customized item, on the cart page and in a slide-out cart, stands **Edit customization**, which opens that item's own design. A row gets it only when it certainly shows that cart line:
- The row names its line by Shopify's key or number. When one contradicts the cart, no row gets a link.
- Otherwise the theme must show the cart's variants in the cart's order, with as many rows per variant as there are lines, or all those lines are one signed line that a discount split.

When the line has left the cart meanwhile, the page loads again, so a link never opens another design.

**Without a link** on the cart page, one button **Edit customized items** stands above checkout. Other pages have no such button. When something needs attention, every page shows a box with the reason and **Review customized items**.

**Items that can't be ordered anymore** are the exception: only the cart page has a notice, with **Remove** ([§8.3](#cart-items-that-cant-stay)). Their rows say **Can't be ordered anymore** without a link, but only when the theme writes Shopify's key of the line in the row, as Dawn and Horizon do.

**From a product page** the Designer opens that product's design when the cart holds one; an item that needs review comes first.

**Several designs.** When the cart holds others, the first step lists them under **Customized items in your cart**: the open one as **Current customization**, the others with garments, count and **Edit**, which asks first when there is unsaved work. When a product is there more than once, the rows name up to three placements first, as in "Front · Ice". The list follows the cart when the Designer opens again.

**Focus.** The Designer stands outside the theme's rows, so a cart that is drawn again leaves it open. After closing, the focus goes back to the item's link, and the Escape that closed it doesn't close the slide-out cart. When the theme loses the focus after a line was removed, the embed puts it on the line that took its place or on the empty cart's heading, unless the theme or the buyer already moved it.

### 8.2 State model

Each Designer has one store. The canvas only shows and sends edits; they count after they were checked. Choices, uploads, quantities, the proposed quote and the accepted quote are separate, and a late answer never overwrites a newer choice. Prices in the browser are only an estimate; the review shows the server's.

#### Saved drafts

The server keeps an unfinished design, so a reload, another page or another tab can continue it. A draft holds the artwork or "later", placement, size, method, position, options, and the variants with their quantities. It may have no quantities yet; a quote needs at least one. A design keeps one draft from its first save until it is in the cart.

**When it saves:** 2 seconds after the last real change, and at least 10 seconds after the previous save began. Review and closing save too, and the save at closing survives leaving the page. A design without artwork isn't saved. When a design returns to how it started, the pending save is dropped, and a cart item's draft goes back to the cart's version. A failed save is tried once more after 10 seconds. A reload can lose the last 2 to 10 seconds of edits.

**Limits:** a refusal for too many requests a minute pauses saving for a minute, or for the time that `Retry-After` gives, up to five minutes. Only the session's lifetime limit, or a 429 that isn't clearly the temporary one, stops saving until the page is reloaded, so that saving never uses up what a quote or Add to cart needs.

**Continue your customization?** A new design asks this when the session's latest draft for the product has artwork or a quantity. Continue restores it; Start a new customization discards it. A draft whose choices are no longer offered is discarded, and the Designer says so. Opening again on the same page keeps the open design without asking.

<a id="product-changed"></a>
#### The product changes while customizing

Preparing a price and Add to cart read the product as it is now. When it was published again, or its price or stock changed, the open Designer follows it.
- Artwork, sizes, options and quantities stay where the product still offers them, matched by ID. A choice that is gone is left out, never exchanged for another, and the Designer goes to that step.
- "This product changed. Check your customization and the price." shows only when something the buyer chose, or its price, changed. It stays until dismissed or passed.
- Only the current publication is priced or accepted, and nothing is added before the buyer has seen the price and pressed again. An item from the cart opens the same way and still replaces its own line.
- A failed read changes nothing and offers Try again. A product that can't be customized anymore says "You can't customize this right now".

#### The buyer session

A session is an unguessable value for one shop and its own designs. The server stores only its hash. It isn't a permission to download artwork or manage an order.

**In the browser.** `localStorage` holds the value, its ID and its end, so that all tabs share one session as they share the cart, and per product the ID of the latest unfinished design. `sessionStorage` holds, per tab, the record of a running cart change, design IDs, a hash of cart quantities and the file names of unfinished artwork. No artwork or design is stored, and nothing personal in `localStorage`. The file names never go to the server.

**Accepted trade-off:** the value lives up to seven days, scripts of the theme or other apps can read it, and the next person on a shared browser profile can restore the designs, as they can already see that profile's cart.

**Lifetime limits per session:** 100 drafts, 1,000 quotes, 20 refused company quotes and 250 cart changes (`BUYER_SESSION_POLICY`). They allow days of editing. Reaching one answers 429 `RATE_LIMITED` with reason `SESSION_QUOTA` until the session ends; no new session is made by itself. The worker deletes ended sessions.

### 8.3 HTTP contracts

`server/buyer/http.ts` handles the buyer's requests; paths starting with `/v1/` are relative to `/api/artwork/v1`, and the storefront uses the shop's proxy path. The route files under `apps/web/src/pages/api/` are the full list. Requests are validated and limited in size. An error is `{code, message, requestId, details?}` without secrets.

#### Buyer endpoints

| Request | Answer and rules |
|---|---|
| GET `/v1/eligibility?productIds=` | For 1 to 50 products: whether each has a live publication that requires customization. An ordinary product is `configured: false`, not an error. A product whose read fails is left out, and the request fails only when all do. Answers are reused for at most 5 seconds; at most four reads run at a time per server process. It only decides what the page shows, never a purchase. Anything unsigned or malformed gives 404. `?productId=` is the older form for one product, which the storefront also uses when a server answers the list with 404 |
| GET `/v1/config` | The live revision, choices, photos and prices for a product and country ([below](#country-and-currency)) |
| POST `/v1/sessions` | The buyer session and its end. At most 60 new ones per visitor address in any hour ([§10.4](#104-retention-and-erasure)). It ends after 24 hours, or after 7 days once a design or quote was stored |
| POST `/api/artwork/guest` | An upload address for one file with its declared type and size, valid for 10 minutes |
| POST `/api/artwork/guest/:id/complete` | Queues the inspection; repeating it is safe |
| POST `/api/artwork/guest/:id/status` | The inspection's result; with `?includePreview=1` also a preview address |
| POST `/api/artwork/guest/:id/preview` | A short-lived preview of accepted artwork |
| PUT `/v1/designs/:id`, POST `/v1/designs/:id/restore` | Save and reopen a draft ([§8.2](#82-state-model)). An outdated version gives 409 |
| POST `/v1/quote-proposals` | All customized items of the cart → a quote with its hash, amounts and end |
| POST `/v1/quote-proposals/:id/accept` | The hash and an idempotency key → the accepted quote and the signed lines |
| POST `/v1/quotes/:id/renew` | New signatures for the original accepted request in the current country, or 409 `REVIEW_REQUIRED`. The storefront puts them on the cart's current lines and quantities |
| POST `/v1/cart-state` | Whether the signed lines in the cart need repair (expired, invalid, more than one set) and whether they can be renewed. With `?items=1` an answer per line ([below](#cart-items-that-cant-stay)). The cart page offers Renew only when this answer says so |
| POST `/v1/cart-applications/:id/confirm` | What the cart holds after a change. Never proof of payment |

**Uploads.** The client lets an upload run as long as it makes progress. It tries one that stalled for 20 seconds or dropped again, three attempts in all; a refusal is final. It also repeats its requests to Insignia after no answer, a 5xx or `BUSY`, three attempts in all. Asking for an upload address has no idempotency key and counts toward the limits, so without an answer it is repeated only once.

#### Buyer errors

Shopify's app proxy replaces every 5xx with a bare 500, while 4xx answers pass through. So everything that the buyer can act on, or that a retry clears, is a 4xx.

| Condition | Status | `code` |
|---|---|---|
| Product published again, price or selection changed, sold out | 409 | `REVIEW_REQUIRED`; with `acceptanceOutcome: "declined"` after a stored refusal |
| `cart-state`: this session doesn't own the line's set, or can't read it as its own anymore | 409 | `REVIEW_REQUIRED`, reason `NOT_OWNED`, or `NOT_OWNED_EXPIRED` when checkout certainly refuses the line: another generation or epoch, an unknown, revoked or closed key, or its last day has passed in the shop's time zone. It never says whether the set exists |
| Unknown country, Market ID or currency, or no exchange rate ([§4.1](#41-decoration-prices-in-another-currency)) | 422 | `UNSUPPORTED_MARKET` |
| Artwork expired, refused, or not usable for as long as the quote | 409 | `ARTWORK_EXPIRED` |
| Position not allowed, or outside the movement area of a chosen variant | 422 | `POSITION_INVALID` |
| Product archived, deleted or taken out of Insignia; chosen variant deleted | 410 | `PRODUCT_UNAVAILABLE` |
| Configuration without a country | 400 | `COUNTRY_REQUIRED` |
| The plan doesn't allow it | 403 | `ENTITLEMENT_DENIED`; the configuration adds reason `NOT_IN_PLAN` when that is certain ([§8.1](#81-bootstrap-and-visual-reference)) |
| More customized lines or pieces than [the limits](architecture/CART-LINE-V3.md#limits), or 200 cart lines in total; or a cart with more than 256 different artworks or about 120 kB of design data | 422 | `CAPACITY_EXCEEDED`; reason `CART_LINES` except for the first |
| Too many uploads by this owner | 429 + `Retry-After` | `RATE_LIMITED` |
| More than 60 writes a minute in this session | 429 | `RATE_LIMITED` |
| A lifetime limit of this session ([§8.2](#82-state-model)) | 429 | `RATE_LIMITED`, reason `SESSION_QUOTA` |
| Too many sessions for this visitor | 429 + `Retry-After` | `SESSION_RATE_LIMITED` |
| Temporary: a lock wait of 2 seconds, the shop's day changed while signing, a look at the store that got too old before signing, Shopify throttling, 5xx, timeout or network failure, the shop's token being refreshed, or prices that show different rates | 409 + `Retry-After` | `BUSY` with `retryable: true` |
| The store check doesn't match, for example because the merchant switched off the checkout option in Shopify | 409 | `UNAVAILABLE` |
| Anything else: missing Shopify permission, malformed answer, database time limit, shop-wide artwork ceiling | 503 | `UNAVAILABLE` |

**Retries.** Only `BUSY` says that the same request may be repeated. The storefront repeats an acceptance by itself at most twice, after `Retry-After` limited to 1 to 10 seconds, plus a little chance. Uploads and a failed draft save have their own rules; no other buyer request is repeated by itself.

**Logging.** Refusals that the buyer can act on are logged at info, `BUSY` at warn with its cause, and only `UNAVAILABLE` as an error. For the store check it names whether the store didn't match or couldn't be read.

#### What the Designer says

The Designer words every failure from its `code`, in all its languages, and never shows the server's text. The host passes only known codes and reasons, a wait of at most an hour, and Shopify's own explanation of a cart refusal (at most 300 characters). `frontend/designer/src/commit-failure.ts` holds the one table of texts and actions.

Only Retry repeats a request: after a failed review a new quote, after a failed add the same acceptance. After a failed add the Add to cart button itself is the retry. While `Retry-After` runs, neither is sent.

| `code` or situation | It says | Action |
|---|---|---|
| `BUSY` | The store is busy, the design is still here | Retry, after the wait |
| `UNAVAILABLE` | Temporarily unavailable, the design is still here | Retry |
| No code (network, timeout, proxied 5xx) | The price couldn't be loaded, or the cart couldn't be updated | Retry |
| `RATE_LIMITED` | Too many requests, with the wait when known | Retry, after the wait. At upload: the upload limit and its wait, or from an hour on the 24 hours that an upload counts, with Close |
| `SESSION_QUOTA` | The limit of this session is reached | Close |
| `SESSION_RATE_LIMITED` | The session limit and the wait | Close |
| `REVIEW_REQUIRED` | The product changed, check your choices | Retry prepares the quote again. At Add to cart nothing was stored, and the new terms are shown at once. With a sold-out variant: Edit quantities. A new publication is followed in place ([above](#product-changed)) |
| Another tab is changing the cart | The cart is being updated elsewhere | Retry, without signing again unless the cart changed |
| Shopify refused the cart change | Shopify's explanation, or that this quantity isn't available, or a neutral text | Retry, with a new quote |
| Shopify refused and Insignia undid a part of the change, or couldn't confirm the change and undid it | Our own text: this quantity isn't available and nothing was added, or we couldn't confirm the update and undid it | Retry, with a new quote |
| `CAPACITY_EXCEEDED` | The maximum is reached: remove items to order them separately; or too many cart lines, artworks or design data: remove items | Edit quantities |
| `ARTWORK_EXPIRED` | The artwork has expired | Replace artwork |
| `POSITION_INVALID` | The position is no longer allowed | Edit customization |
| A product that this company can't buy | Its name, and to remove it | Close |
| `PRODUCT_UNAVAILABLE`, `UNSUPPORTED_MARKET`, `ENTITLEMENT_DENIED` | Customization isn't possible here; we didn't change the cart | Close |
| `COUNTRY_REQUIRED` | Choose a country in the store, then open again | Close |

The storefront checks the limits of the whole cart itself before it asks for a quote. Removing designs never needs that check.

**When customizing is impossible,** one small box says so over the dimmed page: **You can't customize this right now**, one line with the reason, and Close. For an item from the cart that can't be ordered anymore or belongs to another session the title is **You can't edit this item**, and only when the server calls that item `gone`; otherwise the store may be publishing it again. A Designer that couldn't load for another reason says **Customization couldn't load**, with **Try again**. In Review that is a message in place.

#### Country and currency

Every configuration read names the country and the Market ID. The country alone decides currency and rate. The server checks both before the Designer opens. An unsupported context gets an explanation before any session is made, and suggests another country or currency if the store offers one. There is no button for that, because the selector is the theme's. For items in the cart it gives no advice to remove them: switching back makes them orderable again.

When the signed country of the cart differs from the storefront's, the cart notice makes the same read. On `UNSUPPORTED_MARKET` it says that customization isn't available for that country or currency, without a button.

The configuration's prices and texts are reused for 30 seconds per product, country and Market, so shown prices can be that old; quote and acceptance read them again. Reads that aren't reused are limited per shop (60 at once, then 2 per second; more gives 429).

<a id="cart-items-that-cant-stay"></a>
#### Cart items that can't stay

Every Add signs all customized items of the cart as one set, so an item that can't be signed again leaves the cart. The server answers per customized line:

| Answer | When | What happens |
|---|---|---|
| `keep` | It is in this session's newest set, unchanged, its artwork lasts long enough and the product still offers its choices | It stays |
| `gone` | Checkout certainly refuses it **and** this session can't renew it (another session's set, or artwork that ends too early), **or** the merchant took customization off the product | It leaves with the next Add, and never blocks |
| `named` | Everything else, also when the server isn't certain | The same |

- The country and currency never make an item `gone`, because the buyer can switch back.
- Taken off counts only when the live publication is `optional` and no publish or take-off of the product is unfinished. It is decided per line, from the set that signed that line.
- Two sets of one session are an interrupted update: the newest counts, so quantities don't double. The cart page reads two full sets, 128 lines. The Designer counts both toward the [cart limit](architecture/CART-LINE-V3.md#limits) and asks for no quote above it.
- What the browser learns from Shopify (sold out, no price here) also makes an item leave. If the cart changed after Review, Review shows the new terms first.
- After a confirmed Add, the first view of the cart page in that tab says once what left: "Blue shirt was removed from your cart. It can't be ordered anymore." or "2 items were removed from your cart. They can't be ordered anymore." The Designer itself says nothing about other items. A notice that needs the buyer goes first.
- A failed read removes nothing.
- An edited item that has left the cart is added as a new one. A quantity changed in the cart is followed, unless the buyer changed it in the Designer too.
- While `gone` items are in the cart, only the cart page talks about them: by product name when it is one product ("Hoodie can't be ordered anymore."), otherwise with their number. The button below it (**Remove item**, or **Remove 3 items**) asks the server again and takes out only those lines. With a session the page asks the server once per state of the cart, and again after Back from checkout. Without one it counts only lines whose signed days are over in every time zone.

**Removing by hand.** One customized item is removed in the cart itself. Removing several is confirmed first, with each product and quantity. Removing everything needs no prices, so it also works when prices can't be shown.

A failed draft save never blocks the review; the buyer can then only reopen an earlier version.

#### Admin requests

**While Shopify is busy** the admin answers 409 `BUSY` only when nothing can have happened: while signing in, or for a read. A command that may have had an effect answers 503. The pages repeat a `BUSY` request by themselves after 2 and then 5 seconds. A write that stays busy forgets its key, so the merchant can simply save again.

**A save without an answer** is sent once more after 2 seconds, with the same key and content. Publishing and taking customization off never are. If that fails too, the edits stay on the page and it says so.
- The next save or publish first settles the open save with its own key and then stores the newer edits. A 409 means that someone else saved; nothing is overwritten.
- Discard first closes the open save on the server and then shows the stored draft.
- A reload finishes the open save once. Only if that fails does the editor stay locked with Retry.
- **The Methods page** works the same way. A method whose deletion was confirmed is never created again. An unfinished save older than 30 minutes is dropped after a reload.

**A newer version from another tab.** While nothing on the page is unsaved or open, the editor quietly shows it, with an empty Undo. Otherwise the page stays as it is and says that the draft was saved elsewhere. That message goes away by itself once the unsaved work is gone.

**A product without a setup** starts with its first Shopify photo as its first view, never the still of a video. Nothing is stored until the first change. Without a photo the editor asks for one. A setup saved without views stays empty.

### 8.4 Acceptance and cart application

A quote covers all customized items of the cart, the new one included. Ordinary items stay untouched. The server checks everything itself and ignores the browser's amounts.

#### Accepting

Acceptance checks the quote's hash and end, the live publication, the plan, the prices and the artwork again. If anything relevant changed, the buyer gets a review. It stores the acceptance first and signs only what is stored. The same idempotency key returns the original answer.

**Reads first, then the lock.** Acceptance reads Shopify once before it locks the shop: subscription, shop, prices, stock, public configuration and the store's app, scopes and Functions. Inside the lock it checks only stored facts (installation, epoch, live publication, key, artwork) and whether the reads are still fresh, and then signs. A change in Shopify in the seconds between is accepted; a change in the database is not. No request to Shopify runs inside the lock. Renewal works the same way on the original accepted request; everything except country and Market must still match.

**Waiting for the lock** takes at most 2 seconds, for every buyer request that needs it. After that the answer is 409 `BUSY` with `Retry-After`, and nothing was stored.

**A quote only shows prices,** so it skips the store check; accepting and renewing never do.

<a id="store-check"></a>

**Store check.** Signing and publishing each read the store's own Admin API and compare the answer with the selected release profile ([`runtime-release-profile.ts`](../packages/shopify/src/runtime-release-profile.ts)). One request returns everything. All of this must hold, in an answer at most 30 seconds old at the moment of signing or writing:

- **Installation:** the profile's app (ID and client ID), and the installation this shop is stored with.
- **Scopes:** every scope in `REQUIRED_SCOPES`. Extra ones don't matter.
- **Functions:** the cart transform and the validation, each deployed once with `blockOnFailure`, the validation enabled, with the profile's API version. Shopify doesn't return a Function's input query; if it ever does, that must match too.

Shopify shows neither the app version's label nor the code a Function runs, so those aren't checked. Which version runs is decided by the release process. An answer that got too old before the signing instant is a retryable `BUSY` (§8.3).

**The subscription** read is reused for 60 seconds, so a merchant who cancels can get new quotes for that long. When Shopify doesn't answer, the last good answer counts as [§6.7](#67-trial-inactive-contract-and-historical-access) says; it is kept in memory per web process, for at most 1,024 shops. "Shop not found" is an answer. A refused Partner token is not.

#### Is it for sale in the buyer's country

Quote, acceptance and renewal ask the Storefront API whether the chosen variants are for sale in the buyer's country, with the installation's Storefront token ([§6.1](#61-installation-and-authentication)). That knows the Market's catalog and locations. It isn't a check of the quantity; Shopify's cart and checkout decide in the end.

- One variant that is certainly not for sale there refuses the whole selection as sold out.
- A variant without an answer is read once more without a country. If Shopify knows it then, the buyer's Market doesn't sell it. If not, it stays unknown.
- An unsupported country gets its own explanation, also when the stock check refuses.

The shop-wide Admin check decides instead when the scope or a token is missing, Shopify rejects the token, the Online Store has a password, a variant stays unknown, Shopify throttles or fails, or the check takes longer than 3 seconds for one product or 5 seconds in all. A malformed or unexpected answer is `UNAVAILABLE`. The log line of the request records which of these happened, without shop data. The configuration read always uses the shop-wide check.

#### Changing the cart

The storefront changes only customized lines, one application at a time across tabs.

1. **Add first.** It adds the new lines in one request, reads the cart to see that exactly those arrived, and only then removes or resizes the old ones. A refused or interrupted add therefore never costs the buyer an item. Old and new lines side by side are allowed for a moment; checkout requires one set.
2. **Name lines by their latest key.** Shopify's line key changes when a discount starts or stops, and a write with an old key lands on another line of that variant. So every write takes the key from the last answer, and no two writes name the same line.
3. **Not enough stock for both.** Adding first needs the stock twice. After a 422 the storefront replaces old lines of the same variant in place, adds the rest, and then removes what is left. No line is removed before its replacement exists.

**Refused.** A 4xx means that Shopify refused. The storefront compares the cart with how it was and undoes what Shopify kept of the write. It reports a refusal only when the customized lines are back as they were. What Shopify does, as measured:
- `cart/change.js` above the stock answers 422 and still writes: the line gets the new properties and what stock is left, and older lines of the variant can leave the cart, ordinary ones too. It can also answer 200 while other lines of the variant left.
- `cart/update.js` doesn't look at the stock, and brings such a line back by its key.
- `cart/add.js` checks the stock and leaves other lines alone. It can add a part and still answer 422. A store's own "Add-to-cart limit" gives exactly the same answer, so our texts never say that stock ran out.
- A variant taken off the Online Store stays in the cart until any line of its product changes, and can't be added again. The undo then doesn't finish, and the buyer goes on without it.

**The undo has a fixed order:** old properties and labels back at no more than the quantity they hold; then one update that takes out the new lines whose old line is back, and restores quantities and lines that left; then an add of what is still missing. A new line is never taken out while the old line it replaced is missing. An ordinary line is brought back only for a variant whose customized line was being replaced.

**After a refusal** pressing Add again prepares a new quote, and applies it at once when its terms are the same.

**A cart that can't be read** (throttled, 5xx, not JSON) says nothing about the cart. It is read again at most twice, 12 seconds together at most. A write is never repeated.

**When the result isn't known,** the storefront never says that it was refused.
- Shopify answered every write, but the cart can't be read or the undo didn't finish: nothing is under way anymore, and the cart as it is counts. The buyer is asked to review it, and the next Add leaves one signed set. When both sets have lines, the newer counts.
- A write got no answer: it can still arrive. The change stays pending until the cart shows its result or the buyer chooses to repair, which is offered even when no customized line is visible.
- That repair makes the tab remember the set as given up. It won't apply that set again, nor anything while a line of it is in the cart. A later successful repair or removal clears this, and it ends by itself after three days, because no signed line is valid that long. A tab with four such sets refuses new ones.

**Success** depends on the customized lines only; another change of an ordinary line at the same moment doesn't matter.

An edit in the Designer signs the whole customized part of the cart again. A quantity changed or a line removed in the theme's cart needs nothing. Any other change by the theme or an app is caught by checkout, and the embed offers the repair. A new publication doesn't affect offers that were already accepted.

## 9. Shared visualizer

`packages/visualizer` holds the scene, the geometry and the edit commands, without Konva. Only `frontend/visualizer` draws them with Konva, loaded when needed. Konva objects never appear in stored configuration, requests or screen state.

- Normalized positions refer to the photo as it is shown after fitting, not to the whole canvas. Screen size and pixel density change only the drawing.
- Dragging sends a command to the owner of the state, which checks it. An image that arrives late for an older scene is ignored. A missing image shows an explicit fallback.
- Everything is released when the view closes, temporary addresses included.
- The server makes only a small PNG of each artwork; previews are composed in the browser. A composite made on a server must use the same geometry, never a browser canvas. The merchant produces from the original file, never from a screenshot.

## 10. Persistence and transactions

PostgreSQL is the record of everything Insignia decides. Code uses Kysely with explicit conversions for money and large numbers. Kysely turns PostgreSQL's `jit` off per connection, because compiling these short statements takes longer than running them.

### 10.1 Logical schema

[`packages/database/migrations`](../packages/database/migrations) owns the tables and [its README](../packages/database/README.md) the way to change them. Whatever their shape:

- **Tenants.** Every tenant table has `shop_id`, and foreign keys prevent links across shops. There is no schema or database per merchant.
- **Installations.** A shop has one identity and a generation per installation, of which at most one is active.
- **Secrets** are stored only encrypted, with the version of their wrapping key. The secret behind usage IDs ([§13.3](#133-usage-events)) opens nothing and is stored as it is. Buyer sessions are stored as a hash with an end.
- **Configuration.** One per product, with a versioned draft. A published revision never changes and holds copies of the method's defaults, not links.
- **Artwork.** Merchant photos and buyers' artwork are stored and kept separately.
- **Quotes.** An accepted quote, its signed claims and its bytes never change, so an answer can be repeated. A cart change is only a state, never proof of a price.
- **Purchases.** One per order. Design details that can be erased are separate from amounts that stay. Replacement artwork is added, never overwritten, and refund facts count once.
- **Commands.** An idempotency key binds the request's hash and its result. The same key with other content is a conflict.
- **Erasure** has its own progress and marks, separate from the data itself.

JSONB is for configurations, revisions and design payloads. Identity, money, links and states that are searched have their own columns.

### 10.2 Important indexes and constraints

The database itself enforces what must be unique: a product's configuration, a revision's number, a line in its quote, an order in its shop, a webhook delivery and a command key. It also checks positive quantities, known currencies, amounts that aren't negative, and allowed state changes. Ordinary roles can only add accepted payloads. Erasure has its own narrow path and never rewrites amounts.

### 10.3 Atomicity and external work

- **Publishing** stores the revision and the operation in one transaction, writes to Shopify outside it, and moves the live version only after Shopify shows the result. An unclear answer is settled by reading, before anything is sent again.
- **A write to Shopify inside a transaction that rolls back leaves no trace.** So missing records never prove that nothing was sent; only a committed state from which no write can start proves it ([§6.2](#62-function-installation-and-projections)). A claim commits before its write, and the receipt together with the outcome after it.
- **Accepting** stores the quote, its lines and the answer for its key in one transaction, and signs only stored claims. After a crash the same set is signed again.
- **Webhooks** are checked, stored and then acknowledged. Processing them can be repeated without a second effect.

**The outbox has no dispatcher.** `outbox_events` holds only `publication.requested` and `m5.publication.intent`, as a record of a publish that the request itself drives. The rows stay `pending` on purpose. Each worker pass erases the payload of up to 100 rows whose `purge_after` has passed, and keeps the row. Monitoring never counts them as stalled.

### 10.4 Retention and erasure

| Data | Kept for |
|---|---|
| Buyer artwork and design details, always | At most six calendar months from the upload. Using it again doesn't extend that |
| Upload address | 10 minutes |
| Unfinished upload | 24 hours |
| Drafts and artwork that nobody ordered | 7 days |
| A design that was added to a cart, with its artwork | 90 days, because a company's draft order can be approved weeks later. An order on the last day still leaves about three months to make it |
| Backups | Every night, encrypted before they leave the server, at most seven days. What passed its deadline since then is removed again after a restore |

- A signed offer never outlives its artwork. When the artwork ends too soon, the buyer uploads it again or, where allowed, chooses to send it later.
- The order page says until when its files are available: one line under the order's date, with the first day a file is deleted. In the last seven days that line stands out and says to download what is still needed. An unfinished order doesn't delay the deletion.
- Deleting covers previews, thumbnails, quotes, design payloads and jobs, not only the original. File names and hashes can be personal data too.
- Buyers' artwork is never relabelled as merchant photos to keep it longer.

**A customer's erasure request** finds data through the order. Until there is an order nothing links a design to a customer, so it goes at its own deadline. Insignia doesn't ask for an extra email address just to be able to delete.

**After an uninstall** no request of the shop is served and no file link is made; a link from just before works for at most five minutes. Designs, artwork and photos of orders are kept for a merchant who reinstalls, until Shopify's `shop/redact` arrives, the shop has been uninstalled for 72 hours, or their own deadline, whichever is first. A design that was added to a cart counts as one of an order. Other shoppers' uploads, drafts, sessions, quotes and upload links go at once. A product's setup stays until the shop is erased, and its uploaded photos no longer than 30 days. [Shop erasure](architecture/shop-erasure-reinstalled-shops.md) owns the exact rules, and what erases which installation.

**Erasure can be repeated** in the database and in R2 without harm. Sessions of an ended installation can't be used from that moment and are deleted in small steps. A restored backup stays closed until every erasure and deadline since then was applied again.

**Visitor addresses.** The limit of 60 new sessions an hour per visitor uses only the last entry of `X-Insignia-Client-Chain`. A Cloudflare rule sets that header from what Shopify's proxy sent, and removes any copy from the client. IPv6 counts per /64. Only a keyed hash is stored per shop, with the times of the last hour; the row goes one hour after its last session. The address itself is never stored, logged or shown. Without a trusted address there is no limit per visitor, but the shop's ceilings still apply.

## 11. Worker and job method

Three things do the background work:

- **Two queues,** for Shopify webhooks and offline-token refreshes; [`queue-contract.ts`](../apps/worker/src/queue-contract.ts) holds their policy.
- **The reconciliation loop** ([`reconciliation.ts`](../apps/worker/src/reconciliation.ts)), every 30 seconds: maintenance, order recovery and discovery, and the check for deleted products, each as its own pass.
- **The artwork inspector** on the host ([`artwork-main.ts`](../apps/worker/src/artwork-main.ts)), apart from the rest so that uploads never delay orders.

Web itself reconciles the subscription, the Functions and the installation when a request needs them.

| Work | Counts once per | When it fails |
|---|---|---|
| Webhook | Delivery and the facts in it | Temporary failures are retried; malformed input is kept as a failure |
| Reading an order | Shop, order and its version | Retried on throttling and network errors; an incomplete match stays a visible exception |
| Artwork inspection | Artwork revision and inspection version | Only storage failures are retried; a bad file is refused for good; a hung process is killed |
| Function configuration | Function and configuration hash | No quotes until both agree; a policy is never cleared because of an error |
| Offline-token refresh | Shop and credential version | [§6.1](#61-installation-and-authentication) |
| Subscription | Observed contract | An unknown state stops new quotes ([§6.7](#67-trial-inactive-contract-and-historical-access)), not access to history |
| Publish and take-off | Request key, recorded phase, and compare-and-set with an exact readback per field | Three steps without progress end the request; any staff tab continues it ([§6.2](#62-function-installation-and-projections)) |
| Deleting expired data | Task and version | Retried until done; a missing file counts as deleted |

**An order receipt** is retried from 5 seconds, doubling to at most 15 minutes, 12 attempts in all, and then waits for a person. A failed queue job doesn't use up those attempts: the recovery pass makes the remaining ones.

**Artwork cleanup** waits in the same steps. The twelfth failure in a row marks the row for review, but a deletion goes on being tried.

Jobs carry IDs and versions, never artwork, secrets or customer data. They check the installation's generation before and after work outside the database, because work of an ended installation must do nothing. A worker that stops never marks unfinished work as done.

## 12. Artwork pipeline

### 12.1 Upload and immutable promotion

1. Check the session, the declared type and size, the limits per owner and the shop's ceilings. An upload counts as unfinished until its address ends.
2. Give an address for one new private file in quarantine. Browser checks and CORS are no protection.
3. After the upload, queue the inspection and read the file into an isolated place.
4. Inspect **those exact bytes**: length, hash, real type, size in pixels, SVG policy, decoding and a preview.
5. Write the same bytes to a new private place that the upload address can't reach, with the preview beside it. Mark the artwork `USABLE` only after that.
6. Delete the quarantine file. Leftovers after a crash are cleaned up.

An upload address can be used again while it is valid, so a file that was checked in quarantine must never be used from there: it can have changed since.

### 12.2 Verification policy

Accepted are SVG, PNG and JPEG. The original is kept byte for byte and never replaced by a cleaned one.

| Limit | Value |
|---|---|
| File | 20 MiB |
| Image | 50 megapixels, 12,000 pixels per side, one frame |
| Inspection | 20 seconds, 15 seconds of CPU, 1024 MiB of memory without swap |

The heaviest valid files at 50 megapixels need about 630 MiB: progressive CMYK JPEG, interlaced 16-bit PNG and an SVG around a photo. An ordinary JPEG needs about 220 MiB and one second. A change of these limits never changes artwork that was already accepted.

**SVG** is refused when it has entities, scripts, event handlers, references to files or other sites, external fonts or styles, or unlimited expansion. References inside the file are allowed within limits. One DOCTYPE is allowed before the first element, only as plain `svg` or with W3C's public name and address, without an internal part; nothing opens that address. Embedded images count toward the same limits, and one above about 7 MB is refused. Drawing uses a restricted copy.

**Isolation.** Sharp does the decoding in its own process without network and with little access to files. Limits in the library aren't enough; the process has to be limited too, and all of it is killed after its time.

**Results.** A refused file is refused, never turned into "artwork later" by itself. Artwork that is still being inspected isn't valid because the browser already shows it.
- `DIMENSIONS_TOO_LARGE`: more pixels than allowed. The buyer is told to make it smaller.
- `TOO_LARGE_TO_PROCESS`: within the limits, but too much memory. Also told to make it smaller.
- `INSPECTION_REJECTED`: everything else, time limits and a file that crashes the inspection included.
- When the host itself runs out of memory and `systemd-oomd` stops the job, the inspection is tried again.
- After a failure that isn't clearly the file's fault, the inspector checks a known good file. If that fails too, the inspector is unavailable: new uploads wait and no file is refused for it. If it passes, only this file is tried again, and refused after ten failures. Other uploads go on.

### 12.3 Delivery and replacements

Merchants download originals through short-lived links as attachments; an SVG is never shown from the app's own address. A single file has the same name as in the order's ZIP (order, product, side). A replaced original or an older version gets its version number or the start of its ID, so nobody takes it for the file to produce. Buyers get only previews of their own artwork.

Files are served from a separate address. Buyers' files are never made public to make a canvas work, and merchant photos are cached apart from them.

Artwork added after the order goes through the same inspection. It is attached to the chosen placements with a version check, and what was bought stays in the history.

## 13. Failure policy and observability

### 13.1 Required behavior

When Insignia isn't sure, it doesn't sell: no quote or signature on a guess, and never a required product sold plain.

| Failure | New quotes and publishing | What exists already |
|---|---|---|
| Shopify doesn't answer | No quote or acceptance: 409 `BUSY` with `Retry-After` for a temporary failure ([§8.3](#83-http-contracts)), otherwise 503 | Signed offers keep working in checkout |
| PostgreSQL is down | No quote, signature, upload or acknowledged webhook | Signed offers keep working; orders are recorded after recovery |
| R2 or the inspector is slow | Artwork stays "processing" | Kept originals stay available if storage answers |
| Signed lines are invalid, old or mixed | No checkout; the cart offers the repair | A plain or invalid line never leads to production |
| A Function fails while running | Checkout is blocked | That can also block ordinary carts |
| Another app's transform changes the result | Validation refuses the price | The bare price never counts as a paid customization |
| A publish is unclear or contradictory | The new revision waits | The previous publication and its offers stay as they are |
| A publish or take-off stops halfway | Any staff tab continues it from its last step; an alert after 10 minutes ([§6.2](#62-function-installation-and-projections)) | Untouched: the previous version stays the live one. The product can't be bought while its `registration` is `pending` |
| No plan, or a feature is gone | No new quotes for what it covered | Offers, orders and artwork as in [§6.7](#67-trial-inactive-contract-and-historical-access) |
| A webhook is late or lost | Found by retries and the regular read of changed orders | |
| Uninstall, or Functions removed | The server stops serving the shop | Checkout can't enforce anything anymore; Insignia doesn't claim that it does |

Without a published Function configuration, a cart with a customized line or a required product is refused at checkout. An ordinary cart passes. Unknown formats, currencies or keys are errors, never a free purchase.

### 13.2 Observability

Logs are structured events with request IDs, internal shop IDs and broad error classes. They never contain credentials, signatures, webhook bodies, artwork, buyer names or email addresses, or signed links. What a user typed is never an event name or a metric label, and metrics have no label per order, cart or quote.

[`packages/observability/src/index.ts`](../packages/observability/src/index.ts) owns the metrics and log events. Request times are in the lines `buyer_request_timing` and `publication_request_timing`. Quote results, refused sets, the state of the Functions, inspections, the oldest unprocessed webhook and the backlog of deletions must stay visible in a metric, a log line or a stored state. The Functions can't call Insignia; Shopify keeps their logs.

Health checks separate a running process, the database, a recent worker pass and the integrations. A healthy server doesn't mean that one merchant's Functions or plan are fine. Alerts are described in [deployment/alerts](../deployment/alerts/README.md).

### 13.3 Usage events

Insignia reports to PostHog (EU) which steps stores take, and how often shoppers use the Designer per store and day, to see where they stop. Only the server does this; an admin page reports what it alone knows to `POST /api/admin/events`. [`usage-events.ts`](../packages/contracts/src/v1/usage-events.ts) is the closed list of events, each with the question it answers.

- **What is sent:** fixed codes, counts and yes/no. Never a name, address, domain, Shopify or shop ID, title, order detail, file, artwork, wording or token, nor a hash of one. The only exception is the staff member's hash below.
- **Who it is about.** A store has a random ID and a random secret in `store_analytics`. A staff member is a hash made with that secret. Events without staff belong to the store itself. PostHog gets no visitor address and looks up no location.
- **No effect on the work.** An event never delays, fails or changes a request or a job. Events wait in limited memory and may be lost; losses are logged at most once an hour, with the number of failures and not of events: one can be a whole batch. Without a project key nothing is sent.
- **Once.** An event is reported when the change is stored. A repeated request or an order that is read again doesn't count. A filter, a search and the reason of a link to the plans (`plans_asked`) count once until the page is loaded again, and our card on Shopify's order page once per store and UTC day.
- **A publish** (`product_published`) also says whether it is the first of that product, how many placements, methods, sizes and photos it has, whether its photos are measured, and whether artwork can follow after checkout. These are read after the publish is done; when they can't be read, the event is lost.
- **From an admin page** the server accepts only the page's own events, one per request, and takes the store and staff member from the session. The answer is always the same and empty. The page waits for nothing, tries nothing again and stores nothing. While the server doesn't track, it sends nothing. When the server refuses one of our events, the log gets its name (`usage_event_refused`), for each event at most once an hour and never what was in it. The same goes for [the website](#the-website).
- **Shoppers.** Except for a crash of the Designer (below), only daily totals per store (`designer_day_counted`): how often the Designer opened, which step was reached, how often it ended in the cart or was left, and refused files and errors by reason. Opening, steps, cart and leaving are also counted for phones and for computers (an iPad is a computer). Further totals: the time to open of a page's first opening, in three groups; the Designer's language, when it is one of our six; openings with a saved design or from the cart; openings that showed the low-resolution note, and how many of those ended in the cart; starting new instead of continuing; and designs added with several placements or with artwork to follow. The Designer sends one code from a closed list, with these details from closed lists, or the place of a crash, to `POST /v1/usage` under the app proxy: no ID, product, cart, price, storage or cookie of ours, so nothing links two reports. The page waits for nothing and never tries again. It reports only after a configuration answer with `X-Insignia-Usage`, so an older server gets none, and with details only when that says 2. An older Designer sends none, so a share of these details is taken of the phone and computer totals together. The answer is always empty. A visitor may make 30 reports a minute and a store 600, counted only in memory. Merchants' previews and the theme editor don't count. `designer_days` holds the totals per UTC day. The worker takes a finished day out before it sends it, so a day can get lost but is never sent twice.
- **Test stores.** Each event says whether the store is a [test store](#features-given-or-taken-per-store). Web saves Shopify's answer before it reports an install.
- **Features.** With a known plan, each event also says yes or no for `feature_artwork_after_checkout`, `feature_copy_setup` and `feature_production_tools`: what the store may use when the event is sent, by its [last known plan, the feature's setting and its exception](#features-given-or-taken-per-store). A store without a plan has none of them. While its plan isn't known, they are left out.
- **What counts as an error.** Shopify or PostHog not answering (throttled, a timeout, a network failure or a 5xx) in work that is tried again by itself is a warning in the log, and an error once it lasts: 10 minutes for reading new orders. So is a refused token (401), because at an uninstall Shopify revokes it just before we hear of it. Any other refusal is an error at once, also a 403, which can mean a blocked store but also our own access. A store that is itself out of use never is, however long it lasts: Shopify's 402 (frozen), 423 (locked) or 404 (closed). The dashboard shows it. An error at once is also a merchant's or shopper's action that failed.
- **Errors.** Every error-level log line of web and worker, a crash of either, and a crash of our own script in an admin page or the Designer goes to PostHog's error tracking ([`error-report.ts`](../packages/observability/src/error-report.ts)). It has the kind of error, our fixed codes, the place in our code (file, function, line; in an admin page also that line of our source), the time, the app version and, where it is known, the store's random ID, plan, features and whether it is a test store. Never the error message, an address, a staff ID or anything of a shopper. With a store it follows that store's choice. What fails before the store is known, or is about no single store, goes without a store and without its choice, and belongs to nobody. A browser reports each place once per page and five at most, and only for a file of ours on the stack: a theme's or another app's error is not ours. **A Designer crash is an event of its own**, apart from the daily totals, which also count it as `error_crashed`. It says that a crash happened in this store at this time and where in our code, with the ID of Shopify's theme asset version, and has no shopper ID: two crashes can't be linked to one shopper. Each error goes out once an hour per store, at most 10 different ones per store and 100 per part of the app. When the same error goes out again, `repeats` says how often it was held back since, and the dashboard adds these up. So its number is a minimum: what was held back after the last report, or before a restart, isn't in it.
- **Off.** A store can turn it off in Settings; it is on by default. The sender reads that choice (`merchant_preferences.usage_statistics`) together with the store's ID, for every event from web and worker. So nothing is sent and no row is made while it is off or can't be read, also not for an event that was still waiting there. Events that the PostHog client already has can still leave in the next seconds, or once PostHog can be reached again. On again uses the same ID, and what happened in between is never reported, with two exceptions: a changed plan that Insignia first sees afterwards, and, when it is on again within the hour, how often an error was held back. Turning it off also deletes the daily totals that weren't sent yet. Earlier events stay in PostHog for about two years, and the store's random IDs until its erasure.
- **Erasure.** [Shop erasure](architecture/shop-erasure-reinstalled-shops.md) deletes the row with its daily totals and records the random ID for deletion in the same transaction. A day later the worker has PostHog delete the store's persons and their events; PostHog deletes only events that arrived before that request. The persons go soon, the events about 9 days later. The job ends when PostHog lists no person of the store and no longer reports the events of the last request as pending. It doesn't search for the events itself. An event that a process could only send after more than a day stays there without a person; that small risk is accepted. The monitor reports a job that takes over 14 days. A store that returns before its erasure keeps its ID; after it, it gets a new one.
- **Whether it still works.** Error mails go through PostHog, so when nothing arrives there, no mail says so. The worker therefore sends `statistics_pulse` at its start and every hour, about no store. PostHog passes it on to the [alert Worker](../deployment/alerts/README.md#a-pulse-through-posthog), which mails when it hears none for 6 hours.
- **Shoppers who get stuck.** When the worker sends a store's finished day, it also logs the error `designer_day_stuck` for that store if the Designer opened 100 times or more and nothing reached the cart, or if it failed to open 20 times or more and more often than it opened. Quiet stores and stores with statistics off never give one. All stores share one issue in PostHog, so while it is open a second store sends no mail.

#### The website

insigniacustomizer.com is counted in two ways, never added together. Without the build setting `PUBLIC_STATISTICS_KEY` there is neither: no question, no cookie, nothing sent. The same holds at any other address than our own.

- **Everyone: counts without a cookie or ID.** The page sends one code from a closed list ([`site-events.ts`](../packages/contracts/src/v1/site-events.ts)) to `POST /api/site/events`, each once until it is reloaded, with the page, language, kind of website they came from, and whether statistics were allowed. Among them are the links in the menu and on the help page, our email address being copied, and a demo that doesn't open. An address that doesn't exist counts as the page `missing`, without the address; PostHog doesn't start there, also after a yes. Our server adds phone or computer and the country. They go to the stores' project as `site_…`, without a store, so no number of a store, error or mail reads them. The answer is always empty. One address may make 60 a minute and 1,000 a day, all together 300 a minute and 20,000 a day, so that they can't push out the stores' events and errors. That is counted only in memory; bots don't count. The switch on the privacy page, to object, stops them.
- **A crash of our own script on the website** goes to the same address, without a page or visitor: the kind of error and the place in our code. It follows the same limits and switch, and the road of all [errors](#133-usage-events), without a store. Crashes of one kind are one error, because anyone can make one up.
- **Only after a yes: PostHog in the browser,** in a PostHog project of its own, because its key is public: with the stores' key anyone could put errors in the owners' list. Both projects are in one organization and share its limits. That is accepted: a flood can stop the counting and the error reports of both, never the app. The code comes from our own address and the data goes through `e.insigniacustomizer.com`. It follows pages, clicks, click maps, loading times, time per section (`web_sections_read`) and the codes above as `web_…`, and records the visit. Only with Marketing it also gets the `utm_…` of an address and the website that the visitor came from; without it they are taken away before PostHog starts. No surveys, feature flags or error reports.
- **Never in it:** what a visitor types, their own logo with its file name, and anything else after the `?` in an address. The editor demo is recorded with its text masked and its clicks are left out. The Designer demo is an empty box in a recording.
- **The question** is a bar at the bottom, the same for everyone, and the answer holds 6 months. Allow all is the blue button (owner, 1 January 2027); Only necessary is as large and always in view. Customise opens a window with four switches, each with a line on what it is for, which are off at first except Necessary, and the same three answers; closing it without one leaves the question open. Cookies, at the bottom of every page, and the privacy page open that window directly. Marketing switches Statistics on, and Statistics off switches Marketing off, because without PostHog there is nothing to keep a campaign with. Global Privacy Control is a no to both without a question. A new purpose or recipient needs a new `SITE_QUESTION_VERSION`, which asks everyone again.
- **Preferences** keeps light or dark for a next visit, in the browser only. Without it the choice holds until the browser closes, in every tab.
- **The answer** goes to `POST /api/site/choice`, which sets `insignia_choice` and, after a yes, `insignia_visitor`, a random number. `site_visitors` keeps the number, the version and language of the question, whether marketing was allowed, and when. Another answer about marketing ends the number and gives a new one. The number holds 6 months from the yes; then the question comes again. Only our own domain reaches these two addresses, and nothing else of the app.
- **A no after a yes,** to statistics or marketing, stops PostHog at once, in every open tab, and removes its cookies and storage. Nothing is recorded after it; what was still waiting is sent once more at that moment and then forgotten. A request that was already under way and fails, within a minute, is sent once more too. A tab that was asleep does this when it wakes up; if that is after the deletion below, what it still held stays at PostHog. That small risk is accepted. Clicks in the cookie question and its window are left out of the followed clicks; the click map can have their place on the page. A day later the worker has PostHog delete the person, events and recordings, as it does 12 months after the yes, so that all is gone within 13. The row goes a year after that.
- **An answer that our server missed** keeps a mark in the page's cookie until our server's own cookie replaces it. The page tries again a few times, when it is looked at again, and on every later visit, one tab at a time; the window says so after a withdrawal. Our server takes a withdrawal and an objection past every limit.

### 13.4 The owners' dashboard

One place where Insignia's owners see how stores are doing, give or take a feature ([§6.6](#features-given-or-taken-per-store)), and handle problems and data requests. Merchants and shoppers never see it.

- **Who gets in.** Cloudflare Access asks for the login. The dashboard checks Access's token itself on every page (signature, issuer, end, and the dashboard's own audience) and then its own list of owners. Without all of its settings it lets nobody in.
- **What it can read.** Its own database role, `insignia_dashboard`, has only the columns that the screens show: never a token, key, payload, design, or a shopper's name or address. It has no Shopify access and no signing or credential keys.
- **What it can change.** Features, the number of products, test stores, turning a store's statistics off, trying a failed order or file deletion again, marking a problem as handled, noting that an owner wrote to a store about a problem, and noting that a report was sent. Trying again and "I've sent it" take one press; every other change shows first what will happen. Each is refused when something changed in between, and is stored in one transaction with its line in `operator_changes`. It can't change or remove such a line.
- **Home is the list of what to do**, worst first, each with its one button. A part of Insignia that stopped comes first, then a crash that grows and a deadline of Shopify that is close or over, then what stops a store and the errors of the last two days, then later deadlines, then the rest. An error from PostHog stands there by name, with how many stores had it. The last line says how many solve themselves, of which deadline the report was sent, and how many privacy requests run by themselves. When PostHog or a part of the server's monitor can't be read, Home names what is missing and never says that there is nothing to do. Under the list are four numbers of the last 30 days: the orders with a design, the stores that sell, the stores that have Insignia with how many are new and removed, and the stores that pay. Each opens Analytics on that number.
- **Analytics in the menu** is a group of two pages: App, which is Analytics (`/analytics`), and Website (`/website`). Pressing its name only opens or closes it. It is open on both pages and closed on every other.
- **One count.** The menu has a number only at Errors: everything open there, so what needs us and what solves itself. Home's To do, Errors and the menu read the same list. A deletion of data that is stuck counts there too and keeps its days, on Privacy as well.
- **Features** lists per feature who gets it, how many stores of the view have it and how many used it. A feature's own page says who gets it and why, whether it helped, and which stores have it. From there it is given, paused and resumed, and the stores that we gave it can be ticked to take it back or change the end date, also while it is paused. Choosing who gets one, and a pause, first name every store of both views that gets or loses it, by the same function as [§6.6](#features-given-or-taken-per-store), and also the stores that may, because we don't know their plan. Saving is refused when the setting or those stores changed in between.
  - *Did it help* compares only stores that got the feature from us and still have it, each with itself: its orders with a design in the N whole UTC days before the day it was given, and in the first N since. N is the number of whole days since, at most 28, and the day itself is in neither ([`countHelp`](../apps/dashboard/src/data/helped.ts)). Before 28 days it says that it is too early. A store that was installed less than N days before has no number for "before", and the page says why. A pause in between is said. A store of which nobody knows since when isn't in it, and the page says how many. No percentages, averages or winners.
  - *Use* is asked from PostHog ([§13.3](#133-usage-events)) for the last 30 whole UTC days, for real stores only: on which days each store used it. Days before a store was given the feature don't count as use of the gift. Copying a setup counts when a product got a copy, and downloads for many orders with more than one order. Artwork after the order counts with an order whose artwork was to follow, test orders left out. What a store did while it was a test store isn't counted. Such an order is counted again when a later change of it is read, so its last use can be later than the order, and on how many days a store used it isn't known: the page only says whether it did.
  - What can't be read or isn't known is never shown as 0. The page says of how many stores we don't know the plan, which stores' use isn't counted, and from which day use was counted. The number of products has no use.
- **Stores** has the filter, four numbers and the list on one page, and they are always about the same stores. A number opens Analytics, with the same filter and period. One function chooses those stores before anything is counted, and Home counts in the same way, so the numbers agree everywhere.
  - *The filter* is in the address: plan, pays or not, installed for the first time in the last 90 days or longer ago, sells or not in the period, has a feature, group, and stores by name. A store has to fit all of them, and one of the names. A store whose plan we don't know is left out where the plan is asked, and the page says how many. Removed stores are counted only without a plan, payment, feature, group or orders in the filter, because those say how a store is now.
  - *The period* is the last 7, 30 or 90 whole UTC days up to yesterday, beside as many days before, or all time. An order counts on the day it was placed. A store sells when it had an order with a design in the period. New is a store's first installation, in the filter as in the number, and removed is a store that is gone now; one that came back is neither. An erased store stays in new and removed, as a real or a test store, because its installation dates and that one yes/no remain; its orders are gone from both periods. No percentages or averages.
  - *All time* begins on the day that the first of the chosen stores came. What is counted only since a later day begins there, and the page says so. What PostHog counts goes back 365 days at most. That is our own limit: PostHog keeps events at least that long, and visitors of the website are deleted after 12 months. There is no period before it, so everything that compares is left out: what a number was, who made the change, who started or stopped or kept selling, and the findings about a change.
  - *A chart* has a bar per day up to 31 days, per week up to half a year and per month above that ([`chart.ts`](../apps/dashboard/src/lib/chart.ts)). A month that isn't over has an open bar and is named ("Jan 2027 so far"). How many stores had an order on a day can't be added up: that chart keeps its days up to 90, and a longer bar is the most on one day.
  - *Marks.* The chart of orders, on Analytics and at a store, marks each day that we changed who gets a feature: with a tick under the day, and at a store with a dotted line and a label when the labels all fit. The marks come from our own log, and only for a change that touched one of these stores: its own exception, or a setting or pause that changed whether it has the feature, judged with its plan of now. Another end date, or a gift that ends by itself, has no mark. The list behind "Feature changed by us" names them all.
  - *Ticking* stores in the list gives them a feature or puts them in a group; "Tick all" also takes the ones that aren't shown yet. A removed store can't be ticked. Before a feature is given, taken back or gets another end date, the panel names each store with what happens to it and why. It says when more than 100 are ticked, and has no button when nothing would change. With a group in the filter it can be renamed and deleted there, and ticked stores can be taken out.
  - *Designs in the cart*, where shoppers stop and what gets in their way add up `designer_day_counted` ([§13.3](#133-usage-events)) from PostHog, from 29 December 2026, when counting began, and kept for five minutes, a failure for one minute. When the period before isn't complete, the page says since when is counted. The steps say where shoppers arrived, not what they chose. An event counts once per `uuid`. The dashboard finds the store by its random ID in `store_analytics`; it may not read the secret beside that ID. A store that is erased, or whose earlier statistics were deleted, isn't counted. When PostHog doesn't answer, the page says so and shows the rest.
- **Analytics** says what changed and which stores are behind it, for the filter and period of Stores; the menu and the links between the two keep that choice. It has four parts, in the address, which keep the filter and period. *Overview* has the findings, then five numbers. The chosen one, also in the address, has its chart and beside it who is behind it: which stores make up the change, started or stopped, or came or left. The income opens its own part, as its address from before does. *Growth* has how far new stores are, why stores left, what stops publishing, the days to the first order, who stays and the live products per store. *Shoppers* has where they stop and their problems, and *Income* the amount over time and why it changed, the plans and who stops paying soon. Growth and Shoppers end with what there isn't enough data for yet. A number with stores behind it opens them: by name up to 50, and above that a filter that fits just them, or else Stores sorted so that they come first, and then the number is no part of the link. One store has its own setup and plan there instead of comparisons.
  - *One count.* [`countAnalytics`](../apps/dashboard/src/data/analytics.ts) gives everything, so the page counts nothing itself. Orders, selling, new and removed, and designs in the cart come from the functions that Stores uses.
  - *Percentages* are given from 30 of what they are a share of, and else only the two numbers, such as "8 of 11". On Stores there are still none. Problems for shoppers are given per 100 openings from 100 openings, and else counted. A part with too little data gives the number it has now and the number it is shown from ("1 store · shown from 5"): 1 opening for where shoppers stop, 1 new store, 1 removed store, 5 installed stores for the live products per store, 10 stores installed over 30 days ago for the days to the first order, 5 stores that sold in the period before for how many kept selling, 10 stores of one month that all came at least 90 days ago for who is still installed, and 5 selling stores with 50 orders together for the share of the biggest five.
  - *What a filter hides.* Still installed and kept selling need a filter without plan, payment, feature, group or orders, because those leave out stores that left; so does why stores left. The income over time needs one without any of these and without when a store was installed: an erased store's changes fit none. The days to the first order leave out a store that went away and came back.
  - *What stops publishing* counts each store once per reason, whether or not it published later. [`refusals.ts`](../apps/dashboard/src/data/refusals.ts) has the words for the codes of `publish_refused`; any other code is "Other". It means a try to publish that was refused, by the server or, for a full plan, by the page itself: when it finds that out after saving, or in the publish window of a finished setup, where Publish is then off. The page counts a full plan once until it is loaded again, and not after the server already refused a publish for it. A setup that isn't finished has no Publish button and doesn't count. *Designer opened*, of new stores, also holds for a store with an order, and is left out when one of them came before counting began or when all of them have statistics off. *Orders*, after the cart, are those of the stores and days that the Designer was counted for, so up to the last counted day of a store that turned statistics off. When all chosen stores have statistics off, the page says that this isn't counted. An order can have more than one design, so there is no percentage.
  - *The last step before leaving* is about the openings that the Designer could report as left: artwork is `left` less the openings that got to quantities and not into the cart, quantities is who got there and not to review, and review is who got there and not into the cart. None goes below zero, and how the other openings ended is not known.
  - *Income* is Standard and Pro at the list price in [`billing-view.ts`](../packages/contracts/src/v1/billing-view.ts), which Billing shows too, for the installed stores whose plan costs money. It is before discounts and Shopify's share, which the page says. The plans beside it say of how many stores we don't know whether they pay.
  - *Income over time* adds up [`plan_changes`](#66-recurring-only-commercial-contract), counted in [`income.ts`](../apps/dashboard/src/data/income.ts). Like the amount itself it goes until now, so today is in its chart. Each change is one of four causes: started paying, upgraded, downgraded or stopped paying, by what the store paid before and after; together they are the change in income. A cause counts a store once and an erased store per change. The plan that a store had when counting began is part of the income and no cause. What it was before is given once counting began before the period; until then the page says since when is counted, and a chart needs 7 days. The list keeps no amounts, so a changed list price must keep the old one with its last day.
  - *Stops paying soon* is every installed store that pays and has a last day at Shopify that is still to come, at most a day old.
  - *Why stores left* is about the same stores as "removed": those that are gone now, erased or not, each with the reason that Shopify gave for its last uninstall and the days since it installed. More than five are counted per reason. "Reason not known" is not "Other", which the merchant chose.
  - *Findings* are at most three short lines by [fixed rules](../apps/dashboard/src/data/findings.ts), in this order, and each store is named in one of them only: stores that sold and sell nothing now, unless a problem of theirs is in To do; orders clearly up or down, and at which stores; a refusal or error that came up more, also per opening; the step where most leave; stores that sell less than half; stores that are new in the period and have nothing live after 14 days; Free stores that were refused a second product; one store with 40% of all orders. A clear change is at least 10, at least a fifth, and 3 times the square root of both counts together. They say what happened and where, never why.
  - *From PostHog* come two questions, asked at the same time and each kept as long as the designs in the cart: the one that Stores asks too, and one for `publish_refused`. When one fails, the rest is still given with what is missing. A period before that wasn't counted on all of its days is no comparison. Refusals are "at least": an event can get lost, and a store with statistics off sends none.
- **Website** says what visitors do on insigniacustomizer.com, over the same periods, which the menu keeps, and is the same page in both views. Its two kinds of numbers come from two PostHog projects and are never added together.
  - *Everyone.* All totals, sources, countries, devices, languages, how far down Home is read, the demos, questions and clicks count the `site_…` events ([`site-events.ts`](../packages/contracts/src/v1/site-events.ts)), which name no visitor. A visit is a page opened from outside the website. The rest counts once per page load, so it is no share of visits. Seeing the prices counts the same way, so it is called price views. Clicks on Request access include asking about a plan, not the plain email address.
  - *Only with Statistics on*, and labelled so: visitors, who came back, time, where visits end, cities and the list of visitors. Time is the middle one of all visits, never an average. Where visits end is a share of those that came to Home. A visitor is one visitor number, so someone who gets a [new number](#the-website) is a new visitor, and the visits are those of the last 12 months. Time in a tab that was left open belongs to the visit that opened it, and isn't a visit of its own. The source is the campaign or website of the first visit, known only with Marketing on, and otherwise Unknown. Anyone can send events to this project, so a text that isn't one of ours is unknown, except a city, which is shown as sent without control characters. At most 5,000 visits and 5,000 visitors are read. With more visits the page shows no times and not where they end; with more visitors it says "5,000+" and shows no cities. A visitor opens in PostHog, which also has the recordings and the heatmap.
  - New stores stand beside them as in Analytics in Live, without a claim that a visit led to one. With all time they say from which day, because that is before visits were counted.
  - Everything on both pages begins on 3 January 2027 (UTC), one fixed day ([`WEBSITE_SINCE`](../apps/dashboard/src/live/website.ts)). What came before was our own testing and isn't read: no visit, event, visitor, earlier visit or first source of theirs. Before that day the page only says when counting starts, and on the day itself that it started. When the project of the visitors with statistics allowed isn't connected or can't be read, everyone's numbers are still shown.
- **A store's page** has what is wrong, its orders, features with the reason, products and setup; what we rarely change is folded away at the end. It links to the store's events of the last 30 days in PostHog, unless it has no random ID, its statistics are off or the dashboard has no key for PostHog. The old addresses of Merchants lead to Stores, and those of Stores with a chosen number to that number on Analytics, with the same choice.
- **The page stays where it is** when a choice on it opens it again: a number, period, filter, tab, order or "Show all". What was pressed keeps its place on the screen, also when there is less below it, and so does the keyboard. On a phone the five numbers of Analytics and Website are one row to swipe, where a number that was half in view comes whole in view. Only a finding on a phone goes to the number that it is about. The menu opens a page at its top.
- **Without JavaScript** every page and change works: a detail or a change is then its own page instead of a panel, the text of a message can be selected, and a chosen number or list opens at its own place on the page.
- **Light or dark** follows the device until someone chooses. The choice is a cookie on that device for a year, and nothing else is stored about it.
- **Short words.** A text on the dashboard is a label with a number where that is enough, in everyday words, and the same thing has the same word everywhere. A block has at most one line of help.
- **Whose data it is** shows on every page. Production says so quietly beside the name. Any other address, and the build with made-up data, has a strip over the full width that says so. The real dashboard decides it from its own configured address: only `https://dashboard.insigniacustomizer.com` is production.
- **"Changes by us"** on System has one line for all stores that were changed at once.
- **Handled** only takes a problem off the list. The same problem on a later change of the order comes back.
- **"I've sent it"** notes that an owner wrote to the store. The dashboard has a ready message for a lost connection, a store that Shopify may have blocked, an order without its design or changed in Shopify, a stopped or failed publish, and an uncertain artwork email. The dashboard sends nothing itself, and copying the message notes nothing. The problem then waits for the store: it stays listed, but no count of what needs us has it. That holds only for this occurrence. When the same problem starts again, or turns into another one, it needs us again; for an order, a later change of it in Shopify is a new problem. "Put back in To do" takes it back with a new line, and the newest line counts. The alert mails don't look at it.
- **"I've sent it" for a report** notes in the same way that the report of a held erasure, an unprocessed message from Shopify or an error from PostHog went to the developer; for any other problem neither can be noted. It then stands under Handled as "Report sent" and no count has it. For an error that is in both views this is noted in each. It needs us again when it is still seen more than 7 days later. A held erasure, and a failed message in which Shopify asks to delete or copy data, have Shopify's 30 days. Sent before the last 7 of them, it needs us again when those begin; sent later, after 7 days. Home's last line keeps showing its days. In the last 7 of them and after, Home never says that there is nothing to do until it is solved.
- **Live and Test are separate views.** Live has real stores only and is how the dashboard opens. Test has the same pages for test stores ([§6.6](#features-given-or-taken-per-store)), under `/test`, with a bar on top that says so. The address alone decides the view, so links, forms and bookmarks stay in it, and the address of a store or problem of the other view leads there. Home, Stores, Analytics, Features, Errors and Privacy requests are separate, also in what the menu counts; the search only says how many stores the other view has. What is set for a feature holds for both views, so choosing who gets it and pausing it name the stores of both. System is the same page in both, so "Changes by us" there lists both. A part of Insignia that stopped is listed and counted in Live; Home in Test points there. A change that isn't about a store, what PostHog still has to delete, and an error that names no store belong to Live. A store's page says who calls it a test store: Shopify, we, or both. Only our mark can be changed there, also after the store removed Insignia and until its data is erased, and it moves the store unless Shopify calls it a development store.
- **Orders** leave out cancelled ones, by the order's newest reading, as in the merchant's own count. Test orders count only for a test store. The setup step "First order (or test order)" counts both.
- **On a paid plan** counts the stores whose plan costs money. A plan without charge says so at the store.
- **A store that Shopify froze (402), locked (423), blocked (403) or closed (404)** says that instead of "Shopify can't be reached", and is read as often as others. It needs nothing from us, except a blocked one after an hour: a 403 can also mean that our access is refused or a permission is missing. The mail about Shopify being unreachable leaves out frozen and locked stores only: many blocked or closed at once can mean that the fault is Insignia's.
- **An error says what it asks for.** "Solves itself": something outside Insignia gave no answer, and it is tried again. "Needs you": something has to be done, and it says what: write to the store, try again, or send a report when work of ours is stuck. "Bug in Insignia": our own code failed, and its report has to be sent, so it needs us too. A report has the codes, place, counts and times for the developer.
- **Errors from PostHog's error tracking** stand between the problems from the database. Each has a plain title; the codes stay visible under "Code". [`error-words.ts`](../packages/observability/src/error-words.ts) has the words, also for the mails, and a code can't be added without them. What the database already shows isn't listed twice, and an outage that wasn't seen for a day is over. PostHog is asked per view, by the event's `is_test_store`; the same error can be in both, and its "first seen" is then the first time in either. An error is marked as solved in PostHog. An error names at most ten installed stores of the view where it happened, found by their random ID in `store_analytics`, and none when PostHog doesn't say. When PostHog can't be read, the screen says so and everything else works.
- **Privacy requests** shows what Shopify asked us to delete or copy, and which stores have statistics off. Home leads to it while something runs, and System always.

## 14. What must be proven

[Checks and workflow](delivery/operating-model.md) are in the operating model. For this product:

- **Prices** are tested against results worked out independently, such as the €290 example in [§4](#4-pricing-engine), with zero, missing and converted prices.
- **The cart-line format** is tested with the same vectors in TypeScript and Rust, valid and forged.
- **Transactions** are tested on a real PostgreSQL. A mock can't prove a race, a crash or tenant isolation.
- **The Functions** are measured as the release build, at their limits and beside ordinary carts. More than they were measured for is refused.
- **The buying route,** G1 in older text, is Cart Transform's `lineExpand` on real variants, for stores on every plan. If garments, prices or stock ever turn out wrong there, the route itself is reconsidered; separate fee products or replacement variants are no fallback.
- A development store shows neither that every plan is supported nor that Shopify approved the app.

## 15. Product setup, orders and Settings

### Methods and prices

- Name, description and price of a method in the library fill in for every product that follows them. Whether a product follows is stored explicitly, separately for text and price, never guessed from equal values.
- A product's own price stays. An empty price field, or **Use method price** beside a size, makes it follow the method again, when the product is linked to the method and the method has a price in the shop's currency.
- Changing whether a price follows its method is a draft change, also when the amount stays the same: until the next publish, a new method price reaches the shop only where the published setup follows the method.
- A copied setup keeps this: what followed the method follows it in the copy. Copies from before that was stored count as own prices.
- Every method is available on every product. A method added in the editor is a library method.
- Deleting a method keeps configured copies in drafts; the merchant chooses to keep or remove them before the next publish.
- **A new method price goes live at once** in every live product that follows it ([publication flow](architecture/publication-flow.md#a-new-method-price)). Every other change goes live by publishing.
- Merchants and buyers see descriptions. Names and descriptions per storefront language fall back to the default text.

### Photos, sizes and positions

- Uploaded product photos belong to Insignia only and are never added to Shopify's media. Photos in Shopify stay selectable.
- **Removing a photo from Shopify** doesn't change what is published: shoppers see it until the merchant publishes again. The editor says so and opens the choice of another photo.
- A setup whose uploaded photo is gone still opens and saves, names the view, and can't be published until another photo is chosen.
- **Measuring** is offered as optional, with what it adds; publishing never asks for it. While a view is measured, the real size stands under each percentage of a decoration size ("4.8 × 4.1 cm"), from the same calculation as the production sheet. A photo that changed after it was measured says so.
- A buyer's position inside a movement area is checked by the server and kept in millionths of the photo. Nothing is drawn outside the photo.
- Publishing needs complete photos; a draft doesn't.

**Photos per variant.** When a product gets its first view with a photo that Shopify links to variants, all linked photos are filled in, grouped by the fewest options that explain them. Grouping by hand fills them in too, only where nothing else was chosen. A variant without its own photo shows the view's main photo and never blocks publishing.
- An alignment is checked only when the view has a placement and the photo or its area differs. Changing the shared area asks again for every variant photo without its own area.
- One button confirms the photos that have loaded. Photos with another shape (more than 2%), that didn't load, or with an area outside the photo are left out and marked.

### Publishing a setup

- **Every published product requires customization.** There is no optional setting. **Publish** starts at once: a window opens only when there is something to answer (what is left to set up, default names at the first publish, a full plan, the wait for a new store) or when publishing takes longer than ten seconds. After the first publish the message says that customers now have to customize the product to buy it. A first draft changes nothing for shoppers, and later drafts don't change what is live.
- The review lists every problem at once, and each button opens the step that solves it. The outline marks each view and placement from the same list: red when something stopped working, grey for a step not taken yet.
- For a product that is Draft or Archived in Shopify the editor says that customers can't see it; publishing is allowed.
- Every publish that goes live is confirmed, also when its window was closed earlier.
- **Gift cards** can't be set up, because Shopify's Cart Transform doesn't support them. One that is already live can only be taken off.
- `XXX` and `USDC` in Shopify's list aren't currencies that Insignia can sign.
- Leaving with unsaved edits, or while a setup is being copied, asks first. Browser Back leaves the page and doesn't close a window first, because Shopify's admin gives the app no extra history step.

**Take off customization** publishes the live version again as `optional`. Customers then buy the product plain, checkout refuses customized items that are still in carts, and the setup is kept. The confirmation says so. Orders don't change, and it needs no plan ([publication flow](architecture/publication-flow.md#taking-customization-off)).

**Remove setup** empties the draft and takes the product off the list; orders keep their design, sheet and downloads. A live product is first taken off, in the same confirmation. It is refused while a publish has work, or when the draft changed since the merchant saw it ([publication flow](architecture/publication-flow.md#removing-a-live-products-setup)).

### Preview in store

**Preview in store,** in the editor and on Products, opens the product's own page in a new tab.
- When the setup is live without newer changes and shoppers can open the product, that is the ordinary page, without a connection to the admin. Its address has `#insignia-preview`, so that the visit doesn't count as a shopper's. Shopify gives no address for the ordinary page while the store has a password, as every new store has, so a live setup then opens as a preview too.
- Otherwise the Designer opens on it with the setup as it is in the editor, unsaved changes included. It says that it is a preview that can't be ordered, and shows no prices. When unfinished placements are left out, it says how many are shown.
- The draft goes from tab to tab with `postMessage`, once, never through a server or an address. The theme accepts it only with `#insignia-preview` in the address, only from the tab that opened it on Insignia's own address, and checks it strictly. Both sides stop after 10 seconds.
- When Insignia is off in the theme, the tab closes and the admin links to Settings > Storefront. A product without a page, a blocked tab or a draft that doesn't open gives a notice.

### Products, Orders and Home

- **Products** lists the products with a setup, newest first, not the store's catalog. A setup is there from its first save. One that was taken off shows as Draft; a product deleted in Shopify isn't listed. The list and its CSV show a published product as published, not as later edited.
- Search covers title, vendor, type and tags, not SKUs. It reads at most 250 setups at a time; **Keep searching** goes on.
- **Configure product** opens Shopify's product picker and then the editor. Without a picker, the empty list has **Add product**, which opens Shopify's own page for that.
- **Copy setup to products** (Pro) copies one setup to at most 100 products after a review. It names the products that it skips because they have a setup, and reads each again just before writing, so a setup is never overwritten. An earlier copy that left failures is shown first.
- **Orders** search and filters cover all customized orders, never only one page.
- **Home's numbers** cover 30 days, count test and unpaid orders and leave out cancelled ones. The setup guide is the same for all staff; "Test a customization" is ticked by the first recorded order, test orders included, or by hand.

### Artwork after the order

- Customers can fill in missing artwork through a private link, and change what they sent until the store has taken it. The store takes a file by downloading it, making a sheet with it or replacing it, per placement; opening the order takes nothing. The taking is recorded before the store gets the file, so either the change or the taking is first.
- A download from an open page that names a changed file is refused and shows the new file. Both stay in the history.
- The link gives no right over quantities, options or prices. The merchant can share it before payment.
- The automatic email goes out once, only after full payment and while artwork is missing. Settings can turn it off for the store; notices that were waiting then are never sent.
- [Artwork that a customer adds after ordering](architecture/customer-artwork-integration.md) owns the details.

### Kept from older setups

Production choices such as thread colour stay in setups that have them, in the same screens, through saving, copying and ordering. An old price that isn't supported is never turned into a free one.

## 16. Storefront placement

**Customize takes the place of buying.** For a published product the embed replaces that product's Add to cart, Buy now, sticky and quick-add controls with one Customize button. It changes only that product's own forms, follows variant changes and sections that the theme editor replaces, and puts everything back when it no longer applies. A temporary failure never brings the plain purchase back. Ordinary products keep their controls, and other lines and the normal checkout stay as they are.

**A manual block wins** over automatic placement, and there is never a second button. It is the way out for a theme whose controls the embed can't place in with certainty; Horizon and Dawn are the reference themes. Insignia doesn't claim to work on every custom surface.

**Style.** The button looks like the theme's own main button. The theme editor can change its text, style, width, colours, border and spacing, and those choices are kept.

**After Add to cart** the Designer closes and the cart page in the buyer's language opens, only when Shopify confirmed the change. The same goes for a confirmed removal. Closing by hand, or a pending or unclear change, never opens it, and checkout is never started.

**Showing isn't selling.** What the Designer needs to open is separate from permission to buy: it opens without reading signing keys or the store's app and Functions, and quote, acceptance, renewal and cart changes make their own checks. A published product without complete prices and variants can't be opened. The text for a product that isn't set up differs from the one for a cart that needs repair.

## 17. Evolution and operation

- Code for old records stays only while it is needed: for kept orders, offers that are still valid, or open recovery. New writes use the current version. Snapshots and stored prices are records, never recalculated.
- Support for checking a new cart-line version is live before anything is signed with it, and stays until its last offer has ended. A rollback must still read offers that the newer version made.
- Migrations only add; an applied one never changes. Removing data needs its own approval. Rules for tenants, amounts and erasure stay in the database.
- Production runs web, worker and signer from versioned images, behind Traefik and Cloudflare. The artwork inspector is the only service on the host itself, from a verified package. Nothing that runs depends on a development checkout. The [runtime README](../deployment/m5-runtime/README.md) has the runbooks.
