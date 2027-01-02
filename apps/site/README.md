# insigniacustomizer.com

The marketing site is a static [Astro](https://docs.astro.build) site in English and Dutch. From the repository root, after [setup](../../README.md#start-locally), run:

```sh
corepack pnpm --filter @insignia/site... build
corepack pnpm --filter @insignia/site dev
```

Open [the local site](http://127.0.0.1:4690); edits show at once. Add `--port` to change the port. The `preview` script serves the built `dist/` instead. Rebuild before `corepack pnpm --filter @insignia/site test`, which needs [Chromium and Firefox](../../frontend/README.md#checks).

- **Pages:** each address is a file in [`src/pages`](src/pages) with its title, description and address in both languages. A text page uses the [document layout](src/layouts/Document.astro), where only the header needs JavaScript. Keep the existing addresses and fragment IDs. `404.astro` is what nginx answers for an address that doesn't exist, in each language.
- **Home:** one interactive [component](src/components/home.tsx), because the hero, the [sections](src/components/sections.tsx) and the language switch share the shopper's design. The Designer is the store's own, [opened](src/components/designer.tsx) with the [example product and its prices](src/components/product.ts), and loads only then. Add to cart fills the order on the page. There is no store, order submission or file upload service. The production sheet is an illustration. `?demo=shopper` and `?demo=store` open a demo on arrival: the Demo menu links to them from other pages.
- **Buttons:** blue and white ones are one [component](src/components/button.tsx). Use it for a new one too.
- **Editor demo:** a copy of the merchant's product editor in [`src/components/merchant`](src/components/merchant), loaded when a visitor is about to open it. It keeps everything in the page and hands its setup to the Designer for Preview in store. The section shows pictures of it: after a change to how the demo looks when it opens, build the site and run `corepack pnpm --filter @insignia/site pictures`.
- **Email addresses:** the comments around the content in the [layout](src/layouts/Layout.astro) stop Cloudflare from rewriting them, which would break the page's scripts.
- **Files:** Astro puts a hash in the names of scripts and styles, because Cloudflare lets browsers keep those for hours. `public/` keeps fixed addresses, including the review pages with their stylesheet and the video.
- **Statistics and cookies:** [`src/statistics`](src/statistics), as [Usage statistics](../../docs/architecture/usage-statistics.md#the-website) says. Off unless `PUBLIC_STATISTICS_KEY` is set during the build, and silent at any address but our own. Only [`visitor.ts`](src/statistics/visitor.ts) loads PostHog, after a yes. It names what a recording may not show: look there after a change to the demos.
- **Release:** CI copies the built `dist/` into the nginx image and smoke-tests the addresses. Production gets the app and site in one [release](../../deployment/m5-runtime/README.md#release-channels).
