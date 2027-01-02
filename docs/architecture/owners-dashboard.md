# The owners' dashboard

Where Insignia's owners see how stores are doing, give or take features, and handle problems and data requests. Merchants and shoppers never see it. Its database role, login and settings are in the [runtime README](../../deployment/m5-runtime/README.md#owners-dashboard).

## Access

- **Who gets in.** Cloudflare Access asks for the login. The dashboard checks Access's token itself on every page (signature, issuer, end, and the dashboard's own audience) and then its own list of owners. Without all of its settings it lets nobody in.
- **What it can read.** Its own database role, `insignia_dashboard`, has only the columns that the screens show: never a token, key, payload, design, or a shopper's name or address. It has no Shopify access and no signing or credential keys.
- **What it can change:** features, the number of products, test stores, and turning a store's statistics off. It can also try a failed order or file deletion again, mark a problem as handled, and note that an owner wrote to a store or sent a report.
- **How it changes.** Trying again and "I've sent it" take one press; every other change shows first what will happen. Each is refused when something changed in between, and is stored in one transaction with its line in `operator_changes`. The dashboard can't change or remove such a line.

## Features per store

The [specification](../specification.md#features-given-or-taken-per-store) owns who has a feature: the store's own exception, then the plan, then who else gets it. These are the rules around that.

- **A share** is a whole percentage from 1 to 99. Each store has a fixed place from 0 to 99 per feature, calculated from the feature's name and the store's internal ID, and has the feature when its place is below the share.
  - A larger share only adds stores, each feature picks others, a new store can fall into it, and a store that leaves the plan has the same place as before.
  - The stores we marked as test stores have the feature too. A store that only Shopify calls a development store is never part of a share.
- **Paused.** While a feature is paused, only a plan gives it: a store that has it by its own exception, a share, everyone or our mark doesn't have it then. Nothing else is changed, so resuming gives it back to exactly the stores that would have it now. An exception that takes the feature away still does.
- **Before a change.** Choosing who gets a feature, and pausing or resuming it, first name every store of both [views](#live-and-test) that gets or loses it, and the stores that may, because we don't know their plan. Saving is refused when the setting or those stores changed in between.
- **Since when** a store has a feature, and with which group it was given, is read from `operator_changes` ([`featureStart`](../../packages/application/src/entitlement/feature-stores.ts)). Another end date doesn't start it again, and a pause in between is told apart. Nobody knows it for a feature by plan, because earlier plans aren't kept with their features, nor when the log doesn't lead to what is stored now.

### Many stores at once

The dashboard gives a feature to at most 100 chosen stores, changes its end date, or takes it back. One function says beforehand what that does to each store ([`storeOutcome`](../../packages/application/src/entitlement/feature-stores.ts)). It is one transaction over all of them, refused as a whole when a store, the feature or the group is no longer as it was shown. The stores get no message.

- **Giving** writes one exception per store. It leaves alone a store that has the feature by its plan, has its own exception, has no plan, has a plan we don't know, or removed Insignia.
- **Taking back** ends what was given. An exception that takes the feature away stays.
- **An end date** is proposed when the feature belongs to a plan, two months ahead.

### Groups

A group is a name on hand-picked stores, for the dashboard only (`store_groups`, `store_group_members`). It gives nothing by itself: a store that joins or leaves one keeps what it has. The dashboard only offers to give a new store what the others in the group have from us.

Changes of a group aren't in the log, and groups never go to PostHog. A store's erasure takes it out, but doesn't delete a group that it leaves empty, so a group's name should not name a store or a person.

### Test stores

A store is a test store when we marked it (`test_stores`) or Shopify says it is a development store.

- **Shopify's answer** comes each time the app reads its installation (`shop.plan.partnerDevelopment`) and is kept in `installation_generations.development_store`. The newest counts, because a store built for a client can become a real one. No answer changes nothing and stops nothing.
- **Our mark stays needed:** Shopify says no for some development stores and for its reviewers' stores. Only our mark gives early access to a feature; other agencies' development stores don't get it.
- **After an erasure** our mark is gone and one yes/no stays with the installation: whether the store was a test store. After a reinstall that counts until Shopify's next answer.

### The log

`feature_settings`, `store_exceptions` and `test_stores` are changed only from the dashboard, never by web or worker. Each change adds a line to `operator_changes`: who, what, the old and new value, why, and the group when stores were given a feature by group.

- The line has only the group's ID: a new name shows there too, and a deleted group shows none.
- No reason is asked for what we do about a problem, nor for giving a feature, its end date and taking it back: there the stores or their group say enough.
- What is about a store goes with its [erasure](shop-erasure-reinstalled-shops.md).

## Plans and why stores leave

These records grant nothing, and usage statistics being off doesn't stop them.

- **Last known plan** (`store_plans`): the last plan Shopify told us per store and when, for the dashboard and usage events. Web writes it when Billing, publishing or the buyer path asks Shopify: a change at once, the same plan once a day. A store that nobody asked about for a day is looked at in the background, one store every 30 seconds per web process and each store at most once a day.
  - *Unknown,* also after a reinstall until Shopify answers again: the dashboard says so and never shows a feature as on.
  - *Costs money:* not with a price of zero or a full discount without an end, but yes during a trial of a paid plan.
  - *Until when it pays:* `stops_at` is the end of the period when Shopify says that a paid plan is cancelled (`cancelAtEndOfCycle`) or becomes Free (`pendingUpdate`). It is empty again once the store goes on.
- **Plan changes** (`plan_changes`): one row per real change, with when, from and to which plan, and whether each costs money. The database adds it in the transaction that saves the plan.
  - A paying store that uninstalls gets one to no plan; one that returns starts again from no plan. A store that had a plan when counting began has a first row without a "from".
  - Erasing the store empties its ID in these rows and leaves the day and whether it was a test store, so the sums stay.
- **Why a store left** (`installation_generations.uninstall_reason`): the merchant's choice in Shopify's list as one of [our codes](../../packages/contracts/src/v1/uninstall-reason.ts). Words that we don't know count as "other". What the merchant wrote is never asked for. Web asks Shopify's Partner API within a minute after the uninstall, and then every 6 hours until it knows, the store is erased or 30 days passed. The uninstall and the erasure never wait for it.

## Rules for every page

- **Unknown is never 0.** What can't be read or isn't known is named as such, and the rest of the page still works.
- **Whose data it is** shows on every page. Production says so quietly beside the name. Any other address, and the build with made-up data, has a strip over the full width that says so. The dashboard decides it from its own configured address: only `https://dashboard.insigniacustomizer.com` is production.
- **Short words.** A text is a label with a number where that is enough, in everyday words, and the same thing has the same word everywhere. A block has at most one line of help.
- **The page stays where it is** when a choice on it opens it again: a number, period, filter, tab, order or "Show all". What was pressed keeps its place on the screen, and so does the keyboard. Only a finding on a phone goes to the number that it is about.
- **Without JavaScript** every page and change works; a detail or a change is then its own page instead of a panel.
- **Light or dark** follows the device until someone chooses. The choice is a cookie on that device for a year, and nothing else is stored about it.
- **The menu** has a number only at Errors: everything open there, so what needs us and what solves itself. Analytics in the menu is a group of two pages, App (`/analytics`) and Website (`/website`).
- **Old addresses** keep working: Merchants leads to Stores, and Stores with a chosen number to that number on Analytics.

### Live and Test

Live has real stores only and is how the dashboard opens. Test has the same pages for [test stores](#test-stores), under `/test`, with a bar on top that says so. The address alone decides the view, so links, forms and bookmarks stay in it, and the address of a store or problem of the other view leads there.

| Page | In both views |
|---|---|
| Home, Stores, Analytics, Features, Errors, Privacy requests | Separate, also in what the menu counts. The search only says how many stores the other view has |
| Website, System | The same page. "Changes by us" on System lists both |
| What is set for a feature | The same |
| A part of Insignia that stopped | Listed and counted in Live; Home in Test points there |
| A change that isn't about a store, what PostHog still has to delete, an error that names no store | Live |

A store's page says who calls it a test store: Shopify, we, or both. Only our mark can be changed there, also after the store removed Insignia and until its data is erased, and it moves the store unless Shopify calls it a development store.

## Home

Home is the list of what to do, worst first, each with its one button:

1. A part of Insignia that stopped.
2. A crash that grows, and a deadline of Shopify that is close or over.
3. What stops a store, and the errors of the last two days.
4. Later deadlines.
5. The rest.

- An error from PostHog stands there by name, with how many stores had it.
- The last line says how many solve themselves, of which deadline the report was sent, and how many privacy requests run by themselves.
- When PostHog or a part of the server's monitor can't be read, Home names what is missing and never says that there is nothing to do.
- Home's To do, Errors and the menu read the same list.
- Under the list are four numbers of the last 30 days: the orders with a design, the stores that sell, the stores that have Insignia with how many are new and removed, and the stores that pay. Each opens Analytics on that number.

## Errors and problems

**An error says what it asks for:**

| Label | Means |
|---|---|
| Solves itself | Something outside Insignia gave no answer, and it is tried again |
| Needs you | Something has to be done, and it says what: write to the store, try again, or send a report when work of ours is stuck |
| Bug in Insignia | Our own code failed. Its report has to be sent, so it needs us too. A report has the codes, place, counts and times for the developer |

- **A store that Shopify froze (402), locked (423), blocked (403) or closed (404)** says that instead of "Shopify can't be reached", and is read as often as others. It needs nothing from us, except a blocked one after an hour: a 403 can also mean that our access is refused or a permission is missing. The mail about Shopify being unreachable leaves out frozen and locked stores only: many blocked or closed at once can mean that the fault is Insignia's.
- **A deletion of data that is stuck** counts here too and keeps its days, on Privacy requests as well.
- **Handled** only takes a problem off the list. The same problem on a later change of the order comes back.

### Errors from PostHog

They stand between the problems from the database. Each has a plain title; the codes stay visible under "Code". [`error-words.ts`](../../packages/observability/src/error-words.ts) has the words, also for the mails, and a code can't be added without them.

- What the database already shows isn't listed twice, and an outage that wasn't seen for a day is over. An error is marked as solved in PostHog.
- PostHog is asked per view, by the event's `is_test_store`. The same error can be in both, and its "first seen" is then the first time in either.
- An error names at most ten installed stores of the view where it happened, found by their random ID in `store_analytics`, and none when PostHog doesn't say.

### "I've sent it"

**To a store.** The dashboard has a ready message for a lost connection, a store that Shopify may have blocked, an order without its design or changed in Shopify, a stopped or failed publish, and an uncertain artwork email. It sends nothing itself, and copying the message notes nothing. "I've sent it" notes that an owner wrote to the store. The problem then waits for the store: it stays listed, but no count of what needs us has it.

- That holds only for this occurrence. When the same problem starts again, or turns into another one, it needs us again; for an order, a later change of it in Shopify is a new problem.
- "Put back in To do" takes it back with a new line, and the newest line counts. The alert mails don't look at it.

**For a report** to the developer it works the same way, for a held erasure, an unprocessed message from Shopify or an error from PostHog. No other problem can have a report noted. It then stands under Handled as "Report sent" and no count has it. For an error that is in both views this is noted in each. When it needs us again:

| Report about | Needs us again |
|---|---|
| A held erasure, or a failed message in which Shopify asks to delete or copy data: these have Shopify's 30 days | Sent before the last 7 of them: when those begin. Sent later: after 7 days |
| Anything else | When it is still seen more than 7 days later |

Home's last line keeps showing the days of such a deadline. In the last 7 of them and after, Home never says that there is nothing to do until it is solved.

## Features

The page lists per feature who gets it, how many stores of the view have it and how many used it. A feature's own page says who gets it and why, whether it helped, and which stores have it. It is given, paused, resumed and taken back there, and its end date changed, also while it is paused.

**Did it help** compares only stores that got the feature from us and still have it, each with itself: its orders with a design in the N whole UTC days before the day it was given, and in the first N since ([`countHelp`](../../apps/dashboard/src/data/helped.ts)). N is the number of whole days since, at most 28, and the day itself is in neither. Before 28 days it says that it is too early.

- A store that was installed less than N days before has no number for "before", and the page says why. A pause in between is said.
- A store of which nobody knows since when isn't in it, and the page says how many.
- No percentages, averages or winners.

**Use** is asked from [PostHog](usage-statistics.md) for the last 30 whole UTC days, for real stores only: on which days each store used it. Days before a store was given the feature don't count as use of the gift, and what a store did while it was a test store isn't counted.

| Feature | Counts as use |
|---|---|
| Copying a setup | A product got a copy |
| Downloads for many orders | A download with more than one order |
| Artwork after the order | An order whose artwork was to follow, test orders left out. It is counted again when a later change of it is read, so its last use can be later than the order. On how many days a store used it isn't known, and the page only says whether it did |
| The number of products | Has no use |

The page says of how many stores we don't know the plan, which stores' use isn't counted, and from which day use was counted.

## Stores

The page has the filter, four numbers and the list, always about the same stores. A number opens Analytics, with the same filter and period. One function chooses those stores before anything is counted, and Home counts in the same way, so the numbers agree everywhere. There are no percentages or averages.

**The filter** is in the address: plan, pays or not, installed for the first time in the last 90 days or longer ago, sells or not in the period, has a feature, group, and stores by name. A store has to fit all of them, and one of the names.

- A store whose plan we don't know is left out where the plan is asked, and the page says how many.
- Removed stores are counted only without a plan, payment, feature, group or orders in the filter, because those say how a store is now.

**The period** is the last 7, 30 or 90 whole UTC days up to yesterday, beside as many days before, or all time.

- **All time** begins on the day that the first of the chosen stores came. What is counted only since a later day begins there, and the page says so. What PostHog counts goes back 365 days at most; that is our own limit, as PostHog keeps events at least that long. There is no period before it, so everything that compares is left out: what a number was, who made the change, who started or stopped or kept selling, and the findings about a change.

**What the numbers mean:**

| Word | Means |
|---|---|
| Order | Counts on the day it was placed. Cancelled ones are left out, by the order's newest reading, as in the merchant's own count. Test orders count only for a test store. The setup step "First order (or test order)" counts both |
| Sells | Had an order with a design in the period |
| New | The store's first installation, in the filter as in the number |
| Removed | The store is gone now. One that came back is neither new nor removed |
| On a paid plan | The plan costs money. A plan without charge says so at the store |
| Erased store | Stays in new and removed, as a real or a test store, because its installation dates and that one yes/no remain. Its orders are gone from both periods |

**Charts** have a bar per day up to 31 days, per week up to half a year and per month above that ([`chart.ts`](../../apps/dashboard/src/lib/chart.ts)). A month that isn't over has an open bar and is named ("Jan 2027 so far"). How many stores had an order on a day can't be added up: that chart keeps its days up to 90, and a longer bar is the most on one day.

**Marks.** The chart of orders, on Analytics and at a store, marks each day that we changed who gets a feature. The list behind "Feature changed by us" names them all.

- The marks come from our own log, and only for a change that touched one of these stores: its own exception, or a setting or pause that changed whether it has the feature, judged with its plan of now.
- Another end date, or a gift that ends by itself, has no mark.

**Ticking** stores in the list gives them a feature or puts them in a group; "Tick all" also takes the ones that aren't shown yet. A removed store can't be ticked. Before a feature is given, taken back or gets another end date, the panel names each store with what happens to it and why. A group is renamed, deleted and emptied with that group in the filter.

**What shoppers do** (designs in the cart, where they stop and what gets in their way) adds up [`designer_day_counted`](usage-statistics.md#shoppers) from PostHog, from 29 December 2026, when counting began.

- An answer is kept for five minutes, a failure for one minute. When the period before isn't complete, the page says since when is counted.
- The steps say where shoppers arrived, not what they chose. An event counts once per `uuid`.
- The dashboard finds the store by its random ID in `store_analytics`; it may not read the secret beside that ID. A store that is erased, or whose earlier statistics were deleted, isn't counted.

**A store's page** has what is wrong, its orders, features with the reason, products and setup; what we rarely change is folded away at the end. It links to the store's events of the last 30 days in PostHog when there are any to read.

## Analytics

Analytics says what changed and which stores are behind it, for the filter and period of Stores; the menu and the links between the two keep that choice. [`countAnalytics`](../../apps/dashboard/src/data/analytics.ts) counts everything, with the functions that Stores uses, so the page counts nothing itself.

| Part | Has |
|---|---|
| Overview | The findings, then five numbers. The chosen one has its chart and who is behind it: which stores make up the change, started or stopped, or came or left. The income opens its own part |
| Growth | How far new stores are, why stores left, what stops publishing, the days to the first order, who stays, the live products per store |
| Shoppers | Where they stop, and their problems |
| Income | The amount over time and why it changed, the plans, and who stops paying soon |

The part and the chosen number are in the address. A number with stores behind it opens them: by name up to 50, and above that by a filter that fits just them, or else Stores sorted so that they come first.

### From how much data

Percentages are given from 30 of what they are a share of, and else only the two numbers, such as "8 of 11". Problems for shoppers are given per 100 openings from 100 openings, and else counted. A part with too little data gives the number it has now and the number it is shown from ("1 store · shown from 5"):

| Part | Shown from |
|---|---|
| Where shoppers stop | 1 opening |
| How far new stores are | 1 new store |
| Why stores left | 1 removed store |
| Live products per store | 5 installed stores |
| Days to the first order | 10 stores installed over 30 days ago |
| How many kept selling | 5 stores that sold in the period before |
| Who is still installed | 10 stores of one month that all came at least 90 days ago |
| Share of the biggest five | 5 selling stores with 50 orders together |
| Chart of the income | 7 days |

### What a filter hides

| Part | Needs a filter without |
|---|---|
| Still installed, kept selling, why stores left | Plan, payment, feature, group or orders, because those leave out stores that left |
| Income over time | Any of these, and when a store was installed: an erased store's changes fit none |

The days to the first order leave out a store that went away and came back.

### Findings

At most three short lines by [fixed rules](../../apps/dashboard/src/data/findings.ts). They say what happened and where, never why. Each store is named in one of them only. In this order:

1. Stores that sold and sell nothing now, unless a problem of theirs is in To do.
2. Orders clearly up or down, and at which stores.
3. A refusal or error that came up more, also per opening.
4. The step where most leave.
5. Stores that sell less than half.
6. Stores that are new in the period and have nothing live after 14 days.
7. Free stores that were refused a second product.
8. One store with 40% of all orders.

A clear change is at least 10, at least a fifth, and 3 times the square root of both counts together.

### What the parts count

- **What stops publishing:** each store once per reason, whether or not it published later. It means a try to publish that was refused, by the server or, for a full plan, by the page itself. [`refusals.ts`](../../apps/dashboard/src/data/refusals.ts) has the words for the codes of `publish_refused`; any other code is "Other".
  - The page finds a full plan after saving, or in the publish window of a finished setup, where Publish is then off. It counts that once until it is loaded again, and not after the server already refused a publish for it.
  - A setup that isn't finished has no Publish button and doesn't count.
- **Designer opened,** of new stores, also holds for a store with an order. It is left out when one of them came before counting began or when all of them have statistics off.
- **Orders, after the cart,** are those of the stores and days that the Designer was counted for, so up to the last counted day of a store that turned statistics off. When all chosen stores have statistics off, the page says that this isn't counted. An order can have more than one design, so there is no percentage.
- **The last step before leaving** is about the openings that the Designer could report as left. None goes below zero, and how the other openings ended is not known.
  - Artwork is `left` less the openings that got to quantities and not into the cart.
  - Quantities is who got there and not to review.
  - Review is who got there and not into the cart.
- **Why stores left** is about the same stores as "removed", erased or not, each with the reason that Shopify gave for its last uninstall and the days since it installed. More than five are counted per reason. "Reason not known" is not "Other", which the merchant chose.
- **Numbers from PostHog** are kept as long as those on Stores. A period before that wasn't counted on all of its days is no comparison. Refusals are "at least": an event can get lost, and a store with statistics off sends none.

### Income

- **The amount** is Standard and Pro at the list price in [`billing-view.ts`](../../packages/contracts/src/v1/billing-view.ts), for the installed stores whose plan costs money. It is before discounts and Shopify's share, which the page says. The plans beside it say of how many stores we don't know whether they pay.
- **Over time** it adds up [`plan_changes`](#plans-and-why-stores-leave), counted in [`income.ts`](../../apps/dashboard/src/data/income.ts). Like the amount itself it goes until now, so today is in its chart. What it was before is given once counting began before the period; until then the page says since when is counted.
- **Four causes:** started paying, upgraded, downgraded or stopped paying, by what the store paid before and after. Together they are the change in income. A cause counts a store once and an erased store per change. The plan that a store had when counting began is part of the income and no cause.
- **A changed list price** must keep the old one with its last day, because the list keeps no amounts.
- **Stops paying soon** is every installed store that pays and has a last day at Shopify that is still to come, at most a day old.

## Website

What visitors do on insigniacustomizer.com, over the same periods, which the menu keeps. Its two kinds of numbers come from [two PostHog projects](usage-statistics.md#the-website) and are never added together. When the project of the visitors with statistics allowed isn't connected or can't be read, everyone's numbers are still shown.

**Everyone:** all totals, sources, countries, devices, languages, how far down Home is read, the demos, questions and clicks count the `site_…` events, which name no visitor.

- A visit is a page opened from outside the website. The rest counts once per page load, so it is no share of visits. Seeing the prices counts the same way, so it is called price views.
- Clicks on Request access include asking about a plan, not the plain email address.

**Only with Statistics on,** and labelled so: visitors, who came back, time, where visits end, cities and the list of visitors.

- **Time** is the middle one of all visits, never an average. Time in a tab that was left open belongs to the visit that opened it, and isn't a visit of its own.
- **Where visits end** is a share of those that came to Home.
- **A visitor** is one visitor number, so someone who gets a [new number](usage-statistics.md#the-answer) is a new visitor. The visits are those of the last 12 months, because visitors are deleted after that.
- **The source** is the campaign or website of the first visit, known only with Marketing on, and otherwise Unknown.
- **Foreign texts.** Anyone can send events to this project, so a text that isn't one of ours is unknown, except a city, which is shown as sent without control characters.
- **Limits:** at most 5,000 visits and 5,000 visitors are read. With more visits the page shows no times and not where they end; with more visitors it says "5,000+" and shows no cities.

**New stores** stand beside them as in Analytics in Live, without a claim that a visit led to one. With all time they say from which day, because that is before visits were counted.

**Counting starts** on 3 January 2027 (UTC), one fixed day ([`WEBSITE_SINCE`](../../apps/dashboard/src/live/website.ts)), for everything on both pages. What came before was our own testing and isn't read: no visit, event, visitor, earlier visit or first source of theirs.

## Privacy requests and System

- **Privacy requests** shows what Shopify asked us to delete or copy, and which stores have statistics off. Home leads to it while something runs, and System always.
- **"Changes by us"** on System has one line for all stores that were changed at once.
