# Storefront integration

The theme extension puts the **Customize** button on product pages, hides the theme's own buy buttons there, and shows cart problems. It loads the code of `apps/storefront`, which opens the [Designer](../../frontend/designer/README.md).

A merchant turns on **Insignia storefront** once, under Theme editor → App embeds, and saves the theme. An app can't do that for them. The embed's file is still called `cart-repair`: renaming it would turn it off in every store. The `customize` block is optional and only chooses another place for the button.

## Which products get the button

Only a product whose published setup requires customization, never a draft.

- **On a product page** Liquid already knows this from the app's own fields. The button then stays, also when our server doesn't answer: the Designer shows that and offers a retry.
- **Elsewhere** the page asks our server: `GET /apps/{prefix}/v1/eligibility?productIds={id},{id},…`, at most 50 per request. The answer is `{ products: [{ productId, configured }] }`. A product that is left out could not be read and counts as a failure for itself only. A `404` means an unsigned request, an unknown or inactive shop or a malformed list. The page then asks once more per product with `productId`, the only form that old servers know.
- **A failure** is tried again when a section loads or the connection returns. It never removes a known button.

The button is a convenience. The [server and Shopify's checkout](../../docs/specification.md#5-signed-cart-authorization-protocol) decide what can be bought.

## Placing the button

- The product is recognized by the theme's component, the form's product ID or the variant IDs. Ordinary products and the cart's checkout button stay as they are.
- It replaces the submit and express buttons of that form, and Horizon's quick-add and sticky bar. It copies the look of the theme's button, not its handlers, IDs or names. When it leaves, it restores only what it changed. In the sticky bar the button is as wide as its text, and a reason that would need room beside it goes into the button.
- A visible `customize` block wins within its own section. A hidden window never suppresses the button elsewhere.
- **It must stay cheap.** After an answer, a variant change or a loaded section it checks at once. Many changes in one frame share one check in the next frame, and resizes count at most every 100 ms. Changes that can't matter, as in carousels and tickers, are ignored.
- Tested with the product forms of [Horizon](https://github.com/Shopify/horizon/blob/main/blocks/buy-buttons.liquid) ([quick-add](https://github.com/Shopify/horizon/blob/main/snippets/quick-add.liquid), [sticky bar](https://github.com/Shopify/horizon/blob/main/sections/product-information.liquid)) and [Dawn](https://github.com/Shopify/dawn/blob/main/snippets/buy-buttons.liquid). Another theme needs its own check and perhaps the block.

After a confirmed Add or removal the page goes to the store's own cart page, because themes have no common way to refresh a cart drawer.

## Rules for Liquid

**Render whole elements** through `customise-control.liquid`. Shopify wraps the output of an app snippet in comments, so a `render` inside an opening tag breaks its attributes, and captured output is no safe true or false. `theme-liquid-browser.test.mts` replays those comments in a browser.

The extension needs no extra permission and never writes to a theme.

## Releasing

`shopify.extension.toml` here is for local preview only: in a release it would register a second extension. A release copies the theme files and CI's assets into a new package that keeps the live extension's UID and name ([procedure](../../deployment/m5-runtime/README.md#activate-a-production-shopify-version)).
