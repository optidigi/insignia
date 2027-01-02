# Test and release reference

## On this machine

- Use the Node version in `.node-version` before installing.
- `/tmp` is memory, shared by every agent. Point `TMPDIR` and temporary databases to a folder in your home.
- A new worktree needs `corepack pnpm build` before `check:types` and before tests that import built packages.
- Run `check:boundaries` and `check:types` after each other. The first writes files with deliberate errors that the second would find.
- Two cases of `frontend/designer/scripts/customer-localization-browser-check.mts` can crash Chromium here; judge them by CI.
- Run long checks in the foreground or as a tracked background task, so that you notice the end.
- `~/insignia-qa/RECIPE.md` (outside Git) drives the Designer on a live store with the T3 preview tools, and `~/insignia-qa/load/loadtest.mjs` is a small load test with scripted buyers. All browsers here share one visitor address, so new buyer sessions count against one limit of 60 per hour. Empty every cart, and place no order unless the task needs one.
- Setup: [browsers](../../frontend/README.md#checks), [database](../../packages/database/README.md#run-the-database-tests).

## CI

One result is required: `ci` in `.github/workflows/ci.yml`. It waits for every job and accepts only what the route selected. Before changing the protection of `main`, read [its rules](../../deployment/repository/README.md).

| Change | Runs |
| --- | --- |
| Only Markdown in the root, `docs/` or `.agents/` | The docs route: credentials, links and commands. Run `corepack pnpm check:source` before pushing |
| Markdown anywhere else | The same as code in that folder. In `deployment/` that includes packaging |
| Anything else, also only `frontend/` | Everything, except the app's release packages and images and the publication stress run |
| A file in the release path (`scripts/ci/release-scope.mts`), or the merge queue | Those too |

- The push to `main` reuses the merge queue's run when there is one. Images come from that same run.
- Every job after `build` uses the one shared build (`.github/actions/restore-workspace`), except `site`.
- `web-backend` runs the web tests without a browser against PostgreSQL, and `suites` the ones with one. A browser test must have `browser` in its name.
- `postgres-tools` runs the tests that start their own PostgreSQL. Elsewhere they are skipped, and a skip is not a pass.
- After a change to CI, run `scripts/ci/status-docs.test.mts` and `scripts/ci/ci-workflow.test.mts`. Don't rely on ripgrep in a workflow.
- `test:publication-stress` repeats four real publish cases 25 times. A run that selected no case proves nothing.

## Judging a test

- A local pass does not explain a failure in CI. Name the head, the step that failed and what you could reproduce.
- Local tests, production and the owner's opinion of a screen are separate facts. Report each as what it is.
- The test database trusts every local login. When you change a login or its grants, also test with real password authentication, and keep the tests that must be denied.
- Wait for work through its completion call. A readable status can appear before the last file is written.

## Theme and app versions

- The theme extension keeps its registered UID and name. This repository's `shopify.extension.toml` is for local preview; copied over the release manifest it creates a second extension ([README](../../extensions/insignia-theme/README.md)).
- The Shopify CLI lists only 20 versions. Read them as the runbook does for a [candidate](../../deployment/m5-runtime/README.md#deploy-next) and an [activation](../../deployment/m5-runtime/README.md#activate-a-production-shopify-version).
