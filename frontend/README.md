# Insignia frontend

The merchant screens and the customer Designer. The Shopify app uses the same components: `apps/web` and `apps/storefront` add login, saving, publishing, uploads, quotes and the cart. What runs where is in [deployed identities](../docs/delivery/state.md#deployed-identities).

## Run the examples

Use the Node (`.node-version`) and pnpm (`package.json`) versions of the repository. From its root:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
corepack pnpm dev:admin
# In another terminal:
corepack pnpm dev:ui:customer
```

Each prints its local address and uses sample data; neither can reach Shopify. `dev:admin` serves the built merchant pages of `apps/web` and refuses every save; `INSIGNIA_PREVIEW_STATE` shows them `empty`, `denied`, `unavailable` or `loading`. The Designer simulates uploads and carts. What works there is not proven for the real app.

## Where things are

| Folder | Contents |
| --- | --- |
| `admin/src/islands` | Merchant pages. A `…Container.tsx` connects a page to the server; the component beside it only shows it (`SelectedProductContainer.tsx`, `SelectedProductEditor.tsx`) |
| `admin/src/placement` | Placement editor: canvas, photos, calibration, sizes, methods, copying a setup |
| `admin/src/methods` | Methods and their prices |
| `admin/src/shared` | Product picker, number fields, publish states and other shared parts |
| `admin/examples` | Sample data for tests and `dev:admin`: orders, a [product photo](admin/examples/admin/support/assets/legacy-catalog/README.md) and [Polaris](admin/examples/fixtures/README.md) |
| `designer` | The customer Designer and its local preview. The [marketing site](../apps/site/README.md) opens it with an example product ([README](designer/README.md)) |
| `localization` | All text, in six languages ([README](localization/README.md)) |
| `visualizer` | Canvas and camera in the browser. The geometry for production is in `packages/visualizer` |
| `skills` | Working instructions for screens and translations |

What the accessibility scans of the browser tests in `apps/web/test/admin` leave to a person is in [their README](../apps/web/test/admin/README.md).

Before changing a reducer, an adapter or recovery, read [UI state and effects](../docs/delivery/operating-model.md#ui-state-and-effects). Look for the caller in `apps/web` or `apps/storefront`; how an example behaves does not show what the real app does.

## Checks

```sh
corepack pnpm --filter @insignia/designer exec playwright install chromium firefox
corepack pnpm check:ui
```

After a workspace build, `check:ui` runs the admin, localization and visualizer tests, every Designer check, the embeddable Designer build and the browser tests of the [marketing site](../apps/site/README.md) and the owners' dashboard. CI runs the same. For one part:

```sh
corepack pnpm --filter @insignia/admin-ui typecheck:examples
corepack pnpm --filter @insignia/admin-ui test
corepack pnpm --filter @insignia/designer check:runtime
```
