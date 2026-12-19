# Source copy check

`verify-copy-source.test.mts` fails when text that a merchant can see is written in the source instead of a catalog. It runs with the package `test` script, so `check:ui` and CI run it. To run it alone, from the repository root:

`node --test frontend/localization/scripts/verify-copy-source.test.mts`

It reads:

- every `.tsx` and `.astro` file in `frontend/admin/src` and `apps/web/src`, and the workflow previews in `frontend/admin/examples/admin/support` that show real product screens;
- the `{% schema %}` block of every theme block, whose `t:` references must exist in `extensions/insignia-theme/locales/en.default.schema.json`.

Visible text is markup text and the attributes listed in `verify-copy-source.mts`, including text chosen by a condition, an inline lookup, a joined array or a local `const`. The check stops at function calls, parameters and object properties, so it does not see a text that a helper returns. Content of `code`, `pre`, `script` and `style` and the brand name are not copy. Liquid markup outside the schema block is not covered.

A new literal must be translated. A file that stays in English on purpose is listed with its reason in `exemptFiles` in the test.
