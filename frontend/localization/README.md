# Localization

All text of the merchant app and the customer Designer, in English, Dutch, German, French, Spanish and Italian. `en-XA` is stretched English for layout tests, not a language that merchants or buyers can choose.

| Entry point | Contains |
| --- | --- |
| `@insignia/ui-localization/admin` | Merchant screens |
| `@insignia/ui-localization/customer` | The Designer, and the merchant's own wording for it |
| `…/core` | Choosing a locale, controllers, language preferences, counts |
| `…/preact` | Context bindings. Create one per audience, and a controller per window |
| `…/money` | `formatMoney`, for every price: Shopify's number of decimals differs from `Intl`'s for some currencies |

The browser builds of `apps/web` and `apps/storefront` load each language other than English separately (export conditions `insignia-lazy-admin-locales` and `insignia-lazy-customer-locales`). Await `prepareCustomerLocale(locale)` before making a customer translator; a language that is not loaded yet reads as English. A controller loads the language it switches to.

## Rules

- **Three things are separate**: the requested locale, the language of the text and the locale for formatting. `de-CH` uses German text and Swiss formatting. A language we don't have uses English text and formatting, except that prices in the Designer follow the storefront's language (`moneyLocale`).
- **A locale only affects presentation.** It never decides permission, currency, market or time zone.
- **Changing language keeps the work.** It must not recreate the product configuration, clear a draft, restart an upload or change a request's identity. A newer choice replaces one that is still loading; a failed one keeps the current language.
- **Merchants and buyers choose separately**, in Settings and in the Designer's header, stored in the browser as `insignia.admin.language.v1` and `insignia.customer.language.v1`. **Automatic** follows Shopify's locale. The buyer's browser language counts only when the shop's locale is missing or malformed.

## Changing copy

1. Edit `src/catalogs/en/<workflow>.json`, and the five other languages when the meaning changes. The [translation skill](../skills/insignia-translation-review/SKILL.md) has the glossary and the words chosen per language.
2. Run `corepack pnpm --filter @insignia/ui-localization build`. It generates `src/generated` (do not edit that) and refuses missing keys, wrong placeholders and missing plural forms. Don't copy English into another language to make it pass.
3. Run the package's `typecheck` and `test`. The test also fails on visible text written outside the catalogs ([how](scripts/README.md)).

In code:

- Use whole messages with named parameters, not pieces of sentences. Shop content, such as product names, options and file names, goes in as a value.
- Show the result as text, never as HTML.
- Keep a reason or message descriptor in state and translate it when rendering. Never compare translated text to decide something.
- Use `count` to choose the plural and `formattedCount` to show it. `formatExactCount` also handles numbers above JavaScript's safe range.

## Adding a language

Add it to the registry with every catalog, the theme editor labels and its plural forms. Have the wording reviewed, and check long text, narrow screens, accessible names and unsaved input. Right-to-left, Chinese, Japanese, Korean and other digits need their own work first.

## A merchant's own wording

Merchants can change the Designer's text per language in Settings. It is stored in `merchant_preferences.overlays` and holds only the messages that were changed, as plain text with the same placeholders (`validateCustomerWordingOverlay`).

- It applies to exactly the locale it was written for. A message without own wording uses the built-in text of that language, or English when we don't have the language.
- Restoring a message or language removes the override; defaults are never copied into the store's data.
- It adds no language to the app, to Shopify or to the merchant screens.
