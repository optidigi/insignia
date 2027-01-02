# Usage statistics

How Insignia counts what stores and shoppers do in the app, and what visitors do on insigniacustomizer.com. The [specification](../specification.md#133-usage-events) owns what may be sent and that a store can turn it off. Switching it on, its settings and its log lines are in the [runtime README](../../deployment/m5-runtime/README.md#worker-switches-and-triage).

## Events of stores

[`usage-events.ts`](../../packages/contracts/src/v1/usage-events.ts) is the closed list of events, each with the question it answers.

- **Whose event it is.** A store has a random ID and a random secret in `store_analytics`. A staff member is a hash made with that secret. Events without staff belong to the store itself. PostHog gets no visitor address and looks up no location.
- **Loss.** Events wait in limited memory and may be lost. Losses are logged at most once an hour, with the number of failures, not of events: one failure can be a whole batch.
- **Test stores.** Each event says whether the store is a [test store](owners-dashboard.md#test-stores). Web saves Shopify's answer before it reports an install.
- **Features.** With a known plan, each event says yes or no for `feature_artwork_after_checkout`, `feature_copy_setup` and `feature_production_tools`: what the store [may use](owners-dashboard.md#features-per-store) when the event is sent. A store without a plan has none of them. While its plan isn't known, they are left out.

### When something counts

| What | Counts |
|---|---|
| Any event | When the change is stored. A repeated request, or an order that is read again, doesn't count |
| A filter, a search, the reason of a link to the plans (`plans_asked`) | Once until the page is loaded again |
| Our card on Shopify's order page | Once per store and UTC day |
| A publish (`product_published`) | With whether it is the product's first, its numbers of placements, methods, sizes and photos, whether the photos are measured, and whether artwork can follow after checkout. These are read after the publish; when they can't be read, the event is lost |

### From an admin page

An admin page reports what it alone knows to `POST /api/admin/events`. The server accepts only the page's own events, one per request, and takes the store and staff member from the session. The answer is always the same and empty. The page waits for nothing, tries nothing again and stores nothing, and sends nothing while the server doesn't track.

When the server refuses an event of ours, from an admin page or the [website](#the-website), the log gets its name (`usage_event_refused`), at most once an hour per event and never with what was in it.

### Shoppers

Shoppers are counted only as daily totals per store (`designer_day_counted`), apart from a [crash of the Designer](#errors):

- How often the Designer opened, which step was reached, and how often it ended in the cart or was left. These are also counted for phones and for computers; an iPad is a computer.
- Refused files and errors, by reason.
- The time to open of a page's first opening, in three groups, and the Designer's language when it is one of our six.
- Openings with a saved design or from the cart, and starting new instead of continuing.
- Openings that showed the low-resolution note, and how many of those ended in the cart.
- Designs added with several placements or with artwork to follow.

**What the page sends.** One code from a closed list, with these details from closed lists or the place of a crash, to `POST /v1/usage` under the app proxy. It has no ID, product, cart, price, storage or cookie of ours, so nothing links two reports. The page waits for nothing and never tries again. The answer is always empty.

**Versions.** The page reports only after a configuration answer with `X-Insignia-Usage`, so an older server gets no reports, and it adds details only when that says 2. An older Designer sends no details, so a share of them is taken of the phone and computer totals together.

**Limits.** A visitor may make 30 reports a minute and a store 600, counted only in memory. Merchants' previews and the theme editor don't count.

**Sending.** `designer_days` holds the totals per UTC day. The worker takes a finished day out before it sends it, so a day can get lost but is never sent twice.

**Shoppers who get stuck.** With a finished day the worker also logs the error `designer_day_stuck` for a store when the Designer:

- opened 100 times or more and nothing reached the cart, or
- failed to open 20 times or more, and more often than it opened.

Quiet stores and stores with statistics off never give one. All stores share one issue in PostHog, so while it is open a second store sends no mail.

## Errors

### What counts as an error

| What happens | It is |
|---|---|
| Shopify or PostHog doesn't answer (throttled, timeout, network failure, 5xx) in work that is tried again by itself | A warning, and an error once it lasts: 10 minutes for reading new orders |
| A refused token (401) | The same, because at an uninstall Shopify revokes the token just before we hear of it |
| Any other refusal, also a 403: that can mean a blocked store but also our own access | An error at once |
| A merchant's or shopper's action that failed | An error at once |
| A store that is itself out of use: Shopify's 402 (frozen), 423 (locked) or 404 (closed) | Never an error, however long it lasts. The dashboard shows it |

### What is sent

Every error-level log line of web and worker, a crash of either, and a crash of our own script in an admin page or the Designer goes to PostHog's error tracking ([`error-report.ts`](../../packages/observability/src/error-report.ts)).

- **In it:** the kind of error, our fixed codes, the place in our code (file, function, line; in an admin page also that line of our source), the time, the app version and, where known, the store's random ID, plan, features and whether it is a test store.
- **Never in it:** the error message, an address, a staff ID or anything of a shopper.
- **The store's choice.** With a store, an error follows that store's [choice](#turning-it-off). An error from before the store is known, or about no single store, goes without a store and without its choice, and belongs to nobody.
- **From a browser:** each place once per page and five at most, and only with a file of ours on the stack. A theme's or another app's error is not ours.
- **A Designer crash is an event of its own**, which the daily totals also count as `error_crashed`. It says that a crash happened in this store at this time and where in our code, with the ID of Shopify's theme asset version. It has no shopper ID, so two crashes can't be linked to one shopper.
- **How often.** Each error goes out once an hour per store, at most 10 different ones per store and 100 per part of the app. When the same error goes out again, `repeats` says how often it was held back since, and the dashboard adds these up. That number is a minimum: what was held back after the last report, or before a restart, isn't in it.

## Turning it off

The sender reads the store's choice (`merchant_preferences.usage_statistics`) together with its ID, for every event from web and worker. While it is off or can't be read, nothing is sent and no row is made, also not for an event that was still waiting there. Events that the PostHog client already has can still leave in the next seconds, or once PostHog can be reached again.

- **Off** also deletes the daily totals that weren't sent yet. Earlier events stay in PostHog for about two years, and the store's random IDs until its erasure.
- **On again** uses the same ID. What happened in between is never reported, with two exceptions: a changed plan that Insignia first sees afterwards, and, when it is on again within the hour, how often an error was held back.

## Erasure

[Shop erasure](shop-erasure-reinstalled-shops.md) deletes the row with its daily totals and records the random ID for deletion, in one transaction. A day later the worker has PostHog delete the store's persons and their events.

- PostHog deletes only events that arrived before that request. The persons go soon, the events about 9 days later.
- The job ends when PostHog lists no person of the store and no longer reports the events of the last request as pending. It doesn't search for the events itself. The monitor reports a job that takes over 14 days.
- **Accepted:** an event that a process could only send after more than a day stays there without a person.
- A store that returns before its erasure keeps its ID; after it, it gets a new one.

## Whether it still works

Error mails go through PostHog, so when nothing arrives there, no mail says so. The worker therefore sends `statistics_pulse` at its start and every hour, about no store. PostHog passes it on to the [alert Worker](../../deployment/alerts/README.md#a-pulse-through-posthog), which mails when it hears none for 6 hours.

## The website

insigniacustomizer.com is counted in two ways, never added together. Without the build setting `PUBLIC_STATISTICS_KEY` there is neither: no question, no cookie, nothing sent. The same holds at any other address than our own.

| | Everyone | Only after a yes |
|---|---|---|
| How | Counts, without a cookie or ID | PostHog in the browser, with a visitor number |
| Goes to | `POST /api/site/events`, and from there to the stores' project | The website's own project, through `e.insigniacustomizer.com` |
| Names | `site_…` | `web_…` |

### Counts of everyone

- **What the page sends:** one code from a closed list ([`site-events.ts`](../../packages/contracts/src/v1/site-events.ts)), each once until it is reloaded, with the page, the language, the kind of website they came from, and whether statistics were allowed. Our server adds phone or computer and the country.
- **Without a store,** so no number of a store, error or mail reads them.
- **An address that doesn't exist** counts as the page `missing`, without the address. PostHog doesn't start there, also after a yes.
- **Limits:** one address may make 60 a minute and 1,000 a day, all together 300 a minute and 20,000 a day, so that they can't push out the stores' events and errors. That is counted only in memory. Bots don't count, and the answer is always empty.
- **Objecting:** the switch on the privacy page stops them.
- **A crash of our own script** goes to the same address, without a page or visitor: the kind of error and the place in our code. It follows the same limits and switch, and is then sent like any other [error](#errors), without a store. Crashes of one kind are one error, because anyone can make one up.

### PostHog in the browser

It follows pages, clicks, click maps, loading times, time per section (`web_sections_read`) and the codes above, and records the visit. It has no surveys, feature flags or error reports. Its code comes from our own address.

- **A project of its own,** because its key is public: with the stores' key anyone could put errors in the owners' list. Accepted: both projects are in one organization and share its limits, so a flood can stop the counting and the error reports of both, never the app.
- **Only with Marketing** it also gets the `utm_…` of an address and the website that the visitor came from. Without it they are taken away before PostHog starts.
- **Never in it:** what a visitor types, their own logo with its file name, and anything else after the `?` in an address. The editor demo is recorded with its text masked and its clicks are left out. The Designer demo is an empty box in a recording.

### The cookie question

- **A bar at the bottom,** the same for everyone. The answer holds 6 months. Allow all is the blue button; Only necessary is as large and always in view.
- **Customise** opens a window with four switches, each with a line on what it is for, and the same three answers. All are off at first except Necessary. Closing it without an answer leaves the question open. Cookies, at the bottom of every page, and the privacy page open that window directly.
- **Marketing** switches Statistics on, and Statistics off switches Marketing off, because without PostHog there is nothing to keep a campaign with.
- **Global Privacy Control** is a no to both, without a question.
- **Preferences** keeps light or dark for a next visit, in the browser only. Without it the choice holds until the browser closes, in every tab.
- **A new purpose or recipient** needs a new `SITE_QUESTION_VERSION`, which asks everyone again.

### The answer

The answer goes to `POST /api/site/choice`, which sets `insignia_choice` and, after a yes, `insignia_visitor`, a random number. Only our own domain reaches this address and `/api/site/events`, and nothing else of the app.

- **`site_visitors`** keeps the number, the version and language of the question, whether marketing was allowed, and when.
- **The number** holds 6 months from the yes; then the question comes again. Another answer about marketing ends the number and gives a new one.
- **An answer that our server missed** keeps a mark in the page's cookie until our server's own cookie replaces it. The page tries again a few times, when it is looked at again, and on every later visit, one tab at a time. After a withdrawal the window says so. Our server takes a withdrawal and an objection past every limit.

### A no after a yes

A no to statistics or marketing stops PostHog at once, in every open tab, and removes its cookies and storage. Nothing is recorded after it.

- **What was still waiting** is sent once more at that moment and then forgotten. A request that was already under way and fails within a minute is sent once more too.
- **Clicks** in the cookie question and its window are left out of the followed clicks. The click map can have their place on the page.
- **Deletion.** A day later the worker has PostHog delete the person, events and recordings. It does the same 12 months after the yes, so that all is gone within 13. The row goes a year after that.
- **Accepted:** a tab that was asleep stops when it wakes up. If that is after the deletion, what it still held stays at PostHog.
