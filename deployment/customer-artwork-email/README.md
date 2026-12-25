# Email about missing artwork

When an order is fully paid and artwork is still missing, Insignia plans one email with an [upload link](../../docs/architecture/customer-artwork-integration.md). It is sent from `noreply@insigniacustomizer.com` through Cloudflare. This is separate from the operator alerts.

Production sends to the customers of every active installation. Who may change the sender or token is in the [operating model](../../docs/delivery/operating-model.md#effective-resource-scope).

**Merchants can turn it off** in **Settings → Customer emails** (`merchant_preferences.customer_artwork_email`, on by default). Notices that are waiting are then settled `SUPPRESSED` and never sent, also not after turning it on again. A notice that was claimed just before the change still goes out.

## Sending

The web process sends, because its database role owns the link and notice functions ([`customer-artwork-email.ts`](../../apps/worker/src/customer-artwork-email.ts) is the Cloudflare client). It handles at most one notice per minute. A durable claim before each send makes sure that several processes send it once.

| State | Meaning |
| --- | --- |
| `PENDING` | Waiting. Without a readable customer address it tries again after 5 minutes |
| `DISPATCHING` | Claimed; the request may be on its way |
| `SENT` | Cloudflare accepted it and gave a message ID. That does not prove delivery to the inbox |
| `NO_EFFECT` | Cloudflare clearly refused. Tried again after 5 minutes, and hourly after 12 attempts, until the design's retention date |
| `UNCERTAIN` | No clear answer. **Never sent again automatically**: Cloudflare documents no way to look the message up, and the `X-Insignia-Notification` header does not prevent duplicates |
| `SUPPRESSED`, `CANCELLED` | Settled without sending |

Every attempt checks again that the installation is the shop's current, active one, that the order is paid and that artwork is missing. The monitor alerts on stalled and uncertain notices.

## Configuration

Without `INSIGNIA_CUSTOMER_EMAIL_ENABLED=1` and `CUSTOMER_ARTWORK_EMAIL_PROFILE` nothing starts. A profile is a file outside the deployed application, owned by the runtime user, mode 0600, without symlinks.

The **sender profile** holds the credential. Its token needs only Cloudflare's **Email Sending: Edit** on the one account; sending to arbitrary customers also needs that account's entitlement ([Cloudflare Email Service](https://developers.cloudflare.com/email-service/)).

```json
{
  "version": "cloudflare-customer-artwork-email-v1",
  "accountId": "<account-id>",
  "apiToken": "<account-scoped-token>",
  "from": "noreply@insigniacustomizer.com",
  "appOrigin": "https://app.insigniacustomizer.com",
  "mode": "customer"
}
```

**Mode `customer`** also needs `CUSTOMER_ARTWORK_EMAIL_QUALIFICATION_PROFILE`, which records that Cloudflare allows arbitrary recipients and Shopify allows reading the customer's address. Fill it from real observations; the application only checks it. Removing it stops customer email.

```json
{
  "version": "customer-artwork-email-qualification-v1",
  "accountId": "<account-id>",
  "appOrigin": "https://app.insigniacustomizer.com",
  "sender": "noreply@insigniacustomizer.com",
  "arbitraryRecipients": true,
  "protectedOrderEmail": true,
  "qualifiedAt": "<time-of-the-observation>",
  "expiresAt": "<optional, only a real expiry>",
  "providerEvidenceRef": "<reference>",
  "recipientEvidenceRef": "<reference>",
  "tenantScopes": "all-active-installations"
}
```

`tenantScopes` can instead be a list of 1 to 100 installations: `{ "shopId": "…", "installationGeneration": "…", "appClientId": "…" }`. Anything else refuses the profile.

**Mode `development`** sends only to `insignia@optidigi.nl`, marks the message as a test and never reads a customer's address. It sends nothing until you name notices, so it cannot mail old ones:

- `INSIGNIA_CUSTOMER_EMAIL_DEVELOPMENT_NOTICES`: a JSON array of up to 10 notice UUIDs; or
- `INSIGNIA_CUSTOMER_EMAIL_DEVELOPMENT_SINCE`: an ISO time such as `2026-11-11T23:00:00.000Z`; notices planned from then on count.

A development email proves only that the sender works, not that customers can be mailed.
