# Insignia frontend

This folder contains the selected merchant UI and customer Designer, plus isolated examples. The current integration reuses their presentation and reducers in `apps/web` and `apps/storefront`, with authenticated services for persistence, publication, artwork, quotes and cart operations. Deployment and owner visual acceptance are separate from local integration; see [current delivery state](../docs/delivery/state.md).

## Where the UI runs

The merchant UI and the customer Designer run in the Shopify app on production (`app.insigniacustomizer.com`) and staging. [Deployed identities](../docs/delivery/state.md#deployed-identities) own what runs where, and the [active assignment](../docs/delivery/state.md#active-assignment) owns current qualification and limits. The `insignia-rewrite-dev` development stack is no longer a deployment target; its store stays protected ([operating model](../docs/delivery/operating-model.md#effective-resource-scope)). The November rewrite-dev demo products and UI observations are in the [history](../docs/history/rewrite-dev-through-2026-11-15.md#rewrite-dev-ui-review-notes-november-2026).

## Run the examples

Use the repository's pinned Node (`.node-version`) and pnpm (`package.json`) versions. From the repository root:

```sh
corepack pnpm install --frozen-lockfile
# Build the existing shared types/validators, then the UI:
corepack pnpm -r --filter './packages/**' build
corepack pnpm build:ui
corepack pnpm dev:ui:admin
# In another terminal:
corepack pnpm dev:ui:customer
```

The commands print their local URLs. The admin demo uses a local frame renderer and fixture server; it starts no backend service. The customer demo's `/scenarios` page offers example products. Its `/product` page is a labelled development host stand-in, not an Insignia storefront/cart page.

## Folder map

| Folder | Purpose |
| --- | --- |
| `admin/src` | Merchant UI components, pages, browser workflows, reducers and styles |
| `admin/examples/admin` | Optional local demo host, example orders/catalogs, fake responses and browser storage |
| `admin/src/islands/SelectedProductEditor.tsx`, `SelectedProductContainer.tsx` | Selected product presentation and authenticated backend composition |
| `admin/src/islands/use-free-product-choice.ts`, `free-product-slot.ts` | Choosing the edited product for Free from its editor, and what the editor knows about the product that holds Free |
| `admin/src/islands/selected-product-notices.ts`, `selected-product-publish-dialog.tsx` | The editor's notices and publish-issue texts, and its publish review |
| `admin/src/placement` | Selected placement model, editor/dialog reducers, draft with undo history, photo loads, calibration, canvas helpers, variant photos, photo assignment, image usage, customer preview, setup copy and Method-manager state, plus the placement UI components and CSS (canvas, outline sorting, image measurement, size and method settings, image picker and view image dialog, Method manager, variant photo panel, setup-copy dialog/review/destinations), used by production and the examples |
| `admin/examples/admin/support/placement-*` | Local preview storage/publication adapters, setup-copy demo ports and entry, Method library, demo scenarios and the standalone placement preview |
| `admin/src/islands/publish-issue-step.ts`, `product-photo-removed.tsx` | Which editor step solves a publish problem, and the notices for a photo that is gone: removed in Shopify, or an upload that is no longer stored |
| `admin/src/islands/SelectedMethods.tsx`, `MethodsContainer.tsx` | Selected Methods presentation and authenticated catalogue composition |
| `admin/src/methods` | Selected Method configuration, prices, index, summary, dialog and editor state used by production and the examples |
| `admin/src/shared/product-picker.ts`, `use-product-picker.ts` | Shopify's own product picker with Insignia's filter, and **Configure product** on Home and Products |
| `admin/src/shared/decimal-input.mts` | Decimal parsing/formatting shared by price fields, Methods and the placement editor |
| `admin/src/shared/purchase-remaining.ts` | What is left to make of an order line after refunds, shared by the order page and production sheets |
| `admin/examples/admin/support/method-*` | Method demo catalog, fixtures, product setups and isolated example adapters |
| `designer/src` | Selected light/dark customer configurator and its reducer/runtime |
| `designer/src/demo`, preview shell and scenario files | Optional sample data, local upload/cart results and Shopify host stand-in |
| `localization` | Shared English, Dutch, German, French, Spanish and Italian UI text and locale state |
| `visualizer` | Browser canvas/camera interactions; production geometry delegates to canonical `packages/visualizer` |

Some shared selected components remain beside example composition. Keep those components and their reducers; do not delete the whole support folder. The production routes use the selected placement/Methods composition identified above. The selected publication-state classifications remain in `admin/src/islands/publication-state.ts`. The replaced editor/workflows have been retired; accepted publication/history authority remains in the application/backend.

See the [UI retirement record](../docs/history/selected-ui-retirement.md) for removed entrypoints, retained contracts and deployment status.

## State and implementation guidance

Follow the [UI state and effects guidance](../docs/delivery/operating-model.md#ui-state-and-effects) when changing selected reducers, async adapters or recovery. Use the ownership map above to inspect the real production caller; example behavior is not evidence of live integration. Consult historical visual baselines only for affected presentation decisions.

## Replaceable examples

The demo order/catalog server, sample products, in-memory saves, browser-local drafts and simulated publication/upload/cart outcomes are examples. They do not authorize production operations. The [confirmed target](../docs/architecture/implementation-plan.md#15-confirmed-selected-frontend-integration-target) defines the integration requirements; its research is in the [action map](../docs/history/frontend-backend-map.md). The preview server cannot forward writes to Shopify. Its child Astro process renders UI frames and has no API routes or server services.

The customer configurator has a separate embeddable entry, `designer/src/index.ts`. Run `corepack pnpm --filter @insignia/designer build:library` for its embeddable build. It produces JS, CSS and TypeScript declarations without importing the demo host, scenario catalog or fake upload/cart implementation. It requires host inputs and upload/cart ports. `apps/storefront/src/designer` supplies real session, upload, design restoration, quote-review and cart ports. The artwork-only portal uses its separate secure post-order capability; merchant preview cannot purchase or persist artwork. Use the stylesheet in an isolated modal document/iframe, not in the surrounding Shopify theme document.

All customer flows use the selected Designer, including products with retained production choices. Products without those choices retain the selected presentation unchanged. Opaque production-choice definitions/labels travel with selected merchant snapshots and independent copies, while accepted order values remain immutable.

Shopify owns the product page, cart and checkout. After a matching verified add/update or confirmed removal, the selected modal closes and navigates to Shopify’s locale-native cart. Manual close and failed/unknown operations keep the current page. Local demo success does not prove a real cart operation. Example totals must not authorize production purchases.

Production hosts use server-confirmed currency and current authentication authority. Browser storage holds only the buyer session capability, the latest unfinished-design pointer and unresolved operation custody ([spec §8.2](../docs/architecture/implementation-plan.md#82-state-model)); it is not authoritative product or store data. Save and Publish remain separate. Method inheritance/overrides, review decisions, production dimensions and movement are carried by shared contracts. See [selected Designer wiring](../docs/architecture/selected-live-designer.md) and [customer artwork](../docs/architecture/customer-artwork-integration.md) for the buyer and post-order boundaries.

## Checks

The source has strict compiler coverage. After the workspace build, install the designer browser and run the complete frontend gate:

```sh
corepack pnpm --filter @insignia/designer exec playwright install chromium firefox
corepack pnpm check:ui
```

This runs admin, localization and visualizer tests; every existing designer `*-check.mts` suite (including browser/localization and variant checks); and the embeddable library/artifact checks. The normal Designer build produces the embeddable JS/CSS/declarations before the demo. The full repository check includes this gate after build and strict compiler checks. CI installs both web and designer browser versions; frontend-only changes take the full route.

Useful focused commands:

```sh
corepack pnpm --filter @insignia/admin-ui typecheck:examples
corepack pnpm --filter @insignia/admin-ui test
corepack pnpm --filter @insignia/designer typecheck:test
corepack pnpm --filter @insignia/designer check:runtime
corepack pnpm --filter @insignia/designer check:configs
```

Browser localization checks write generated captures beneath the ignored `.m1-artifacts/frontend/customer-language/` directory.

The customer runtime checks enforce the separation between the configurator and its demo. Repository CI still checks the existing production applications independently. The guided tour remains deferred.
