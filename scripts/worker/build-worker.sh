#!/usr/bin/env bash
# Offline packaging only. Destination must be new; no image push or host operation.
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo"
[[ $# = 1 && "$1" = /* && ! -e "$1" ]] || { echo 'New absolute package destination required' >&2; exit 1; }
[[ "$(node --version)" = "v$(<.node-version)" ]] || { echo 'Pinned Node required' >&2; exit 1; }
corepack pnpm build
corepack pnpm --filter @insignia/worker deploy --offline --frozen-lockfile --prod --config.inject-workspace-packages=true "$1"
corepack pnpm install --offline --frozen-lockfile --ignore-scripts --prod=false
node scripts/worker/copy-built-workspaces.mts "$1"
node scripts/runtime/worker-inventory.mts --collect "$1/dist/main.js" > "$1/worker-inventory.json"
# #802: the worker compares the applied schema ledger with the migrations its image carries.
cp -R packages/database/migrations "$1/migrations"
