# Operational alerts

A small Cloudflare Worker mails `insignia@optidigi.nl` from `alerts@insigniacustomizer.com` when production stops reporting or reports a problem. Two containers on the server feed it: `snapshot` counts problems in the database and backups, and `heartbeat` sends the counts every minute. What is deployed is in [delivery state](../../docs/delivery/state.md#deployed-identities).

An "ok" here never means that the app or a merchant's shop works: it means that these signals are fine.

## The Worker

[`wrangler.toml`](wrangler.toml) is a template to bundle from a whole checkout, because the Worker takes its words from `packages/observability`: one SQLite Durable Object and a cron every minute. The deployed configuration is private and adds `account_id` and the HTTPS route. The sender and recipient are fixed.

Every request needs `Authorization: Bearer <RELAY_SECRET>`: 32–128 printable ASCII characters, the same in the Worker and on the server. To change it, replace both; requests fail in between. Only `/v1/issues` and `/v1/pulse` have their own, `ISSUES_SECRET`.

| Endpoint | Does |
| --- | --- |
| `POST /v1/heartbeat` | Records the signals. Sends no mail itself |
| `POST /v1/alerts` | Opens or closes one incident of a component |
| `POST /v1/issues` | Mails a new or returned [error from PostHog](#errors-from-posthog). Closed without `ISSUES_SECRET` |
| `POST /v1/pulse` | Hears that events still [pass through PostHog](#a-pulse-through-posthog). Closed without `ISSUES_SECRET` |
| `GET /v1/status` | Shows the last signals, the last pulse, counters and the last mail's provider ID (for 7 days). `readiness` is always `unqualified` |

JSON is at most 4,096 bytes and has exactly these fields:

- **Heartbeat:** `version: 1`, `eventId`, `timestamp`, `signals`. `signals` has `availability`, `backup`, `processing` and `deletion`, and may have `shopify`, each `{"status": "ok"|"problem"|"unknown", "count": <integer>}`.
- **Alert:** `version: 1`, `eventId`, `timestamp`, `component` (one of those), `event` (`problem` or `recovery`), `severity` (`warning` or `critical` for a problem, `info` for a recovery), `incidentId`, `count`.
- `timestamp` is in Unix milliseconds, within 5 minutes of the Worker's clock. IDs are 1–128 letters, digits, `_` or `-`, never something about a customer. A count is 0 to 1 billion.

**When it mails**

- 5 minutes without a heartbeat: one mail, a reminder every 6 hours, and one when it returns. Before the first heartbeat ever, this watch is off.
- A signal that is `problem` or `unknown`: the same rhythm per component. `unknown` never counts as recovered.
- 6 hours without a pulse: the same rhythm. Before the first pulse ever, this watch is off.
- At most 20 mails per UTC day about signals, heartbeats and pulses. Apart from those, at most 10 about errors, 3 about crashed pages of the app and 2 about crashed pages of our website, because anyone can forge such a crash. What goes over is recorded, not sent later.

**It never sends the same mail twice.** The decision is stored before the mail goes out. If the provider gives no clear answer, the result is `unknown`: check the provider's log before you act. A later reminder can repeat such a mail. "Submitted" means that the provider took it, not that it arrived.

Event IDs are kept for 7 days. The same ID with the same content returns the earlier answer; with other content, or a heartbeat older than the last, `409`. Above 20,000 stored events it answers `429`.

### Errors from PostHog

PostHog's own alerts about [errors](../../docs/specification.md#133-usage-events) can't mail, so they call this Worker. In production's project, under error tracking, add two alerts with an HTTP webhook: one for an issue created and one for an issue reopened. Both:

- **URL:** the Worker's origin with `/v1/issues`, method `POST`.
- **Secret header:** `Authorization` with `Bearer <ISSUES_SECRET>` (32–128 printable ASCII characters).
- **Body:**
  ```json
  {
    "event": "{event.event}",
    "eventId": "{event.uuid}",
    "environment": "production",
    "project": "{project.id}",
    "fingerprint": "{event.properties.fingerprint}",
    "name": "{event.properties.name}",
    "description": "{event.properties.description}"
  }
  ```

`environment` is always `production`. The Worker refuses any other value or field and any text that isn't one of our codes. The mail has the same plain words as the [dashboard](../../docs/specification.md#134-the-owners-dashboard), links to both, and the codes. The words come from [`error-words.ts`](../../packages/observability/src/error-words.ts), so new words reach the mails only after the Worker is deployed again.

### A pulse through PostHog

Error mails need PostHog. So that silence doesn't look like "all is well", the app's worker sends the event `statistics_pulse` at its start and every hour, and PostHog passes it on. In production's project, add a destination of the type HTTP Webhook:

- **Filter:** the event `statistics_pulse`, with the property `environment` equal to `production`.
- **URL:** the Worker's origin with `/v1/pulse`, method `POST`.
- **Header:** `Authorization` with `Bearer <ISSUES_SECRET>`, the same as above, and `Content-Type` with `application/json`.
- **Body:** exactly `{"event": "statistics_pulse", "state": "on"}`.

That is about 720 calls a month; PostHog gives 10,000 for free. To see that it works, restart the worker or wait an hour: `lastPulseAt` in `/v1/status` gets a time.

When statistics stop on purpose, or you go back to a worker without the pulse, first turn that destination off, then send the same request yourself with `"state": "off"`. That ends the watch and an open warning. The next pulse starts it again.

**Only fix forward.** While a warning about the pulse is open, a Worker from before it can't read the stored state and mails nothing any more.

## VPS producer and aggregate sources

### Package and image

```sh
node scripts/ci/package-operations.mts WORKER_PACKAGE NEW_BUILD_CONTEXT/operations-package
```

This packs the built worker, the operation and privacy scripts, Node and all migrations, with a checksum manifest: the image is also the [migrator](../m5-runtime/README.md#apply-a-migration-through-the-guarded-schema-owner). `Dockerfile.heartbeat` builds the image from that folder. CI does both; `heartbeat` and `snapshot` in [infra's Compose file](https://github.com/Optidigi/infra/blob/main/apps/insignia/compose.yaml) run it.

### Heartbeat

`heartbeat.mts --loop` reads `/run/insignia/heartbeat.json` (another path: `INSIGNIA_HEARTBEAT_CONFIG`); start from [`heartbeat.example.json`](heartbeat.example.json).

- **`endpoint`:** the Worker's HTTPS origin, without a path.
- **`secretFile`:** a regular file with the relay secret, UID 1000, mode 0600, at most 128 bytes, no newline, mounted read-only.
- **`backupMaxAgeSeconds`:** 1 minute to 7 days. Set it to the real backup schedule; the example has 24 hours.
- **`availabilityProbe`:** the worker's `/ready` on the host's loopback. Run the worker with `INSIGNIA_WORKER_HEALTH_HOST=0.0.0.0` and publish the port there only (`ports: ["127.0.0.1:9464:4301"]`); the probe is then `http://127.0.0.1:9464/ready`. Never publish it on a public interface. Without a probe, availability is unknown.
- **`aggregateFiles`:** the files that `snapshot` writes. `shopify` is optional: add it only after the Worker that knows this signal is deployed, because an older one refuses the whole heartbeat. After the first heartbeat with it, don't put an older Worker back: it can't read the stored state and mails nothing any more. From then on only fix forward.

It never repeats a failed request: the next minute has a new event. It logs fixed codes only, and has no database or provider access.

### Aggregate sources

`heartbeat-snapshot.mts --loop` reads `/run/insignia/heartbeat-snapshot.json` (another path: `INSIGNIA_HEARTBEAT_SNAPSHOT_CONFIG`), the 0600 file of [this example](heartbeat-snapshot.example.json). It writes four small files, each replaced in one step, 0600, in its own 0700 folder:

| File | Content | Problem when |
| --- | --- | --- |
| `backup.json` | `{"completedAt": <Unix ms>}` of the last good backup | Older than `backupMaxAgeSeconds` |
| `processing.json` | `{"observedAt": <Unix ms>, "stalledCount": n}` | Above 0 |
| `deletion.json` | `{"observedAt": <Unix ms>, "overdueCount": n}` | Above 0 |
| `shopify.json` | `{"observedAt": <Unix ms>, "unreachableCount": n}` | Above 0 |

A missing, damaged or future file, and a count older than 2 minutes, is `unknown`. A failed reading replaces the old file with unknown; it never invents a zero.

**Database access.** `databaseStartupFile` is a 0600 file with exactly `{"databaseUrl": "<connection>"}` of a separate role that can only read. [`monitor-grants.sql`](monitor-grants.sql) gives that role single columns and no private content; it is not a migration, so run it yourself. Never use the app's or the owner's credential. Each reading is one read-only transaction with a limit of 5 seconds.

**`stalledCount`** adds up:

- at once: webhooks that failed or whose worker disappeared, artwork e-mails with an unknown result, and blocked shop erasure requests;
- after 10 minutes without a new step: every publish or take-off that isn't live ([find it](../m5-runtime/README.md#unfinished-publishes));
- after `stalledAfterSeconds` (60–86400, default 900): webhooks and artwork e-mails that still wait, artwork that waits for inspection, and merchant photos that were never finished.

`outbox_events` don't count: nothing sends them.

**`overdueCount`** adds up everything that is past its deletion deadline: webhooks, outbox events, artwork, previews, designs, quotes, sessions, drafts, customer links, data of uninstalled shops, erased stores that PostHog still has after 14 days, and website visitors that it still has 14 days after they withdrew or their 12 months were over ([usage events](../m5-runtime/README.md#worker-switches-and-triage)). Order data that is kept after an uninstall counts once it must go. These are pieces of work, not customers: one customer can count several times. Under `--loop`, the file says 0 until the sum has been above 0 for 15 minutes without a 0 in between; a restart starts the 15 minutes again.

**`unreachableCount`** is the number of stores whose orders the worker couldn't read from Shopify for over 10 minutes. It leaves out stores that Shopify froze (402) or locked (423). Blocked (403) and closed (404) ones count, because many at once can be Insignia's own fault. It stays 0 until that is at least 3 stores and a quarter of all stores being read: fewer have a reason of their own. So below 3 stores it never warns. It needs migration 20261231000100.

### Backup marker

Insignia makes no backups itself: the server's shared backup job does ([what is in it](../../docs/delivery/state.md#the-nightly-backup)). `backupSource.markerFile` names the file in which that job reports; no other source is accepted.

The job writes this file **only after a complete backup of Insignia was made and verified**. It writes a temporary file in the same folder and renames it:

```json
{"version":1,"completedAt":1794850000000,"target":"r2"}
```

- **Path on the production host:** `/srv/data/insignia/prod/monitor/backup-marker/insignia-backup.json`, mounted read-only into the container.
- `completedAt` is the completion time in Unix milliseconds. `target` is a label of 1–64 `A–Z a–z 0–9 . _ -`.
- A regular file, no link, UID 1000, mode 0600, at most 512 bytes, with exactly these three fields.
- A failed backup leaves it alone.

A missing, malformed or future marker is unknown; an old one is a problem. It proves only that the job reported success, not that the backup can be restored. The job also owns deleting old backups, so these don't count as overdue here.

## Changing the Worker or the wiring

1. Run the local checks:
   ```sh
   node node_modules/typescript/bin/tsc -p deployment/alerts/tsconfig.json
   node --test deployment/alerts/worker.test.mts
   ```
   They use a simulated mail service and storage. Validate and bundle the Wrangler configuration without deploying.
2. Leave the domain's MX, SPF, DKIM and DMARC records as they are. The recipient must be a verified Email Routing address; only the owner verifies it.
3. Deploy, which needs its own permission ([operating model](../../docs/delivery/operating-model.md#effective-resource-scope)). A changed cron can take 15 minutes.
4. Test a real outage: stop the producer, wait for the mail, start it, and see one recovery mail. Confirm that both arrived and passed SPF, DKIM and DMARC.

Nothing watches Cloudflare or the mail service itself: if they fail, no mail comes.
