# Migration 88: shop erasure uninstall window

`20261218000100_shop_redact_uninstall_window.sql` lets the worker accept a `shop/redact` that arrived up to 5 minutes before the private uninstall proof ([the rule](../../../docs/architecture/shop-erasure-reinstalled-shops.md#uninstall-window-migration-88)). Use this page to find out why a request is held, to pause shop erasure, and for a restored database from before this migration.

The SQL files run as the schema owner, from this folder, and print counts and codes, never identifiers:

```sh
owner() { ssh -o BatchMode=yes prod "docker exec -i $DB psql -X -At -U insignia -d insignia"; }
owner < preflight.sql
```

## Why a request is held

`preflight.sql` is read-only and prints a verdict per case:

| `held` reason | Meaning |
| --- | --- |
| `STILL_ACTIVE`, `GRACE_NOT_ELAPSED` | Installed, or uninstalled less than 48 hours ago |
| `REQUEST_BEFORE_INSTALLATION`, `OUTSIDE_FROZEN_SCOPE` | The request cannot be about this installation |
| `PRIVATE_PROOF_MISSING`, `PRIVATE_PROOF_NOT_EXACT`, `PRIVATE_PROOF_TOO_LATE` | No private callback, one for another installation, or more than 5 minutes after the request |
| `GENERIC_UNINSTALL_MISSING` | No verified generic uninstall of this installation before the request |
| `EARLIER_GENERIC_UNINSTALL_MISSING` | An earlier installation has none of its own, so the one counted here could be its late retry |
| `OPEN_DATA_REQUEST`, `OTHER_REQUEST_FENCE` | An unprocessed customer data request (at most 7 days), or a fence from another request |

`held_for_now` counts the cases that only wait for time or a job. The worker erases those later without another check. Never change the rule or the data to get a case through.

## Pausing shop erasure

`owner < pause.sql` takes the worker's right to decide held requests and to drain fenced shops, and fails without a change if another role could still do it. Repeat its last query until it prints `running_erasure|0`. `owner < resume.sql` gives the rights back; what it then erases cannot be undone.

- **Not paused:** a new `shop/redact` for a shop that is uninstalled in its first installation still writes its fence at once and deletes rows. Artwork cleanup, customer privacy requests and webhook intake go on too.
- While paused the worker logs `UNINSTALL_PRIVACY_RECOVERY_UNAVAILABLE` on every pass.
- Do not run `scripts/privacy/runtime-grants.sql` or `deployment/lifecycle/runtime-grants.sql` meanwhile: they grant the paused functions again.

## A restored database from before it

An isolated restored copy has no worker, so nothing starts erasing: apply 88 as in step 4 of the [database restore](../database-restore/README.md), before importing the restore exclusions.

With a running worker, applying it starts irreversible erasure. Follow the [full steps in Git](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/deployment/m5-runtime/privacy-uninstall-window/README.md), which pause first.

CI runs the files in this folder in the order of those steps on synthetic data ([test](../../../packages/database/test/shop-privacy-uninstall-window-rehearsal.test.ts)).
