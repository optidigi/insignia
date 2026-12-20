# Shopify self-review before resubmission (21 December 2026)

A check of Insignia against Shopify's published requirements, made on 20 and 21 December 2026 before the owner resubmits. It is a snapshot. The live checklist stays in [Shopify review resubmission](../delivery/shopify-review-resubmission.md).

Production ran Shopify app version 12 (`2026-10` API). No code was changed.

## How it was checked

- **Sources:** shopify.dev pages read on 20 December 2026 (listed at the end). The pages show no "last updated" date.
- **Repository:** `main` at `c446e4e7`.
- **Live checks** (curl from the dev host, no browser):
  - Staging `POST /api/webhooks/shopify` for `customers/data_request`, `customers/redact` and `shop/redact`, each with no HMAC and with a wrong HMAC: **401** in all six cases, no 5xx. `GET` on the same path: 404. No signed request was sent.
  - Production `GET https://app.insigniacustomizer.com/admin/home?shop=example-test.myshopify.com&embedded=1`: 200 with `frame-ancestors https://example-test.myshopify.com https://admin.shopify.com`. Without `shop`: `frame-ancestors https://admin.shopify.com`. Also HSTS (1 year), `nosniff`, `Referrer-Policy: no-referrer`. TLS 1.3, Let's Encrypt certificate valid until 6 February 2027.
  - `app-bridge.js` is the first `<script>` in the served admin HTML, after the `shopify-api-key` meta tag.
  - `https://insigniacustomizer.com/`, `/privacy`, `/terms` and `/nl/privacy` return 200. `/demo.mp4` returns 200 as `video/mp4`. Support is `mailto:insignia@optidigi.nl`, linked on every site page.

**Status key.** MET: evidence in the repo or a live check. LIKELY MET: consistent with the code, no direct proof. GAP: missing or unproven where Shopify can fail the app. OWNER-ONLY: Partner Dashboard, Dev Dashboard or listing, which only the owner can see.

## Gaps

