# UI reference

What the code does not tell you about the screens. Where things are is in the [frontend README](../../frontend/README.md); the Designer has [its own README](../../frontend/designer/README.md).

## Merchant screens

- **New controls are Polaris.** The native table, chart and editor controls are a fixed list, `scripts/boundaries/selected-native-presentation.json`. Don't extend it to silence `check:boundaries`; only a requested design may add one.
- **Editor header buttons need visible text as well as an accessible label.** App Bridge copies `textContent` to Shopify's header and drops `accessibilityLabel`. `useAdminPageReady` gives Bridge the heading again once the page is shown; check the header after a fresh load in Shopify, since the DOM alone does not prove it.
- **Dialogs go beside the `inert` region**, not inside it, as in `SelectedProductEditor.tsx`.
- **Polaris differs from its types.** Links in a section's secondary-action slot may not render, a control with `display: contents` leaves its grid cell, and text alignment does not reach a native paragraph. Look at the rendered result.
- Keep the existing layouts and reducers when you replace what is behind them. Example request shapes do not prove that the backend accepts them.

## Designer and storefront

- **Failures are a union, not flags.** Add a case to `commit-failure.ts` with its view in `commitFailureView()`. Errors cross the frame only through `portFailure()`, which lists the allowed codes and fields on both sides.
- **A prepared quote or saved draft is a hint**, never permission to buy. A quote in preparation must be cancellable and must not block closing.
- **Preparing in the background is invisible**: no focus change, dialog, scroll lock, buyer session or cart call.
- Draft pointers and the quantities they are based on are owned by `design-custody.ts`. A save that changes nothing writes nothing, not even the pointer.
- The loader uses the shared `primitives.css` and theme variables through `.css?inline`. Tests that bundle with esbuild must load those files as text.
- Upload progress has only `uploading` and `processing`. Don't invent percentages.

## Theme

Read the [extension README](../../extensions/insignia-theme/README.md) first.

- **`render` is an HTML boundary.** Shopify puts comments around an app snippet's output, also inside `capture`. Render whole elements, never attributes, and don't compare captured output as a value. Theme check does not catch this; the rendered-template tests do.
- Eligibility decides what to show, never what may be bought. After a temporary failure it can be tried again, but not by polling.
- **An event is not proof that the theme's cart refreshed.** Go to the cart page only after the receipt matches Shopify's answer.
- Themes differ in how they clean up the cart. After a removal was sent, read the cart before sending anything else.

## Browser tests

- Name the file `*browser*`: CI runs those with a browser and the others without.
- Test the storefront and Designer in Chromium **and** Firefox. Only Firefox leaves `document.referrer` empty in the frame.
- In Playwright's Firefox, `locator.click()` on a Polaris primary button in an `s-modal` can lose the click. Use `page.mouse.click` or the keyboard. After a forced click, assert the result.
- A finished click does not mean the frame got its message. Wait for the window's closed state before checking focus or scrolling; don't sleep.
- In a real store, find the frame inside the open dialog. Shopify has other iframes.
- Replace a failing behaviour test by a fix, not by an assertion about source text or selectors.
