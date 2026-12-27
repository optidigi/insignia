# insigniacustomizer.com

The public marketing site (English + Dutch, privacy and terms). Plain static files in `public/`,
served by nginx (`nginx.conf`, clean URLs).

Edit the HTML/CSS in `public/` and merge to `main`; `staging.insigniacustomizer.com` then follows by
itself. Production gets it together with the app, in one [release](../../deployment/m5-runtime/README.md#release-channels).
