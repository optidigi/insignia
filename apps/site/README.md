# insigniacustomizer.com

The public marketing site (English + Dutch, privacy and terms). Plain static files in `public/`,
served by nginx (`nginx.conf`, clean URLs).

- Edit the HTML/CSS in `public/` and merge to `main`.
- The site is released together with the Shopify app: one release, one git tag (`stable`).
  The `site` job of `.github/workflows/ci.yml` builds and smoke-tests the image on every full CI
  route (pull requests, merge groups and full main pushes); for each main commit,
  `.github/workflows/images.yml` publishes the archive of its merge-group run (or full push run) as
  `ghcr.io/optidigi/insignia-site:sha-<commit>` next to the four app images. `:main` for all five
  then moves to the newest main commit that has all five (checked first, then moved together).
- The prod server runs it as app `insignia-site` (Optidigi/infra): staging at
  `staging.insigniacustomizer.com` follows `:main` automatically; prod follows `:stable`, which
  `.github/workflows/release.yml` moves for all five images to one commit. Rolling back means
  releasing an older commit, which rolls back the app and the site together. The site no longer
  has a release of its own (git tag `site-stable` is retired); see
  [release channels](../../deployment/m5-runtime/README.md#release-channels).

Previously deployed straight to a Cloudflare Worker (`insignia-site`) without a repo; these files
were recovered from the live site on 2026-11-30.
