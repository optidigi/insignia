# Cart-line v3 wire contract

This document owns the exact bytes that authorize a customized cart line, and what they mean. The [specification](../specification.md#5-signed-cart-authorization-protocol) owns product behavior; [current state](../delivery/state.md#deployed-identities) says what runs where.

Each customized cart line carries its own proof. One signature covers one *set*: everything customized in the cart at one acceptance. A cart holds one set at most.

## Bytes

All integers are big-endian. Encoding is canonical unpadded base64url; alternate alphabets, padding, non-zero trailing bits and any other length are rejected.

**Signed header H, 113 bytes**

| Offset | Bytes | Field | Rule |
|---|---|---|---|
| 0 | 4 | magic | `ISG3` |
| 4 | 1 | version | `3` |
| 5 | 1 | flags | `1`, or `3` for a [company](#company-prices); any other value rejects. Only reconciliation also reads [`0`](#sets-without-base-prices) |
| 6 | 2 | key ID | installation key registry |
| 8 | 16 | authorization generation UUID | equals Function configuration |
| 24 | 4 | authorization epoch | equals Function configuration |
| 28 | 16 | accepted quote UUID | |
| 44 | 16 | authorization set UUID | new for every issue and renewal |
| 60 | 1 | line count `n` | 1..64 |
| 61 | 1 | proof depth `d` | exactly `ceil(log2 n)`; 0 when `n = 1` |
| 62 | 3 | presentment currency | uppercase, in the currency table |
| 65 | 1 | exponent | matches the currency table |
| 66 | 2 | buyer country | uppercase; the country of the signed prices ([other countries](#other-countries-at-the-same-garment-price)) |
| 68 | 8 | Shopify Market numeric ID | evidence only, not enforced. With `flags = 3` it holds the numeric Shopify company location ID instead, which is always enforced |
| 76 | 4 | valid-through shop-local day | Unix day ordinal, issuance day D + 2 |
| 80 | 32 | Merkle root | below |
| 112 | 1 | reserved | `0` |

**Signature S, 64 bytes:** ordinary Ed25519 with strict verification over `"Insignia\0CartLineAuthorization\0v3\0" || H`.

**Line record R, 25 bytes:** line index u8 (`< n`, the quote-global index of the accepted economics line), real variant ID u64 (non-zero), pre-discount unit price in minor units u64, base price in minor units u64: Shopify's own unit price of the garment that the quote used, without the customization surcharge.

**Carrier** (cart line property `_insignia_line_v3`): `base64url(H || S || R || proof)`, where `proof` is `d` sibling hashes of 32 bytes, leaf to root. `H || S` is 177 bytes, so its 236-character encoding (the *prefix*) is identical on every line of a set and the tail encodes independently. Lengths are exact, for `d = 0..6`: 270, 312, 355, 398, 440, 483 or 526 characters.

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

1. Lines carrying `_insignia_line_v3` are the customized lines. No marker anywhere: the ordinary product-policy path.
2. From the first customized line: decode the prefix; check magic, version, flags, reserved byte, count, depth, currency/exponent and uppercase country; check generation, epoch, currency and `current ≤ validThrough ≤ current + 2`. The live cart's company location must be the signed one with `flags = 3`, and absent otherwise. Only Transform looks at the country, in step 3.
3. Every customized line must carry the byte-identical prefix and the exact length the depth implies. Per line: canonical tail, `index < n`, signed variant equals the real variant, no selling plan, Merkle inclusion reproduces the signed root, and (Validation) the observed pre-discount unit (`subtotal / quantity`, exact) equals the signed unit. In another country than the signed one, Transform also requires the line's current garment price from Shopify (`cost.amountPerQuantity`, exact) to equal the signed base price. An index may repeat only as a [split line](#split-lines).
4. The key must be admitted for the current day; verify the signature exactly once. A key in the configuration is decoded only when a set names it, so one that nobody uses costs almost nothing, and a malformed one refuses only its own sets.
5. [Limits](#limits), not signed: at most 64 customized cart lines, counting every part of a split line, so a set of 64 lines that a discount splits is refused. At most 500,000 units per signed index, summed over its parts, at most 200 cart lines, and checked `unit × quantity` and running sums. A cart without a customized line may have any number of lines.

**Transform** is all-or-nothing: any failure returns no operations. It skips a line without a marker, whatever its product, so a plain product that must be customized takes no price from the designs beside it; Validation refuses that cart. **Validation** rejects at checkout steps and allows cart interaction, so the buyer can still repair the cart.

**Purchase reconciliation** verifies independently: the stored set's prefix and carriers, the historical key fingerprint and revocation, one signature, inclusion, one carrier per index, economics line product/variant, signed unit equals the order's original unit price, no selling plan, `1 ≤ quantity` per order line and `≤ 500,000` per index, at least one line and at most `n` distinct indices, currency, installation window and `D ≤ order day ≤ D+2`. It records the ordered quantity; each order line is one purchase line. An order that staff made from a draft may be later than D+2 and have another unit price, which is then the recorded one ([Orders submitted as drafts](../specification.md#company-buyers-shopify-b2b)).

## Issuance

The server signs only prices where `line total = quantity × unit`, with one line per design and variant: no setup cost and nothing that depends on the quantity. It refuses anything else before signing. The signed base price must add up with the accepted surcharge to the signed unit price. Every Add signs all customized items in the cart as one set, and renewal signs every line of the accepted request again as a new set.

It signs for a company only when the running Functions read `flags = 3`, as the active release profile says (`maxLineFlags` in `packages/shopify/src/runtime-release-profile.ts`). While that is 1, a company's buyer is refused, and renewing a company's set asks for a review.

The profile's `maxLines` does the same for the [limits](#limits).

## What the signature guarantees

**Signed and enforced:** the installation's key, generation and epoch; the currency; the country, or equal garment prices; the company location; the days D to D+2 in the shop's time; the real variant; the unit price before discounts. Together with the rules above: one set per cart, one carrier per index, no selling plan.

**Not signed:**

1. Quantity, line totals and set totals. Checkout charges the signed unit × the cart quantity. The ordered quantity, not the quote, decides what is produced.
2. Completeness. A buyer can buy any part of an accepted quote, until D+2, at the signed prices: never cheaper, never longer.
3. The [limits](#limits).

So prices that depend on quantity (tiers, minimums, setup costs, volume discounts) can't be expressed. They need a new protocol.

## Limits

| | Functions that read 64 lines | Earlier Functions |
|---|---|---|
| Customized lines per cart | 64 | 32 |
| Units | 500,000 per line | 10,000 in the cart |
| All lines, in a cart with a customized one | 200 | 200, also in a cart with only plain Insignia products |

- **One source each.** `BUYER_CART_CAPACITY` (`packages/contracts/src/v1/buyer-cart-capacity.ts`) and `crates/cart-authorization/src/capacity.rs`. The shared vectors hold the numbers, and a test on each side compares them.
- **What the server signs** follows the active release profile: `maxLines` 64 or 32 (`releaseCartCapacity`). The browser gets the same limits with the configuration, when it asks for them (`limits=1`), so its texts agree. Without them it uses the earlier ones. What reads existing carts, sets and orders always takes the higher limits.
- **The published configuration keeps the earlier numbers** (`maxBuckets` 32, `maxPhysicalQuantity` 10,000). The new Functions don't read them. Earlier Functions refuse every customized cart when a number is higher than their own.
- **Why not more.** The heaviest cart that is accepted (64 designs with labels, 136 plain Insignia products, four keys, a company buyer) takes 9.5 of Shopify's 11 million instructions in Transform and 9.1 in Validation. Transform reads 118 kB and writes 30 kB as JSON; Shopify allows 128,000 and 40,000 bytes of MessagePack, which is always smaller. Above 200 lines Shopify's limits grow with the cart. All measured on a store on 31 December 2026, except our own instruction counts, which come from Shopify's function-runner (`scripts/functions/replay.mts`).

## Split lines

Checkout may split one cart line into several, for example when a "Buy X get Y" discount applies to part of its quantity. Every part keeps the byte-identical properties. Shopify documents the split for Function input [from API 2027-04](https://shopify.dev/changelog/posts/functions-cart-input-corrected-discounts-2027-04) and says that it doesn't affect Cart Transform.

**Rule.** One signed line index may appear on several cart lines (or order lines) if and only if every such line carries the byte-identical carrier and the same real variant, with no selling plan. Quantities are summed per index for every count, bound and comparison of quantities. Distinct indices count against the signed `n`.

**Why this is safe.** Quantity is not signed, so splitting grants nothing that a changed quantity doesn't. Every part passes every check on its own, also the price in Validation. The signed root admits one record per index, so another carrier on a seen index is never valid and rejects the cart.

**Where.** `verify_lines_v3` (Rust) and `verifyLineSetV3` (TypeScript) follow the rule. Reconciliation records another carrier on an index, or more than 64 order lines of one set, as `ORDER_LINE_MISMATCH`. The storefront merges cart lines with the same variant and properties before it compares the cart with what it requested, and renewal writes one line with the summed quantity.

## Other countries at the same garment price

A shopper often starts in the shop's own country and enters the real one in checkout.

- **Transform** accepts the signed country: a signed price holds until its last day, also when the merchant changes the garment price meanwhile. In another country it accepts only when the garment price of *every* customized line there equals its signed base price. Otherwise it returns no operations, and the lines keep Shopify's plain price.
- **Validation** doesn't compare the country or Market. It requires the price after Transform to equal the signed unit, on every line.
- **Market** is evidence only. In the signed country another Market means that the merchant changed something after signing, and the signed price is honoured.

**Why this is safe.** A cart that passes Validation charges exactly the signed unit for every customized line, in the signed currency, within the signed days.

- A buyer who claims a cheaper country with the same currency is refused in the real one, because the garment costs something else there.
- If Transform refuses or doesn't run, every line shows the plain garment price. That differs from the signed unit, so Validation refuses. One such line refuses the whole cart.
- With no surcharge, the plain price can equal the signed unit. The buyer then pays what was signed.
- **Accepted gap.** With a surcharge, the garment price in country B can equal the unit signed for country A. If that holds for every customized line, Transform refuses in B but Validation accepts, because no Function input tells it what Transform did. A shopper can aim for this. They pay the total that was signed, which is B's plain garment price; the merchant loses exactly the surcharge.
- Each part of a split line is checked on its own. Validation uses the subtotal before discounts. Amounts are compared exactly, whatever the currency's number of decimals.

### Sets without base prices

Only orders from before 23 December 2026 have these: `flags = 0` and a record R of 17 bytes without the base price, so carriers of 259, 302, 344, 387, 430 or 472 characters. Nothing signs them, and both Functions and the storefront refuse them. Reconciliation still reads them, because a refund or an edit makes it read an old order again. For such a set the order's country and Market, when it names them, must be the signed ones.

## Company prices

A customer who buys for a company (Shopify B2B) gets the garment prices that Shopify gives that company's location. The set signs them with `flags = 3` and the location.

**Rule.** Both Functions read the location from `cart.buyerIdentity.purchasingCompany.location`. It must equal the signed one. A set with `flags = 1` is valid only without a company, and a location that can't be read rejects. Everything else is as for `flags = 1`, so another country works at the same company prices.

**Why this is safe.** Shopify decides for which location a cart buys, so a company's prices are of no use to anyone else, even when they are sent to our server by hand. The location is compared, not the price, so a company price that happens to equal another buyer's changes nothing.

**Not signed:** volume prices and quantity rules. They make the unit price or the allowed quantity depend on the cart, which no signature per line covers. The server refuses such a variant.

## Readable label

In checkout, and on the order and refund pages in Shopify's admin, a label such as `Customized: Front, Left chest` tells what a customized item is. Shopify's default packing slip, order status page and confirmation email don't show it, so merchants use Insignia's order page and production sheet for production.

- **Property.** The storefront writes `_customized_label` on the signed lines it adds: the theme's "Customized" text in the page's language, then the placement names in the order the shopper sees them. It holds no prices. The leading `_` keeps themes from listing it themselves. It doesn't start with `_insignia_`, because order reading takes every such property for a signed line.
- **Cart.** The storefront shows the text under the product name on the theme's cart page and in its cart drawer, by the same rules for a usable label as Transform. A row says only "Customized" without a usable label, when it can't be matched for certain (another number of rows than lines, unless there are fewer rows and all lines of the variant have the same label), when it is drawn while the cart is being read again, or on a page the browser kept while the cart changed elsewhere. "Customized · needs review" wins over the label.
- **Checkout.** Transform splits it at the first `: ` and adds the two parts as a visible attribute (key and value) of the expanded child, after `_insignia_ref_v3`. Validation doesn't read it.
- **Bounds.** At most 120 bytes, counted as UTF-8 inside a JSON string, so 64 labels always fit the output bound. The storefront replaces control characters by a space, counts names that don't fit (`and 2 more`, in the store's language) and cuts one long name. `MAX_LABELLED_LINES` is 64, so every customized line keeps its label. A lower number would leave the labels out of larger carts.

**It is never proof.** Anyone can change a line property. No price, authorization, reconciliation or production decision may read the label, and the app's own order page shows the signed design. When it is missing, too long, holds a control character, has no `: `, or its key starts with `_`, Transform prices the line without a label. A label is never a reason to refuse a line or to return no operations. The key rule matters because a second `_insignia_ref_v3` attribute would make the order unreadable for the app.

**Matching.** The storefront finds the design behind a signed line by variant and quantity in the reviewed proposal. When the quantities don't add up exactly, the whole set gets no labels; a design without a known placement name gets none on its own lines.

**Outside everything else.** The cart adapter takes the label out of a line's properties when it reads the cart, so it isn't compared, sent to the server, or part of the cart fingerprint and reported cart size. Adding, changing or removing a design writes new labels on the lines that are signed again. Renewal keeps each line's label, and so does a line that gets its old carrier back after a refusal.

## Product names in the checkout message

Validation gives a cart one message. In this order:

1. **Any other reason to refuse:** review the customized items.
2. **Customization was taken off a product** that is in the cart customized. Only two complete product fields of one revision that say `optional` count as taken off; with an unfinished, missing or unreadable field the signature decides. That line's own signature and price are not checked, but it counts for the limit of 64 customized lines. Transform doesn't look at this and keeps the signed price.
3. **A product that must be customized is in the cart plain.**

The last two name the products: the first three in cart order, equal titles once, then `+2` for two others. Validation reads titles on the first 24 of such lines only, because of Shopify's instruction limit; each later line counts as one more product. A title changes only the text, never whether a cart is accepted.

**Room.** Shopify gives a Function at most 128,000 bytes of input for up to 200 lines, counted as MessagePack, so both queries use short names. Calculated for 64 designs, 136 plain Insignia products with subscriptions and a company buyer: titles of 120 plain letters fit at 200 lines, of 255 plain letters up to 176 lines, of 120 Cyrillic letters up to 181, of 60 Japanese characters at 200, of 120 up to 147 and of 255 up to 90.

**Over the limit** Shopify doesn't run Validation, for any cart, also one without Insignia products. A shopper can also cause this with long made-up `_insignia_line_v3` properties. Shopify's answer is then a 422, as measured with another app's Validation.

- With `blockOnFailure` on, as on every store that sells customized products, checkout is blocked with Shopify's own error (accepted by the owner).
- With `blockOnFailure` off, checkout continues unchecked: a plain product could be bought that must be customized, and a line whose signature is no longer valid, without its surcharge. A new store has it off while it waits, but can't publish then. Later only a merchant can turn it off, in Shopify's checkout settings. Signing then stops: both Functions are read before every acceptance and renewal, that reading is at most 30 seconds old at the signature, and the next publish turns blocking on again. A set signed before that keeps its signed price in Transform until its last day.

## Implementation owners and vectors

- TypeScript: `packages/cart-authorization/src/line-v3.ts` (issuer, decoder, set verifier, linearity and base prices).
- Rust: `crates/cart-authorization/src/line_v3.rs` (`verify_lines_v3`).
- Shared vectors: `packages/cart-authorization/fixtures/cart-line-v3.json`, generated by the production issuer (`generate-line-v3-vectors.mts --check`). Both languages run every positive, negative and split case, and both built Functions replay them. The `countries` cases cover other countries and company locations; `withoutBasePrices` is a set with `flags = 0`, which TypeScript reads and Rust refuses.

Any incompatible change to these bytes, carrier semantics or field meanings requires a new protocol version and an owner decision. A new value of `flags` stays within v3, because every earlier reader rejects it. The readable label is outside the protocol: nothing verifies it.
