# Uninstall lifecycle

How Insignia learns that a store uninstalled it, and what then happens by itself. No operator step is needed. The rules are in [shop erasure](../../docs/architecture/shop-erasure-reinstalled-shops.md); the open case of the protected VAT store is in the [checklist](../../docs/delivery/state.md#owner-and-operator-checklist). This page permits no uninstall or retry.

## The private address

Each installation gets its own secret webhook address, `/api/webhooks/uninstall/<secret>`. Only a signed call to that address ends that installation, never a newer one. A general `app/uninstalled` can't tell which installation it means.

- **Registering** happens when a merchant opens the app, and in the worker for one store per pass. Web and worker need the same `APP_URL`, client ID and client secret. The attempt is stored before Shopify is called; a lost answer is settled by reading the address back, never by registering blindly again.
- **The address is a secret.** We store only its digest; Shopify holds the full address. It may not appear in logs, screens, support output or evidence. If it leaks, treat that as a leaked credential.
- **Logging is off for this path** in the web service of [infra's Compose file](https://github.com/Optidigi/infra/blob/main/apps/insignia/compose.yaml), which has its own router for it. After a change to the proxy, call the path with a harmless test value and check that no log holds it.
- **Rights** are in [`runtime-grants.sql`](runtime-grants.sql). The web role binds an address, the worker ends the installation and erases. Neither can change an address or a decision.

## What the worker logs

| Log | Meaning |
| --- | --- |
| `lifecycle_credential_unavailable` (warning, at most hourly per installation) | The store's credential is missing, inactive or must be renewed. Trying again doesn't help: the merchant must open the app, or the installation must end |
| `queue_job_rejected` with `UNINSTALL_ENROLLMENT_UNAVAILABLE` | Any other failure to register. A warning while another process renews the credential, an error after 5 minutes of that. Also a warning the first time that Shopify gives no answer or refuses the token (401), an error if it is still so 10 minutes later or on the next visit after that |
| `ORDER_FILE_RELEASE_UNAVAILABLE` | Files of ended installations could not be marked for deletion. The deletion of designs goes on |

## After an uninstall

Access ends at once, and uploads that no order needs are deleted. The designs and files of orders go when `shop/redact` arrives, or after 72 hours without a reinstall. The worker clears designs every 30 seconds and marks 1,000 files per pass; the artwork inspector deletes them.

Which installations still have designs to delete (IDs only, read-only):

```sql
SELECT e.shop_id, e.installation_generation, count(*) AS designs
FROM order_data_ended e JOIN purchase_design_payloads p USING (shop_id, installation_generation)
WHERE p.erased_at IS NULL GROUP BY 1, 2;
```

Rows that stay longer than a few minutes mean that the worker's cleanup doesn't run. The deletion alert counts them too.

**General callbacks** end nothing. One is only marked processed once every installation up to the one that was current is inactive, and is fenced for erasure or proven uninstalled by its own private callback. Otherwise it would stay open, alert every hour and hold back the shop's erasure. An old one that can't be tied to an installation stays on hold.

Try uninstalls, reinstalls and lost answers only on a store that you may use for it, never on `insignia-rewrite-dev`. Local tests don't prove Shopify's side.
