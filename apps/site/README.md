# insigniacustomizer.com

The public marketing site (English + Dutch, privacy and terms). Plain static files in `public/`,
served by nginx (`nginx.conf`, clean URLs).

Preview the files in `public/` locally. For clean URLs, run the site image
with the supplied nginx configuration. [Infra #129](https://github.com/optidigi/infra/pull/129)
retires the permanent marketing preview. The Shopify test app is separate.
Production gets the site and app together in one
[release](../../deployment/m5-runtime/README.md#release-channels).
