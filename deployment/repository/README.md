# Main branch checks

`main-protection.json` is the intended protection of `main`.

- **One required check:** `ci` from GitHub Actions (app 15368), for administrators too. No human approval, code owner or linear history is required.
- **`strict: false`** avoids a rebuild for every newer base. Check the live base and the reviewed head before you merge.
- **The merge queue** is a separate ruleset, not in this file. `ci.yml` must keep its `merge_group` trigger and run for every path; [what each change runs](../../.agents/skills/PROJECT-QUALIFICATION.md#ci) differs.

To change the protection, when that is authorized:

1. Read the current protection and rulesets, and keep rules that are newer than this file.
2. Send only the app-bound `checks` form. GitHub refuses a request that also has `contexts` (422).
3. Read it back and compare it with this file. After a failed or unclear write, read before you write again.

Never turn protection off to get a failing change through.
