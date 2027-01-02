# Current state and open checks

This file owns what runs now, what is still unproven and what the owner or an operator still has to do. Who may do what is in the [operating model](operating-model.md#permissions).

## Active assignment

**The resubmission to Shopify.** Everything built for it is live ([deployed identities](#deployed-identities)).

1. **Agent:** walk through the app once more as the reviewer would, on the live Shopify version ([checks](shopify-review-resubmission.md#what-the-last-reviewer-found)).
2. **Owner:** then resubmit, before about 29 January 2027, when Shopify's automatic check expires ([checklist](shopify-review-resubmission.md)).

No feature has gone to a share of stores yet. Statistics history starts on 1 January 2027; about ten website visits of that day are ours.

### Unverified

- **Company buyers:** any company order on production, a visitor's cart that is taken into a company login, and whether staff also need the extra step for a submitted draft within its signed days.
- **Preview in store:** Safari, Firefox and the Shopify mobile app.
- **Translations:** no native speaker has read the newest German, French, Spanish and Italian texts.
- **Accessibility:** NVDA, JAWS and VoiceOver, and any screen reader inside a real store. Orca was only run against local pages, before the focus changed during an upload and after Open request. Also a configured sold-out product and missing variant-cell descriptions in a live store.
- **Dashboard and website:** Safari and a screen reader; the dashboard also in Firefox, and its row of numbers on a real iPhone.
- **Statistics never caused in a test:** a full Free plan, demos that fail to load, and visits from search, AI and social media.
- **On a real store or device:** the app proxy's 429 with `Retry-After`, **Renew** on an expired quote, the phone keyboard with the pinned editor canvas, scrolling through Products on a phone, and when messages appear and go in a visible tab. Also German cart messages, because the store that was looked at publishes only English.
- **Market check:** the fallback for a locked sales channel was never seen working live.

What the Shopify review itself left unchecked is in [its checklist](shopify-review-resubmission.md#what-the-last-reviewer-found).

### Open checks

Remove a line once it is done.

- **Deleting a store's data, also at PostHog:** `insignia-erase-1230` uninstalled the app on 30 December at 12:54 UTC. Expected: Shopify's `shop/redact` around 1 January, our request to PostHog a day later, and the store's events gone around 11 January.
- **Deleting website visitors who withdrew:** eleven test visitors withdrew on 1 January between 13:41 and 14:27 UTC. Expected: the worker has PostHog delete them a day later, and every row in `site_visitors` has `deleted_at`.
- **What shoppers do in the Designer, per day:** the totals of 1 January of `insignia-hardening-eu-1125` and `insignia-790-repro-1212` reach PostHog on 2 January and match what the test round did.
- **Owners' dashboard (owner):** each owner logs in once and sees "Production" and no merchants, and our own stores under Test.
- **Next Shopify review:** watch purchase discovery [as described](shopify-review-resubmission.md#during-the-next-review). Shopify has yet to confirm how it classifies the Cart Transform price under its fee guidance ([1.1.9](shopify-review-resubmission.md#other-review-items)).

### Open issues

- Volume prices for companies are not built: a product that has them can't be customized for that company.
- If Shopify has not run a new store's cart Functions 30 minutes after they were created, the next publish turns blocking on and every cart on that store fails until it does ([spec §6.2](../specification.md#62-function-installation-and-projections)).
- Renovate's [dashboard](https://github.com/optidigi/insignia/issues/728) lists the updates that wait for approval.
- Two Renovate pull requests (#1637, #1638) wait until 2 January 21:00 UTC: two small packages in the lockfile are younger than three days.
- Nine GitHub alerts (three for `css-what`, six for `domutils`) stay until `svgo` and `node-html-parser` update them: they only parse our own files at build time.

Work that nobody has started is in the [backlog](../backlog/README.md).

### Test stores and test orders

They all stay, of both apps, until after the resubmission and its final confirmation. Don't uninstall or remove any before the one cleanup that follows then. It covers:
- **Production stores:** `insignia-produsd-1214`, `insignia-prodfresh-1214`, `insignia-review-1220`, `insignia-rv-1221`, `insignia-review-1221b`, `insignia-final-blind-1221`, `insignia-final-nl-1221`, `insignia-final-rv-1221`, `insignia-recheck-rv-1221`, `insignia-recheck-mer-1221`, `insignia-last-rv-1221`, `insignia-last-gbp-1221`, `insignia-prel-gbp-1223`, `insignia-review-1229`, `insignia-erase-1230` (uninstalled on 30 December to follow a real erasure), `insignia-limits-probe` (installed and uninstalled on 1 January to read a reason), `insignia-790-repro-1212` (Pro; its test payment was turned on with the owner's yes for test order #1001 of 1 January, an order with artwork to follow), `insignia-demo-20261118` (the App Store pictures and video, with test order #1004 of 30 December) and the "Philippines" Market added to `insignia-produsd-1214` for a country check.
- **Test app stores:** `insignia-staging-us-review`, `insignia-staging-u8gmwyhx`, `insignia-blind-1214`, `insignia-reg-a-1214`, `insignia-reg-e-1214`, `insignia-v992-1214`, `insignia-embed-1214`, `insignia-s8fresh-1214`, `insignia-free958-1214`, `insignia-blind-1221`, `insignia-t2-gbp-1222`, `insignia-t2-jpy-1222`, `insignia-t3-b2b-1222` (its company contact with the owner's mailbox must go in the cleanup too), `insignia-t4-life-1222`, `insignia-t5-review-1222`, `insignia-t7-nl-1222`, `insignia-r4-keep-1222` (uninstalled on 22 December to follow a real erasure), `insignia-r5-review-1222`, `insignia-s2-shop-1222`, `insignia-s3-edit-1222`, `insignia-s4-back-1222`, `insignia-s5-review-1222`, `insignia-r20-home-1222`, `insignia-checks-1224`, `insignia-r21-review-1223` and `insignia-r28-review-1226`.
- **Orders**, with their drafts, published test products and, in production, test uploads: every test order on the stores above, on `insignia-hardening-eu-1125` (the EUR/two-Market fixture), `insignia-staging-u8gmwyhx` and `insignia-staging-us-review`.

### Standing owner decisions

- Fresh installs, creating and allocating development stores, and complete testing are allowed (#790).
- The infra CI runner work is owned by another agent. Don't touch it.
- Keep the free Pro test plan on `insignia-790-repro-1212`: it costs nothing and keeps Pro features testable in production.

### After App Store approval

Outside the code: choose "Make fully visible" for the listing (until then only its direct URL works), add the Dutch listing, ask Partner Support to delete the unused billing event `customized_order_paid`, and let the owner uninstall or delete the November review stores `insignia-demo-20261118`, `insignia-review-20261118-1522` and `insignia-final-20261118-1840`.

## Deployed identities

`Optidigi/infra` (`apps/insignia/`) owns the live Compose file, image pins and settings. Record the identities of every manual production change here.

**Production**, `app.insigniacustomizer.com`, host alias `prod`, Compose project `insignia-prod` ([layout](../../deployment/m5-runtime/README.md#live-layout)). All images follow `:stable` at `cddf4ee66c7a345b562ecfc6ea9ca6687d45bdcc`, tree `e332d45bca2e8a0b943838cb765c25999cd32d73`, released on 1 January 2027 ([tracker](https://github.com/optidigi/infra/commit/961cff21), [release run](https://github.com/optidigi/insignia/actions/runs/53216375935)). How far the server can go back is in the [rollback limits](../../deployment/m5-runtime/README.md#rollback-limits).

| Component | Identity | Source |
| --- | --- | --- |
| Shopify Active version | `1320695103489`, profile `prod-release55-f5de6c5c-20270101`, source `f5de6c5c`, `maxLineFlags` 3, `maxLines` 64. The sole Active version; web runs its profile. `moduleHash` `48e981d626df2851637008ad1960c940ade448aebed260b9150985300e51430d`. | [Binding](../../deployment/m5-runtime/prod-release55-f5de6c5c-20270101-release-binding.json), [infra #167](https://github.com/optidigi/infra/pull/167) |
| Shopify rollback | Production release 47 `1320150761473`, profile `prod-release47-15a81e94-20270101`, with the same Functions and limits. Nothing further back. Never release [these versions](operating-model.md#never). | [Rollback procedure](../../deployment/m5-runtime/README.md#activate-a-production-shopify-version) |
| Functions | Cart transform module `78ad9095…`, cart validation module `88b8a9ea…`. Both keep their registrations. | `4cfe9c8d46dba107539ed5ab331c8d707e0bf06d` |
| Web | `ghcr.io/optidigi/insignia-web@sha256:cad66b693adac9e57b39b39b948f5578bc46de1e47fa905a4a7aeebbc772d107` | `cddf4ee6` |
| Worker and signer | `ghcr.io/optidigi/insignia-worker@sha256:cfb6dbaafa8677b606760ce0246ba5ff734052ec05457ebb665584005921a74d` for both. Automatic shop erasure is enabled. | `cddf4ee6` |
| Monitor | `heartbeat` and `snapshot` use `ghcr.io/optidigi/insignia-heartbeat@sha256:b86aa35da556d48b2fb3996fcf385851bfedaa02e7ceb26f59540585b9ae5f58`. The Cloudflare Worker `insignia-alerts` that mails runs version `059b8aed`. [Don't put an older one back](../../deployment/alerts/README.md#a-pulse-through-posthog). | `cddf4ee6` |
| Host inspector | `insignia-prod-inspector.service` from `ghcr.io/optidigi/insignia-inspector-host@sha256:f21febfe6539915c86ac76b38950026cb2b04d5d2ce1d80d193e80e029060ec8`. | `cddf4ee6` |
| Owners' dashboard | `insignia-prod-dashboard-1` from the web image, `dashboard.insigniacustomizer.com` behind Cloudflare Access. | [infra #146](https://github.com/optidigi/infra/pull/146) |
| PostHog | EU, organization Insignia, with two projects: App (389261) and Website (429066). One server key reads and deletes in both. | [infra #149](https://github.com/optidigi/infra/pull/149), [#166](https://github.com/optidigi/infra/pull/166) |
| Database | PostgreSQL 18.7. Application schema 125 through `20270101000300`, queue schema 49 (pg-boss 12.42.1). | [Rollback limits](../../deployment/m5-runtime/README.md#rollback-limits) |
| Marketing site | `insigniacustomizer.com` follows `:stable` through the infra tracker. Image `ghcr.io/optidigi/insignia-site@sha256:51fce88fa97bcff83d3a95c7df6a192e514daf84a6d05d60f8d8251cbad70d59`. Its statistics are on ([turning them off](../../deployment/m5-runtime/README.md#the-websites-statistics-off-or-an-older-worker)). | `cddf4ee6` |

Only the owner's development and review stores are installed in production, among them the [test stores](#test-stores-and-test-orders).

`git diff --stat <deployed commit> origin/main -- <service paths> ':!*.md'` lists a service's undeployed code. Changes to the storefront or the Designer also need a new Shopify version.

**The Shopify test app**, Insignia Staging (client `10e4569ab23b399437095bed15d68842`), stays with its test stores and orders until after the resubmission. There is no staging environment, so no server is behind it:

- **Active version:** Staging 30 `1313831059457`, profile `staging-insignia-staging-30-ad59f28f`, Functions source `f1e6813c`, `maxLineFlags` 3. [Binding](../../deployment/m5-runtime/insignia-staging-30-ad59f28f-release-binding.json).
- **In its stores** the Insignia pages and the **Customize** buttons don't work. The test orders stay in Shopify, but their designs and print files are gone.

## Owner and operator checklist

Each row is an open obligation. Use the existing verified SSH and custody for private access, or a private channel that the owner approved, never chat or Git.

| Item | Next action | Closes with |
| --- | --- | --- |
| Before the first real merchant | **Owner:** rotate the secrets (done for the database passwords of `insignia_signer` and `insignia_dashboard`) and decide on the inspector restart. The Stitchs and Superfunny pilot waits for these. **Agent:** write and try the recipe for [trying a Shopify version](../backlog/README.md#trying-a-shopify-version-before-it-goes-to-merchants) with the test app. | The owner's confirmation, and a recipe that worked. |
| Uninstall of the protected VAT store (`stitchs-vat-verification`) | **Owner or native operator:** reconcile the original dispatch (`998524223812`, generation 1) through the actual provider state and genuine callback evidence. It stays **UNRESOLVED_NO_RETRY**: no retry, reinstall or fabricated callback. It has no stored credential, so the worker logs `lifecycle_credential_unavailable` about it. Its leftover uninstall subscription stays (owner). | Actual settlement plus qualified erasure and reinstall fencing. [Record](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/delivery/evidence/technical-merchant-completion/NATIVE.json), [lifecycle runbook](../../deployment/lifecycle/README.md). |
| Paid billing evidence | Free, Standard and Pro are live. Plan changes passed at no charge on development stores. | A paid invoice. See [other review items](shopify-review-resubmission.md#other-review-items). |
| Overdue development retention | **Retention operator:** verify and record closure of the [expired development captures and records](https://github.com/optidigi/insignia/blob/f8774cc21d32612428b13fc852f8a921ba3bef0e/docs/history/delivery-2026-11-12-to-2026-12-09.md#time-bound-retention-and-private-custody-deadlines-passed), or **owner:** close it. Deleting the encrypted dev database dump in `~/.local/share/insignia/archive-20261116/` on prod is the owner's call; it also holds the protected VAT installation record. These records authorize no new deletion. | Recorded closure per record, or the owner's closure. |
| Merchant rollout — not approved | **Engineering lead:** decide on rollout, with a recorded basis, after the applicable gates close. **Agent/operator:** verify the exact source, artifacts, configuration and installations first. | A recorded decision. Native smoke tests and internal review are not rollout approval. |
