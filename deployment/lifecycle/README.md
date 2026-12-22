# Unattended lifecycle runtime

Source enrollment runs at verified merchant authentication and independently in
worker reconciliation, one current tenant per pass. Worker and web require the
same canonical HTTPS `APP_URL`, client ID and client secret. Use the qualified immutable
runtime artifact and schema-owner migration/grant workflow; this document does
not authorize a release, scope change, deployment or store uninstall.

An active installation whose offline credential is missing, needs reauthorization or
is no longer active is skipped and logged as `lifecycle_credential_unavailable` at
warn level, with its `shopId` and a `LIFECYCLE_*` class, at most once per installation
per hour (per worker process). It needs the merchant to reauthorize or the
installation to be retired; retries cannot fix it. Every other enrollment failure
is `queue_job_rejected` with `UNINSTALL_ENROLLMENT_UNAVAILABLE`, an error except
while another holder is refreshing the credential (`failureKind` `credential.busy`
or `credential.stale`): that is a warning, and an error once the same installation
still meets it five minutes later.

Before native qualification, verify that access, request, proxy and exception
logs exclude `/api/webhooks/uninstall/*` destination values. Treat a leaked
destination as a credential incident. Never expose subscription URIs through
merchant DTOs, telemetry, support output or public evidence. Only its digest is
stored locally; the provider subscription necessarily retains the private URI.

The web service in infra's [live Compose file](https://github.com/Optidigi/infra/blob/main/apps/insignia/compose.yaml) has an exclusive
canonical-host `/api/webhooks/uninstall/` router with priority1100, the existing
web service, and access logs/tracing disabled for that router.
The base canonical router and global proxy settings remain unchanged. Verify
the rendered Compose file, then prove suppression with a non-secret sentinel
on the actual route before registering any private destination. A parsed Compose
PASS does not prove the native proxy or upstream logging configuration.

Use `runtime-grants.sql` with explicit existing role identifiers. The web role
receives authenticated webhook bytes and binds immutable destination authority;
the worker performs expected-generation deactivation and bounded erasure
recovery. Neither role can rewrite destination identity, authority or decisions.
Existing tenant/credential/inbox grants remain necessary and are not widened by
this template. Verify actual effective roles before native use.

Registration records dispatch before IO. A lost response is reconciled by exact
topic/URI readback; it is never recreated blindly. A genuine HMAC callback on the
exclusive dispatched destination can qualify that generation even before create
acknowledgment, without inventing a provider subscription ID. A definitive
no-effect rejection can retry; confirmed missing/drifted registration gets a
new capability while retaining the old immutable binding. Failed provider reads
never establish uninstall.

An authoritative callback affects its exact generation. A newer installation
survives delayed callbacks. Actual shop-privacy receipts can obtain separate
recovery decisions for independently inactive generations; an original BLOCKED
decision is never rewritten. A successor generation (2 or higher) qualifies
only when one of its own private callbacks was collected no later than the
request, or within the 5-minute uninstall window of migration 88, and it has
been inactive for 48 hours (design:
`docs/architecture/shop-erasure-reinstalled-shops.md`).
Customer/privacy cleanup and physical object deletion retain their existing
isolated workers and deadlines.

The uninstall ends all access at once, but the designs and artwork of orders are
deleted later: when `shop/redact` arrives, or after 72 hours without a reinstall.
Uploads that no order needs go at once. No operator step is needed. The worker clears the
designs every 30 seconds. A separate step marks the files that no order uses any more, 1,000
per pass; it reports `ORDER_FILE_RELEASE_UNAVAILABLE` when it fails, and the clearing goes on
without it. The artwork inspector then deletes the files.
Which installations are due (identifiers only, read-only):

```sql
SELECT e.shop_id, e.installation_generation, count(*) AS designs
FROM order_data_ended e JOIN purchase_design_payloads p USING (shop_id, installation_generation)
WHERE p.erased_at IS NULL GROUP BY 1, 2;
```

Rows that stay longer than a few minutes mean that the worker's cleanup does not run; the
deletion alert counts them too
([rules](../../docs/architecture/shop-erasure-reinstalled-shops.md#order-data-between-uninstall-and-erasure-migration-96)).

Generic callbacks cannot identify an installation. Their accounting freezes a
trusted local generation ceiling and can record **generation-private cleanup
staged** only after every generation through that ceiling is independently
inactive and has an actual immutable privacy fence. This does not verify that
generic event's purpose, establish physical deletion, or claim erasure of shared
merchant defaults belonging to a newer installation. Without fences, the
receipt is only marked processed once every generation through its ceiling is
inactive and either fenced or proven uninstalled by its own processed private
callback. This records no disposition, erases nothing early (the payload keeps
its seven-day deadline) and has no installation effect. It stops a
never-fenced receipt from staying pending, alerting hourly and, after its route
expires, holding shop erasure as unresolved transport. Expired/unbound legacy
evidence stays an explicit HOLD. The current global subscription is not removed
by source implementation; any app configuration release remains separately
authorized and qualified.

Qualify native registration, delivery, immediate uninstall/response-loss races,
reinstall and cleanup only on an explicitly allocated disposable installation.
Protect rewrite-dev. Local HTTP/PostgreSQL/SDK tests are not native evidence. The [current checklist](../../docs/delivery/state.md) owns installation-specific status, unresolved effects, protected fixtures and exact next owner/operator actions; this runbook does not grant another uninstall or retry.
