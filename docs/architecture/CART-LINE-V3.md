# Cart-line v3 wire contract

This document owns the exact authorization bytes and carrier semantics of the current protocol. The [specification](implementation-plan.md#5-signed-cart-authorization-protocol) owns product behavior; [current state](../delivery/state.md) owns qualified contexts and remaining work. [Whole-quote v2](WHOLE-QUOTE-V2-ADOPTED.md) is historical: it is no longer issued or accepted at checkout, and purchase reconciliation verifies it permanently for historical orders.

Adopted by the owner on 10 November 2026: each customized cart line carries its own authorization; quantity is not signed; one acceptance (one signed set) per cart; single cutover with no dual-format Function. Adoption grants neither deployment nor merchant capacity.

## Bytes

All integers are big-endian. Encoding is canonical unpadded base64url; alternate alphabets, padding, non-zero trailing bits and any other length are rejected.

**Signed header H, 113 bytes**

| Offset | Bytes | Field | Rule |
|---|---|---|---|
| 0 | 4 | magic | `ISG3` |
| 4 | 1 | version | `3` |
| 5 | 1 | flags | `0`, `1` (every record also signs its base price, so record R is 25 bytes) or `3` (as `1`, for a [company](#company-prices)); any other value rejects |
| 6 | 2 | key ID | installation key registry (as v2) |
| 8 | 16 | authorization generation UUID | equals Function configuration |
| 24 | 4 | authorization epoch | equals Function configuration |
| 28 | 16 | accepted quote UUID | |
| 44 | 16 | authorization set UUID | new for every issue and renewal |
| 60 | 1 | line count `n` | 1..32 |
| 61 | 1 | proof depth `d` | exactly `ceil(log2 n)`; 0 when `n = 1` |
| 62 | 3 | presentment currency | uppercase, in the currency table |
| 65 | 1 | exponent | matches the currency table |
| 66 | 2 | buyer country | uppercase; what it binds depends on `flags` ([other countries](#other-countries-at-the-same-garment-price)) |
| 68 | 8 | Shopify Market numeric ID | `0` only where configuration allows no Market; enforced only with `flags = 0`. With `flags = 3` it holds the numeric Shopify company location ID instead, which is always enforced |
| 76 | 4 | valid-through shop-local day | Unix day ordinal, issuance day D + 2 |
| 80 | 32 | Merkle root | below |
| 112 | 1 | reserved | `0` |

**Signature S, 64 bytes:** ordinary Ed25519 with strict verification over `"Insignia\0CartLineAuthorization\0v3\0" || H`. The v2 domain differs, so no signature crosses protocols.

**Line record R, 17 or 25 bytes:** line index u8 (`< n`, the quote-global index of the accepted economics line), real variant ID u64 (non-zero), pre-discount unit price in minor units u64. Unless `flags = 0` follows the base price in minor units u64: Shopify's own unit price of the garment that the quote used, without the customization surcharge. The flag is in the signed header and fixes the record length for the whole set, so a record of one kind never passes as the other.

**Carrier** (cart line property `_insignia_line_v3`): `base64url(H || S || R || proof)`, where `proof` is `d` sibling hashes of 32 bytes, leaf to root. `H || S` is 177 bytes, so its 236-character encoding (the *prefix*) is identical on every line of a set and the tail encodes independently. Lengths are exact, for `d = 0..5`: 259, 302, 344, 387, 430 or 472 characters with `flags = 0`, and 270, 312, 355, 398, 440 or 483 otherwise.

**Child reference** (`_insignia_ref_v3`, written by Transform on the expanded child): `base64url(set UUID || index)`, 23 characters. Order reading takes the full carrier from the parent line-item group and requires the child reference to match it.

## Merkle construction

- Hash: SHA-512/256.
- Leaf: `HASH(0x00 || "Insignia\0CartLine\0v3\0" || R)`.
- Inner node: `HASH(0x01 || left || right)`.
- Padding slot: `HASH(0x02 || "Insignia\0CartLine\0v3\0")`.
- A complete tree over `2^d` slots; slot `i` holds leaf `i` when `i < n`, otherwise the padding hash. Bit `k` of the index selects the side at level `k`.

The tags separate leaves, nodes and padding (no second preimage between roles). Because the index is inside the signed leaf and must be below the signed count, a padding slot is never claimable, and the signed count fixes the proof length.

## Verification

Both Functions, independently, once per cart:

1. Lines carrying `_insignia_line_v3` are the customized lines. A line still carrying a v2 marker is an invalid carrier. No marker anywhere: the ordinary product-policy path; a leftover v2 cart attribute is ignored.
2. From the first customized line: decode the prefix; check magic, version, flags, reserved byte, count, depth, currency/exponent and uppercase country; check generation, epoch, currency and `current ≤ validThrough ≤ current + 2`. The live cart's company location must be the signed one with `flags = 3`, and absent otherwise. With `flags = 0`, also check country and Market. Otherwise only Transform looks at the country, in step 3.
3. Every customized line must carry the byte-identical prefix (one set per cart) and the exact length the depth and flags imply. Per line: canonical tail, `index < n`, signed variant equals the real variant, no selling plan, Merkle inclusion reproduces the signed root, and (Validation) the observed pre-discount unit (`subtotal / quantity`, exact) equals the signed unit. When a set with base prices is in another country than the signed one, Transform also requires the line's current garment price from Shopify (`cost.amountPerQuantity`, exact) to equal the signed base price. An index may appear on several cart lines only as a [split line](#split-lines): every line with that index carries the byte-identical carrier. A different carrier on an index already seen rejects.
4. The key must be admitted for the current day; verify the signature exactly once.
5. Plain engineering bounds, not signed claims: at most 32 customized cart lines. The cap counts cart lines, not signed indices, so every split part counts: a set of 32 signed lines (issuance admits up to 32) that a discount splits even once is 33 lines and is refused. The owner kept the cap at 32 on 21 December 2026, because each line is one more Function operation and the Designer does not build sets near 32 lines in practice. At most 10,000 customized units summed over every line (configuration, capped by the compiled constant), at most 200 cart lines, the Transform output bound, checked `unit × quantity` and running sums.

Transform remains all-or-nothing: any failure returns no operations. It skips a line without a marker, whatever its product, so a product that must be customized but is in the cart plain takes no price from the designs beside it ([#1295](https://github.com/optidigi/insignia/issues/1295)); Validation refuses that cart. Validation rejects at checkout steps and allows cart interaction so repair stays possible.

Purchase reconciliation verifies independently: the stored set's prefix and carriers, the historical key fingerprint and revocation, one signature, inclusion, one carrier per index (split order lines carry it identically), economics line product/variant, signed unit equals the order's original unit price, no selling plan, `1 ≤ quantity` per order line and `≤ 10,000` in total, at least one line and at most `n` distinct indices, currency, country and Market when the order names them (only for `flags = 0`), installation window and `D ≤ order day ≤ D+2`. The ordered quantity is recorded; a subset of the quote is admitted. Each order line is one purchase line, so a split signed line is several purchase lines with the same index, product, variant and unit, whose quantities sum to the ordered quantity of that index. An order that staff made from a draft may be later than D+2 and have another unit price, which is then the recorded one ([Orders submitted as drafts](implementation-plan.md#company-buyers-shopify-b2b)).

## Issuance

The server signs only linear Lean economics: no setup allocation, no quantity-selected component, one bucket per design and variant, and `line total = quantity × unit`. Anything else is refused before signing, so quantity-dependent pricing can never be signed as if it were linear. The Designer still accepts the complete customized subset of the cart as one set on every Add, and renewal re-signs every line of the original accepted request as a new set.

It never sets higher `flags` than the running Functions understand, as the active release profile says (`maxLineFlags` in `packages/shopify/src/runtime-release-profile.ts`); older Functions reject them. A company's buyer is refused while that is below 3, and renewing a company's set then asks for a review. The signed base price must add up with the accepted surcharge to the signed unit price, or nothing is signed.

## Guarantees that changed (owner-accepted, 10 November 2026)

1. The signature binds neither quantity, line totals, set totals nor total units. Checkout charges the signed unit × the cart quantity; the buyer-reviewed total is not enforced at checkout.
2. Completeness is gone: any subset of an accepted quote can be bought, and removing one line leaves the others valid.
3. The 10,000-unit, 32-line and 200-cart-line caps are plain Function bounds, not signed claims.
4. Quantity-dependent pricing (tiers, minimums, setup, volume discounts) cannot be expressed; reintroducing it needs a new protocol. The issuer refuses non-linear economics.
5. Production quantities come from the order (purchase lines). The accepted quote is reviewed-offer evidence.
6. Offer reuse widens: until D+2 a valid set prices any subset and quantity of its lines, for the same variants, designs, unit prices and currency, in the signed country and, with signed base prices, in every country with the same garment prices. It is never cheaper and never longer.
7. Carriers grow from 30 characters per line (plus a shared 208-character envelope) to 259–483 characters per line, and the Merkle construction is new security-relevant code covered by shared TypeScript/Rust vectors.
8. Transform pricing stays all-or-nothing over the customized lines and the cart's bounds; with "one set per cart" it is the only remaining cross-line coupling. A plain line never stops it (since 23 December 2026).
9. Single cutover: Functions accept v3 only. A cart still holding v2 carriers at checkout is rejected like any invalid carrier and repaired through the Designer.

Retained: strict Ed25519; generation and epoch; currency lock; country and Market lock for `flags = 0`, country or equal garment prices otherwise; company location lock; D..D+2 shop-local expiry and key windows; real variant; observed pre-discount unit price (Validation); selling-plan ban; required-product enforcement; rejection of a second, different carrier on a signed index; one set per cart; independent verification by both Functions and by reconciliation; installation-scoped keys.

## Split lines

Owner decision, 21 December 2026 (the engineering lead, as sole owner). Checkout may split one cart line into several, for example when a discount applies to only part of its quantity: a Shopify automatic "Buy X get Y" discount turned one signed line of 3 into lines of 2 and 1 on staging on 20 December 2026, with byte-identical `_insignia_line_v3` properties and the free part carrying the discount allocation. Shopify documents the split for Function input from API 2027-04 ([changelog](https://shopify.dev/changelog/posts/functions-cart-input-corrected-discounts-2027-04)) and says it does not affect Cart Transform; the storefront cart's line keys also change with discount applications. Before this decision the storefront adapter saw 2 + 1 ≠ 3 and removed the lines, Validation rejected the repeated index, and reconciliation refused the order, while Transform had priced the unsplit line.

**Rule.** One signed line index may appear on several cart lines (or order lines) if and only if every such line carries the byte-identical carrier and the same real variant, with no selling plan. Quantities are summed per index for every count, bound and quantity comparison. Distinct indices count against the signed `n`. The carrier bytes and the protocol version do not change.

**Why this is safe.** Quantity was never signed (guarantee 1 below): a buyer may already buy any quantity of a signed line at its signed unit, so splitting it into parts grants nothing a quantity change did not. Every part still passes every per-line check on its own: the same set prefix, canonical tail, inclusion in the signed root, the signed variant equal to its real variant, no selling plan, and in Validation its own observed pre-discount unit equal to the signed unit, so a part priced below the signed unit still rejects. Transform stays all-or-nothing and prices every part at its signed unit. A different carrier on the same index (any other record or proof bytes), a part whose real variant is not the signed one, or any part failing a check still rejects the cart; under collision resistance the signed root admits one record per index, so a valid repeat is always the same carrier. The 10,000-unit bound applies to the sum over all parts.

**Owners.** `verify_lines_v3` (Rust) and `verifyLineSetV3` (TypeScript) accept the repeat and reject a different carrier on a seen index; reconciliation binds each order line ([purchase lines](../../packages/database/migrations/20261221000100_split_purchase_lines.sql)), records a different carrier on an index, or more than 32 order lines of one set, as `ORDER_LINE_MISMATCH`; server cart-state accepts the parts and reviews a cart over 10,000 customized units; the storefront adapter merges cart lines with the same variant and properties before comparing what it requested with what the cart holds, and renewal writes one renewed line of the parts' summed quantity. The shared vectors' `splits` cases cover a split identical carrier (accepted, summed), a different carrier on the index, a part from another set on the same index, a different variant, a part at the wrong price, a part with a selling plan, parts over the unit bound, and an unsplit regression.

## Other countries at the same garment price

Decision of 22 December 2026 (the engineering lead, as acting owner; [#1237](https://github.com/optidigi/insignia/issues/1237)). Many shoppers start in the shop's own country and enter their real one in checkout. The signature named one country, so both Functions refused there although every price was the same.

**Rule.** The set also signs each line's base price (`flags = 1`).

- **Transform** accepts the signed country as before: a signed price holds until its last day, also when the merchant changes the garment price meanwhile. In another country it accepts only when the garment price of *every* customized line there equals its signed base price. Otherwise it returns no operations, and the lines keep Shopify's plain price.
- **Validation** doesn't compare the country or Market. It requires the price after Transform to equal the signed unit, on every line.
- **Market** is evidence only. In the signed country another Market means that the merchant changed something after signing, and the signed price is honoured.
- **`flags = 0`** sets mean what they always did, byte for byte. Functions from before this decision reject `flags = 1`, so no old reader misreads a record; that is why the protocol stays v3.

**Why this is safe.** A cart that passes Validation charges exactly the signed unit for every customized line, in the signed currency, within the signed days. So no country change can produce a price that Insignia did not sign.

- A buyer who claims a cheaper country with the same currency is refused in the real one, because the garment costs something else there.
- If Transform refuses or doesn't run, every line shows the plain garment price. That differs from the signed unit, so Validation refuses. One such line refuses the whole cart.
- With no surcharge, the plain price can equal the signed unit. The buyer then pays what was signed.
- **Accepted gap** (the same decision). With a surcharge, the garment price in country B can equal the unit signed for country A. If that holds for every customized line, Transform refuses in B but Validation accepts, because no Function input tells it what Transform did. A shopper can aim for this: claim A, pick a design whose surcharge bridges the two garment prices exactly on every line, and check out in B. The shopper pays the total that was signed, which is B's plain garment price; the merchant loses exactly the surcharge.
- Each part of a split line is checked on its own. Validation uses the subtotal before discounts. Amounts are compared exactly, whatever the currency's number of decimals.

## Company prices

A customer who buys for a company (Shopify B2B, [#1228](https://github.com/optidigi/insignia/issues/1228)) gets the garment prices that Shopify gives that company's location. The set signs them with `flags = 3` and the location (owner decision, 22 December 2026).

**Rule.** Both Functions read the location from `cart.buyerIdentity.purchasingCompany.location`. It must equal the signed one. A set with other flags is valid only without a company, and a location that can't be read rejects. Everything else is as for `flags = 1`, so another country works at the same company prices.

**Why this is safe.** Shopify decides for which location a cart buys, so a company's prices are of no use to anyone else, even when they are sent to our server by hand. The location is compared, not the price, so a company price that happens to equal another buyer's changes nothing. Functions from before this reject `flags = 3`, so no old reader takes a location for a Market.

**Not signed:** volume prices and quantity rules. They make the unit price or the allowed quantity depend on the cart, which no per-line signature covers. The server refuses such a variant.

## Readable label

Added on 22 December 2026. In checkout, and on the order and refund pages in Shopify's admin, a customized item otherwise shows only its product name and the short reference. With Shopify's default templates the label is not on the packing slip, the order status page or the confirmation email (checked on staging, 22 December 2026), so merchants use Insignia's order page and production sheet for production.

- **Property.** The storefront writes `_customized_label` on the signed lines it adds, for example `Customized: Front, Left chest`: the theme's "Customized" text in the page's language, then the placement names in the order the shopper sees them. It holds no prices. The leading `_` keeps themes from listing it themselves. It deliberately doesn't start with `_insignia_`, because order reading takes every such property for a signed line.
- **Cart.** The storefront shows the text under the product name on the theme's cart page and in its cart drawer, on every customized line, by the same rules for a usable label as Transform. A row says only "Customized" when it can't be matched for certain (another number of rows than lines, unless there are fewer rows and all lines of the variant have the same label), when it is drawn while the cart is being read again, on a page the browser kept while the cart changed elsewhere, or without a usable label. "Customized · needs review" wins over the label.
- **Checkout.** Transform splits it at the first `: ` and adds the two parts as a visible attribute (key and value) of the expanded child, after `_insignia_ref_v3`. Validation doesn't read it.
- **Bounds.** At most 120 bytes, counted as UTF-8 inside a JSON string, so 32 labels always fit the output bound. The storefront replaces control characters by a space, counts names that don't fit (`and 2 more`, in the store's language) and cuts one long name. Transform copies labels only in a cart of at most 24 customized lines (`MAX_LABELLED_LINES`), because the largest carts come close to Shopify's instruction limit.

**It is never proof.** Anyone can change a line property. No price, authorization, reconciliation or production decision may read the label, and the app's own order page keeps showing the signed design. When it is missing, too long, holds a control character, has no `: `, or its key starts with `_`, Transform prices the line as before without a label. A label is never a reason to refuse a line or to return no operations. The key rule matters because a second `_insignia_ref_v3` attribute would make the order unreadable for the app.

**Storefront.** A label needs the design behind a line. The signed lines follow the reviewed proposal's designs and variants, and a variant takes two lines when its setup fee doesn't divide evenly, so the storefront matches them by variant and quantity. When the quantities don't add up exactly, the whole set gets no labels; a design without a known placement name gets none on its own lines.

The cart adapter takes the label out of a line's properties when it reads the cart. So it is not compared, not in the cart fingerprint, not sent to the server and not counted in the reported cart size. Adding, changing or removing a design writes new labels on the re-signed lines. Renewal keeps each line's label. A line that gets its old carrier back after a refusal also gets its old label back.

**Versions.** The label changes no signed bytes. Functions from before it ignore the property, and a line from an older storefront has none, so both combinations price as before.

## Product names in the checkout message

Added on 23 December 2026 ([#1295](https://github.com/optidigi/insignia/issues/1295)). Validation reads each product's title and names the products that must be customized but are in the cart plain: the first three in cart order, equal titles once, then `+2` for two others. It reads titles on the first 24 of such lines only, because of Shopify's instruction limit; each later line counts as one more product. Any other reason to refuse the cart comes first and keeps the message to review the customized items. The title changes only the text, never whether a cart is accepted.

Since [#1387](https://github.com/optidigi/insignia/issues/1387) Validation also refuses a customized line of a product whose customization was taken off, and names those products in the same way. Only two complete product fields of one revision that say `optional` count as taken off; with an unfinished, missing or unreadable field the signature decides, as before. That line's own signature and price are not checked, but it counts for the limit of 32 customized lines. This message comes after any other reason to refuse the cart and before the one for products that must be customized. A cart gets one message, so titles are read for that one only. Transform doesn't look at this and keeps the signed price.

**Room.** Shopify gives a Function at most 128 kB of input for up to 200 lines. To make room, Validation's query uses short names and no longer asks for `cost.amountPerQuantity`, which it never read. Calculated for 32 designs, 168 plain Insignia products with subscriptions and a company buyer: titles of 120 plain letters fit at 200 lines, of 255 plain letters up to 165 lines, of 120 Cyrillic letters up to 168, of 60 Japanese characters up to 185, of 120 up to 143 and of 255 up to 95.

**Over the limit** Shopify doesn't run Validation, for any cart, also one without Insignia products. No query can shorten a title, so there is no message of our own then. This follows Shopify's documentation; it was not tried on a store.

- With `blockOnFailure` on, as on every store that sells customized products, checkout is blocked with Shopify's own error (accepted by the owner, 23 December 2026).
- With `blockOnFailure` off, checkout continues unchecked. A new store has it off while it waits, but can't publish then. Later only a merchant can turn it off, in Shopify's checkout settings. A plain product could then be bought in such a cart, and so could a line whose signature is no longer valid, without its surcharge. Signing stops: both Functions are read before every acceptance and renewal, that reading is at most 30 seconds old at the signature, and the next publish turns blocking on again. A set signed before that keeps its signed price in Transform until its last day.
- This gap is not new. A shopper can also pass 128 kB with long made-up `_insignia_line_v3` properties.

## Implementation owners and vectors

- TypeScript: `packages/cart-authorization/src/line-v3.ts` (issuer, decoder, set verifier, linearity and base prices).
- Rust: `crates/cart-authorization/src/line_v3.rs` (`verify_lines_v3`).
- Shared vectors: `packages/cart-authorization/fixtures/cart-line-v3.json`, generated by the production issuer (`generate-line-v3-vectors.mts --check`); both languages run every positive case, every negative vector and every split case. The `countries` cases cover other countries, Markets and company locations with each value of `flags`; Rust and both built Functions run them. Rust asserts the exact rejection rule and the summed quantity per index, and both built Functions replay them.

Any incompatible change to these bytes, carrier semantics or field meanings requires a new protocol version and an owner decision. The split-line rule changes no bytes or field meanings; the owner decision above keeps it on v3. The base price uses the header's reserved flags, which every earlier reader rejects; the decision above keeps it on v3. The company location uses one more value of those flags in the same way. The readable label is outside the protocol: nothing verifies it.
