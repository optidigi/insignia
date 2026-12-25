# Insignia customer Designer

The Designer is the customizer modal a buyer opens from a Shopify product page. Shopify owns the surrounding product page, cart and checkout. The [frontend README](../README.md) owns the source map, launch commands and the example-only boundary. `apps/storefront/src/designer` connects the Designer to the live storefront services.

## Run the local preview

After the workspace build in the [frontend README](../README.md#run-the-examples), run `corepack pnpm dev:ui:customer` from the repository root and open the URL it prints (normally http://127.0.0.1:5173/). `?example=accordion` starts with sample chest and back prints and the chest section expanded; the normal URL starts empty. The `/product` route is a labelled developer host preview, not a customer-facing Insignia product or cart page.

## Integration entry

`corepack pnpm --filter @insignia/designer build:library` emits `dist-library/designer.js` and `designer.css`; its entry is `src/index.ts`. The regular build and `src/main.tsx` are the optional local demo. Both consumers use one `frontend/localization` source.

## Runtime and local preview

`src/designer.tsx` accepts `DesignerPorts`, `isOpen`, `onOpenChange`, optional initial artwork/prints or an `initialDesign` for editing, and an optional `renderClosed` callback. It imports no preview host, scenario catalog or browser upload implementation. The host should remount the editor for a different product/design session. `designer-state.ts` owns the document, baseline for dirty checks, undo, validation, modal state and request/results. It owns no saved-design collection or URL route.

`src/runtime.ts` coordinates two asynchronous effects:

- `artwork.upload(file, { requestId, target, signal })` returns an artwork ID, usable preview URL and dimensions. The local implementation reads and decodes a file in browser memory. A connected implementation must upload, inspect and return an accepted asset reference.
- `cart.commit({ requestId, idempotencyKey, design, artworks, operation, signal })` resolves with a matching `CartReceipt` only after the adapter has verified the requested cart application. A fulfilled promise without an applied receipt is a failure. Request IDs guard UI responses; the separate idempotency key and design ID survive retries of the same unconfirmed snapshot. A confirmed submission retires that attempt, so another identical new design gets its own identity.

While a commit is pending, duplicate submission and editor changes are blocked. Closing, navigation and unmount abort pending work. Aborted or superseded results cannot close the editor. Rejections preserve the draft and allow retry. Abort is a cancellation signal, not proof that a remote write was rolled back; the connected adapter must reconcile uncertain results and preserve idempotency.

The local entry is deliberately separate. `main.tsx` mounts `PreviewShell`, which selects fixtures. `src/demo/local-designer.tsx` injects `src/demo/local-runtime.ts`, supplies sample artwork, owns the in-memory saved-design collection, navigates the development `/product` stand-in and renders `StorefrontHostPreview`. Its receipt authority is always `local-preview`. `createLocalRuntime({ failCommit: true })` and `{ failUpload: true }` provide deterministic failures for tests without pretending to be HTTP services.

For a connected entry, mount `Designer` directly with host-owned inputs and real adapters. Do not import `PreviewShell`, `LocalDesigner`, the local runtime, `StorefrontHostPreview`, the scenario catalog or JSON fixtures. The host closes its modal in `onOpenChange(false)` and retains Shopify's own product/cart controls. The optional `renderClosed` callback is only a way for an embedding host to resume or load another design; the local preview supplies its developer controls there.

This is an integration boundary, not a production protocol. The storefront's connected adapters are in `apps/storefront/src/designer` (`live-ports.ts`); quotes, acceptance and cart authorization are server-side ([spec §8.4](../../docs/architecture/implementation-plan.md#84-acceptance-and-cart-application)). `ProductConfig`, `Design` and numeric local model totals remain editor view models and preview estimates. Review must display the server's exact currency and integer minor amounts, carried as decimal strings in JSON. The current local price calculation must not authorize a production purchase. A `shopify` receipt label is a trusted adapter assertion for UI handoff, not authorization evidence by itself.

`npm run check:runtime` exercises the public runtime with delayed, failing, malformed, canceled and stale results, local add/edit, replay and independent identical additions. It also bundles `Designer` alone and checks that no local host, fixture catalog, sample artwork or `FileReader` implementation is reachable. The normal `npm run build` still builds the local Vite preview. The repository browser suite additionally checks actual pending/failure/cancel UI, uploads, add/edit/resume, history and light/dark desktop/phone rendering.

## Customer positioning

A placement position with a `movementArea` lets the buyer move the artwork inside that area. The chosen point is stored as `Print.position`, a percentage point on the preview; when it is omitted the merchant's configured centre applies (`src/model.ts`). Each colour can have its own area. A chosen point must keep the whole artwork inside the area of every chosen colour; the dashed area shows the artwork's room at the current size. Without a common spot at a size, the artwork stays at each colour's own centre and can't be moved. The controls and the final check share these rules in `src/position-geometry.ts`. Positions without a `movementArea` keep fixed-position controls. The interactive controls are in `src/inline-positioning.tsx`. The storefront carries the position into the cart line (`apps/storefront/src/designer/group-key.ts`).

## Product scenarios

Open http://127.0.0.1:5173/scenarios for the fourteen configurable preview scenarios. Choose an empty start or a sample design, then switch product or starting state from the separate preview toolbar. Hide controls shows the customer layout at full viewport height. Switching scenarios resets all local state.

JSON files in `src/scenarios/` define the store, product options, views, positions, widths, methods, availability, images and demo prices. Optional option-presentation labels can name the row and quantity axes and show row choices as swatches or named choices; they do not change the local option matrix or connect it to Shopify variants. [SCENARIOS.md](SCENARIOS.md) explains the schema and the presentation-only phone-case fixture. Run `npm run check:configs` to validate the fixtures and model contracts.

The UI adapts to one or many options. Single row choices and views have no chooser; one quantity-axis value has a single quantity field; a single remaining placement adds directly. Methods and widths belong to each placement. The desktop row-choice list is bounded and searchable, and the phone picker sits at the right edge. Larger quantity axes wrap, and unavailable option combinations are disabled with a visible explanation.

See [UI-DATA-AUDIT.md](UI-DATA-AUDIT.md) for the store-data dependencies and production requirements. The Sponsor hoodie adds 18 positions with search and view filtering. Placement thumbnails use the configured photo or illustration and a marker derived from the same preview coordinates. Long filenames can be expanded in the artwork library, while compact controls preserve their extensions.

Artwork widths use a static value for one choice, buttons for two to six, and a native dropdown for longer lists. The Many artwork widths scenario contains twelve width choices. Focused checks cover one to 24 options at desktop, 390px and 320px widths, including selection, preview scaling, pricing, review and cart editing. Evidence is in `artifacts/width-options/`.

The Large colour range scenario contains 60 colours. Search uses a floating label and a clear action. The larger picker keeps its header and search visible while swatches scroll, and finds labels without requiring matching accents or word order. Checks and captures are in `artifacts/colour-picker/`.

## Explicit option data

Quantity presentation is automatic. `quantity-layout.ts` chooses single, compact, grid or long-label list entry from the configured tuples and labels. `quantity-entry.tsx` renders the choices through the existing reducer. The policy does not inspect product names, current stock counts or entered quantities. Small sets support mixed quantities without adding rows manually; grids retain direct size entry. Long option lists support search without hiding selected or invalid entries. A retained unavailable or retired selection has an explicit Remove action before Review can continue.

`npm run check:configs` includes the adaptive quantity policy/reducer checks. `npm run check:quantities` runs those checks alone. Those config and quantity checks (`scripts/config-check.mts`, `scripts/quantity-entry-check.mts`) are what covers the scenario fixtures; no browser suite in this repository runs every scenario.

The step labels are Artwork, Quantities and Review for every product. Optional `optionPresentation` has `rowOption: { label, display }` and `columnOption: { label }`. Labels are displayed unchanged; no singularization, pluralization, product classification or colour-name lookup is used. Missing metadata uses generic named choices. Swatches require explicit hex data; hex is optional for named choices.

Each row requires an explicit `availableSizeIds` list, including an empty list when nothing is available. For real Shopify inputs, `buildShopifyVariantMatrix` accepts canonical numeric variant IDs, explicit availability and selected option name/value tuples from `m7-config-v2`. It rejects missing/ambiguous metadata and preserves only actual combinations. Its output supplies the row/column view, exact `variantMatrix` and availability lists; parse the merged product view model with `configSchema` before mounting Designer. A config change starts a new mounted design session. The complete Shopify host/quote/cart integration is still not implemented.

The runtime derives `Design.variants` from current mapped cells and quantities. A local fixture without exact identities cannot accept a Shopify-authority receipt. Numeric/GID aliases, fabricated combinations and numeric coercion are not accepted. Run `npm run check:variants`, `npm run check:runtime` and `npm run check:configs` for focused contracts.

`artworkOnly` limits the UI to an artwork preview. It hides quantity navigation, commerce footer, all price cues and theme controls; its scope notice remains visible. The merchant's draft (`src/artwork-preview-config.ts`, opened in the store by `apps/storefront/src/designer/draft-preview.ts`) carries only supported photo/area/method choices, with an explicit appearance selection when required. Internal zero amounts represent option eligibility in that adapter and must not be used as buyer prices or currency evidence.

## Assets

The 24 garment images cover six colours and four views from Superfunny's public product configuration. They total about 2.14 MiB after resizing to a maximum of 1200px and JPEG quality 82. [The asset manifest](public/product-image-sources.json) records provenance, dimensions and hashes. Sample artwork is original SVG content. Icons are in `src/legacy-icons.tsx`, taken from the legacy storefront.

## Checks

The [frontend README](../README.md#checks) runs the full UI gate. Focused package scripts: `check:runtime`, `check:configs`, `check:quantities` and `check:variants`, for example `corepack pnpm --filter @insignia/designer check:runtime`.

## History

The October 2026 prototype log (control polish, flow, verification runs, theme audit, the removed product-return experiment) is in the [Designer prototype history](../../docs/history/designer-prototype-2026-10.md). Dated reviews: [dark mode](../../docs/history/designer-dark-mode-review-2026-10-20.md) and [reference notes](../../docs/history/designer-reference-notes-2026-10-20.md). [Scenarios](SCENARIOS.md), [scenario coverage](SCENARIO-COVERAGE.md) and the [UI data audit](UI-DATA-AUDIT.md) describe the preview fixtures.