| # | Requirement | Severity | Finding | Fix |
| --- | --- | --- | --- | --- |
| G1 | [3.1.3 IP allowlist](https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements) | Would fail review | Public apps must configure **and enforce** an Admin API IP allowlist in the Dev Dashboard. Shopify's [deadlines](https://shopify.dev/docs/apps/build/dev-dashboard/ip-allowlist): public apps without one delisted and blocked from new installs from 20 November 2026; API access revoked and the app uninstalled everywhere on **15 January 2027**. The repo has no record that one is set. The code already treats an allowlist 403 as non-final (`packages/shopify/src/refresh.ts:55`, `packages/database/src/repositories/shop-credentials.ts:52`). | Owner: in the Dev Dashboard for the production app (and staging), add the production host's public egress address(es) used by web, worker and the release verifier. Run "Test against recent traffic" over 30 days, then turn on enforcement. Any Admin API call from another host (for example operator readbacks from the dev host) will then get 403. Record the setting in the runbook. |
| G2 | [3.2 Request only necessary scopes](https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements) | Risk | `read_product_listings` is an optional scope (`shopify.app.prod.toml:38`), but no runtime query uses it. It appears only in the release verifier's grant list (`scripts/release/profiles.mts:16`) and on the public scope page. All other scopes have a use (see the scope table). | Confirm why it is requested. If it has no use, drop it in the next app version. Otherwise say why in the reviewer instructions. |
| G3 | [1.1.9 Buyer consent before charges](https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements) | Risk | Quote shown before Add to cart and matched at checkout (`docs/delivery/shopify-review-resubmission.md:130`). Shopify has not said how it classifies the Cart Transform price. | Nothing new. Keep the explanation in the reviewer instructions. |
| G4 | [2.1.1 No critical errors](https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements) (artwork chooser) | Risk | The native Safari file panel on macOS and iOS is unverified (`docs/delivery/shopify-review-resubmission.md:28,61`). Playwright WebKit passed. A reviewer reported this flow in an earlier round. | One check on a real Mac or iPhone if one becomes available. |
| G5 | [Theme app extension JS size](https://shopify.dev/docs/apps/build/online-store/theme-app-extensions/configuration) | Nice to have | Shopify suggests (does not enforce) at most 10 KB compressed JS referenced by the block schema. No size record was found. The Lighthouse impact is measured and within limits. | Record the compressed bootstrap size in the next release record. |
| G6 | Accessibility ([BFS 4.1.1](https://shopify.dev/docs/apps/launch/built-for-shopify/requirements), badge only) | Nice to have | Orca run fixed; NVDA, JAWS and VoiceOver unverified (`docs/delivery/state.md`, Unverified). Not an App Store requirement. | None before resubmission. |

## Matrix

### Policy and billing

| ID | Requirement | What Insignia does | Evidence | Status |
| --- | --- | --- | --- | --- |
| 1.1.1 | Use session tokens | App Bridge ID token sent as `Bearer`, exchanged server-side for tokens | `apps/web/src/server/admin/auth.ts:408`, `packages/shopify/src/admin-online-identity.ts` | MET |
| 1.1.2 | Use Shopify checkout | Customized lines go through native cart and checkout via Cart Transform | `extensions/insignia-cart-transform/shopify.extension.toml`; test orders in `docs/delivery/shopify-review-resubmission.md:69-81` | MET |
| 1.1.9 | Buyer consent before charges | Quote before Add to cart | see G3 | LIKELY MET |
| 1.1.12 | Web-based app | Embedded web app | `shopify.app.prod.toml:5` | MET |
| 1.2.1 | Shopify App Pricing or Billing API | Shopify App Pricing (managed): merchants pick plans on Shopify's `pricing_plans` page | `apps/web/src/server/admin/billing.ts:12` | MET |
| 1.2.2 | Implement billing correctly | Access gated on Partner API `activeSubscription`, as [Shopify advises](https://shopify.dev/docs/apps/launch/billing/managed-pricing) | `packages/shopify/src/active-subscription.ts`; rehearsal `docs/delivery/shopify-review-resubmission.md:131` | MET |
| 1.2.3 | Allow plan changes | Free, Standard and Pro switched both ways without reinstall | `docs/delivery/shopify-review-resubmission.md:132` | MET |
| 1.3.1 | No review incentives | None found in UI | — | LIKELY MET |

### Functionality, embedding and install

| ID | Requirement | What Insignia does | Evidence | Status |
| --- | --- | --- | --- | --- |
| 2.1.1 / 2.1.2 | No critical or minor errors | Full reviewer rehearsal on production v12 with no app problem | `docs/history/delivery-2026-12-20.md#reviewer-rehearsal-on-production-v12`; G4 | LIKELY MET |
| 2.1.3 | Merchant UI | Embedded admin (Home, Products, Methods, Orders, Settings) | `apps/web/src/pages` | MET |
| 2.2.2 | Consistent embedded experience | Polaris web components (`polaris-2.0.js`), `s-app-nav` | `apps/web/src/layouts/AdminLayout.astro:28,39` | MET |
| 2.2.3 | Latest App Bridge, script before other scripts | `cdn.shopify.com/shopifycloud/app-bridge.js` first script in head (live check) | `apps/web/src/layouts/AdminLayout.astro:23,30` | MET |
| 2.2.4 | GraphQL Admin API | All Admin reads and writes are GraphQL | `packages/shopify/src/orders/read-order.ts:94`, `packages/shopify/src/availability-hold-v3.ts:195` | MET |
| 2.3.1 | Install from a Shopify surface | Managed installation, no shop-domain prompt | `shopify.app.prod.toml:39` (`use_legacy_install_flow = false`) | MET |
| 2.3.2 / 2.3.4 | Authenticate immediately after install and reinstall | Managed install + token exchange; reinstall rehearsed | `apps/web/test/admin/managed-install-bootstrap.test.mts`; `docs/delivery/shopify-review-resubmission.md:131`; automated checks passed 18 Nov (`docs/history/delivery-2026-11-12-to-2026-12-09.md:266`) | MET |
| 2.3.3 | Redirect to app UI after install | `application_url` is `/admin/home`; `/` redirects there (302, live) | `shopify.app.prod.toml:5`; `apps/web/test/admin/embedded-redirect.test.mts` | MET |
| [Iframe protection](https://shopify.dev/docs/apps/build/security/set-up-iframe-protection) | Per-shop `frame-ancestors` (checks `MISSING_EMBEDDED_CSP`, `STATIC_FRAME_ANCESTORS`) | Shop domain + `admin.shopify.com`; non-embedded pages use `'none'` | live check; `apps/web/src/server/admin/frame-ancestors.ts:9`; `apps/web/src/pages/artwork-upload.astro:7` | MET |
| [ID tokens](https://shopify.dev/docs/apps/build/authentication-authorization/session-tokens) | No reliance on third-party cookies | Bearer ID token per request; no app cookie seen on admin responses (live) | `apps/web/src/server/admin/auth.ts:408` | MET |

### Security, data and webhooks

| ID | Requirement | What Insignia does | Evidence | Status |
| --- | --- | --- | --- | --- |
| 3.1.1 | Valid TLS | TLS 1.3, valid to 6 Feb 2027 (live) | live check | MET |
| 3.1.2 | Expiring offline tokens | Stores and refreshes `refresh_token` with expiry | `packages/shopify/src/refresh.ts:91-113,186` | MET |
| 3.1.3 | IP allowlist configured and enforced | No record | G1 | GAP |
| 3.2.1 | `read_all_orders` only if needed | Not requested | `shopify.app.prod.toml:37` | MET |
| 3.2.2–3.2.5 | Other restricted scopes | None requested | `shopify.app.prod.toml:37-38` | MET |
| 3.2 (general) | Only necessary scopes | All used except optional `read_product_listings` | scope table; G2 | GAP (risk) |
| [Compliance webhooks](https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance) | Subscribe to all three | `compliance_topics` set | `shopify.app.prod.toml:30-32` | MET |
| same | Verify HMAC, 401 if invalid | Raw-body HMAC with timing-safe compare; 401 on failure | `packages/shopify/src/webhook.ts:77-87`; `apps/web/src/server/shopify-webhook.ts:77`; staging live check 6× 401 | MET |
| same | 200 on receipt | 200 after durable inbox write | `apps/web/src/server/shopify-webhook.ts:70-72`; `apps/web/test/shopify-webhook.test.mts` | MET |
| same | Act within 30 days; delete shop data after `shop/redact` | Automatic erasure live; retention decision | `docs/delivery/shopify-erasure-retention.md`; `docs/delivery/shopify-review-resubmission.md:149-156` | MET |
| [Protected customer data](https://shopify.dev/docs/apps/launch/protected-customer-data) | Level 1 (orders) and Level 2 (order email) approved | Reads `order.email` for artwork-upload links; 16/16 questions answered 18 Nov | `packages/shopify/src/orders/customer-artwork-recipient.ts:9`; `docs/history/delivery-2026-11-12-to-2026-12-09.md:266`; `docs/history/rewrite-dev-through-2026-11-15.md:258` | OWNER-ONLY |
| [API versioning](https://shopify.dev/docs/api/usage/versioning) | Supported version | `2026-10`, latest stable, usable until 16 Oct 2027; 2027-01 is the release candidate | `shopify.app.prod.toml:9`; extensions `api_version` | MET |

**Scope use.** `write_products`: product status and metafields (`packages/shopify/src/availability-hold-v3.ts:195`). `read_publications`: publication reads (`availability-hold-v3.ts:158`). `read_orders`: order reads (`packages/shopify/src/orders/read-order.ts:94,550`). `write_cart_transforms` and `write_validations`: Function provisioning (`packages/shopify/src/function-provision.ts:126`). `read_markets`: primary Market (`packages/shopify/src/primary-market.ts:59`). `unauthenticated_read_product_listings`: buyer Market availability (`packages/shopify/src/storefront/market-availability.ts:42`). `write_app_proxy`: artwork proxy (`shopify.app.prod.toml:44-47`). `read_product_listings` (optional): no use found.

### Listing and submission

| ID | Requirement | Evidence | Status |
| --- | --- | --- | --- |
| 4.1.x, 4.2.x, 4.3.x, 4.4.x | Name, pricing, claims, images, tags | Listing is in the Partner Dashboard; submitted 18 Nov | OWNER-ONLY |
| 4.3.2 | Only list fully supported languages | English listing; Dutch deferred (`docs/delivery/state.md`, After App Store approval) | OWNER-ONLY |
| 4.5.3 | Demo screencast | `https://insigniacustomizer.com/demo.mp4` 200 (live) | MET |
| 4.5.4 / 4.5.5 | Test credentials and instructions without external login | v6 text ready but not pasted; reviewer login unverified | OWNER-ONLY |
| 4.5.6 | Emergency developer contact | Partner Dashboard field | OWNER-ONLY |
| Privacy policy | Public URL | `/privacy` 200 (live); `apps/site/public/privacy.html` | MET |
| Support contact | Reachable | `mailto:insignia@optidigi.nl` on all site pages (`apps/site/public/index.html:17,29`) | MET |

### Online store (5.1) and theme app extension

| ID | Requirement | What Insignia does | Evidence | Status |
| --- | --- | --- | --- | --- |
| 5.1.1 | Theme app extension, no theme code edits | App block `customize` and app embed `cart-repair`; no theme or Asset API scopes | `extensions/insignia-theme/blocks/customize.liquid:5`, `cart-repair.liquid:25`; `shopify.app.prod.toml:37` | MET |
| 5.1.2 | Shows correctly in theme editor and store | Buyer checks on v11 and v12 | `docs/delivery/shopify-review-resubmission.md:14-19` | MET |
| 5.1.3 | Setup instructions with deep links | Home shows setup status via `app.extensions()` and deep links (`addAppBlockId`, `activateAppId`) | `frontend/admin/src/shared/storefront-setup.ts:59,66`; `frontend/admin/src/islands/MerchantHomeContainer.tsx:165` | MET |
| 5.1.5 | Collected data reaches the merchant | Artwork and orders shown in the admin | reviewer rehearsal | LIKELY MET |
| TAE limits | 10 MB total, 100 KB Liquid, 30 blocks | Source 96 KB, 2 blocks | `extensions/insignia-theme` | MET |
| Lighthouse (best practice; BFS 2.2.1) | Score drop at most 10 points | v12: +0.57 (EUR), −0.34 (USD) | `docs/history/delivery-2026-12-20.md#production-lighthouse-version-12` | MET |

### Built for Shopify (badge only, not needed for approval)

Not applied for. Insignia does not yet meet the volume criteria (1.2.1: 50 paid installs; 1.2.2: 5 reviews). Already in place: App Bridge in head (3.1.1), theme app extension clean uninstall (3.2.1), no Asset API writes (3.2.2), `s-app-nav` (4.1.4), setup status via `app.extensions()` (4.2.3), Lighthouse within 10 points (2.2.1). Admin Web Vitals (2.1.x) are unmeasured.

## Counts

Of the 44 rows above (gap table excluded): **MET 33**, **LIKELY MET 4**, **GAP 2** (3.1.3, unused optional scope), **OWNER-ONLY 5**.

## Sources

- [App Store requirements](https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements)
- [Pass app review](https://shopify.dev/docs/apps/launch/app-store-review/pass-app-review), [App quality checks](https://shopify.dev/docs/apps/launch/app-store-review/app-quality-checks), [Best practices](https://shopify.dev/docs/apps/launch/shopify-app-store/best-practices)
- [IP allowlist](https://shopify.dev/docs/apps/build/dev-dashboard/ip-allowlist)
- [Built for Shopify requirements](https://shopify.dev/docs/apps/launch/built-for-shopify/requirements)
- [Theme app extensions](https://shopify.dev/docs/apps/build/online-store/theme-app-extensions), [configuration](https://shopify.dev/docs/apps/build/online-store/theme-app-extensions/configuration)
- [Privacy law compliance](https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance), [Protected customer data](https://shopify.dev/docs/apps/launch/protected-customer-data)
- [Iframe protection](https://shopify.dev/docs/apps/build/security/set-up-iframe-protection), [ID tokens](https://shopify.dev/docs/apps/build/authentication-authorization/session-tokens), [Authentication](https://shopify.dev/docs/apps/build/authentication-authorization)
- [Billing](https://shopify.dev/docs/apps/launch/billing), [Shopify App Pricing](https://shopify.dev/docs/apps/launch/billing/managed-pricing)
- [API versioning](https://shopify.dev/docs/api/usage/versioning)
