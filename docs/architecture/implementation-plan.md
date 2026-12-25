# Insignia specification

What Insignia must do, and why. Engineering procedure and permissions are in the [operating model](../delivery/operating-model.md), current work and open follow-ups in [current state](../delivery/state.md), and the exact bytes of a signed cart line in the [cart-line v3 contract](CART-LINE-V3.md).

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

[README](../../README.md) and the [frontend ownership map](../../frontend/README.md) show where the code is.

- Packages export explicitly. Zod 4 validates at the boundaries; it is no reason to pass database rows around.
- `packages/database/migrations`, run by dbmate, is the only source of the application's schema. pg-boss manages its own.
- `.node-version`, the root `package.json`, `rust-toolchain.toml` and the lockfiles fix every version. Actions are pinned by commit, and nothing that runs uses `latest`.
- `shopify.app.prod.toml` and `shopify.app.staging.toml` are the two apps. There is deliberately no default `shopify.app.toml`.

## 3. Domain model and invariants

### 3.1 Configuration and publication

**ProductConfig:** stable tenant-scoped identity attached to exactly one Shopify product. Owns one mutable draft and one current published-revision pointer. A unique `(shop_id, product_id)` constraint enforces the rule. Copying creates independent config identity and draft; no synchronized cross-product configuration relation.

**ProductConfigDraft:** schema-versioned editable JSON, optimistic `draft_version`, edit timestamp/actor. Stable IDs identify views, placements, methods and steps; array index is never a long-lived business identifier.

**ProductConfigRevision:** immutable schema-versioned publication with content hash, resolved pricing, production geometry, image revisions, allowed method/placement combinations, required/optional policy, logo-later permission, feature requirements and publication metadata. New Lean revisions freeze the complete final method × placement × size price table. Historical revisions retain their resolved defaults/overrides. Editing a method catalog entry must not mutate an existing revision indirectly.

**DecorationMethod:** stable merchant-defined label plus optional storefront labels and allowed artwork constraints. New Lean prices come from the final product price table. One method per selected placement in v1. Several selected placements may use different methods when the revision permits it.

**Placement/View/Step:** a placement belongs to a product view; a step is a merchant-defined decoration-size choice with scale/dimensions and prices. Garment S/M/L variants are not decoration steps. Support default images, variant/color image overrides, shared geometry and explicit variant overrides needed for the storefront.

Publication validates IDs, references, geometry, complete step schedules, currency codes, pricing scope, feature entitlements and asset readiness. For the selected frontend integration, complete customer preview images are required before publication (§15); measuring an image is optional (§3.2). Missing production-critical rule/selection validity also blocks publication. Existing retained history and post-publication preview degradation keep their original evidence/retention semantics.

