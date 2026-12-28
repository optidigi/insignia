# Insignia

Permanent staging remains in service. See [release channels](deployment/m5-runtime/README.md#release-channels) for exact image selection and rollback.

Insignia lets Shopify merchants sell customized products. Merchants configure artwork placements,
decoration methods, and prices in Shopify admin. Buyers upload artwork and review a quote in the
storefront Designer. Shopify Functions apply the signed price to the cart and validate it at checkout.

The app uses TypeScript, Astro, and Preact. PostgreSQL stores application data, pg-boss runs
background jobs, and Rust implements the Shopify Functions.

## Where the code lives

```text
apps/
  web/          Embedded merchant app and buyer API
  dashboard/    Our own dashboard, not for merchants
  storefront/   Theme integration, Designer host, and cart operations
  worker/       Webhook processing, recovery, and background jobs
frontend/       Merchant UI, buyer Designer, and translations
extensions/     Shopify theme extension and Function entrypoints
crates/         Rust Functions and cart authorization
packages/       Pricing, application logic, and PostgreSQL and Shopify adapters
```

## Start locally

Use the Node version in [.node-version](.node-version). Install Corepack separately with
`npm install --global corepack@0.36.0`, then use the pnpm version in
[package.json](package.json). The full checks also use the pinned [Rust toolchain](rust-toolchain.toml).

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
corepack pnpm dev:admin
```

Open the URL printed by `dev:admin`. It serves the merchant app on loopback with read-only fixture
data. For the buyer Designer demo, run `corepack pnpm dev:ui:customer` and open `/scenarios` on the
printed URL. See the [frontend guide](frontend/README.md) for UI ownership and preview options.

`corepack pnpm dev:dashboard` builds the owners' dashboard and serves it with made-up data on
http://127.0.0.1:4680. The web image has only the real one, which needs a login and a database
([runbook](deployment/m5-runtime/README.md#owners-dashboard)).

## Quick commands

| Command | What it checks |
| --- | --- |
| `corepack pnpm build` | Build the workspace. Run this first before checks that consume compiled packages. |
| `corepack pnpm check:types` | Type-check the workspace projects. |
| `corepack pnpm test:unit` | Run the core package and worker tests. |
| `corepack pnpm test:browser` | Run the web and storefront suites. See the [browser setup](frontend/README.md#checks). |
| `corepack pnpm test:runtime` | Run the runtime entry checks. |
| `corepack pnpm test:database:isolated` | Run migrations and tests on a disposable [PostgreSQL 18 fixture](packages/database/README.md). |
| `corepack pnpm check` | Run the full workspace checks, including Rust and browser coverage. |

## Project references

- [Specification](docs/specification.md) for app behavior and architecture
- [Current assignment](docs/delivery/state.md#active-assignment) for release status and open work
- [Shopify review checklist](docs/delivery/shopify-review-resubmission.md) for live review fixtures and evidence
- [Deployment runbook](deployment/m5-runtime/README.md) for production operation and recovery
- [Marketing site](apps/site/README.md)
- [Repository guidance](AGENTS.md) for engineering workflow and conventions


### Deployment approval

After the [infra host approval switch](https://github.com/optidigi/infra/blob/main/docs/host-approval.md),
publishing a channel proposes an update. An operator approves the exact infra revision
before the server deploys it. Verify the running digest and the live application.
Use the release action on main for rollback to a commit with a valid receipt.
For historical or expired receipts, freeze tracking and recover the recorded
last-good pins through a reviewed infra change. Never rerun an old release workflow.
