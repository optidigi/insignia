# Deploy history, 10–13 November 2026

Moved unchanged from [current state](state.md#active-assignment) on 13 November 2026. These sections record what was deployed, released and observed, newest first; they are not instructions or grants. [Current state](state.md#active-assignment) owns the deployed identities, known limits and next steps; the [specification](../architecture/implementation-plan.md) owns requirements.

## Superseded statements

Read the sections below with these later changes in mind:
- **Per-visitor limit.** "20 new sessions per address per hour" (canonical host, 11 November) became 60 per rolling hour, a sliding window with `Retry-After` and `SESSION_RATE_LIMITED`, in deploy 1 (#348, [spec §8.3](../architecture/implementation-plan.md#83-http-contracts)).
- **Visitor-table grant.** `UPDATE(window_at,issued)` (schema 54) and `UPDATE(window_at,issued,issued_at)` (schema 59) became `UPDATE(window_at,issued_at)` when migration 61 dropped `issued` in deploy 3 (#374).
- **Column-ACL digests.** `f0468d2c…` (schema 53) and `022522c7…` (schema 59) are superseded by `ae2043f790171fa854016a8679e5b155` (schema 62).
- **"Deployed source and runtime"** describes the 11 November images (web `e633bfcd…`, worker `885b6b79…`, verifier `2b3b61a0…`), schema 53 and profile `native-cart-line-v3-aa3b6166`. All were replaced.
- **Signing.** The 11 November "non-expiring keys" section has web holding the signing KEK, web with `INSERT` on `signing_keys`, and web compromise yielding every live seed. Later the same day the separate signer took the KEK and envelope access, and web lost `INSERT`. Its "move signing into a separate signer process" recommendation is done; HSM/KMS remains a recommendation.
- **Keys.** "Key 1 remains retiring … and key 2 active for 20766–20797" (cart-line v3 transition) predates key 3. Key 1 was destroyed at 12 November `00:00:29Z`. Key 2 is retiring with no private half through shop day 20771.
- **Customer email.** "Customer email stays disabled" (canonical host, mail sender) was superseded the same evening: development mode was enabled at `23:45:02Z` (admin recipient only).
- **Found in deploy 2.** The same-page reopen quantity was fixed by #403 in deploy 3. The synchronous release collection seen in deploy 1 was addressed by #377 in deploy 2.
- **Rollback.** Web images up to `bf512171` (every image below except deploy 3's) are no longer rollback targets (#374).

## Signer hardening (#431), main `afc3c1da` — deployed 13 November 2026 (server only)

Closes the two minor signer review items: migration 64 adds a trigger so only a role that can read `private_envelope` (the signer, the owner) may write a non-NULL envelope, and web may only clear it in the statement that retires, revokes or destroys a key; the signer reads the key `FOR SHARE` across the in-memory signature, so a revoke waits for in-flight signatures. No app version, no fail-closed window; web, worker and verifier unchanged.

- **CI** on `afc3c1da`: runtime 43513038031, foundation 43513037422, durable-core 43513037187 (attempt 1).
- **Checkpoint** created `21:47:39Z`, restore-verified `21:48:11Z` with a dry run of 64 under the real grants (web overwrite refused, web retire/revoke scrubs, signer re-wrap and hold, worker destruction allowed); copies shredded `21:55:35Z`.
- **Migration 64** at `21:54:49Z`: schema 64, trigger `signing_keys_envelope_writer`; function-ACL digest `bda94d7ecad6c07dc0cecd83d79983d0` (was `ec974b27…`); column, relation, membership and schema digests unchanged.
- **Signer** recreated at `21:54:55Z` with `sha256:e9b1f153…` (worker image of runtime 43513038031, tree `148b82be`); config delta image only; `signer_listening` with key `signing-20261111`. Prior image `b5cdb5e8…` stays loaded (rollback is image-only).
- **Live check:** a key-2 sign probe was refused (`KEY_UNAVAILABLE`); a Designer Add to cart at `21:57:07Z` signed with key 3 (`signer_sign ok`, 23 ms), cart line 1 × $17.45 with `_insignia_line_v3`, cart emptied. No error lines in web, worker, signer or verifier. Protected facts 10/9/2/9/12.
- **Receipt:** `~/.local/share/insignia/recovery-release-20261110/afc3c1da-signer-1/deployment-receipt.json` on prod (copy on the dev host).

## Deploy 4: main `9b5dbdee` — deployed and released 13 November 2026

Pre-public fix batch under the standing 13 November dev store and app grant: #419 (#416 decimal quantity), #420 (#412/#413 focus), #421 (#414/#415 names), #422 (#406 batched erasure, migration 63) and #423 (#417 artwork label), plus web's `INSIGNIA_M7_EXPECTED_FUNCTIONS_JSON` reduced to `appKey` only (worker and verifier never carried it).

**CI.** `9b5dbdee`: runtime 43486269921/1, foundation 43486269787/1; durable core 43477584688/1 on `8cfa4699` (#422), after which no durable-core path changed. Binding `1bd804a2` (#425): PR runs 43489260866, 43489260745 and 43489260934 passed; main runtime 43491313745/1; main foundation 43491313736 failed attempt 1 on the flaky "chromium: Escape routes every close through the close and upload decisions" (5/5 locally) and passed attempt 2. Phase B and the release ran at 19:34Z on the passed runtime images while foundation attempt 2 was still running; the merge tree equals the PR head tree that passed foundation.

**Database.** DB-only checkpoint restore-verified at `19:03:49Z` with a dry run of migration 63; encrypted copies shredded at `19:48:21Z`. Migration 63 applied at `19:04:08Z` through the guarded schema owner: schema 63, column/function/relation ACL digests unchanged (column `ae2043f790171fa854016a8679e5b155`), both function bodies equal the dry run and no longer delete sessions.

**Server side (stage 1, profile `native-session-drafts-c78a8179`), `19:04:18–20Z`.** Verifier `sha256:00d9a320…` (code manifest `f321379d…`), web `sha256:a1072080…`, worker `sha256:082bd092…`; signer and inspector unchanged. Web and quiesced worker read record `a3e69ff7…`.

**Shopify version `1207622696961` (`native-a11y-quantity-9b5dbdee`).** Created once at `19:05:02Z` from the frozen `native-session-drafts-c78a8179` staging; only the 15 theme assets (6 differ from Active), byte-identical to a local build; Functions unchanged. Inventory 39, module hash `43ee5457…`. Phase B `19:34:04–06Z`: verifier `sha256:1d407588…` (code manifest `70442dd1…`), web `sha256:cd998369…`, worker `sha256:8653b9af…`. One `app release`, exit 0 at `19:34:25.6Z`; readback at `19:34:28Z`: sole Active is the candidate, inventory equals the binding, NEVER_RELEASE inactive, Active modules equal the baseline. Fresh admission: record `0e335396-abf5-4c97-b007-4118247af787` at `19:34:37.985Z`.

**Fail-closed window** `19:05:02Z`–`19:34:38.0Z` (about 30 min): 0 sessions, proposals, cart applications, commands and artwork rows (last buyer activity `14:47:52Z`).

**Readback.** No error-level lines in web, worker, signer or verifier; the worker's two warns are the expected `lifecycle_credential_unavailable`, one per process start. `/live` 200, direct origin 403, other sites unchanged. Protected facts 9/8/2/8/11 before and after. A helper script aborted once on a Python formatting bug before writing an intent or sending SQL, and ran once after the fix.

**Native verification** (incognito Chromium, T-shirt demo, about `19:40–19:50Z`; cart emptied, no order): keyboard open focuses the skip link with a 3 px ring (#412); Tab from the last control wraps to the skip link and Shift+Tab back (#413); "+1, All 6 options" (#414); empty placement named "Choose artwork" (#415); typed `1.5` and `1,5` stay invalid and unpriced, Review blocked, `2` prices 2 items $34.90 (#416); after a reload the resume prompt focuses Continue, the skip link stays hidden on a pointer open, and the restored artwork reads "Ontwerp" in Nederlands (#417). #406 is verified by database readback only.

**Custody.** `/home/serveradmin/.local/share/insignia/recovery-release-20261110/9b5dbdee-deploy-1/deployment-receipt.json` on prod (sha256 `eb140e2b…`), copy on the dev host. Prior images stay loaded.

## Deploy 3: main `c78a8179` — deployed and released 13 November 2026

Same owner approval and procedure as deploys 1 and 2. Ships #394 (signing fence without provider IO), #395 (draft write recovery), #399 (earlier-session expiry checks), #402 (owner emergency revoke), #404/#407 (larger session quotas, batched cleanup, `SESSION_QUOTA`), #405 (drafts without quantities, autosave) and the theme changes #391 (German theme locale, *Sie*), #395, #397/#403, #399, #401, #405 and #407; #398 is admin-only German.

**CI.** `c78a8179` (tree `5f55487e`): runtime 43340293805 and foundation 43340293913 on attempt 1; durable core 43335585727 on `2e582750`, after which no durable-core path changed. Binding head `04e8a411` (#408): runtime 43344839878 and foundation 43344839872 on attempt 1. No reruns.

**Database: migrations 60 → 62 → 61, one at a time.**
- A DB-only checkpoint was restore-verified at `01:03:19Z` with a dry run of 60, 62, 61 and the grant on the restored copy; its encrypted copies were shredded at `01:39:48Z`.
- 60 (`issued` nullable) and 62 (`session_id` indexes on `design_drafts`, `quote_proposals`, `cart_applications`; 207, 552 and 452 rows) at `01:03:36Z`, both through the guarded schema owner with an explicit expected ledger.
- 61 (drop `issued`) at `01:04:20Z`, after the new web was running and no earlier web image was left. The `web-runtime-grants.sql` line `UPDATE(window_at,issued_at)` ran as a no-op.
- Schema 62. **New expected column-ACL digest `ae2043f790171fa854016a8679e5b155`** (only `issued` left). The relation digest of this readback moves only because it lists the three new indexes, which have no ACL; without them it is unchanged (`449736942…`). Memberships unchanged. Web images `bf512171` and older are no longer rollback targets, and the worker must not be rolled back alone while sessions exceed the old quotas.

**Server side (`c78a8179`, profile `native-repair-messages-bf512171` unchanged), between 62 and 61.** Verifier `sha256:abf52667…` (code manifest `c9d546f1…`; its package bundles the changed shared code), web `sha256:32110e0c…` and worker `sha256:6e1ad74d…` at `01:03:39–40Z`. Web and quiesced worker reads matched record `17412575…`. Signer and inspector unchanged (key lifecycle change is comments only; observability adds one allow-list entry).

**Shopify version `1206211837953` (`native-session-drafts-c78a8179`).**
- Created once at `01:06:36Z` from the frozen `native-repair-messages-bf512171` staging. Only the theme module differs: the 15 foundation-built assets of `c78a8179` (byte-identical to a local build) and `locales/de.json` (the #391 *Sie* text, recorded in the module baseline). Functions unchanged (wasm `5c8708b5…`/`6c362b36…`, module ids `826a9059…`/`076bfef2…`, queries `02ab5bce…`/`5867e61f…`). Module hash `dc980bc1…`, 38 versions.
- Phase B at `01:38:51–53Z`: verifier `sha256:2fd64493…` (code manifest `a3e8fa58…`), web `sha256:9a482301…`, worker `sha256:33c04e12…` from `04e8a411` with the new profile.
- One `app release` (exit 0 at `01:39:27Z`). Readback at `01:39:31Z`: sole Active `1206211837953`, 38 versions equal the binding, NEVER_RELEASE versions inactive, Active modules equal the committed baseline.
- Fresh web and quiesced worker reads matched record `fcf6ec10…` at `01:39:37.411Z`.
- **Fail-closed window:** `01:06:36Z` to `01:39:37.4Z` (about 33 minutes); no buyer session, proposal, command or artwork rows in it.

**Native verification (rewrite-dev storefront; carts emptied, no order).**
- **Latency:** six acceptances between `01:42:16Z` and `01:45:45Z` (the last after 40 s idle): 777–841 ms server-side, `release-read` 4–7 ms, no `release-collect`. Proposals 486–612 ms, Review 1.2–1.5 s, cart page about 3.7 s after the click. Six signer signatures, all ok.
- **#405:** artwork placed on Linkerborst with no quantities; after more than 3 s and a reload, "Continue your design?" (focus on Continue) restored the placement and artwork at $17.45.
- **#405 B1:** after removing that artwork ("Artwork removed. Undo"), waiting and reloading, the Designer opened clean with no prompt.
- **#397:** on the same cart page, the editor was opened and closed, L was raised 1→2 with the theme control, and reopening showed L 2, M 2 (4 items, $69.80). The deploy 2 finding is fixed.
- **German:** the store publishes only English (`/de/cart` 404), so the theme's cart block renders in English; its released `de.json` equals the #391 *Sie* text. With the Designer set to Deutsch, the Designer and the cart repair view use *Sie* ("Fügen Sie Ihr Motiv hinzu"; "Ihre Personalisierung muss geprüft werden … bis Sie den Ersatz oder die Entfernung bestätigen"). The language was reset afterwards.
- Deploy 2 repeat: upload and Review ($17.45; 3 items $52.35), Add to cart with 302-char v3 carriers, Escape with an edit → "Close customization?" (focus on Keep editing) and Close leaves the cart unchanged, skip link keeps the frame and focuses `#design-controls`, a second tab shares the buyer session and opens the owned repair view with no earlier-session dead end.
- Logs: no error-level lines in web, worker, signer or verifier. Buyer rejections: only the expected `ReviewRequired` at `cart-state` from an altered carrier. The worker logs `lifecycle_credential_unavailable` (warn) once per process start.
- The per-visitor admission path was not exercised natively: this browser reused its 7-day buyer session, so no new session (and no visitor row) was created.
- Protected facts stay 9/8/2/8/11.

**Custody.** `/home/serveradmin/.local/share/insignia/recovery-release-20261110/c78a8179-deploy-1/` on prod (`deployment-receipt.json`). Prior images stay loaded.

## Deploy 2: main `bf512171` — deployed and released 12 November 2026

Same owner approval and procedure as the first 12 November deploy below. Ships #377 (verifier reuse only while a record stays fresh for 8 s more, release diagnostics), #384 (web listen-failure exit), #385 and #388 (acceptance and renewal fences), and the theme changes #378, #380, #387 and #389. No migration; schema stays 59.

**CI.** `bf512171` (tree `2f0be957`): durable core 43297757560 and runtime 43297757316 on attempt 1, foundation 43297757028 on attempt 2 (attempt 1 failed only the #369-listed `#349` timeout test). Binding head `3ca7b253` (#393; base includes the test-only #376): runtime 43306121518 and foundation 43306121537 on attempt 1; no durable-core path changed.

**Server side first (`bf512171`, profile `native-buyer-fixes-fb436e16` unchanged).**
- Baseline frozen (schema 59 equal to the 59 repository migrations, facts 9/8/2/8/11, ACL digests unchanged) and a DB-only checkpoint restore-verified at `20:24:00Z`; its encrypted copies were shredded at `21:23:16Z`.
- #384 on the built web image, in a disposable network-less container: a failed bind logs one `web_listen_failed` (`EADDRNOTAVAIL`, level 50) and exits 1; a normal start logs "Server listening" and stops on SIGTERM under init in 0.2 s (exit 143), like the previous image.
- Verifier `sha256:fb4cd37a…` with its code manifest re-pinned to `a705e14a…`, then web `sha256:3e72c25a…` and worker `sha256:f208877a…`, at `20:38:15–17Z`. Web and quiesced worker reads matched record `3a0ae507…` (`1205760688129`). No error-level lines.
- Signer and inspector unchanged: #385's `fenceReader` diverts reads only inside the web acceptance fence, and the inspector's only dependency change is the logging allow-list.

**Shopify version `1205994881025` (`native-repair-messages-bf512171`).**
- Created once at `20:40:22Z` from the frozen `native-buyer-fixes-fb436e16` staging; only the 15 theme assets differ (foundation build of `bf512171`, byte-identical to a local build). Functions unchanged: wasm `5c8708b5…`/`6c362b36…`, module ids `826a9059…`/`076bfef2…`, queries `02ab5bce…`/`5867e61f…`. Module hash `eb500b6c…`, 37 versions.
- Phase B at `21:13:04–05Z`: verifier `sha256:8bdeeda2…` (code manifest `bc902ab8…`), web `sha256:3828d88a…`, worker `sha256:7050f543…`, all from `3ca7b253` with the new profile.
- Exactly one `app release` (exit 0 at `21:13:37Z`). Readback at `21:13:39Z`: sole Active `1205994881025`, 37 versions equal the binding, NEVER_RELEASE versions inactive, Active modules equal the committed baseline.
- Fresh web and quiesced worker reads matched record `95884ffc…` at `21:13:45.768Z`.
- **Fail-closed window:** `20:40:22Z` to `21:13:45.8Z` (about 33 minutes). The database shows no buyer session, proposal, command or artwork in it. The window's web logs went with the replaced container, and Traefik's access log does not cover the Insignia routers.

**Native verification (rewrite-dev storefront; carts emptied, no order).**
- **Acceptance latency (#345):** seven acceptances between `21:15:47Z` and `21:19:43Z`, at intervals of 13–28 s, plus one 12 s wait on Review. Server totals were 793–840 ms; `release-observe` 248–269 ms, `release-read` 4–7 ms, and **no `release-collect` span in any acceptance**, so none hit a synchronous collection (the first deploy's acceptance took 3957 ms, 3595 ms of it in one). Proposals took 517–739 ms; Review rendered in 0.94–1.46 s; Add to cart reached the cart page in about 4 s. All were signed by key 3 through the signer.
- Upload (Linkerborst, $17.45), Review, reload → "Continue your design?" (focus on Continue) → Continue restored M 2, L 1 → Add to cart: two lines at 1745, each with a 302-char `_insignia_line_v3`.
- Spanish: after choosing Español the artwork step uses "diseño" ("Diseño", "Añade tu diseño", "Añadir diseño", "Eliminar diseño"), and the whole design uses "personalización" ("Ir a los controles de personalización", "Pasos de personalización", "¿Cerrar la personalización?", "Cerrar personalización").
- Escape with an edit opens the close confirmation (focus on Keep editing); Keep editing keeps it and Close customization closes. The skip link keeps the Designer in its frame and focuses `#design-controls`.
- A second tab opened the owned cart design from "Review customized items" with no earlier-session dead end. A native cart quantity change (4XL 1→2) is seeded into the editor after a page load.
- **Repair view (#389):** altering one character of a carrier dropped that line to $9.95. The cart block said "Your customized items changed, so customization prices are not applied…"; the repair view said "Your customization needs review… stay in the cart until you confirm replacement or removal" with Review removing all customized items, Retry and Close. No removal was made.
- Logs: no error-level lines in web, worker, signer or verifier. None of the new release classes (`ReleaseEvidenceExpired/Mismatch/Missing`, `ReleaseSourceUnavailable`) occurred; the only buyer rejection was the expected `ReviewRequired` at `cart-state` from the altered carrier. The worker logs `lifecycle_credential_unavailable` (warn) once per process start.
- Protected facts stay 9/8/2/8/11.

**Found, not fixed.**
- Reopening the cart editor on the same page after a native Ajax quantity change shows the quantity from the earlier opening (4XL 1 while the cart held 2); after a page load it shows the cart quantity.
- One Add to cart reached the cart server-side but the page stayed on Review. That was a tool artifact: the browser automation call exceeded its 15 s limit while the page was waiting. Repeated with the wait outside the call, the page went to the cart.

**Custody.** `/home/serveradmin/.local/share/insignia/recovery-release-20261110/bf512171-deploy-1/` on prod. Prior images remain loaded for rollback.

## Storefront and Designer fixes — deployed and released 12 November 2026

**Owner approval, 12 November 2026:** deploy current main to rewrite-dev "in whichever shape is sensical", including one new app version for the theme assets; Functions must stay byte-identical. The lead approved the binding shape (candidate, binding PR, verifier/web/worker replacement, one release).

**Source and CI.**
- Server and theme source: main `fb436e16` (tree `7932f344`). Durable core 43264310599, foundation 43264310795 and runtime 43264310568 passed on attempt 1.
- Binding head: main `9a577bb1` (#379; base includes the Spanish-only #378). Runtime 43270444801 passed on attempt 1. Foundation 43270444824 passed on attempt 2: attempt 1 failed only the #369-listed `#349: an artwork check that never finishes…` timeout test. No durable-core path changed after `fb436e16`.
- An earlier attempt on `bb97e906` stopped before any effect: its foundation failed two different #369-listed tests and the then-allowed single rerun was used.

**Server deploy (`fb436e16`).**
1. A DB-only checkpoint was restore-verified at `17:13:40Z` (schema 58, facts 9/8/2/8/11) with a dry run of migration 59 and the grant. The live visitor table had 0 rows. Its encrypted copies were shredded at `18:07:08Z`.
2. Migration `20261112000300_buyer_visitor_sliding_window.sql` at `17:13:45Z` through the guarded schema owner: schema 59.
3. Web grant `UPDATE(window_at,issued,issued_at)` on `buyer_visitor_admission` at `17:13:45Z`. Web still cannot update `visitor_key`; the worker has no access. New expected column-ACL digest `022522c7f05c564b403aac2a7877800f`; relation and membership digests unchanged.
4. Web `sha256:4770bab1…` at `17:13:52Z` (`--no-deps`), worker `sha256:b26392c8…` at `17:13:53Z`, profile unchanged. Readback: no error-level lines, KEK absent in web, signer socket/release-verification/email-profile mounts present, `/live` 200 through Cloudflare and 403 direct, other sites unchanged.
- The worker logs `lifecycle_credential_unavailable` at warn (`LIFECYCLE_CREDENTIAL_MISSING`) for the protected VAT installation, once per process start and then at most hourly (the limit is in memory). It is not an error and nothing was done to that installation.
- Signer and inspector are unchanged: no signer path changed (#373's key-lifecycle change is comments only), and the inspector's only dependency change is the logging allow-list.

**Shopify version `1205760688129` (`native-buyer-fixes-fb436e16`).**
- Created once at `17:15:23Z` (CLI 4.9.4) from the frozen `native-canonical-host-aa3b6166` staging with only the 15 theme assets replaced by the foundation build of `fb436e16` (byte-identical to a local build). Readback: inactive, 36 versions, only the theme assets differ, module hash `83f73e02…`.
- Functions are byte-identical: the `fb436e16` foundation wasm equals the Active pins (transform `5c8708b5…`/183604, validation `6c362b36…`/181608), module ids `826a9059…`/`076bfef2…` and input queries `02ab5bce…`/`5867e61f…` unchanged. Function source stays `aa3b6166`.
- Phase B at `17:57:21–23Z`: verifier `sha256:81734624…` (code manifest `15c13f41…`), web `sha256:0c91fa7b…`, worker `sha256:d4a5f8d6…`, all from `9a577bb1` with profile `native-buyer-fixes-fb436e16`; config delta image and profile only.
- Exactly one `app release` (exit 0 at `17:58:05Z`). Independent readback at `17:58:09Z`: sole Active `1205760688129`, 36 versions equal the binding, all NEVER_RELEASE versions inactive, Active modules equal the committed baseline.
- Fresh web collect and quiesced worker-role read matched record `d1a06360…` (observed `17:58:20.852Z`).
- **Fail-closed window:** quotes were unavailable from candidate creation (`17:15:23Z`) to the fresh admission (`17:58:20Z`), about 43 minutes. No buyer request arrived in that window. First native acceptance: `18:01:56.868Z`.

**Native verification (rewrite-dev storefront; carts emptied, no order).**
- The storefront loads assets from the `native-buyer-fixes-fb436e16` extension.
- Designer: Linkerborst artwork upload inspected (begin 46 ms, USABLE within 2.1 s), $17.45 per item; Quantities → Review in 1.09 s (proposal 600 ms server-side).
- Reload after Review: the Designer opened on "Continue your design?" with focus on Continue; Continue restored placement, artwork and M×2, L×1. The restored artwork shows the label "Artwork" instead of the file name (drafts keep IDs only).
- Add to cart: two lines (M×2, L×1) at 1745 each, each with one `_insignia_line_v3` (302 chars); $52.35. Click to cart page 5.5 s. Server acceptance 3957 ms, of which 3595 ms was a synchronous release observation because the admission record had expired; #377 (not deployed here) targets this. Signed by key 3 through the signer (8 ms).
- Second tab: both tabs hold the same buyer session (shared `localStorage`). From the second tab, "Review customized items" opened the owned cart design, with no earlier-session dead end.
- Cart-page quantity: L 1→2 natively kept $17.45 and its carrier; reopening the editor showed M 2, L 2.
- Escape: with no edits it closes the Designer; with an unsaved edit it opens "Close customization?" (focus on Keep editing). Keep editing kept the edit; Close customization left the cart unchanged.
- Skip link: "Skip to design controls" keeps the Designer in its frame and moves focus to `#design-controls`.
- Session limit 429 was not exercised: reaching 60 new sessions per hour from one visitor would flood prod and lock out the verification (see small pending checks).
- The visitor table now holds one sliding-window row with `issued` equal to the length of `issued_at`.
- Protected facts stay 9/8/2/8/11; `/cart/clear.js` returned 0 in both tabs.

**Custody.** `/home/serveradmin/.local/share/insignia/recovery-release-20261110/fb436e16-deploy-1/` on prod (`deployment-receipt.json`, intents, results, prior configs). Prior web, worker and verifier images stay loaded for rollback.

## Incident: quotes blocked by published-config drift — 12 November 2026, resolved

**Window:** `00:00:29Z` to `00:30:31Z` (about 30 minutes). Rewrite-dev only.

**Cause.**
- The daily destruction job (#325) correctly destroyed key 1 at `00:00:29Z` (window closed at day 20767), and the expected public-config projection dropped it.
- The published Function config (written 11 Nov `19:26:28Z` by the key 3 rotation) still listed key 1.
- Quote readiness required exact equality, so every acceptance failed at `current-readiness`.
- The Functions themselves were unaffected: key 1's window had closed, so it admitted nothing anyway.

**Shopper impact.** Add to cart showed "Your cart could not be updated. Your design is still here. Try again." Two failed attempts are logged, at `00:07:01Z` and `00:28:23Z`. No order was affected.

**The failure was silent.** It was logged only as a generic `UnexpectedFailure`, so neither the shopper nor we got a specific signal. It was found during an owner-requested verification.

**Fix 1: unblock.**
- One compare-guarded write of the published config through the existing publication adapter (`admin.set`, the path the rotation uses), with the app's offline credential.
- Guarded on published `422748e2…` (keys 1, 2, 3) and expected `15821173…` (keys 2, 3).
- Applied at `00:30:31Z`. Readback: `15821173…`, equal to the expected projection, with generation `d79cc783…` and epoch 0 unchanged.
- An acceptance at `00:31:24Z` succeeded, signed with key 3 through the signer. Checkout showed no error.

**Fix 2: permanent (#333, main `271de40d`).**
- `publishedConfigMatches` in `packages/application/src/keys/public-config.ts` is now the single comparison, used by both quote readiness and the owner rotation pre-check.
- It accepts the exact expected config, or the expected config plus keys that are destroyed in the database and whose window has closed. Anything else fails.
- Drift now raises `PublicConfigDriftError` and is logged as buyer diagnostic `PublicConfigDrift`.
- Drift lasting 5 minutes logs `public_config_drift`, at most every 5 minutes.
- **Deploy:** web image `sha256:68572bc7…` (CI run 43130140555), recreated at `01:00:35Z`. The worker and signer are unchanged.
- **Post-deploy live check, `01:01:52Z`:** acceptance succeeded with `signer_sign ok key 3`. The carrier has key ID 3, generation `d79cc783…`, epoch 0, valid through day 20770. Checkout showed $17.45 with no error, and the cart was emptied. No order was placed.

**16 November check.** Key 2 (last day 20771) becomes destroyable from 16 Nov `00:00Z`. The published config will then still list it, and the fix tolerates that. Confirm on 16 Nov that:
- the worker logs `signing_key_destruction` with count 1;
- a Designer Add to cart still succeeds;
- no `public_config_drift` line appears.

The next owner rotation or publication rewrites the config without key 2.

## Separate signer and retired-key scrub — deployed 11 November 2026

**Owner approval, 11 November 2026.** Retired keys lose their private half, a daily worker job destroys closed windows, a separate signer process holds the signing KEK, and one development customer-artwork email test is allowed.

**Code.**
- #325 (scrub, migration 57, daily destruction) and #327 (migration 57 order fix, caught by the checkpoint dry run) are merged.
- #326 (signer, migration 58, grant deltas, compose overlay) is merged. An independent security review found no path for web to reach a seed or the KEK. Its follow-ups are in #326:
  - a dedicated signer uid for KEK custody;
  - rate-limit buckets charged only after scope validation, with least-recently-used eviction;
  - request timeouts;
  - revocation and destruction made final.
- Deployed main `fb30b947`, tree `dbc3ec30`, CI run 43105518442. Web image `sha256:045002c2…`; worker and signer image `sha256:b5cdb5e8…`. Verifier and inspector are unchanged, and no Shopify release was made.

**Deploy sequence (prod).**
1. A DB-only checkpoint was restore-verified with a dry run of migrations 57 and 58 on real data at `21:31:57Z` (schema 56, facts 8/7/2/7/10). Its encrypted copies were disposed at `21:58:41Z`.
2. Migration 57 at `21:53:48Z`: keys 1 and 2 were scrubbed at once.
3. The `insignia_signer` role, migration 58 and `signer-runtime-grants.sql` at `21:53:54Z`.
4. Signer up at `21:54:06Z`: healthy, `signer_listening` with 1 key.
5. Web recreated at `21:54:20Z`, with no KEK variables and the socket directory mounted read-only.
6. `web-signing-envelope-revoke.sql` at `21:54:39Z`.
7. Worker recreated at `21:54:40Z`.

**Readback after the scrub (rewrite-dev).** No envelope remains under the old shared KEK id `m5-runtime-20261011`, and no non-active key holds an envelope.

| Key | State | Days | Private half |
| --- | --- | --- | --- |
| 1 | retiring | 20736–20767 | none; destroyed by the worker from 12 Nov 00:00Z |
| 2 | retiring | 20766–20771 | none; destroyed from 16 Nov 00:00Z |
| 3 | active | 20768–2147483647 | `signing-20261111` |

**Grants.**
- The signer role reads `private_envelope`. Web does not, and has no INSERT on `signing_keys`.
- The worker has no envelope access, and EXECUTE only on `destroy_expired_signing_keys`.
- Web's environment has no `INSIGNIA_SIGNING_WRAP_*` variable. The key file is not visible in web.
- **KEK custody:**
  - The KEK lives only in `runtime/signer-secrets/signing-wrap-keys.json`, owned 10101, mode 0400. See the [runtime README](../../deployment/m5-runtime/README.md#signing-wrapping-key-kek-custody).
  - Five older web compositions that still held the KEK value were shredded at `21:58:36Z`.
- **Old shared KEK:** the worker still needs `INSIGNIA_CREDENTIAL_KEY_*` (`m5-runtime-20261011`), because that is the shop-credential ring for offline tokens. It no longer protects any signing key and cannot be dropped.

**Storefront (default profile; cart emptied).**
- The Designer quoted M×1 at $17.45.
- Add to cart gave one `_insignia_line_v3` (259 chars) with key ID 3, valid through 20770, unit 1745. It was signed through the signer: audit line `signer_sign ok key 3`, 24 ms server-side.
- Checkout showed $17.45 with no validation error. No order was placed.
- The release admission read passed. Protected facts are 8/7/2/7/10. Other sites returned 200.

**Latency.**
- Socket round trip from web: median 0.48 ms, p90 2.0 ms, over 20 calls.
- The first real signature took 24 ms in the signer: active-key read, decrypt and sign, on a newly opened pool.
- That acceptance took 1547 ms end to end.
- The added cost over in-process signing is the socket round trip, about 1 ms.

**Destruction log fix (#328).** The worker's first destruction pass ran (0 keys due), but its success log used an event missing from the logger allow-list, so it reported `SIGNING_KEY_DESTRUCTION_UNAVAILABLE`. Destruction itself was unaffected. #328 is merged (main `f4ae1f9e`). The worker-only image `sha256:7fcf6703…` was deployed at `22:23:58Z` and now logs `signing_key_destruction {count: 0}`. The signer keeps image `sha256:b5cdb5e8…`, since its code did not change.

**Customer artwork email: one owner-approved test, consumed.**
- Sent at `2026-11-11T22:02:08Z` through the customer artwork email sender (`createCloudflareCustomerArtworkSender`), with the development profile, from `noreply@insigniacustomizer.com` to `admin@optidigi.nl`.
- Notification id `4da55deb-2f17-45ee-b89f-380936d95808`. Cloudflare acknowledged it as `sent`, message id `<lubIW02KieKU8MqVGX0zxlsoqHosdDYpQhoH@insigniacustomizer.com>`.
- The upload link in it is synthetic and grants nothing.
- **Received authentication and delivery: qualified** (owner-supplied headers, summary in [evidence](evidence/technical-merchant-completion/customer-email-received-authentication-2026-11-11.json)).
  - Microsoft 365 received it for the development recipient at `22:02:14Z`.
  - SPF pass (mail-from `cf-bounce.insigniacustomizer.com`).
  - DKIM pass for `insigniacustomizer.com` (aligned) and for `cloudflare-email.net`.
  - DMARC pass (`header.from=insigniacustomizer.com`, action none) and compauth pass (reason 100).
  - SCL 1, delivered to the Inbox.

**Customer artwork email enabled on rewrite-dev, development mode, 11 November 2026 (owner approval).**
- **Code:** #330 (main `714e2e2d`) adds `INSIGNIA_CUSTOMER_EMAIL_DEVELOPMENT_SINCE`. In development mode, a notice is eligible only if its id is listed in `INSIGNIA_CUSTOMER_EMAIL_DEVELOPMENT_NOTICES` or it was planned at or after that instant. With neither set, nothing is eligible. A malformed value makes the runtime unavailable.
- **Recipient:** development mode never reads a customer email field and fixes the recipient to `admin@optidigi.nl`. The sender independently refuses any other recipient in development mode. Dev-store buyer placeholders such as `test@example.com` are therefore never mailed by Insignia.
- **Deploy:** web image `sha256:b74027ed…`, recreated at `23:45:02Z`, with these settings:
  - `INSIGNIA_CUSTOMER_EMAIL_ENABLED=1`;
  - the existing development profile (`~/.config/insignia/customer-artwork-email.private.json`, 0600) mounted read-only at `/run/insignia/customer-artwork-email.json`;
  - `INSIGNIA_CUSTOMER_EMAIL_DEVELOPMENT_SINCE=2026-11-11T23:44:59.387Z`.
  - No customer-mode qualification profile.
- **No backfill:** the two earlier PENDING notices (planned 10 Nov `20:49:50Z` and 11 Nov `09:35:27Z`, for earlier test orders) stay PENDING with 0 attempts.
- **Real flow (test gateway, standing approval):**
  - Order **#1009** (`gid://shopify/Order/7582092460315`, `is_test`, USD 25.45 = designed tee M×1 $17.45 + $8.00 shipping). Placeholder buyer `test@example.com`. Placement Linkerborst with "Provide artwork later". Signed by key 3 through the signer.
  - The worker planned notice `246ff984-f379-47d1-988b-663239ea3db9` at `23:49:13Z`.
  - Web sent it at `23:50:07Z` to `admin@optidigi.nl` only: state SENT, 1 attempt, message id `<QCD5JF4Q5NbsESM4S2o1Z8Q2TDxLCG3EPSSN@insigniacustomizer.com>`.
  - No other send occurred.
  - Shopify's own order confirmation to the placeholder address is a Shopify platform email, not Insignia's.
- **Protected-fact baseline is now orders 9, paid 8, refunds 2, bindings 8, lines 11.**
- **Still blocked: customer mode (real buyer addresses).** It needs a `CUSTOMER_ARTWORK_EMAIL_QUALIFICATION_PROFILE` with `arbitraryRecipients: true` and real provider-entitlement evidence, which cannot be truthfully produced: Cloudflare arbitrary-recipient entitlement is unverified, and Billing API verification is unavailable. It is not enabled and no evidence was invented.

## Non-expiring signing keys and signing KEK — deployed, key 3 live

**Owner decision, 11 November 2026 (option C).** A new signing key's last valid day is the sentinel `2147483647` (largest PostgreSQL integer; the Functions read it as u32 without arithmetic, so no Function or release change was needed). A key gets a real end day only when it is retired: rotation shortens the retiring key to its retirement shop day + 3 before publication; revocation shortens to UTC day + 3; activation keeps a UTC + 4 backstop. Destruction then follows its normal rule. Epoch bump stays the immediate emergency revocation. [Spec §5.5](../architecture/implementation-plan.md) and the [runtime README](../../deployment/m5-runtime/README.md#signing-wrapping-key-kek-custody) own the contract and procedure.

**PR323 (merge `92a189e1`, tree `9cf75d49`), deployed web-only at `19:21:46Z`.**
- Migration 56 lets `last_valid_day` only shrink (never below `first_valid_day`) on a pending, active, retiring or revoked key; every other identity field stays immutable.
- Signing KEK custody: a dedicated wrapping key `signing-20261111` (`INSIGNIA_SIGNING_WRAP_KEY_*`), held only by web. The worker, verifier and inspector never hold it. `INSIGNIA_SIGNING_UNWRAP_CREDENTIAL_KEYS=1` was set only for the rotation window and is now removed.
- Least privilege: web has `SELECT, INSERT` and column-scoped `UPDATE` on `signing_keys`; no `DELETE`, no `TRUNCATE`, no update of identity or public key. The worker still cannot read envelopes.
- Library re-wrap (`SigningKeyLifecycle.rewrap`) re-seals a seed under the current KEK, guarded by the expected old kid. No packaged CLI.
- Image `sha256:a16e4131…`; worker, verifier, inspector and Shopify version unchanged. A DB-only checkpoint (no configs, so no KEK) was restore-verified at `19:21:38Z` (schema 55, facts 8/7/2/7/10, migration 56 dry run); its encrypted copies were disposed at `19:30:31Z`.

**Rotation to key 3, rewrite-dev, `19:26Z`.** Owner flow from `/admin/signing` (one arming, owner-result `PROVISIONED`, all twelve journal operations settled including `SCHEDULE_RETIREMENT`).
- DB readback: key 3 active, days 20768–2147483647, envelope kid `signing-20261111`; key 2 retiring, days 20766–20771 (shortened); key 1 retiring 20736–20767 (destroyable from UTC day 20769). Epoch 0 unchanged.
- Web disarmed at `19:27:30Z` (no owner mounts, no unwrap flag), healthy.
- Storefront: Designer quoted M×1 at $17.45; Add to cart gave one `_insignia_line_v3` (259 chars) with key ID 3, valid through 20770, unit 1745; checkout showed $17.45 with no validation error. No order; cart emptied. Protected facts 8/7/2/7/10.
- **No routine rotation deadline remains.** Rotate only on leak, compromise or reinstall.

**Encryption review of private signing keys.**
- Seeds are sealed with AES-256-GCM, random 96-bit nonce, AAD binding shop, installation generation, authorization generation and key ID. A copied envelope cannot be replayed into another row or shop. Seeds are zeroed after use (Node's `KeyObject` copy lives until GC).
- Before this change the KEK was the shop-credential ring, which the worker also holds, and web could delete or rewrite any key row; full-environment checkpoints carried KEK and ciphertext under one recipient. All three are fixed above; checkpoints are now DB-only.
- Blast radius: database or backup alone gives ciphertext only; KEK alone gives nothing; worker compromise gives no seed; **web compromise gives every live seed** — respond with epoch bump, then rotation and KEK re-wrap. Losing the KEK only costs availability (keys are re-provisionable).
- Owner recommendations (not implemented): move signing into an HSM/KMS or a separate signer process; keep an owner-held offline copy of the signing KEK.

## Canonical host app.insigniacustomizer.com — released and deployed

**Owner decisions, 11 November 2026.**
- Insignia's canonical app host is `https://app.insigniacustomizer.com`.
- `insignia-app.optidigi.nl` was first kept as a fallback. A later owner decision the same day removed it entirely; see "Full move" below.
- The per-visitor limit reads a Cloudflare header, not Traefik trust. Traefik static configuration is unchanged.
- Insignia mail moves to `noreply@insigniacustomizer.com`.

**Cloudflare, owner-configured.** Zone `insigniacustomizer.com` (id `dff06e0e2d0b2edd2aa9fad51c91bd3a`, Free, SSL strict, Always Use HTTPS):
- `A app` record to the host, proxied.
- `http_request_late_transform` ruleset `a7cc761b…`, scoped to `http.host eq "app.insigniacustomizer.com"`, with two rules:
  - remove any client `X-Insignia-Client-Chain`;
  - set it to `http.request.headers["x-forwarded-for"][0]`, which is the XFF before Cloudflare appends its hop.
- At 11 November the zone had no other DNS records (no MX, SPF, DKIM or DMARC).

**Origin and TLS (PR315).**
- PR315 first made both Insignia routers match both hosts, keeping the Cloudflare-only `ipAllowList`, with one `tls.domains` entry per host. PR320 later removed the old host.
- Let's Encrypt issued `app.insigniacustomizer.com` through Cloudflare by HTTP-01 at `13:19:05Z`; it expires 9 Feb 2027. Cloudflare does not redirect `/.well-known/acme-challenge/`, so renewal uses the same path.
- Direct-origin requests get 403 on both hosts.

**Release (PR316, merge `e61a3a1d`, tree `798d8d6b`).**
- Inactive candidate `1203782746113/native-canonical-host-aa3b6166` was created once at `13:15Z`.
  - It came from the frozen `native-cart-line-v3-aa3b6166` staging, with only `shopify.app.toml` URLs changed.
  - Theme and Functions are byte-identical, including module ids.
  - Eight modules changed by host only. The five webhook subscription modules have new registrations because Shopify keys them by URI.
  - The binding has 35 versions and module hash `6599faf6…`.
- Phase B at `13:54:13Z`:
  - non-draining checkpoint restore-verified (schema 53, facts 8/7/2/7/10);
  - verifier, web and worker replaced with profile `native-canonical-host-aa3b6166` and `APP_URL` set to the new host (web `sha256:404afebb…`, worker `sha256:3b083cad…`, verifier `sha256:e8da2e53…`, manifest `2a8fb9d5…`);
  - inspector and schema unchanged;
  - exactly one `app release` (exit 0 at `13:54:19Z`).
- Independent readback at `13:54:26Z`: Active `1203782746113`, 35 versions, NEVER_RELEASE versions inactive, Active modules equal the binding.
- Fresh web collect and worker-role read matched record `31281065…` (version `1203782746113`, Functions `aa3b6166`).

**Native checks on rewrite-dev (default profile; cart emptied afterwards).**
- The embedded admin loads from `https://app.insigniacustomizer.com/admin/home`.
- All app-proxy requests arrived on the new host: config, session, artwork upload, proposal, acceptance and cart confirm.
- The Designer quoted XS×1 at $17.45 and Add to cart produced one `_insignia_line_v3` line at 1745.
  - The first Add failed with `UnexpectedFailure` in acceptance prepare (correlation `e33174ff…`, after all traced sub-steps succeeded).
  - The immediate retry succeeded with every stage passing. Cause later identified: the 60 s billing cache outlived the 30 s entitlement policy (fixed in PR319; see the quote "Unavailable" fix).
- App webhook subscriptions are on the new URIs, per the version readback.
- After `APP_URL` changed, the worker enrolled a new per-shop uninstall subscription on the new origin (registered `13:54:45Z`). The old-origin destination stays registered and valid.
- No order was placed; protected facts are unchanged.

**Per-visitor limit (decision B).** A temporary diagnostic logged only hash prefixes and entry counts.
- Every app-proxy request on the new host carried exactly one chain entry: the buyer's real egress address (IPv6; browser and host matched).
- A buyer-supplied `X-Forwarded-For` or `X-Insignia-Client-Chain` did not change it.
- `CF-Connecting-IP` is Shopify's proxy egress.
- PR317 implements the limit, deployed below:
  - last chain entry only; IPv6 counted by /64;
  - keyed HMAC, no address stored, rows deleted within an hour;
  - 20 new sessions per address per hour on top of the shop ceilings, failing open without a trusted address.

**Quote "Unavailable" fix (PR319, owner-confirmed root cause).**
- Cause: PR304's 60 s Partner subscription cache outlived the entitlement policy's `maxAgeMs` 30000. Proposals and acceptances 30–60 s after the last real Partner read projected a stale entitlement, which failed as `UnexpectedFailure`. This was also the earlier first-Add failure `e33174ff…`.
- Owner decision: `maxAgeMs` is 65000 (repo policy, Standard candidate and private web env).
- The cache never reuses a snapshot past `maxAgeMs − 5 s`.
- A stale or missing observation is now a retryable 503 with diagnostic class `EntitlementObservationUnavailable`. A recognized denial is unchanged.
- Live re-check after deploy:
  - Real Partner read at about `17:36:21Z`. Design 1 (XS) was added.
  - Design 2 (different position, S) ran its proposal at `17:37:05Z` (about 43 s later) and its acceptance at `17:37:15Z` (about 54 s later), both on the cached snapshot. Both priced at $17.45 and added.
  - The cart was emptied afterwards.

**Full move to app.insigniacustomizer.com (PR320).**
- Both routers serve only `Host(app.insigniacustomizer.com)`. `insignia-app.optidigi.nl` now returns 404 through Cloudflare and directly; the fallback is gone.
- The Active version `1203782746113` already uses only the new host, so no further Shopify release was needed.
- Migration 55 adds the terminal uninstall destination state `superseded`. It does not change the repair version.
  - Once the current-origin subscription is confirmed, enrollment deletes an earlier origin's per-shop uninstall subscription (`webhookSubscriptionDelete`) and supersedes it.
  - It does so only when Shopify confirms the deletion, and never for a destination that received a delivery.
- Rewrite-dev: the old-host destination was superseded at `17:33:16Z`. A read-only Admin API listing then showed one API-managed subscription (`APP_UNINSTALLED`) on `https://app.insigniacustomizer.com/api/webhooks/uninstall/…`. App-config webhooks are on the new host per the release readback.
- **VAT-verification store (`stitchs-vat-verification-20261004`), owner action:**
  - Its installation has no stored offline credential, so its old-host per-shop uninstall subscription (destination `247b526a…`, registered) can be neither read nor deleted.
  - Obtaining a credential would be a bootstrap on the protected `UNRESOLVED_NO_RETRY` installation, which is not authorized.
  - The app-level `app/uninstalled` subscription for every install points at the new host. The leftover per-shop subscription now targets a 404 host.
  - Owner choice: leave it, or authorize a one-time admin open of the app on that store (session-token exchange stores a credential) so the cleanup runs.

**Combined deploy, 11 November 2026 (main `add83af7`: PR317 + PR319 + PR320).**
- Images: web `sha256:9826b1f4…`, worker `sha256:e122bfd5…`, verifier `sha256:f3b0e8f1…` (manifest `76ec0060…`).
- A non-draining checkpoint was restore-verified (schema 53, facts 8/7/2/7/10, dry runs of migrations 54 and 55). Its encrypted copies were disposed at `17:37:54Z`.
- Migration 54 and its web grants, then migration 55, were applied through the guarded schema owner at `17:32:30Z`. Schema is now 55.
  - Web: `SELECT/INSERT/DELETE` and `UPDATE(window_at,issued)` on `buyer_visitor_admission`, with no `visitor_key` update and no worker access.
- Verifier, web and worker were replaced at `17:32:40Z`. The web composition changed only in image, the old-host labels, the policy `maxAgeMs` and the removed diagnostic env.
- Fresh web collect and worker-role reads matched record `843be8e0…` (version `1203782746113`).
- Checks: new host 200 through Cloudflare and 403 direct, old host 404, other sites unchanged, embedded admin loads from the new host. Protected facts are 8/7/2/7/10.

**Mail sender.**
- Code and both private email profiles use `noreply@insigniacustomizer.com` and the new `appOrigin`. Customer email stays disabled.
- The owner onboarded `insigniacustomizer.com` for Cloudflare Email Sending: `cf-bounce` MX/SPF/DKIM and `_dmarc` `p=reject`.
- **One owner-approved transport test: approved and consumed, `2026-11-11T16:58:28Z`.**
  - From `noreply@insigniacustomizer.com` to `admin@optidigi.nl`, through the PR317 adapter and the development profile.
  - Cloudflare HTTP 200, `queued`, message id `<dl7W6JAZX8PxXh4ZbwdNMhsKng18ZZ3dwPOF@insigniacustomizer.com>`.
  - The owner confirmed on 11 November 2026 that it arrived in the `admin@optidigi.nl` inbox, not in spam. Received authentication headers (SPF/DKIM/DMARC verdicts) were not inspected. Do not repeat without a new approval.

**Still on optidigi.nl, and why.**
- The operator-alert relay `insignia-alerts@optidigi.nl` → `admin@optidigi.nl`: owner decision to keep.
- The development recipient `admin@optidigi.nl`.
- The shared Traefik ACME contact: not Insignia-owned.
- Historical evidence (for example `deployment/m5-019`, kept as a retained record; nothing executes it).

**Legacy generic app removed, 11 November 2026 (owner decision).** The separate legacy `insignia.optidigi.nl` stack (`insignia-app` and `insignia-postgres`, `/srv/saas/infra/stacks/insignia`) had its own Shopify app key and no installations; its one stored shop token returned 401. It had 0 orders, and in 14 days its only traffic was a health monitor, its own cleanup cron and bot scans.
- A final `pg_dump` was restore-verified in a throwaway container: 1 product config, 1 shop, 11 logos.
- The dump, compose file, private env and pre-change crontab are kept privately (0600) under `~/.local/share/insignia/legacy-generic-removal-20261111/` on prod.
- Removed: its two crontab lines, both containers, the `insignia_internal` network and its data directory. The compose file was renamed `compose.yaml.removed-20261111` so it cannot be restarted by accident. `insignia.optidigi.nl` now returns 404.
- Kept: the shared image `ghcr.io/optidigi/insignia-app:latest`, which the Superfunny and Custom apps also use.
- Untouched (owner requirement): the Stitchs, Superfunny and Custom legacy stacks, including their cron jobs and secrets. All three returned 200 afterwards.
- The external uptime monitor that probed `insignia.optidigi.nl/api/health` is the owner's Cloudflare custom status Worker; per the owner it detects the removed service by itself and needs no change.
- The VAT store's leftover per-shop uninstall subscription (above). Owner decision 11 November 2026: leave it; it is harmless.

**Future cloudflared tunnel.** If the origin moves behind a tunnel, replace the `ipAllowList` with tunnel-only access (no public port). The zone transform rule keeps working, because it runs at Cloudflare's edge.

## Combined cart-line v3 release — complete

- **Owner grant, 10–11 November 2026:** ship PRs 298–306 as one new rewrite-dev app version, release it as the single v3 cutover (no dual-format Function), then deploy the matching runtime to `prod`. The grant explicitly authorized changing Function bytes, behavior and input queries for this release. It granted no new scopes, markets, database reset or rollout.
- Phase A created inactive candidate `1202999689217/native-cart-line-v3-aa3b6166` once (CLI 4.9.4, Node 24.21.0) from merge `aa3b6166eb2b4679f27e1b7f128d914137ba8412`; PR307 bound it. [Runtime transitions history](../history/rewrite-dev-through-2026-11-15.md#cart-line-v3-candidate-development-transition) has the pins and operator changes. Phase A packet: `~/.local/share/insignia/recovery-release-20261110/cart-line-v3-42932707400-1`.
- Phase B (migration 53, web grant, runtime deployment, release, fresh admission) completed on 11 November 2026; the result is recorded below. Open carts that still held v2 carriers now fail at checkout and need Designer repair, as the owner accepted.

## Cart-line v3 — deployed and natively verified

- **Owner decisions, 10 November 2026** ([wire contract](../architecture/CART-LINE-V3.md), [spec §5](../architecture/implementation-plan.md#5-signed-cart-authorization-protocol)): one Ed25519 signature per acceptance/renewal over a header committing to a Merkle root of per-line records; every customized cart line carries its own `_insignia_line_v3`; quantity and totals unsigned; one acceptance per cart; ordered quantities are the truth. Every guarantee given up is listed as owner-accepted in the wire contract.
- **Single cutover:** the server issues v3 only and both Functions accept v3 only (a leftover v2 line is an invalid carrier and goes to review). There is no protocol flag and no dual-format Function. Reconciliation keeps v2 verification permanently.
- **Measured (pinned function-runner 9.2.2, local build):** 32 signed + 168 ordinary lines take 8.43M instructions (Transform) and 8.34M (Validation). Small carts take 2.68–2.77M, and 10 signed + 190 ordinary take 6.78M / 7.04M. Worst-case input is 97 kB and the Transform output bound is 11,312 B. Stack peak remains unmeasured. Native qualification (theme quantity change, removed size, altered carrier, test order binding the ordered quantity, renewal after a quantity edit) is outstanding; no checkout or order was placed in this transition.

- **Native verification, 11 November 2026 (rewrite-dev storefront, default profile cart emptied afterwards):**
  - Theme quantity change: XS 1→4 kept $17.45 each, with no review notice. Removing the M line kept XS priced. Checkout accepted $69.80.
  - Altering one character of a `_insignia_line_v3` carrier dropped the line to the $9.95 base price, and checkout blocked with the localized review message. Restoring the carrier restored $17.45.
  - Lines carry only `_insignia_line_v3` (302 characters for a 2-line set), and there is no cart attribute.
  - **Owner-approved test order** (standing approval for rewrite-dev test-gateway orders, 11 November 2026). Quote XS×1 + M×1; native XS→3 and M removed. Bogus Gateway, confirmation `4MR0PUDG8`, total 6035 (5235 + 800 test shipping), about `2026-11-11T09:35:27Z`. Read-only readback: `is_test`, USD, bound to its quote, one line at index 0 with quantity **3** at unit 1745, paid. **Protected facts are now orders 8, paid 7, refunds 2, bindings 7, lines 10**; future preflights must expect these counts.
  - Not exercised natively: renewal after expiry (needs shop-local day D+3) and per-visitor limits under load.

## Buyer acceptance performance — deployed and natively measured

- **Owner decisions, 10 November 2026** ([spec §8.4](../architecture/implementation-plan.md#84-acceptance-and-cart-application)): proposals skip release/Function verification; acceptance reads providers once before the shop lock and re-checks only stored facts inside it (2 s `lock_timeout`, retryable 503); the 30-second release freshness is unchanged and kept warm by a bounded background refresh; Partner subscription reads are reused for 60 s; `GET /v1/config` reuses provider reads for 30 s with a per-shop miss budget and `Server-Timing`.
- Buyer DB pool raised from 4 to 10 connections. Deployed headroom: `max_connections` 100 (3 superuser-reserved) on the dedicated rewrite PostgreSQL; web pool ceilings total about 36 (runtime 10, admin 10, buyer 10, purchase 4, notification 2), worker 4, plus inspector and verifier.
- Local model with research-measured provider latencies: proposal 5.77 s → 0.65 s; acceptance within 30 s 2.56 s → 1.13 s; acceptance after 30 s 7.06 s → 1.08 s with a warm record (4.95 s if it must still collect). Native measurement on the deployed artifact is outstanding; client-side config/draft serialization is unchanged.
- Background refresh cost: at most one collection (about eight provider reads and one `trusted_release_records` row) per shop per 25 s while active, at most twelve per isolated proposal (five-minute activity window, owner decision 11 November 2026; was six at two minutes), none when idle; per web process.
- **Cloudflare-only origin — deployed, 11 November 2026 (owner decision A).** Both Insignia routers use the route-level `insignia-cloudflare-origin` `ipAllowList` of Cloudflare's published ranges, pinned in [cloudflare-ips.json](../../deployment/m5-019r/cloudflare-ips.json), with the refresh procedure in the [runtime README](../../deployment/m5-runtime/README.md#cloudflare-only-origin). Other sites, the shared entrypoint and Traefik's static configuration are unchanged. Before the change, 72 hours of logs showed every Insignia request (12,479) arriving from Cloudflare ranges.
- **Per-visitor session limit (owner decision B):** the global Traefik trust plan was superseded by a Cloudflare header. See [Canonical host](#canonical-host-appinsigniacustomizercom--released-and-deployed).

- **Native measurement, 11 November 2026:**
  - Quantities → Review: the proposal took 0.70 s, with config at 0.27 s (cached) and the draft save running alongside it. Before, it took 5.5–5.8 s.
  - Add to cart → cart page: 2.4 s, against 4.0 s before (8.8 s after a pause).
  - A Designer left open for 336 s kept showing the price with Add enabled. One click re-proposed and reached the cart in 5.8 s, including a synchronous release collection, because the background refresh then stopped 2 minutes after the last proposal. On 11 November 2026 the owner extended that window to 5 minutes; the 30-second freshness is unchanged.

## Deployed source and runtime

- **Web-only update, 11 November 2026.** The web container now runs main merge `721bc6b698fe50a9955baa3b4b2815ac43794a14`, tree `dac2a72c324535145252a3c675bf5262a3161bd8`. That is PR312 (5-minute release refresh) plus PR313 (Cloudflare-only origin labels). [Runtime 43011684092](https://github.com/Optidigi/insignia/actions/runs/43011684092) and [foundation 43011684081](https://github.com/Optidigi/insignia/actions/runs/43011684081) passed on attempt 1.
  - Web image: `sha256:e633bfcd1fc45c6c4079d2d1b975ebb642a66e7366d58de6eafd6f334f36ea6b` (config `sha256:f4df8c01a446953964a05fd54c82285f96bb9c9e088e4f8c3ce1bf6341b05d76`, archive `06a7d450…`). It replaced `b05f2c60…` at `2026-11-11T12:30:03Z` (`--no-deps`).
  - Since `b7177076`, only web source changed, so the worker, verifier, inspector, schema 53 and release profile `native-cart-line-v3-aa3b6166` are unchanged. The private web composition changed only in its image and the three origin-lock labels.
  - Before the switch, a fresh encrypted checkpoint was restore-verified in isolated PostgreSQL at `12:29:50Z`: schema 53, protected facts 8/7/2/7/10. Its encrypted copies were disposed at `12:33:31Z`.
  - Fresh web release-record read: record `9e0c1df4-6829-43cb-814d-11921bd0cd3c`, version `1202999689217`, Functions `aa3b6166`, observed `12:30:49.853Z`, read-only runtime role. This is not purchase admission.
  - Native check on the rewrite-dev storefront (default profile; the cart was emptied afterwards): config, artwork upload, quote and add to cart all went through the app proxy. The cart line was XS×1 at $17.45 with one `_insignia_line_v3` carrier.
  - Direct-origin requests to `/live`, `/admin/products` and both webhook routes get Traefik `403 Forbidden`. Through Cloudflare they still reach the app.
  - All non-Insignia containers, Traefik and its dynamic configuration are unchanged.
  - Custody: `/home/serveradmin/.local/share/insignia/recovery-release-20261110/origin-lock-20261111-1/deployment-receipt.json`. Rollback configuration `web.prev.private.json` is there too, and the prior image is still loaded.
- The cart-line v3 transition deployed main merge `b71770763a4189f43bd72c580442d9ff9d901b22`; the worker, verifier and inspector still run it, tree `b2d631706dcd3ae05afb2b63a1bd1868e523bb46` (PR307 binding `native-cart-line-v3-aa3b6166`, PR308 publication-activation calendar fix). Application source PRs 298–306 are in `aa3b6166eb2b4679f27e1b7f128d914137ba8412`. [Runtime 42943190043](https://github.com/Optidigi/insignia/actions/runs/42943190043) passed on attempt 1, durable core 42943189954 on attempt 1, and [foundation 42943190212](https://github.com/Optidigi/insignia/actions/runs/42943190212) on attempt 2. All 14 foundation theme assets equal the Phase A staging and Phase A foundation bytes, all 101 present manifest entries matched, and the foundation Function wasm equals the candidate's. Later status-only commits change this mutable handoff file and need no image build.
- Foundation attempt 1 failed one test, `reconcile-v3.test.ts › rejects stored history differs`. That is a test fixture defect, not a product failure: the tamper replaces the carrier's last character with `A`, and with a fresh random key the carrier already ends in `A` in about 1 of 64 runs, so nothing is tampered and reconciliation correctly accepts. Local reproduction failed 7 of 128 runs, every one with an unchanged carrier ending in `A`; every changed carrier returned `AUTHORIZATION_HISTORY_MISMATCH`. Fixed by PR310: the tamper now always changes the carrier.
- Shopify Active is `1202999689217/native-cart-line-v3-aa3b6166` after exactly one `app release` dispatch (intent `2026-11-11T02:26:23.7Z`, exit 0 at `02:26:28Z`; CLI 4.9.4, Node 24.21.0, Phase A frozen staging). Independent SDK readback at `2026-11-11T02:26:33.761Z` showed the exact 34-version inventory with only that version active. All three NEVER_RELEASE versions remain inactive, and both candidate and Active modules equal the committed 14-module baseline. Active Functions: transform module `826a9059-f6c2-49ff-861a-7155b1f848fb` (183604 wasm bytes, query `02ab5bce…`), validation module `076bfef2-e925-4f68-bcb8-7398df7305c6` (181608 wasm bytes, query `5867e61f…`). Prior Active was `1202733449217/native-functions-renew-8fffc9de`.
- At the v3 transition the web image was `sha256:b05f2c60be0e541dcf4f1283e620bc4b3d22f116039d10277efdf1f385e7b44e` (config `sha256:eb462cdf9b75b12734bbfb99cb0452858c41d998b4b77e50622870d2cd308b70`); it was replaced on 11 November 2026 (see the web-only update above) and remains loaded for rollback. Running worker image: `sha256:885b6b79e99bffb0dbb1e0d493f05fc433cb3d13a18d94a004fa7b6f801e853a` (config `sha256:67cf177fad99a1bd393a7e1083235b7385cfe23c22e8ec6b3a78fbeb30e97f29`). Running verifier image: `sha256:2b3b61a0fe4e62b02ec4860e33b7f14d1d384f0df8dda957232bd69cc311b8ea` (config `sha256:69f2199ae52e73b5a8b53b82874d2142dfd9cdc011d572e9669e092348f3a80b`). Verifier code-manifest SHA256: `fc211dcbe0f17c4d9cf0800f72ce54bf56a192a0b3ed05592f1265819cd23a53`, also checked offline in the loaded image. Archive, OCI blob, config, layer and loaded identities qualified. The configuration change was only image identities, `INSIGNIA_RELEASE_PROFILE`/verifier profile and verifier manifest; `INSIGNIA_M7_EXPECTED_FUNCTIONS_JSON` is unchanged (legacy `8d93a086…`/`5baff05a…` fields kept for the rollback image). Web and worker are healthy, and the verifier runs with exclusive socket custody. Mounts, networks, security, restart settings, private custody and unrelated containers are unchanged. The database remains on its pinned PostgreSQL 18.6 image.
- Switch order: drained checkpoint (`02:25:21Z`), isolated restore-verify, migration 53 and grant (`02:25:38Z`), consumers with the new configuration (`02:25:44Z`), inspector handover (`02:26:09–18Z`), then the single release (`02:26:28Z`). Consumers were stopped for about 23 seconds. In the roughly 44-second window before the release, readiness was observed fail-closed: no fresh release record existed for the new profile while `1202733449217` was still Active. After release, both owned Functions read `present` against the queries derived from the fresh record (`02ab5bce…`/`5867e61f…`); Admin still returns `inputQuery: null`, so the release record is the query gate.
- The host inspector moved from `7986475fd75b4ae8af58ddaa4337de93ac7d79aa` to `~/insignia-artwork-releases/b2d631706dcd3ae05afb2b63a1bd1868e523bb46/` (tar `c60c6251afb9193c487a1983b984fa5aeaa1670ae05d3ababbf7d7d3258ba76c`, manifest `c4f7e59c179110527865da57f0e71e21e903593f49978fcae2dda5434b94119f`, unit `43a95b7006c315c95d444c19cad4e3827a7baa9bcb200209d75b810a47cceb83`). The artifact was not byte-identical: 40 of 9554 files differ (application/cart-authorization/database/shopify dist, worker purchase-admission, package metadata) and none under `worker/dist/artwork`, so the README handover ran. Bytes passed verify-only, the unit delta is only the release path and digest, and the sandbox probe passed (no network, secret file invisible, read-only code, zero capabilities, CPU 8:9, memory/hang jobs killed). The drained handover had zero artwork claims; the old process exited and its socket was absent before start. Readiness returned 200, representative SVG/PNG/JPEG jobs returned exact types, dimensions and digests, and a graceful stop/restart repeated that pass with no storage writes or provider calls. The readiness directory inode and private configuration are unchanged. The old artifact remains for rollback.
- Schema is now 53 and equals all 53 repository migrations: migration `20261110000100_buyer_visitor_limits.sql` and the single web grant `UPDATE(expires_at)` on `public.buyer_sessions` ran in one guarded schema-owner transaction while consumers were drained, after an isolated dry run on the restored checkpoint (51 real session rows; a NULL `grant_expires_at` still rejects an expiry change, so the previous writer stays compatible). Row-level readback: only `buyer_sessions.expires_at` gained `insignia_runtime=w`; the runtime has no full-table UPDATE and the worker no `expires_at` UPDATE; roles, memberships and schema ACLs are unchanged. **New expected ACL digests** (readback aggregate): columns `f0468d2c3dbb5b9b4e78cca2a4ef6e16`, relations `3ffeb862258b37d3fa4a72cc905cc2f6` (only the new index row, empty ACL), functions `699ef08311ab57a35f7789e6778add89` (no ACL or secdef change; the aggregate orders by a constant, so the rewritten `buyer_session_identity()` row moved it), memberships `bcf2a8cbfcabad0f97b058fd9aa4c3c6`, schemas `985cd5294370e1294156e54aad39bb83`. Key 1 remains retiring for 20736–20767 and key 2 active for 20766–20797. Protected facts were **orders 7, paid 6, refunds 2, bindings 6, lines 9** before and after, with identical row digests. Pending application 1 and declined markers 0 are preserved. No rollback or authority/history reset occurred.
- A fresh encrypted development checkpoint restored in isolated PostgreSQL before the migration, with matching schema and protected facts; config hashes were verified in memory. This is not complete production recovery. Seven temporary transition payloads/copies (1,478,979 bytes) were disposed at `2026-11-11T02:27:36Z` remotely and `02:27:38Z` locally, before their 04:25:21 UTC deadline. Permanent runtime configuration, recovery key/certificate, verifier auth/journals and the image archives remain.
- Fresh web and quiesced restricted worker-role reads matched record `2dde24ff-f732-4251-97f3-11694a33fb56` (version `1202999689217`, Functions source `aa3b6166`), observed `2026-11-11T02:26:46.600Z` and expired `2026-11-11T02:27:14.403Z`. This finite proof is historical; it is not ongoing authority or running-worker purchase admission. Every future purchase still requires the live independent checks.

Operational proof custody: `/home/serveradmin/.local/share/insignia/recovery-release-20261110/cart-line-v3-final-42943190043-1`, including `deployment-receipt.json` and finite image/readback/migration/inspector/disposal receipts. Phase A candidate custody remains in `cart-line-v3-42932707400-1`; the previous transition is in `functions-renew-final-42893217931-1`. These are locators for an authorized operator, not fresh-clone prerequisites or new execution authority. The host has no mutable `/home/serveradmin/insignia-current` checkout; services use immutable images/packages. Repository handoff criteria are main tracking origin/main, matching HEADs and an empty working-tree status. At session start, verify those actual values and compare any commits after the deployed source. Documentation metadata is not application-code drift.

## Previous transition: Functions renew (10 November 2026)

- PR293/PR294 were released as `1202733449217/native-functions-renew-8fffc9de` (one dispatch at `2026-11-10T20:29:29Z`) with the matching runtime; packet `functions-renew-final-42893217931-1`.
- Native acceptance after that release (rewrite-dev storefront, cart token preserved and emptied afterwards): a leftover `_insignia_quote_v2` with only an ordinary polo checked out at $11.95; a designed cart changed outside the theme showed the localized review message at checkout and Review only on the cart page. Expired-offer renewal and the currency/Market notice were not exercised natively. These observations were on v2 carriers and predate the v3 cutover.
- **Owner-approved test order, 10 November 2026:** one test-gateway order (designed tee XS ×1, $17.45 plus $8.00 test shipping, Bogus Gateway, confirmation `WI0QU8QDF`, about `2026-11-10T20:49:50Z`), read back `is_test`, USD, total 2545, bound to its quote. It set the protected-fact baseline above. This approval is consumed and is not reusable.
