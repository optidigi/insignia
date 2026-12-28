#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo"
[[ $# = 1 && "$1" = /* && ! -e "$1" ]] || { echo 'New absolute package destination required' >&2; exit 1; }
[[ "$(node --version)" = "v$(<.node-version)" ]] || { echo 'Pinned Node required' >&2; exit 1; }
for app in web dashboard; do
  [[ -f "apps/$app/dist/server/entry.mjs" ]] || { echo "Build the current $app workspace first" >&2; exit 1; }
done
corepack pnpm --filter @insignia/web deploy --prod --offline --frozen-lockfile --legacy "$1"
corepack pnpm install --offline --frozen-lockfile --ignore-scripts --prod=false
node scripts/worker/copy-built-workspaces.mts "$1"
node scripts/runtime/package-web.mts "$1"
