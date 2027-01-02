# Customer Designer

The Designer is the window in which a buyer customizes a product. The Shopify theme keeps the product page, cart and checkout. The same component runs in the storefront, in the merchant's customer preview, on the artwork page of an order, on the [marketing site](../../apps/site/README.md) with an example product, and in a local preview with sample products.

The buyer flow, saved drafts, quotes and cart are specified in the [specification, §8](../../docs/specification.md#8-storefront). This document explains how the code is divided and the rules that code must keep.

## Parts

| Part | Where | Owns |
| --- | --- | --- |
| Theme button and cart | [`extensions/insignia-theme`](../../extensions/insignia-theme/README.md) | The **Customize** button, replacing the theme's purchase controls, loading the app's code |
| Host | `apps/storefront/src/designer` | The window, the frame, the buyer session, server calls, drafts and cart repair |
| Designer | `frontend/designer/src` | What the buyer sees and edits. No server call, no Shopify code |
| Server | `apps/web` | Eligibility, prices, quotes, uploads, stored drafts |

In the Designer, `designer-state.ts` is the reducer: the design, undo, validation and dialogs. `runtime.ts` runs the effects through the host's ports. `designer.tsx` renders. In the host, `controller.ts` starts everything, `modal.ts` and `frame-host.ts` own the window and frame (`src/back-entry.ts` here gives Back its step, also on the marketing site), `live-ports.ts` implements the ports, `design-custody.ts` and `draft-autosave.ts` keep drafts, and `repair.tsx` shows a cart that needs attention.

## The contract between Designer and host

Mount `Designer` with a product configuration (`configSchema` in `src/config.ts`), `isOpen`, `onOpenChange` and `DesignerPorts` (`src/runtime.ts`). Mount it again for another product or design.

| Port | The host must |
| --- | --- |
| `review.prepare` (optional) | Get a quote for the whole customized cart, and return when it expires |
| `artwork.upload` | Upload, wait for the inspection, and return only an accepted file. It reports `uploading` and `processing` |
| `artwork.apply`, `artwork.renew` (optional) | Attach an accepted file to a position; replace a preview URL that expired |
| `cart.commit` | Return a receipt only after the cart was read back with the change |
| `draft` (optional) | Save the unfinished design when told that it `changed`, or forget it when it was `reverted` |

- **A receipt counts only when it matches**: kind `applied`, the same request, design and operation. Its authority is `shopify` or `local-preview`; `shopify` also needs exact variants. Anything else is a failure and keeps the design.
- **Two identities.** `requestId` guards the screen against late answers. `idempotencyKey` and the design ID stay the same while the same design is retried, so a retry after a lost answer cannot add it twice.
- **Aborting is not undoing.** A remote write may have landed; the host reads the cart and reconciles.
- **Failures** go through `port-failure.ts` and `commit-failure.ts`, which list the facts the Designer understands. Raw provider text never reaches the buyer.
- **Prices in the Designer are estimates.** Review shows the server's amounts, which are exact decimal strings in minor units. Nothing computed in the browser authorizes a purchase.

## Opening

- The product page loads only a small eligibility read. Code, styles and configuration load when the buyer points at, focuses or presses the button.
- The Designer runs in an `about:srcdoc` iframe with its own font and styles, so it and the theme cannot restyle each other. Host and frame are deliberately on the same origin; every message is checked on source, origin and channel. Do not use `document.referrer` for this: Firefox leaves it empty in such a frame.
- Before the frame is ready, a loader in a shadow root uses the same styles, language and theme choice. Startup has a time limit, then a failure with **Retry**.
- Configuration comes from the published version: its photos, positions and sizes, plus prices for the buyer's country. Without complete prices and variant options the Designer does not open, and the cart is left alone.
- Opening reads no signing keys and takes no purchase decision. Quote, acceptance and Add to cart check again, so keep those checks out of the opening path and in the buying path.
- Published IDs can contain characters that the Designer's own IDs may not. `designerAlias` in `src/live-config.ts` makes a safe ID, and the host maps it back to the published one.

## Review and Add to cart

- The quote covers every customized item in the cart. The large figure is the open design; a line below gives the total when there are others. If the open design equals one in the cart, the server has one amount for both, labelled **All customized items**.
- An expired quote keeps its total and button. Pressing Add fetches a new quote: the same terms (`material hash`) continue in that click, other terms are shown and need another click. Returning to the tab renews an expired quote once. There is no periodic refresh, because each quote uses one of the session's limited number.
- While an add is pending, the design cannot be edited or sent twice.
- After a confirmed add the window stays as it was while the cart page opens. If the page is still there after 4 seconds, the button opens the cart by hand. After an unknown or failed add the buyer stays where they are.
- What happens when [the product changed](../../docs/specification.md#the-product-changes-while-customizing) or [cart items can't stay](../../docs/specification.md#cart-items-that-cant-stay) is in the specification.

## Editing and closing

- Opening an item from the cart edits that item; the cart and its accepted price stay until the replacement is confirmed. Switching to another item with unsaved changes asks first.
- Only real changes to artwork, options or quantities count as unsaved. Fetching a quote does not.
- Closing keeps the design while the page is open. The saved draft covers a reload. Drafts, what the browser may store and when a draft is offered again are in [§8.2](../../docs/specification.md#82-state-model).
- Starting anew removes only this browser's pointers to the draft, never files or orders on the server.

## Positions and photos

- A position with a `movementArea` lets the buyer move artwork inside it. The chosen point is `Print.position`, in percent of the photo; without one the merchant's centre applies. A position without a movement area accepts no custom point.
- Each colour can have its own photo and area. A chosen point must keep the whole artwork inside the area of every chosen colour. If no such point exists at a size, the artwork stays at each colour's own centre and can't be moved. The controls and the final check share these rules in `src/position-geometry.ts`, and the server checks again.
- Renewing a photo or artwork preview changes only its URL. It never changes prices, choices or the published version.
- A product without a photo gets the drawn garment; a photo that does not load shows as unavailable.
- Print sizes in centimetres are optional. Without them the Designer names no size and gives no print quality note.

## How the screen adapts

The layout follows the number of choices, never the product's name, its stock or what was typed.

| Choices | Shown as |
| --- | --- |
| One colour, view, method or size | A fixed value, no chooser |
| One combination of options | One quantity field |
| Up to 6 combinations in at most 3 columns | Rows with minus and plus |
| More combinations | A grid, or a list when a column's label is longer than 12 characters |
| 2 to 6 artwork sizes; more | Buttons; a dropdown |
| One position left; several | Added directly; a chooser with search above 8 positions |

- The option labels come from the store and are shown as they are: no plurals, translation or guessing which option is the colour. Swatches appear only with an explicit colour value.
- `availableSizeIds` is required for every row; an empty list means nothing is available. A combination that does not exist and one that is sold out are different things and look different.
- A chosen combination that is no longer available stays visible until the buyer removes it.
- An invalid quantity stays in its field with a message, blocks Review and is not in the total.
- Colour search ignores case, accents and word order.
- `buildShopifyVariantMatrix` turns Shopify's variants into rows and columns. It accepts numeric variant IDs only and refuses missing or ambiguous options instead of inventing combinations.
- `artworkOnly` leaves only the artwork step, without quantities or prices, for the merchant's preview and the artwork page of an order. The zero amounts in that configuration are placeholders, not prices.

## Local preview

Install and build as in the [frontend README](../README.md#run-the-examples), then:

```sh
corepack pnpm dev:ui:customer
```

- `/scenarios` lists the sample products. `/?scenario=<id>` opens one; `&lab=1` adds the preview toolbar and `&example=accordion` starts with sample artwork. `/product` imitates a Shopify product page.
- A sample product is a JSON file in `src/scenarios/`, found automatically. To add one, copy `minimal.json` and give it a unique `id`; `src/config.ts` defines the fields and `check:configs` names the field that is wrong.
- Prices are whole cents. `methodSizePrices` has for each method one price per width of `dimensions`, in the same order, or `null` where that width is unavailable. IDs are letters, digits, `_` and `-`. `x`, `y` and `width` are percentages of the photo, and `width` belongs to the first size. With `"preview": "photo"` every colour needs a photo for every view.
- Uploads and the cart are simulated in memory (`src/demo/local-runtime.ts`); its `failUpload` and `failCommit` options simulate failures. Success here proves nothing about a real cart.
- `src/public.ts` is what a host imports. It must not reach the preview, sample products or simulated ports; `check:runtime` proves that.
- The garment photos come from a public Superfunny product; their sources are in [`product-image-sources.json`](public/product-image-sources.json).

## Checks

[`corepack pnpm check:ui`](../README.md#checks) runs everything. For one part, run `corepack pnpm --filter @insignia/designer <script>`:

| Script | Covers |
| --- | --- |
| `check:runtime` | Ports, retries, late answers, separation from the preview |
| `check:configs` | Sample products and quantity rules |
| `check:quantities`, `check:variants` | Quantity layout; Shopify variants |
| `typecheck:test` | Types of the checks themselves |
