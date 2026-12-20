# Customer artwork notification sender

**Live behaviour.** Production web runs in customer mode with `"tenantScopes": "all-active-installations"`, so a buyer who pays without their artwork gets an upload link from `noreply@insigniacustomizer.com` in any active store, unless the store turns it off. It has been on since 16 November 2026 ([release record](../../docs/history/delivery-2026-11-12-to-2026-12-09.md#launch-items-16-november-2026-evening)) and was read back as `customer` on [20 December](../../docs/history/delivery-2026-12-20.md#reviewer-rehearsal-on-production-v12). Who may change the sender or token is in the [operating model](../../docs/delivery/operating-model.md#effective-resource-scope).

The customer email flow is distinct from the operator-alert binding. Verified full-payment insertion plans one durable notification only when retained artwork remains missing. A merchant-shared link can work before payment. No sender automatically drains historical records during development qualification.

`apps/worker/src/customer-artwork-email.ts` uses Cloudflare's sending REST API at `POST /accounts/{account_id}/email/sending/send`. The API accepts an account-scoped API token; Cloudflare documents the permission as **Email Sending: Edit**. Scope the token to the existing Optidigi account only. DNS editing, API-token management, Billing Read and Workers deployment are not runtime sender requirements. Account-level credentials may send from onboarded domains, so the application adapter additionally fixes `from` to `noreply@insigniacustomizer.com`. See [REST authentication/response rules](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/) and [token permission requirements](https://developers.cloudflare.com/email-service/api/send-emails/smtp/).

Arbitrary customer recipients require a qualified Email Sending entitlement; verified destination sending alone does not prove that capability. The existing domain being enabled and its DNS being ready establish those narrower facts only. See [Cloudflare Email Service availability](https://developers.cloudflare.com/email-service/).

Keep the reusable API credential outside the checkout in an owner-readable regular file (0600), with no symlinks. `loadCustomerArtworkEmailProfile` validates custody and expected app/account binding. Example shape, with placeholders rather than credentials:

```json
{
  "version": "cloudflare-customer-artwork-email-v1",
  "accountId": "<existing-account-id>",
  "apiToken": "<privately-supplied-account-scoped-token>",
  "from": "noreply@insigniacustomizer.com",
  "appOrigin": "https://app.insigniacustomizer.com",
  "mode": "development"
}
```

Earlier transport and recipient tests are in the [rewrite-dev history](../../docs/history/rewrite-dev-through-2026-11-15.md#customer-artwork-email-tests-5-november-2026).

A store can turn automatic customer email off in Settings; its waiting notices then settle `SUPPRESSED` without a send ([customer artwork](../../docs/architecture/customer-artwork-integration.md)). The sender configuration is unaffected.

Development mode sends only to the explicitly allocated `insignia@optidigi.nl` address and labels the message as a development test. It does not establish a real customer order or authorization. Customer mode also requires a server-owned sending-qualification port; a configuration string alone does not establish entitlement or recipient-field access. The connected Cloudflare tool credential cannot be exported into the app.

`X-Insignia-Notification` is trace metadata, not provider idempotency. The durable notification claim owns one dispatch. Explicit provider acknowledgement with message ID settles SENT (queued acknowledgement is not proof of inbox delivery); documented structured no-effect denials may enter bounded recovery. A timeout, unknown gateway response or unresolved send settles UNCERTAIN, and is never blindly retried. Original design cleanup erases link and notification authority. Offline restore drops restored intents/capabilities and rotates the link epoch so old URLs cannot revive.

Before enabling customer delivery in a new environment, qualify the actual sender, secure-link endpoint, protected recipient-field access, installed least-privilege roles, absolute retention, worker scheduling and received-message authentication. A successful development test is only the allocated sender-to-admin result, not arbitrary-recipient eligibility or a complete order journey.

## Composed runtime

The web process owns the notification dispatcher because its existing database role owns the narrow link/notification capabilities. The ordinary queue consumer does not gain raw grant or merchant attachment writes. The middleware starts one lazy singleton only when both `INSIGNIA_CUSTOMER_EMAIL_ENABLED=1` and `CUSTOMER_ARTWORK_EMAIL_PROFILE` are supplied. Without these settings, it allocates no sender, timer or database pool. The runner drains at most one notice per 60 seconds, coalesces overlapping calls, uses an unreferenced timer and exposes explicit `runOnce`/`stop` lifecycle methods. Multiple instances still require the same durable one-use database claim.

Development mode processes no queue row by default. A notice becomes eligible only in one of two ways:
- It is listed in `INSIGNIA_CUSTOMER_EMAIL_DEVELOPMENT_NOTICES`, an explicit JSON array of up to 10 notification UUIDs.
- It was planned at or after `INSIGNIA_CUSTOMER_EMAIL_DEVELOPMENT_SINCE`, a canonical ISO instant such as `2026-11-11T23:00:00.000Z`. Set it to the enabling time so earlier notices are never backfilled. A malformed value makes the runtime unavailable rather than permissive.

The recipient is fixed to the allocated admin address (`insignia@optidigi.nl`) and no customer email field is read. The sender itself also refuses any other recipient in development mode. This prevents a dev deployment from draining historical notifications or mailing a buyer address such as a dev-store placeholder.

Customer mode requires `CUSTOMER_ARTWORK_EMAIL_QUALIFICATION_PROFILE`: a private owner-readable evidence-selector file with exact fields below. It references real separately qualified Cloudflare entitlement and Shopify protected-recipient observations; the application never creates or refreshes this evidence. The durable reviewed grant binds the exact account/app/sender and authorized tenant/installations. An optional expiresAt is enforced when it records a genuine provider/token/evidence deadline; there is no daily human requalification policy. Removing or invalidating the grant revokes customer sending. The runtime rechecks them before protected reads and dispatch. The customer recipient reader uses the existing active-installation, scoped, usable offline credential without inventing a recipient or expanding the safe order-label query. Missing/denied/expired recipient authority leaves the notification pending and reports runtime unavailability.

```json
{
  "version": "customer-artwork-email-qualification-v1",
  "accountId": "<existing-account-id>",
  "appOrigin": "https://app.insigniacustomizer.com",
  "sender": "noreply@insigniacustomizer.com",
  "arbitraryRecipients": true,
  "protectedOrderEmail": true,
  "qualifiedAt": "<actual-original-observation-time>",
  "expiresAt": "<optional-genuine-provider-or-evidence-expiry>",
  "providerEvidenceRef": "<owned-provider-evidence-reference>",
  "recipientEvidenceRef": "<owned-recipient-evidence-reference>",
  "tenantScopes": [
    { "shopId": "<qualified-tenant-id>", "installationGeneration": "<actual-generation>", "appClientId": "<actual-app-client-id>" }
  ]
}
```

**Scope modes.** `tenantScopes` is either the explicit list above (at most 100 reviewed installations, each bound to this deployment's app client id) or exactly the string `"all-active-installations"`. Owner decision 16 Nov 2026: the public App Store app uses `"all-active-installations"`, so new merchants need no config edit. In that mode every shop whose current installation generation is active is in scope; the grant itself is still bound to this deployment's account, origin, sender and app client id (`SHOPIFY_CLIENT_ID`), and every other field above stays required. Both modes go through one check (`inQualifiedScope`) before selecting a notice, before the protected recipient read and before dispatch: the notice's exact installation generation must be the shop's current, active one, so a reinstalled or uninstalled generation is never mailed. A merchant opts out with **Settings → Customer emails** (`merchant_preferences.customer_artwork_email`); their waiting notices settle `SUPPRESSED` and are never sent. Any other string, an empty list or an empty string rejects the profile.

```json
{ "...": "fields as above", "tenantScopes": "all-active-installations" }
```

Supplying placeholder values or simply changing the mode is not qualification. No new paid account, DNS record, app scope, real customer send or notification backfill follows from this template.

Unreadable/missing customer email leaves the notice pending and sets a bounded five-minute retry deadline, allowing other eligible notices to proceed. It logs runtime unavailability and sends nothing. Known no-effect provider denials use recurring safe reconciliation through the original retention deadline: five-minute initial backoff, then hourly backoff after twelve actual attempts with continued operator alerts. The diagnostic attempt count remains monotonic; temporary quota/auth denials do not create a permanent twelve-attempt stop. Every recurrence repeats active installation/profile/payment/missing-slot/retention checks; uncertain dispatch is never automatically reclaimed. The monitor sees only lifecycle metadata and reports stalled/uncertain delivery plus overdue capability expiry.