**Required-product trust (Option A):** trust correctly published, access-controlled app-owned Shopify policy and correctly operating Function inputs. Buyer markers are never policy authority. Detectable incomplete, malformed, pending, mismatched or wrong-installation policy rejects identifiable required merchandise; unrelated merchandise needs neither catalogue-wide authorization nor outage. Unexpected complete loss or coherent rollback of *all* trusted product-policy evidence outside the publication contract can allow a formerly required unsigned plain purchase before detection. That accepted residual is an incident to prevent, detect, contain and recover from; reconciliation cannot undo it. App-controlled unsafe publication remains a defect. The [Option A approval](https://github.com/Optidigi/insignia/blob/9d69dd5f440a383400e6e8af3bb93678d66f3b9f/docs/architecture/OPTION-A-APPROVED.md) provides detailed boundaries and provenance. Merchant intent, a durable operation journal, Shopify mutation acknowledgement, exact Admin readback, Function observations and application activation are distinct states. An incomplete or ambiguous publication remains pending/error; it is not the effective policy. Preserve the previous effective policy, known management evidence and already accepted quote terms while resolving a transition. Production activation still requires a reviewed consistency/availability contract; a local model cannot prove platform-wide propagation.

**Availability transition:** FIRST_PUBLICATION/MODE_CHANGE uses effective-anchor v3; SAME_MODE remains no-hold. Generic discovery once omitted an effective third-party Publication that exact-ID lookup confirmed. Capture exact effective IDs and online-store presence, directly confirm every original Publication includes this product, hold DRAFT with zero effective visibility and unchanged original anchors, then restore exact original effective semantics. Provider `updatedAt` is diagnostic, never CAS/tolerance. Visible scheduled/staged publication fails closed; absence of arbitrary hidden non-effective intent is not guaranteed. Durable one-use acquisition/restoration/conditional-compensation claims precede dispatch; immutable versioned receipts fence replay. Only exact owned ACTIVE readback with settled semantic mismatch permits one compensating DRAFT rehold, becoming OPERATOR_HOLD. Ambiguous restore/compensation never retries. A stored v1 or v2 hold is never upgraded, restored or resolved: the next activation attempt marks it `OPERATOR_HOLD` and changes nothing else, and the operator command refuses it.

V3 snapshots bind exact scope/product, normalized state, diagnostic provider timestamps, sorted effective Publication IDs, online-store publishedAt/URL presence, complete visible scheduled/staged projection, direct-anchor inclusion/capabilities, observed/received times and canonical digests. Direct queries are static/bounded, require exact returned Publication/product identity and complete pageInfo, and fail closed on duplicates/missing/null/permission/shape mismatch; the implementation guard of 64 anchors is not a merchant-capacity promise. Equality compares semantic state/membership/presence/capabilities, not diagnostic timestamps/URLs/publish dates alone.

**Aliased reads (#656 O2):** one V3 read sends the product read and the direct anchor reads it already knows (the caller's required anchors) as one static GraphQL document, under aliases `a0`…`a15` with ID variables; anchors learned only from the product follow in a second document that also reads the product again, and the snapshot is refused unless that readback's state, effective semantics and visible schedules match the first read. Anchors beyond 16 go in anchor-only documents first (at most four at once), with the last 16 riding on the readback.

Shopify does not document the aliases of one document as one atomic read, and none is assumed: every held or visible fact (status, `resourcePublications` and their `isPublished`, `publishedAt`, `onlineStoreUrl`) comes from the single product `node` field, while an anchor alias can only add a failure (its included product must be exactly this product) or report capabilities, which are compared against `before`. So anchors in the product's own document need no readback; a change after the observation is the existing platform residual, covered by the next hold check and the readback after each write.

Every field keeps its separate read's checks and failure kinds; any GraphQL error, even one naming a single alias, fails the whole read closed. A document's requested cost is at most 604 of Shopify's 1,000 points under Shopify's published cost defaults. For the same Shopify state the snapshot, its digests and equality are identical to the serial read's (pinned by test). A first publication's hold checks therefore take one Shopify round each, and the first snapshot two.

A safe held snapshot is DRAFT, effectively invisible, unscheduled, with all original anchors still included and unchanged capabilities. Acquire compares the persisted before state, reserves a durable claim, sends one status-only DRAFT mutation and requires exact ACK plus complete held readback; already-safe DRAFT requires no mutation. Lost/ambiguous ACK never gains attribution from a later matching status. Restore requires the held/readiness fences, one durable claim, one status-only original-state update and complete readback.

**Read reuse (#656):** a check may reuse the same adapter's read of the same product, scope and anchors from earlier in the same step, but only if no status write has started since and the snapshot is unchanged; otherwise it reads again.

The hold check after acquisition reuses the acquisition's held readback. The restore's exact-held check before its write reuses the observation made just before it. An activation decision observes the hold after its projection read; when acquisition happens in the same step, the step has also already observed it once, through the reused hold check after acquisition. When the decision's first release check fails, it observes the hold before recording `WAITING_RELEASE` unless the step already observed it, so a hold broken outside Insignia still becomes `OPERATOR_HOLD` during a Function-release outage; only that failure path adds a read. In a decision step without acquisition, `requireIssuanceReady` and the remote freshness check can throw before the hold is observed; the state then stays `HELD` with nothing durable written, and the next decision or the abandonment bound catches a broken hold.

A reused snapshot must also be at most 5 seconds old by its `receivedAt` on the adapter's clock (`AVAILABILITY_READ_REUSE_MAX_AGE_MS`); reuse spans no Shopify call, and the bound keeps a port held for a whole publish request from handing back an older read.

Independent release, projection, snapshot and hold reads may run together. Every write still follows its own step's reads in the same order, the field read still follows the hold check, and the freshness bounds are unchanged.

**Since #656 O4** the publish request's step that commits the hold intent goes on to the acquisition: `ACQUISITION_PENDING` still commits in its own transaction after the intent, and the acquisition still reads the product before its write. The step after the activation decision restores availability without first running the publication's own check of the three fields. The restore reads those fields itself and checks them exactly, later, before its status write (§6.2: every check at dispatch); a mismatch there becomes `OPERATOR_HOLD` with no write. Later steps of the request run that check as before.

Exact original effective membership/presence is required. A single allowed compensation must itself read back held-safe; uncertainty remains RESTORATION_PENDING/operator incident with no retry.

Trusted recovery is observation-only absent separately authorized mutation; outstanding writes require `SETTLED_BY_TRUSTED_OPERATOR`. The only automatic exception is the abandoned pre-activation hold release in §6.2, which needs durable proof that no product policy or registration write was dispatched. Nested version/tenant/product constraints and immutable receipts fence database replay; down migration fails closed when v3 records exist. The [original v3 decision](https://github.com/Optidigi/insignia/blob/9d69dd5f440a383400e6e8af3bb93678d66f3b9f/docs/delivery/prompts/M5-017-AVAILABILITY-HOLD-V3.md) provides historical rationale, not reusable live-test authority.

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

Customers can add missing artwork, and change what they sent until the store has taken it, through a [private link](customer-artwork-integration.md). Later replacements are the merchant's. A replacement never overwrites: earlier originals stay visible until they are deleted ([§10.4](#104-retention-and-erasure)).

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

[Cart-line v3](CART-LINE-V3.md) is the only format. It is signed, not encrypted, so a cart line never holds artwork, personal data or price rules.

One Ed25519 signature covers a header that commits to all lines of the set. Every customized cart line carries the header, its own record and the proof that it belongs to the set, so each Function can check every line by itself. Keys belong to one installation. Insignia uses Node's and a maintained Rust implementation of Ed25519, never its own arithmetic.

**The signer is separate.** Only its process holds the wrapping keys and reads private keys. It is a container of its own, reachable only through a Unix socket that web mounts read-only.
- It signs only an exact v3 header, for the installation's active key within that key's window, issued within one day of today (UTC).
- It creates pending keys and returns only the public half, and wraps stored keys again under a new wrapping key.
- It limits the rate per shop, and logs only scope, key, outcome and duration.
- When it is unavailable there are no quotes: the buyer gets an error that can be retried.

### 5.2 Adopted v3 wire contract

[CART-LINE-V3.md](CART-LINE-V3.md) alone defines the bytes, lengths and encoding. TypeScript and Rust test against the same vectors. Anything unknown, padded or not canonical is refused, and a changed format needs its own version.

A signed line can also carry a [readable label](CART-LINE-V3.md#readable-label), such as "Customized: Front, Left chest". It is unsigned, only informs, and never overrides the signed facts. Links to artwork never go into cart properties.

### 5.3 Per-line verification

Both Functions check every customized line:

1. **Which rule applies.** The product's own policy fields and the reserved markers say whether a line is ordinary or customized. If the fields say that the product's customization is off (complete, from one publish of the current installation, `optional`), a customized line is refused with a message that names the product, after every other reason to refuse. Its ordinary lines pass.
2. **The header:** key, signature, installation, epoch, last valid day and currency. The country binds as [§5.4](#54-expiry-replay-and-renewal) says.
3. **One set per cart.** Every customized line carries the same header.
4. **The line:** exact encoding, an index within the set and proof of membership. An index repeats only when checkout [split one line](CART-LINE-V3.md#split-lines).
5. **The variant** must be the signed one, without a selling plan.
6. **Bounds:** at most 32 customized lines, 10,000 customized units and 200 cart lines, with checked arithmetic.
7. **The price.** Validation also compares the price that actually resulted, before discounts, with the signed price.

Quantity isn't signed: any part of the set, at any quantity within the bounds, is valid at the signed unit prices. A buyer who removes the marker from an optional product simply buys it plain. A required product can't be bought without a signature.

A required product that was added plain, by a theme's quick add for example, has its own message: remove it and customize it on its product page. The message [names up to three products](CART-LINE-V3.md#product-names-in-the-checkout-message) and counts the others. A product whose status is uncertain, and every other refused line, gets the general message to review the customized items in the cart.

#### Company buyers (Shopify B2B)

A customer who buys for a company pays the company's own garment price from Shopify plus the normal decoration price. The merchant sets nothing extra.

- **The Functions decide.** A set is signed for one company location, or for buyers without one, and is refused for anyone else ([company prices](CART-LINE-V3.md#company-prices)).
- **The server** asks Shopify for the price at the location the storefront names. That name proves nothing, so the storefront also sends the garment prices the page showed, and the server quotes only when they equal Shopify's exactly. Otherwise it refuses without saying why. A right guess is confirmed, so a session gets at most 20 refusals ([limits](#82-state-model)).
- **The storefront** gets `company-location` from the theme's Liquid, never who the customer or company is. The prices come from Shopify's `/products/<handle>.js` in the company's own session. The configuration names the handle only when the page asks for it (`company=1`) and the release profile's `maxLineFlags` is 3.
- **Refused:** a product with volume prices or a quantity rule for that company, a product outside its catalog, and every product while the handle is missing. Customize then explains it in its own sentence, before any session; Settings doesn't offer that sentence for editing. The first publish review names this limit; below `maxLineFlags` 3 it says that companies can't buy the product yet. When such a product is already in the cart, the Designer names it as the item to remove, because the whole cart is signed together.
- **Cart.** Items signed for another location, or added before logging in as a company, need a review, which signs them at the right prices. They are never renewed.
- **Limits.** Shopify's page gives hundredths, so a company price with a third decimal counts as shown when it is less than one hundredth away; quote and checkout use the exact price. A product sold only to companies stays unavailable, because the stock check asks as a visitor.
- **Payment terms.** The order is recorded with its design at creation. The automatic email about missing artwork waits for full payment; the merchant can share the upload link before that.

**Orders submitted as drafts for approval.** A company location can send every order as a draft that the merchant's staff approve, or that the customer pays through a link. Such an order gets its design like any other.
- **Which orders:** only those of Shopify's own Draft Orders app that also have source `shopify_draft_order` and a checkout token; `isStaffDraftOrder` owns the rule. It holds for every signed set, not only a company's, because only staff or an installed app can approve or reprice a draft.
- **What is looser:** the order may be created after the set's last day, because that date is the approval, and staff may agree another price or quantity. The purchase then records the order's price, and the page says that it differs from what the customer saw and to check that it includes the customization: after the last day a draft that Shopify recalculates can fall back to the bare garment price. Every other check stays.
- **Too late:** an order approved after the accepted design was deleted ([§10.4](#104-retention-and-erasure)) is recorded with lines and amounts but says "Artwork unavailable". The page says to check the earlier order if this is a copy, and otherwise to ask the customer. The upload link can't collect the artwork, because the placements are gone too. A web order that is first matched that late says the same.
- **Known gap:** if Shopify ever dropped the `_insignia_` line properties of a draft, the order would look ordinary and nobody would be told.
- **Condition:** company prices don't go live in production (`maxLineFlags` 3) before a draft approved after its signed days has shown its design there.

### 5.4 Expiry, replay and renewal

A set issued on day D, in the shop's time zone, is valid **through D+2**. It is not a rolling 72 hours. The Functions use Shopify's shop-local date.

Within those days a set can be used again, for several orders. Nothing marks it as used, and a newer quote doesn't revoke it.

**Renewal.** An expired set can be signed again without a review only when nothing the buyer accepted has changed (prices, production, currency, company), the artwork is still usable, the plan still allows quotes and both Functions are healthy. The new set has its own ID; the accepted quote stays as it was. Any other change needs a review. The storefront never renews a set that hasn't expired, and a renewal waits for the buyer's click.

**Another country or Market.** Checkout accepts a set in every country where Shopify's price for each customized garment is the signed one, to the last smallest unit; the Market isn't compared. [Other countries at the same garment price](CART-LINE-V3.md#other-countries-at-the-same-garment-price) owns this rule and its one accepted gap. Elsewhere checkout refuses and the cart asks for a review. An expired set may be renewed for the new country if the currency and everything else are unchanged and the items are available there. The new header then records the new country, and the order is matched against that.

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

**The private half exists only while a key signs.** When a key retires or is revoked, its private half is erased in the same transaction, and the database refuses to bring it back. The public key stays until its window closes, so carts keep working; after that the worker marks the key destroyed. Custody of the wrapping keys is in the [runtime README](../../deployment/m5-runtime/README.md).

**Interrupted runs.** PostgreSQL and Shopify can't change in one transaction, so there are no quotes while they disagree. A stopped rotation or emergency run continues when the same plan is run again, and never raises the epoch twice. Both accept only a published configuration that the database has since made stricter. An emergency run needs no private key, never creates or activates a key, and stops if it would publish a pending key that it doesn't revoke. A Shopify write is never assumed to be visible to every Function at once.

#### After a reinstall

An uninstall destroys the generation's keys and removes the Functions. The shop's public configuration and the products' fields stay behind in Shopify.

- **The configuration.** A new generation that has no key, or only its first pending one, may replace the configuration of another generation by compare-and-set. A configuration that claims the current generation while it has no keys stops provisioning.
- **Accepted window.** The new Functions are deployed before that replacement. Until it succeeds they still accept carts signed by the old generation, within those carts' three days. The order of such a cart is never matched to its design, because the old installation was inactive when it was placed.
- **Product fields.** The first publish of the new generation may replace fields that belong to a proven earlier, ended installation of the same shop, or that Shopify's Duplicate copied. Other or half-written fields are refused with `PUBLICATION_ANCHOR_CONFLICT` before anything is written, and need support. The worker removes leftover and copied fields, so that the product is an ordinary one until it is published. [After a reinstall](publication-flow.md#after-a-reinstall) and [a duplicated product](publication-flow.md#a-duplicated-product) own the exact rules.
- **Orders.** An order that the earlier installation matched keeps its match, and its design stays readable ([§10.4](#104-retention-and-erasure)). An order that wasn't read before the uninstall, normally a matter of seconds, is recorded without a match (`CHECKOUT_ENFORCEMENT_UNVERIFIED`), because nothing can prove afterwards which Functions checked it.

**Orders without a match** show "Needs review" and "Artwork unavailable", never "Artwork needed". The order page and the artwork download say that Insignia couldn't match the order to its design and that the merchant should check it in Shopify. One refusal can still turn around: the live check of the Functions can fail once, and the order is read again within minutes. So an order of the current installation refused for `CHECKOUT_ENFORCEMENT_UNVERIFIED` shows "Still being checked" for 30 minutes after it was first recorded, and the artwork filter lists it only under All. The orders list and Home use one rule for this. While the first read of a new installation's orders can't be finished yet (at most ten minutes), both say that recent orders are still being looked for.

### 5.6 Exact decimal boundary

The Functions read prices as text, convert them to checked integers and write exact decimal text. The `f64` decimal type of Shopify's SDK must not compare or add prices.

## 6. Shopify integration and billing

### 6.1 Installation and authentication

Shopify manages the installation, with the scopes from the app TOMLs. The embedded admin verifies App Bridge session tokens and uses token exchange. The tenant always comes from the verified token, never from a request body.

#### Who may do what

- Staff actions use the staff member's own online token. An action that changes a store setting or publishes always gets a fresh one.
- Any staff member whose grant has `read_orders` reads customized orders, their artwork and production sheets. With `write_products` too they add or replace artwork and create upload links.
- Only the account owner reads customer privacy requests, and chooses which products a limited plan includes.
- **A publish never runs on the shop's offline token.** It needs a valid session and a fresh online exchange, and starts no new Shopify write or activation later than 60 seconds after the request was accepted. Longer work is sent again as a new request ([§7.1](#71-secure-ssr-boundary)).

**The worker may change products in two ways only,** with the offline token and without extra scopes:
1. Put back the status of a product that an abandoned publish took offline, after durable proof that no product field was written ([§6.2](#62-function-installation-and-projections)). The operator command makes the same change after a confirmed inspection. It changes only the status.
2. Delete Insignia's own fields that an ended installation or a duplicate left on a product ([§5.5](#55-keyconfiguration-rollout)). It never writes a value.

#### Reusing a check of the installation

A web process may reuse an online grant for one staff session for at most five minutes, and only while at least 30 seconds of it remain. It may reuse what it knows about the installation for less than 30 seconds, so an uninstall or scope change in Shopify works within that time. Every reuse is also compared with the installation in the database, and a difference drops both. A staff-sensitive (`fresh`) request reuses neither.

A request that reuses a check of at least 20 seconds old also starts one new check in the background, so an active session rarely waits for it. A failed background check changes nothing and isn't taken as an uninstall, because Shopify can refuse a token for other reasons. A request past the 30 seconds always checks for itself. Nothing runs without requests.

#### The shop's offline token

The offline token expires and is refreshed. Access and refresh token are stored encrypted, and one claim per shop makes sure that only one process refreshes. A new pair is stored before anyone uses it, also when the claim's lease has run out, because Shopify has already retired the old refresh token.

- **Getting one.** When any staff member who can use the app opens it, a missing token is exchanged, once per shop at a time. It carries the app's scopes, not that person's permissions.
- **An exchange with an unknown result** blocks a new one until five minutes after its lease. After that a new exchange is safe, because it makes Shopify retire the app's other refresh tokens for the store.
- **A final refusal** marks the credential `reauth-required`: the next admin visit exchanges a new one. Final are Shopify's documented `401 invalid_request` and any other 400, 401 or 403 with a readable OAuth error code that isn't about the app's own credentials. An empty or unreadable answer isn't final, because a proxy answers like that for every shop.
- **The fleet guard** prevents a wrong deploy from marking every shop. When at least three shops are refused within 15 minutes, further refusals are held for 15 minutes and then tried again. A shop is held for at most six hours in total; after that its next refusal marks it. An admin visit can always replace a held credential.
- **Other failures.** An answer without a clear cause keeps the claim for 60 seconds, so that Shopify isn't called again at once. Network errors, 429 and 5xx release it immediately.
- **A 401 on a token that should still work** forces one refresh. If the new token is refused as well within an hour, more refreshes can't help, and the credential is treated as refused, through the same guard. A 401 in the last five minutes of that hour doesn't count, because the clocks may differ. So a broken shop costs at most about two forced refreshes, not one per pass of the worker.

#### The Storefront token

Each installation can hold one Storefront API token, sealed on the credential's row. It is only for the check whether a garment is for sale in the buyer's country ([§8.4](#84-acceptance-and-cart-application)).

Web creates it when it is first needed and the scope is granted, at most once per 10 minutes and five times per UTC day. It first looks for a usable token of its own under the title `Insignia Market availability`, and deletes the others, so the shop never reaches Shopify's limit of 100. A token that Shopify rejects is replaced once within that request. Without a token the shop-wide Admin check decides. The token doesn't expire; an uninstall, a new generation and shop erasure remove it.

#### Scopes

| Scope | For |
|---|---|
| `write_products` | Product fields, product status during a publish, and reading products |
| `read_orders` | Recording customized orders |
| `write_cart_transforms`, `write_validations` | Installing both Functions |
| `write_app_proxy` | The storefront's connection to the server |
| `read_publications` | The publication checks around a hold ([§3.1](#31-configuration-and-publication)) |
| `unauthenticated_read_product_listings` | The stock check per country. Until a store's staff approve it, the shop-wide Admin check is used |

There are no optional scopes. Insignia doesn't ask for scopes that write orders, inventory, fulfillment, themes or subscriptions. It doesn't ask for `read_all_orders` either: the normal access covers the last 60 days, which is enough for webhooks and the catch-up read. Later events on an older order therefore depend on the webhook alone, and a refused read never means that the order was deleted. Access to protected customer data is a separate Shopify approval.

### 6.2 Function installation and projections

Create one Insignia Cart Transform and one independent validation using the current handle-based installation APIs. Enable validation explicitly, and once Shopify is ready to run them set both applicable `blockOnFailure` flags (below). Those settings address runtime failures; they do not prove operation-collision safety.

**Fail open until ready (owner decision, 13 December 2026, [#956](https://github.com/Optidigi/insignia/pull/956)).** On a brand-new store Shopify did not run newly created Functions for about 18 minutes, and with `blockOnFailure` every cart on the store failed, plain carts included ([known limit](../delivery/state.md#known-behaviour-limits-and-open-follow-ups)). Ordinary carts must never break, and a customized line must never be sold unprotected.
- **Created early, non-blocking.** A store with neither deployment gets both with `blockOnFailure: false` at the first screen that a staff member who can edit opens: Home while the store has nothing published, or the editor of a product that is not published. So the wait starts, and is said, before any setup work; both ask with an ordinary command, not a read. Creating or saving a product draft, opening the publish review of a product that is not published and the first publish do the same if that did not succeed. All but the publish may run on a recently exchanged online grant and installation observation, so before anything is created they confirm the same staff member with a fresh online exchange and installation read, as a publish does. A check that creates nothing never pays for that. After a check that stopped or could not read the store, these early checks pause for a minute for that store, so opening or returning to a screen does not repeat failing writes; a publish always checks at once. A store that lists another app's cart transform or validation is left to the owner before any confirmation or write, and only a publish checks it again. No other path creates them.
- **Half-finished creation.** One non-blocking deployment of ours with the other missing, as an interrupted creation leaves it, is completed the same way: the missing one is created non-blocking, at a draft write or a publish. Ordinary carts then work even while Shopify cannot run the Functions.
- **No customized line meanwhile.** A deployment without `blockOnFailure` reads as `non_blocking`, never `present`. The release verifier, signing readiness, activation and checkout admission still require `present` for both, so nothing is published, signed or admitted. The publish is refused with `STORE_PREPARING` and no effect, and the admin shows that the store is getting ready, why (Shopify needs some time to start Insignia in the cart and checkout) and from what local time it can publish again (the latest `createdAt` plus the wait). Before any publish, Home and the product editor say the same in an info notice while the wait runs, and nothing once it has passed or the Functions block. Their reads take that time from the Function checks this process already made (no Shopify read). When creation starts, a provisional time (start plus the wait plus five minutes, so never earlier than the real one) stands until creation reads back `createdAt`; a creation that stops leaves none. The editor's status read picks it up within about 30 seconds of the first draft save, without a reload. A restart forgets it until one of those screens or writes checks the store again. While the wait runs the product editor's Publish still opens its review, so the merchant can see what is left to set up. The review shows the local time with its time zone above that list, and its confirmation is disabled. The review of a product that is not published asks for the wait when it opens, including the time during which fields of an earlier installation are still being removed from that product; its confirmation waits for that answer. A failed check says nothing, because the publish itself is still refused.
- **Readiness is a wait.** Shopify offers no signal that a deployment runs: there is no API for Function runs, and a plain cart's runs have no visible output. Blocking is therefore turned on once every non-blocking deployment's Shopify `createdAt` is at least 30 minutes old (`FUNCTION_BLOCKING_WAIT_MS`), so the wait runs from the newest one and a deployment that completes a half-finished creation gets its full wait. Three fresh staging stores, measured on 13 December 2026:
  - `insignia-review-fresh-1213`: carts failed for about 18 minutes; the first Function run came at 17:02:17 after the 16:44:27 publish.
  - `insignia-fnwindow-1213` (EUR): the Functions ran 6 seconds after the publish; no failure in 41 minutes.
  - `insignia-fnusd-1213` (USD): carts failed from 18:28:56.658 until the first Function run at 18:40:27.5, about 11.5 minutes. The failures ended in the second the Functions first ran, and Shopify logged no Function run during the window.

  So the window happens on some new stores, ends when Shopify first runs the Functions, and lasted at most about 18 minutes. 30 minutes is about 1.7 times that. The wait is re-checked from Shopify's own timestamps on every pass, so it survives restarts.
- **Promotion.** The next publish after the wait promotes, by staff with the same online authority that created the deployments (§6.1: the offline token makes no Function change). Each write is preceded by a fresh read and followed by an exact readback:
  1. `validationUpdate` sends title, `enable: true` and `blockOnFailure: true`, because omitted fields default to false.
  2. Neither API 2026-07 nor 2026-10 has `cartTransformUpdate` (§6.10), so the transform is replaced: `cartTransformDelete`, then `cartTransformCreate(blockOnFailure: true)`. The deployment ID changes. The Function ID, which release records and the verifier compare, does not.

  A publish whose creation or promotion stops part-way is refused with `STORE_SETUP_INTERRUPTED` and no effect; the admin asks the merchant to publish again, which resumes from what the store shows. The publish then verifies as before.
- **Which stores change.** Promotion acts on the deployments the store lists, whatever its age, not only on new stores:
  - Any of our deployments that reads `non_blocking` with a `createdAt` older than the wait gets blocking turned on, on an existing store too.
  - Our blocking validation without a transform gets a blocking transform. A promotion stopped between delete and create leaves this state, but it applies to any store.
  - Deployments that already block are never changed or downgraded. Any other partial, duplicate or foreign state stays an owner action.
- **No background promotion.** Promotion waits for the merchant's next publish. The offline token makes no Function change (§6.1).
- **Residual risk.** Ordinary carts are safe during the window only because the deployments do not block. The wait is evidence-based, not a proof that Shopify runs the Functions: if Shopify has not run them when blocking is turned on, every cart on the store fails as before until it does. The replaced transform is assumed to run at once on a store whose Functions have already run, as a new validation did.

Shop/product app-owned projections contain only what Functions need: installation generation, public key registry, epoch, protocol support, and required/optional product policy. No private keys, buyer artwork, detailed rules or quote JSON. Both Functions must read a compatible configuration version. Shopify is not a second quote database. App-controlled publication must preserve recognizable management evidence during an interrupted required-policy transition; a partial or malformed state remains detectable and rejects, rather than becoming optional by default. Option A accepts unexpected joint loss or coherent rollback of all trusted evidence *outside* the supported publication contract as a residual incident, not as normal publisher behavior.

Publication sequencing favors safe denial over transient unsigned required purchases. A mutation acknowledgement and exact Admin readback establish only their respective facts; one sampled Function invocation, repeated Admin reads or a fixed delay do not prove that every future Function input has the new revision. For stricter transitions, account for the previous effective policy and in-flight carts before exposing a product or enabling new quote issuance. If the needed activation/availability precondition is unverified, retain an explicit activation-pending state and the prior effective policy. Any temporary change to product availability is a separate, merchant-facing operation requiring its own reviewed precondition and effect; it is not automatic archival permission. Billing cancellation/downgrade never clears required flags or keys merely to ease checkout.

There is no generic Cart Transform fallback or separate Lean Plus branch. Retain and qualify the non-Plus G1 route: expand to one child with the same real variant, child quantity one relative to its parent, and the authorized fixed unit price. The child carries the 23-character `_insignia_ref_v3` reference (set and line index); order reading takes the full carrier from the parent line-item group and requires the reference to match. Beside it the child shows the line's [readable label](CART-LINE-V3.md#readable-label), when it has a usable one. A failed G1 reopens that mechanism instead of enabling fee products behind the scenes.

A v3 restoration claim may be rearmed only from a durable, bound **NOT_DISPATCHED** receipt: no acknowledgement/compensation, exact held product/scope/operation and matching snapshot. Atomically consume the stored receipt's canonical digest into the claim before issuing one local dispatch capability; the same receipt cannot grant another attempt, including with a frozen clock or crash after consumption. Keep all fresh release/projection/key/identity/snapshot/expiry checks at dispatch. The adapter can release its physical-attempt slot only for proved pre-fetch non-dispatch, never clear expired-port quarantine. Readback, timeout, an ambiguous/acknowledged outcome or a claim-owning failure without a new settled outcome cannot authorize replay. Schema51 archives each original claim/receipt and consumed claim in an owner-triggered append-only audit, without granting runtime direct DML. Historical financial and publication evidence remains immutable.

**Abandoned pre-activation hold (owner decisions, 14 November 2026).** A first publication or mode change that holds the product and then stops before activation must not leave the product offline indefinitely. [Publication flow](publication-flow.md) shows every state, who moves it and what follows a crash.
- **Evidence.** A committed phase `prepared` proves that no product-level registration or policy write was dispatched: those writes run only from a committed later phase, and phases never move back. The only write possible at `prepared` is the shop-wide `public_config` key registry. It is built from the current database keys and written by compare-and-set, so it cannot roll back a newer registry. The restore never touches it, so its state is identical before and after the restore. The Functions classify the restored product from its unchanged product fields and unchanged installation generation, so a landed `public_config` cannot change that product's plain or signed behavior. Retry counts, versions and unchanged provider state add nothing to this proof.
- **Eligible.** After a quiet period with no publication or activation activity (default 10 minutes, configurable from 5 minutes to 24 hours), an operation qualifies only if all of these hold under the locks below:
  - the committed phase is `prepared`;
  - the operation is `requested` and current for an active installation;
  - activation is `HELD` with no evidence, and the hold is v3 with an owned `held` receipt and no restoration claim or receipt;
  - a fresh product read equals the owned held snapshot. A throttled or failed read, or one that observed nothing, skips the operation until a later pass; only an observed different product state is flagged.

  `ACQUISITION_PENDING` never qualifies. The quiet period avoids interrupting a live request; it is not part of the proof.
- **Claim, restore, finalize.** These are three transactions, each locking shop, installation, config, operation, progress and activation rows in that order.
  - The first rechecks eligibility and commits a one-use claim (`HELD → ABANDON_CLAIMED`, with the standard v3 restoration claim) before any provider write.
  - While the claim exists, the operation and progress rows are frozen. Publication and activation return a terminal abandoned result before their other fences and without provider IO.
  - The second rechecks the claim, phase, status and installation, then runs the unchanged v3 restore contract with a port created for this product only: exact owned-held readback before the write, one status-only update to the original state, qualified acknowledgement plus exact original readback, at most one compensating re-hold, no replay after a timeout or acknowledgement. It commits the receipt and outcome together. Function release and projection readiness are not required, because the product returns to its prior state under the prior effective policy.
  - The third, idempotent, sets progress `abandoned`, fails the operation (`publication-abandoned`), records its availability disposition and clears the current-publication pointer, exactly as an operator resolution does. The next publication is then allowed.
- **Other outcomes.** A pre-write read failure is a proved `NOT_DISPATCHED` with no current snapshot. For both abandonment and post-activation restoration claims it may be rearmed exactly once under the receipt-digest rule above. The rule accepts that receipt because the rearmed restore observes the product again in its own step and requires the owned held snapshot before any write (its pre-write read, or under §3.1 read reuse the observation just before it). A second such failure goes to `OPERATOR_HOLD`.
  - Nothing unproven is retried. These become `OPERATOR_HOLD`, with reasons in the warn log and audit: a timed-out, ambiguous or conflicting abandonment restore; a claim past its bound without a settled receipt, with an unclear one, or with a used no-dispatch receipt and nothing newer; a quiet operation that is past `prepared`, in `ACQUISITION_PENDING` or has an unowned hold; an activated publication whose restore was never claimed or proved it sent nothing; and, once a newer installation is active, every unfinished hold of an older one. The last two are flagged without reading or writing Shopify: the worker never restores them. The stops this does not reach are [known gaps](publication-flow.md#known-gaps). A `WAITING_RELEASE` that carries an owned hold may be waiting for a Function release deploy, so it is flagged only after a separate 24-hour bound. The same bound applies to an activated publication whose restore was never claimed or whose no-dispatch receipt is unused, because its own request can still finish it.
- **Enforcement and audit.** Database triggers enforce the freeze and every new transition. The only locking cross-row read is the claim transition's, selected by a `WHEN` clause and taken in the lock order above; the freeze rule is a plain read, because every writer of those rows holds the shop lock. The schema-owner trigger archives each claim, receipt, outcome and flag in an append-only audit keyed by activation version, without runtime direct DML.
- **Unprepared request (17 November 2026).** A committed publish command whose operation was never prepared wrote nothing to Shopify and took no hold. Only its own idempotency key resumes it; any tab with edit permission can send it again (**Continuing a stopped publish**, §7.1). Ten minutes after its request, measured by the database clock alone, it is abandoned without any write: the editor shows it as `ABANDONED_RESTORED` with Publish enabled, its key answers with that state instead of resuming, and the next publish request (any draft version) supersedes it with a new revision. Preparation rechecks, under the config row lock, that the current-publication pointer still names its revision, so a superseded request never prepares later. A fresher unprepared request may still be running and keeps blocking other requests. An earlier generation's request never resumes and never blocks (§5.5).
- **Operator path (part A).** An owner-run server command inspects, restores or resolves one shop and config ([runbook](../../deployment/m5-runtime/README.md#release-a-held-product)). `restore` requires a matching, recent inspection digest and refuses if product registration or policy differs from the prior state. Its `OPERATOR_HOLD → ABANDON_CLAIMED` claim (`SETTLED_BY_TRUSTED_OPERATOR`) is possible only through a schema-owner function that only the operator role can execute; a security-invoker trigger enforces this. `resolve` records the existing observation-only resolution: Shopify shows the exact original state, or answers that this shop has no such product. A failed or unclear read is neither. The command adds no state, and every run is audited.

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

**Uninstall** is proven by a private webhook address that belongs to one installation generation. A general `app/uninstalled` alone never ends an installation. See [lifecycle operations](../../deployment/lifecycle/README.md) and [shop erasure](shop-erasure-reinstalled-shops.md).

**An event is a reason to read the order,** never the truth itself, so late or repeated events can't undo newer facts. A read takes every page of lines and refunds.

**Recording orders:**
- An order is recorded at creation, matched to its signed set by the signature, the line's membership and the real product, variant and price. If Shopify gives no country, that is recorded as unknown beside the signed country. Another country or Market is fine; the currency must match. For a [set without base prices](CART-LINE-V3.md#sets-without-base-prices) all three must match.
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

Shopify's managed pricing holds the prices and listing texts. The repository holds which plan has which features ([entitlement policy](../../deployment/m8-journey/monthly-plan-entitlement-policy-candidate.json)) and the shown names and prices ([Billing reader](../../apps/web/src/server/admin/billing.ts)), so a new price must change in both places ([rollout](../../deployment/m8-journey/monthly-plan-rollout.md)). The merchant changes plan on Shopify's own page, opened from Settings → Billing. The current subscription counts until Shopify says that the change is effective; coming back from that page proves nothing. An older contract, such as a yearly one, keeps its terms.

The server enforces the plan at publishing, new quotes, acceptance and renewal. Copying a setup and batch exports are conveniences that only the admin's screens limit. Signed carts, orders and stored artwork keep working after a plan change.

#### Plans with a limited number of products

A plan can include a limited number of customizable products (`includedProducts`; Free has one). One server function says which products are included, for the Designer, prices, publishing and the admin. It uses the same subscription answer as the check itself: no answer from Shopify never counts as a smaller plan or as none, and never changes a choice.

- **The choice** is stored per installation and per number of products, so a choice for a later plan changes nothing now, and returning to a bigger plan sells everything again without publishing. Once every published product fits and no smaller plan is coming, earlier choices are over.
- **Without a choice** the first publishes take the places. If published products are left over while there is room, the best sellers stay: most orders in the last 30 days (test orders count, cancelled ones don't), then most items, then published first, then product number. The result is stored once and doesn't follow later sales.
- **One lock.** A publish takes its place under the shop's lock, so two publishes never take the last one.
- **What holds no place:** a product deleted in Shopify, and one whose customization was taken off, once nothing of it is running. This is worked out on every read. A failed product read keeps the place. The next publish that needs the place of a deleted product takes it over and marks that product.
- **When every place is taken,** publishing another product is refused with its own reason, `FREE_PRODUCT_TAKEN`.

**What the merchant sees.** Home and Products show one message while the plan leaves published products out: before a smaller plan starts, with the day in the store's time zone, and afterwards until the store owner has chosen, or again when a chosen product was deleted or taken off. Without a plan it offers one. When everything fits, or Shopify didn't answer, nothing is shown. The Products list says "Stays available", "Available until" with the day, or "Unavailable".

**Choosing.** One window lists the published products, best sellers first, with a search over all. It opens from the message, from a selection on Products, and from the publish dialog when the plan is full, with the editor's product in it. Only the store owner can choose; other staff can read it. A save names the choice it started from, so a choice made meanwhile is never overwritten.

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

Shopify's Partner API can return an ended trial beside the current billing cycle, although its documentation excludes that. Insignia accepts this shape only when `trialEnd ≤ cycleStart ≤ observedAt ≤ now < cycleEnd`. Overlapping or future trials, expired cycles, unknown plans, extra items and other billing periods stay refused. Billing shows a trial only while it runs. The [recorded answer](../../packages/shopify/fixtures/partner-subscription/expired-trial-current-cycle.json) is a test fixture.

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

**Publish deadline.** A publish runs with the rights of the staff member who sent it: a valid session token and a fresh online exchange. It may then use up to 60 seconds after it was accepted, also when the 60-second session token has ended meanwhile, and stops at the latest 30 seconds before the online grant ends. After the deadline no new Shopify write or activation starts. Accepted trade-off: someone who loses access during a publish can still finish that one, unless Shopify revokes the grant itself.

A step starts only with at least 15 seconds left (`PUBLICATION_STEP_MARGIN_MS`). A store's first signing key also needs 15 seconds of the session token itself.

**Resend.** When too little time is left, the publish stops between two stored steps and answers `202 {kind:'resend', minimumValidityMs}`, with the `revisionId` once the publish is recorded. The editor sends exactly the same request again, with the same key and a new token, at most three times, and then offers Retry. A resend checks the person's rights again, continues from the stored state and never repeats a write whose result is unknown. Any staff member who can edit may send it. After a reinstall it is refused with 403.

**When web stops,** running publishes finish first, for at most 35 seconds. A publish that arrives meanwhile starts nothing and gets `resend` with `retryAfterMs` (20 seconds), so the next container takes it ([publication flow](publication-flow.md#when-web-stops)).

**Continuing a stopped publish.** Any staff member who can edit can continue it from any tab.
- The editor learns the publish's request key, the draft version it was sent for, and whether it is quiet: nothing recorded for one minute.
- Until it is quiet, other tabs show its progress. Then they offer **Continue publication**; staff who can only read see that it stopped. The tab that sent it keeps its own Retry. Nothing is offered while a product is being put back or when support holds the publish.
- It is always a click, because it can take a product offline or put it live.
- It sends the original request. A newer draft isn't published and unsaved edits stay.
- A refusal is shown with its reason beside the offer, because most can pass. Only one that needs a reload or support replaces the offer.
- Two tabs that continue together send each status write once.

**Reading ahead.** While the online exchange runs, a publish already starts reads that change nothing: the subscription, and the first photos for the preview. They are used only when the exchange confirms the same person with edit rights, and only for the same shop, installation, product and draft version. A subscription read is used for at most 30 seconds. The order of effects and refusals doesn't change because of them, but a refusal can wait up to about 13 seconds for a read that can't be cut short. A read-ahead never makes another photo inspection fail as busy.

**Saving and publishing in the editor.** Publish sends the save and then the publish, without a read between them. The save asks for the saved view (`X-Insignia-Save-Result: view`), and the editor checks that view before it publishes: the draft version, the stored setup, whether publishing is allowed and any hold. Only the answer `202 {kind:'accepted', state:'ACTIVE', revisionId}` settles the publish at once, because the server gives it only when that revision is live. After any other answer the editor reads the state first, so it never shows Published too early.

**Timing log.** A publish logs count, total and longest time per kind of Shopify call, and nothing else about the calls.

**Publish release refresh (owner decision 3, 24 November 2026).** While a publish request is in progress, the server keeps the shop's trusted release record fresh in the background with a separate instance of the buyer path's refresher (§8.4, owner decisions of 10 November 2026), with its own per-shop state and its own timing: at most one start per shop per 15 seconds, single-flight with the publish's own reads, asking once the record is 17 seconds into its attested life (the buyer path keeps 25 and 22 seconds); a record still fresh when the publish begins is first refreshed at that age.

A record's attested life starts at the earlier of its `observedAt` and its attested expiry less 30 seconds, and the refresh is timed from that start, as the steps' lead (below) is checked against the expiry. Since the verifier became per-shop only (§8.4, 1 December 2026) both are the store's Function observation; records from the earlier verifier attested expiry from their earliest observation (Functions before the closing Active observation), so they could expire before 30 seconds after their `observedAt`. The 17 seconds are the 23 seconds at which steps stop reusing a record (below) less a 6-second collection, the upper end of measured collection time, so a new record lands before steps need it; the 15-second interval is shorter than that ask, so the next refresh of a long publish is timed by the record's age, and it still limits a failing collector to one start per 15 seconds.

The refresh runs under the authority of a publish still in progress: its deadline and its online staff grant. No refresh starts after the last publish for the shop has ended; a refresh already started then may still dispatch its collection, bounded by that publish's deadline. A due refresh that finds no publish in progress starts nothing and does not use up the interval. It is a hint only: preparation and each publication or activation advance still check their own record under the exact 30-second freshness, join an in-flight collection or collect synchronously, and fail closed without one; the write gate still uses that step's own evidence.

**Step release lead (owner approval, 25 November 2026):** a step reuses a stored record only while it stays fresh for another 7 seconds (`PUBLICATION_STEP_RELEASE_LEAD_MS`), the step's write budget: the largest advance was 13 serial Admin calls, about 4.6 seconds at production's measured 350 ms a call; since #656 slice O1 it is 8 serial rounds, since slice O2 4, and since slice O4 5 (the step that commits the hold intent also acquires the hold: the first snapshot's two documents, then the acquisition's pre-write read, write and readback), the bound the latency test enforces. A record that would lapse sooner counts as missing, so the step joins an in-flight collection or collects before it writes, and a record cannot lapse between a step's release check and its writes unless the step outruns its budget. This is a stricter reuse condition on top of the unchanged 30-second bound and attested expiry, below the release verifier's 13-second reuse lead so a record the verifier hands back also satisfies it.

Precisely: no step waits for a collection when the publish begins on a record at most 17 seconds into its attested life and every collection lands within 6 seconds of its start (each new record's life starts after its collection does, so this holds for every later refresh). A publish that begins on an older record refreshes at once, and only a step that starts before that first collection lands can wait for it, at most for the rest of that collection. A collection slower than 6 seconds makes a step that starts in its last part wait for the remainder; no write is refused either way.

A step that joined a collection it did not start, which ended without a record (stopped, uncertain or a failed transport), collects once on its own while its deadline allows, still single-flight per shop, and fails closed if that also yields nothing. A step that joins a background collection emits no `release-collect` timing span; its wait shows only in the enclosing span (`preparation`, or the advance's `release-check`). The step margin, resend validity and hold-safety checks are unchanged. `INSIGNIA_PUBLICATION_RELEASE_REFRESH=0` switches the refresh off.

### 7.2 Screens and use cases

**Product setup.** One setup per product: methods, placements, sizes, prices, photos, positions and whether artwork may come later. The price table has one final amount per choice; empty means not available and zero is a price. A setup can be copied to another product (Pro), as an independent draft without a link. Starting a draft changes nothing for shoppers; after the first publication the product requires customization.

**Publishing.** Save, check, preview, publish. A stale editor gets a conflict (409), never a silent overwrite. While an abandoned publish is put back the editor says so, and then "Publishing didn't finish; your product is back as it was. Publish again." A hold that needs the operator says that the product may be unavailable and needs Insignia's support.

**Orders.** The list shows the artwork status, Shopify's own shipping status in Shopify's words, and Shopify's current total after an edit. Without an answer from Shopify the shipping status stays empty and the recorded total is shown. The order page shows the original total and names it so.
- Orders of an earlier installation of the same shop work like the current ones while their designs are kept, but have no customer upload link.
- An order whose designs were deleted because of an uninstall says so. Designs deleted for privacy or by age keep the general text.
- The page reads the order again every minute while its tab is visible, and at once when the merchant comes back. News waits while a window or an upload is open, but deleted artwork disappears at once and lost access hides the order. Names and the time zone stay as last known. Only after three failed reads in a row does it say that it is behind and offer **Try again**.
- If a webhook is lost, the worker's read of changed orders every 5 minutes finds the change.

**Card on Shopify's order page** (`extensions/insignia-order-card`). It shows the first three designs with photo, the quantity without refunded or removed units, and per placement the logo, name, method and size, in the words of our own order page, with **Open in Insignia**. It never shows customer data or the order note. It reads one route, `GET /api/purchases/v1/order-card/{Shopify order number ID}`, with the same rights as the order page; only this route answers Shopify's extension origin. An order that isn't recorded yet but has `_insignia_` properties says that it isn't ready. An order that needs review says so without designs. An unknown order gives 404. Each store adds and pins the card itself; Shopify shows it on desktop only and cuts it at about 300 pixels with "Show more".

**Billing and settings.** The current contract, its dates and the technical limits, with a button to Shopify's own plan page. There is no usage screen.

**Narrow screens.** Where the Orders or Products table is at most 760 px wide, each order or product is a block that never scrolls sideways, and an order's artwork status is its first label.

### 7.3 Admin behavior that spans screens

The [frontend ownership map](../../frontend/README.md) shows which component belongs to which screen.

**Home** shows the setup guide and order statistics of 30 days. It has one red message when shoppers can't customize: a product is live, the installation's first one went live more than a day ago, and Shopify surely reports both the app embed and the manual block off in the published theme. An unclear answer never shows it, and without a plan only the plan message shows.

**App permissions** in Settings is listed only while one is missing that the merchant can allow. **Customer texts** in Settings are saved at once, apart from publishing products. **Turning Insignia on** in the theme is the merchant's own step and publishes no theme. **`/admin/signing`** is for the operator and answers 404 where the deployment has no signing owner.

**Requests.** The browser never decides the tenant, the staff member or a private file name. The server derives production data and prices itself instead of trusting what the page sends. A 401 is tried once more with a fresh token. A failure without an answer is held back for up to 5 seconds while the page is leaving, because a navigation cancels its requests.

**Saving.** Leaving or discarding with unsaved work asks first. A save whose result is unknown stays tied to its exact request until that is settled, and discarding can't clear it. Version checks and idempotency keys keep this right across reloads, conflicts and lost answers.

**Look.** New ordinary controls use Polaris. The approved editor, table and chart controls keep their own HTML. The storefront and Designer never import Polaris.

**Known limit.** Two clicks in Shopify's app menu within about 0.3 seconds can leave the app on the first page, because Shopify sends the second navigation while the page is changing. Clicking again repairs it.

## 8. Storefront

The [Designer README](../../frontend/designer/README.md) owns the parts, the ports, the frame and how the screen adapts. The [theme extension's README](../../extensions/insignia-theme/README.md) owns the blocks and their settings.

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
- **Load failure:** a product that requires customization keeps the theme's purchase controls hidden. The button then says "Customization unavailable", except when the first script itself didn't load: then Customize does nothing.

**The manual block** renders its button in Liquid in its final form, so it doesn't shift when the script arrives. With the embed on as well, the embed can restyle the button like the theme's own and hides the purchase controls; a Liquid rule already hides them before the first paint. That rule covers only certain cases (this product's own form, outside quick add and dialogs, with a visible manual button), and the script decides once it runs.

Several product sections, and sections that the theme editor replaces, get one set of handlers each. The cart address and proxy path come from Shopify and the settings, never hardcoded.

#### Closing the Designer

Escape does exactly what Close does. An open dialog closes first. An edited design asks "Close without adding to cart?" ("Close without updating your cart?" for an item from the cart), with the focus on Keep customizing. An unedited design closes, as does a new design without artwork: that isn't saved but stays until the page is left. The focus returns, the page behind doesn't scroll, and errors are announced.

**Browser Back** does what Escape does. The page holds one extra history entry while the Designer, its loader, a refusal or the repair view is shown. Without unsaved work the first Back closes and the second leaves. With unsaved work Back asks, and a second Back closes that question and keeps the design. Closing another way removes the entry.
- A browser may skip an entry that was added without a click in between, so repeated Back can still leave the page. If Safari refuses the entry, Back leaves the page.
- Closing goes through `history.back()`, so the theme's `popstate` listeners may run, with the state from when the Designer opened. A theme that reloads on every `popstate` does so. The saved draft is then offered again.

#### In the Designer

**Start.** A new design starts with the variant and quantity from the product form: 1 when the theme has no readable quantity, 0 when no variant is chosen or it isn't for sale. The quantity stays within the theme's `min` and `max`. Until the buyer changes it, it isn't unsaved work, follows the product page, and moves along to another colour. A resumed design or one from the cart keeps its own quantities.

**Sold out in Quantities.** A choice says **Sold out** only when Shopify reports the variant unavailable for the whole store. One that only the theme reports as unavailable may just not be offered in this Market: it shows a dash, or "Unavailable" in the short list. A combination that doesn't exist shows a dash.

**Cart limit in Quantities.** From 28 of the 32 lines on, Quantities says how many are used: the lines of other designs in the cart plus each option with a quantity. It never blocks a step.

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

**Items that can't be ordered anymore** are the exception: only the cart page has a notice, with **Remove it** ([§8.3](#cart-items-that-cant-stay)). Their rows say **Can't be ordered anymore** without a link, but only when the theme writes Shopify's key of the line in the row, as Dawn and Horizon do.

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
| More than 32 customized lines or 10,000 garments, or 200 cart lines in total | 422 | `CAPACITY_EXCEEDED`; reason `CART_LINES` for the last |
| Too many uploads by this owner | 429 + `Retry-After` | `RATE_LIMITED` |
| More than 60 writes a minute in this session | 429 | `RATE_LIMITED` |
| A lifetime limit of this session ([§8.2](#82-state-model)) | 429 | `RATE_LIMITED`, reason `SESSION_QUOTA` |
| Too many sessions for this visitor | 429 + `Retry-After` | `SESSION_RATE_LIMITED` |
| Temporary: a lock wait of 2 seconds, the shop's day changed while signing, release evidence that ran out before signing, Shopify throttling, 5xx, timeout or network failure, or prices that show different rates | 409 + `Retry-After` | `BUSY` with `retryable: true` |
| Anything else: missing Shopify permission, malformed answer, database time limit, shop-wide artwork ceiling | 503 | `UNAVAILABLE` |

**Retries.** Only `BUSY` says that the same request may be repeated. The storefront repeats an acceptance by itself at most twice, after `Retry-After` limited to 1 to 10 seconds, plus a little chance. Uploads and a failed draft save have their own rules; no other buyer request is repeated by itself.

**Logging.** Refusals that the buyer can act on are logged at info, `BUSY` at warn with its cause, and only 503 as an error. A 503 for release evidence names whether the evidence didn't match, was missing or couldn't be read.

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
| Shopify refused the cart change | Shopify's explanation, or a text about stock or a neutral one | Retry, with a new quote |
| Shopify refused and Insignia undid a part of the change, or couldn't confirm the change and undid it | Our own text: not enough stock and nothing was added, or we couldn't confirm the update and undid it | Retry, with a new quote |
| `CAPACITY_EXCEEDED` | 32 lines or 10,000 items, or too many cart lines | Edit quantities |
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
- Taken off counts only when the live publication is `optional` and no publish, take-off or hold of the product is open. It is decided per line, from the set that signed that line.
- Two sets of one session are an interrupted update: the newest counts, so quantities don't double.
- What the browser learns from Shopify (sold out, no price here) also makes an item leave. If the cart changed after Review, Review shows the new terms first.
- After a confirmed Add, the first view of the cart page in that tab says once what left: "Blue shirt was removed from your cart. It can't be ordered anymore." or "2 items were removed from your cart. They can't be ordered anymore." The Designer itself says nothing about other items. A notice that needs the buyer goes first.
- A failed read removes nothing.
- An edited item that has left the cart is added as a new one. A quantity changed in the cart is followed, unless the buyer changed it in the Designer too.
- While `gone` items are in the cart, only the cart page talks about them: "One customized item can't be ordered anymore." with **Remove it**, which asks the server again and takes out only those lines. With a session the page asks the server once per state of the cart, and again after Back from checkout. Without one it counts only lines whose signed days are over in every time zone.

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

**Reads first, then the lock.** Acceptance reads Shopify once before it locks the shop: subscription, shop, prices, stock, public configuration, Functions and release evidence. Inside the lock it checks only stored facts (installation, epoch, live publication, key, artwork) and whether the reads are still fresh, and then signs. A change in Shopify in the seconds between is accepted; a change in the database is not. No request to Shopify runs inside the lock. Renewal works the same way on the original accepted request; everything except country and Market must still match.

**Waiting for the lock** takes at most 2 seconds, for every buyer request that needs it. After that the answer is 409 `BUSY` with `Retry-After`, and nothing was stored.

**A quote only shows prices,** so it skips the checks of release evidence and Functions; accepting and renewing never do. The rules for that evidence:

- The trusted release record keeps its exact 30-second freshness, applied at the signing instant; it is not widened. While buyers are active (a proposal was created in the last five minutes; owner decision, 11 November 2026, replacing two minutes), the server refreshes that record in the background, at most once per shop per 25 seconds and single-flight with acceptance, so acceptance usually finds a fresh record. Acceptance that still finds it stale collects synchronously and fails closed without one. The release verifier reuses a stored record only while it stays fresh for another 13 seconds (`RELEASE_REFRESH_LEAD_MS`; 8 seconds until 25 November 2026); otherwise it collects. This is a stricter reuse condition and widens no freshness window: the buyer refresh asks once the record is 22 seconds old and the publish refresh (§7.1) at 17 seconds, so each gets a new record instead of the one about to lapse (#345). Evidence that was fresh when read but lapsed before the signing instant, and otherwise passes the signing check, fails as retryable `BUSY` (§8.3).
- **Release verifier scope (owner decision, 1 December 2026).** The release verifier checks one store, with that store's own offline token: the app installation (`currentAppInstallation { app { id apiKey } accessScopes }`) must be the selected release profile's app with exactly its reviewed scopes (reviewed optional scopes may be absent or left over); the store's owned Functions (`shopifyFunctions`, `cartTransforms`, `validations`) must be the profile's handles, API type and version, with an observed input query equal to the profile's, each deployed once with `blockOnFailure` (and the validation enabled); and the tenant's installation generation and authorization must not change during the collection.
  - It then appends the trusted release record (same shape and `RELEASE_BOUND` label as before; `activeAppVersionRef` is the profile's version label), which expires 30 seconds after that store observation and without which nothing is signed. It does not read which app version is Active app-wide, the app's version list or its released modules (the App Management API through a Shopify CLI developer session). Which version runs is governed by process: releases are made only by the owner, a partner or an agent on their behalf; CI catches broken code; main deploys to staging, which catches the rest before a manual promote to production. The verifier therefore needs no developer login.
  - Before each collection the verifier inspects every collection in its journal that is not yet proven settled and refuses to collect past an unresolved or ambiguous append. Proven settled collections are moved, never deleted, to the journal's `settled/` subdirectory, so this check does not grow with history (#656; layout and timing log in the [verifier README](../../deployment/release-verifier/README.md#journals)).

**The subscription** read is reused for 60 seconds, so a merchant who cancels can get new quotes for that long. When Shopify doesn't answer, the last good answer counts as [§6.7](#67-trial-inactive-contract-and-historical-access) says; it is kept in memory per web process, for at most 1,024 shops. "Shop not found" is an answer. A refused Partner token is not.

**Old provisional sets.** No release makes provisional sets for EUR stores anymore. A stored one keeps its end time: after it, accept and renew answer `422 UNSUPPORTED_MARKET` without signed lines.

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
- `cart/add.js` checks the stock and leaves other lines alone. It can add a part and still answer 422.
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

[`packages/database/migrations`](../../packages/database/migrations) owns the tables and [its README](../../packages/database/README.md) the way to change them. Whatever their shape:

- **Tenants.** Every tenant table has `shop_id`, and foreign keys prevent links across shops. There is no schema or database per merchant.
- **Installations.** A shop has one identity and a generation per installation, of which at most one is active.
- **Secrets** are stored only encrypted, with the version of their wrapping key. Buyer sessions are stored as a hash with an end.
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

**The outbox has no dispatcher.** `outbox_events` holds only `publication.requested` and `m5.publication.intent`, as a record of a publish that the request itself drives. The rows stay `pending` on purpose. Each worker pass erases the payload of up to 100 rows whose `purge_after` has passed, and keeps the row. Monitoring counts an event type as stalled only when a dispatcher claims it.

### 10.4 Retention and erasure

| Data | Kept for |
|---|---|
| Buyer artwork and design details, always | At most six calendar months from the upload. Using it again doesn't extend that |
| Upload address | 10 minutes |
| Unfinished upload | 24 hours |
| Drafts and artwork that nobody ordered | 7 days |
| A design that was added to a cart, with its artwork | 90 days, because a company's draft order can be approved weeks later. An order on the last day still leaves about three months to make it |
| Database backups | Encrypted, seven days, and never past the deadlines of what is in them |

- A signed offer never outlives its artwork. When the artwork ends too soon, the buyer uploads it again or, where allowed, chooses to send it later.
- Merchants see a warning 30 and 7 days before artwork is deleted, and can download it. The order page says it once, with the first day a file is deleted. An unfinished order doesn't delay the deletion.
- Deleting covers previews, thumbnails, quotes, design payloads and jobs, not only the original. File names and hashes can be personal data too.
- Buyers' artwork is never relabelled as merchant photos to keep it longer.

**A customer's erasure request** finds data through the order. Until there is an order nothing links a design to a customer, so it goes at its own deadline. Insignia doesn't ask for an extra email address just to be able to delete.

**After an uninstall** no request of the shop is served and no file link is made; a link from just before works for at most five minutes. Designs, artwork and photos of orders are kept for a merchant who reinstalls, until Shopify's `shop/redact` arrives, the shop has been uninstalled for 72 hours, or their own deadline, whichever is first. A design that was added to a cart counts as one of an order. Other shoppers' uploads, drafts, sessions, quotes and upload links go at once. A product's setup stays until the shop is erased, and its uploaded photos no longer than 30 days. [Shop erasure](shop-erasure-reinstalled-shops.md) owns the exact rules, and what erases which installation.

**Erasure can be repeated** in the database and in R2 without harm. Sessions of an ended installation can't be used from that moment and are deleted in small steps. A restored backup stays closed until every erasure and deadline since then was applied again.

**Visitor addresses.** The limit of 60 new sessions an hour per visitor uses only the last entry of `X-Insignia-Client-Chain`. A Cloudflare rule sets that header from what Shopify's proxy sent, and removes any copy from the client. IPv6 counts per /64. Only a keyed hash is stored per shop, with the times of the last hour; the row goes one hour after its last session. The address itself is never stored, logged or shown. Without a trusted address there is no limit per visitor, but the shop's ceilings still apply.

## 11. Worker and job method

Three things do the background work:

- **Two queues,** for Shopify webhooks and offline-token refreshes; [`queue-contract.ts`](../../apps/worker/src/queue-contract.ts) holds their policy.
- **The reconciliation loop** ([`reconciliation.ts`](../../apps/worker/src/reconciliation.ts)), every 30 seconds: maintenance, order recovery and discovery, and the check for deleted products, each as its own pass.
- **The artwork inspector** on the host ([`artwork-main.ts`](../../apps/worker/src/artwork-main.ts)), apart from the rest so that uploads never delay orders.

Web itself reconciles the subscription, the Functions and the installation when a request needs them.

| Work | Counts once per | When it fails |
|---|---|---|
| Webhook | Delivery and the facts in it | Temporary failures are retried; malformed input is kept as a failure |
| Reading an order | Shop, order and its version | Retried on throttling and network errors; an incomplete match stays a visible exception |
| Artwork inspection | Artwork revision and inspection version | Only storage failures are retried; a bad file is refused for good; a hung process is killed |
| Function configuration | Function and configuration hash | No quotes until both agree; a policy is never cleared because of an error |
| Offline-token refresh | Shop and credential version | [§6.1](#61-installation-and-authentication) |
| Subscription | Observed contract | An unknown state stops new quotes ([§6.7](#67-trial-inactive-contract-and-historical-access)), not access to history |
| Putting back an abandoned hold | Publish and one claim | At most two per pass and 20 seconds; never tried again once sent; unclear results go to the operator ([§6.2](#62-function-installation-and-projections)) |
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
- `INSPECTION_REJECTED`: everything else, time limits included.
- When the host itself runs out of memory and `systemd-oomd` stops the job, the inspector counts as unavailable and the inspection is tried again.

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
| A publish stops after taking the product offline | After 10 quiet minutes: put back when nothing was written, otherwise held for the operator ([§6.2](#62-function-installation-and-projections)) | Untouched |
| No plan, or a feature is gone | No new quotes for what it covered | Offers, orders and artwork as in [§6.7](#67-trial-inactive-contract-and-historical-access) |
| A webhook is late or lost | Found by retries and the regular read of changed orders | |
| Uninstall, or Functions removed | The server stops serving the shop | Checkout can't enforce anything anymore; Insignia doesn't claim that it does |

Without a published Function configuration, a cart with a customized line or a required product is refused at checkout. An ordinary cart passes. Unknown formats, currencies or keys are errors, never a free purchase.

### 13.2 Observability

Logs are structured events with request IDs, internal shop IDs and broad error classes. They never contain credentials, signatures, webhook bodies, artwork, buyer names or email addresses, or signed links. What a user typed is never an event name or a metric label, and metrics have no label per order, cart or quote.

[`packages/observability/src/index.ts`](../../packages/observability/src/index.ts) owns the metrics and log events. Request times are in the lines `buyer_request_timing` and `publication_request_timing`. Quote results, refused sets, the state of the Functions, inspections, the oldest unprocessed webhook and the backlog of deletions must stay visible in a metric, a log line or a stored state. The Functions can't call Insignia; Shopify keeps their logs.

Health checks separate a running process, the database, a recent worker pass and the integrations. A healthy server doesn't mean that one merchant's Functions or plan are fine. Alerts are described in [deployment/alerts](../../deployment/alerts/README.md).

## 14. What must be proven

[Checks and workflow](../delivery/operating-model.md) are in the operating model. For this product:

- **Prices** are tested against results worked out independently, such as the €290 example in [§4](#4-pricing-engine), with zero, missing and converted prices.
- **The cart-line format** is tested with the same vectors in TypeScript and Rust, valid and forged.
- **Transactions** are tested on a real PostgreSQL. A mock can't prove a race, a crash or tenant isolation.
- **The Functions** are measured as the release build, at their limits and beside ordinary carts. More than they were measured for is refused.
- **The buying route,** G1 in older text, is Cart Transform's `lineExpand` on real variants, for stores on every plan. If garments, prices or stock ever turn out wrong there, the route itself is reconsidered; separate fee products or replacement variants are no fallback.
- A development store shows neither that every plan is supported nor that Shopify approved the app.

## 15. Product setup, orders and Settings

### Methods and prices

- Name, description and price of a method in the library fill in for every product that follows them. Whether a product follows is stored explicitly, separately for text and price, never guessed from equal values.
- A product's own price stays. **Use method price** makes it follow the method again, for all or one size, when the product is linked to the method and the method has a price in the shop's currency.
- A copied setup keeps this: what followed the method follows it in the copy. Copies from before that was stored count as own prices.
- Every method is available on every product. A method added in the editor is a library method.
- Deleting a method keeps configured copies in drafts; the merchant chooses to keep or remove them before the next publish.
- **A new method price goes live at once** in every live product that follows it ([publication flow](publication-flow.md#a-new-method-price)). Every other change goes live by publishing.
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

- **Every published product requires customization.** There is no optional setting. The first publish review says that the product can then only be bought customized. A first draft changes nothing for shoppers, and later drafts don't change what is live.
- The review lists every problem at once, and each button opens the step that solves it. The outline marks each view and placement from the same list: red when something stopped working, grey for a step not taken yet.
- For a product that is Draft or Archived in Shopify the editor says that customers can't see it; publishing is allowed.
- Every publish that goes live is confirmed, also when its window was closed earlier.
- **Gift cards** can't be set up, because Shopify's Cart Transform doesn't support them. One that is already live can only be taken off.
- `XXX` and `USDC` in Shopify's list aren't currencies that Insignia can sign.
- Leaving with unsaved edits, or while a setup is being copied, asks first. Browser Back leaves the page and doesn't close a window first, because Shopify's admin gives the app no extra history step.

**Take off customization** publishes the live version again as `optional`. Customers then buy the product plain, checkout refuses customized items that are still in carts, and the setup is kept. The confirmation says so. Orders don't change, and it needs no plan ([publication flow](publication-flow.md#taking-customization-off)).

**Remove setup** empties the draft and takes the product off the list; orders keep their design, sheet and downloads. A live product is first taken off, in the same confirmation. It is refused while a publish has work, or when the draft changed since the merchant saw it ([publication flow](publication-flow.md#removing-a-live-products-setup)).

### Preview in store

**Preview in store,** in the editor and on Products, opens the product's own page in a new tab.
- When the setup is live without newer changes and shoppers can open the product, that is the ordinary page, without a connection to the admin.
- Otherwise the Designer opens on it with the draft as it is in the editor, unsaved changes included. It says that it is a preview that can't be ordered, and shows no prices. When unfinished placements are left out, it says how many are shown.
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
- [Artwork that a customer adds after ordering](customer-artwork-integration.md) owns the details.

### Kept from older setups

Production choices such as thread colour stay in setups that have them, in the same screens, through saving, copying and ordering. An old price that isn't supported is never turned into a free one.

## 16. Storefront placement

**Customize takes the place of buying.** For a published product the embed replaces that product's Add to cart, Buy now, sticky and quick-add controls with one Customize button. It changes only that product's own forms, follows variant changes and sections that the theme editor replaces, and puts everything back when it no longer applies. A temporary failure never brings the plain purchase back. Ordinary products keep their controls, and other lines and the normal checkout stay as they are.

**A manual block wins** over automatic placement, and there is never a second button. It is the way out for a theme whose controls the embed can't place in with certainty; Horizon and Dawn are the reference themes. Insignia doesn't claim to work on every custom surface.

**Style.** The button looks like the theme's own main button. The theme editor can change its text, style, width, colours, border and spacing, and those choices are kept.

**After Add to cart** the Designer closes and the cart page in the buyer's language opens, only when Shopify confirmed the change. The same goes for a confirmed removal. Closing by hand, or a pending or unclear change, never opens it, and checkout is never started.

**Showing isn't selling.** What the Designer needs to open is separate from permission to buy: it opens without reading signing keys or release evidence, and quote, acceptance, renewal and cart changes make their own checks. A published product without complete prices and variants can't be opened. The text for a product that isn't set up differs from the one for a cart that needs repair.

## 17. Evolution and operation

- Code for old records stays only while it is needed: for kept orders, offers that are still valid, or open recovery. New writes use the current version. Snapshots and stored prices are records, never recalculated.
- Support for checking a new cart-line version is live before anything is signed with it, and stays until its last offer has ended. A rollback must still read offers that the newer version made.
- Migrations only add; an applied one never changes. Removing data needs its own approval. Rules for tenants, amounts and erasure stay in the database.
- Production runs web, worker, signer and release verifier from versioned images, behind Traefik and Cloudflare. The artwork inspector is the only service on the host itself, from a verified package. Nothing that runs depends on a development checkout. The [runtime README](../../deployment/m5-runtime/README.md) has the runbooks.
