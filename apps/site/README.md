# insigniacustomizer.com

The marketing site is static HTML in English and Dutch. From the repository root, after [setup](../../README.md#start-locally), run:

```sh
corepack pnpm --filter @insignia/site... build
corepack pnpm --filter @insignia/site dev
```

Open [the local site](http://127.0.0.1:4690). Set `PORT` to change the loopback port. After editing site files, rebuild with `corepack pnpm --filter @insignia/site build` and refresh. Run `corepack pnpm --filter @insignia/site test` with [Chromium and Firefox installed](../../frontend/README.md#checks).

- [Build](build.mts) renders the pages to `dist/`. The server and browser use the same [navigation and footer](src/layout.tsx). [Support](src/support.tsx) and the privacy and terms documents in `public/` only need JavaScript for the header controls. Keep the existing document URLs and fragment IDs.
- The [home page](src/home.tsx) and its [feature and pricing sections](src/sections.tsx) share the [shirt and sample order](src/artwork.tsx). The Designer opens in artwork preview mode with [local files](src/designer.tsx). There is no store, order submission or file upload service. The production sheet is an illustration.
- Keep the review pages, their stylesheet and the video in `public/`. CI copies the built `dist/` into the nginx image and smoke-tests the clean URLs. Production gets the app and site in one [release](../../deployment/m5-runtime/README.md#release-channels).
