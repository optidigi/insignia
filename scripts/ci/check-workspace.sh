#!/usr/bin/env bash
set -euo pipefail

if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  printf '\n### Workspace checks\n\n| Check | Result | Seconds |\n| --- | --- | ---: |\n' >> "$GITHUB_STEP_SUMMARY"
fi

timed() {
  local name=$1 started=$SECONDS status=0 result=passed
  shift
  "$@" || status=$?
  if (( status != 0 )); then result=failed; fi
  if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
    printf '| %s | %s | %d |\n' "$name" "$result" "$((SECONDS - started))" >> "$GITHUB_STEP_SUMMARY"
  fi
  return "$status"
}

build_workspace() {
  timed check:style corepack pnpm check:style
  timed build corepack pnpm build
}

# The worker suite runs against PostgreSQL in runtime CI, so the CI static shard passes test:packages.
check_workspace_static() {
  local check
  for check in check:types test:operations "${1:-test:unit}" test:runtime-inventory \
    test:runtime test:vectors check:boundaries check:secrets; do
    timed "$check" corepack pnpm "$check"
  done
}

check_workspace() {
  check_workspace_static
  timed check:ui corepack pnpm check:ui
}

check_functions() {
  timed check:rust corepack pnpm check:rust
  INSIGNIA_FUNCTION_RUNNER=.m1-artifacts/tools/function-runner-9.2.3 \
    timed 'Production Functions vectors' node scripts/functions/production-vectors.mts
  INSIGNIA_FUNCTION_RUNNER=.m1-artifacts/tools/function-runner-9.2.3 \
    timed 'Public configuration vectors' node scripts/functions/public-config.mts
  timed 'Artifact manifest' node scripts/functions/artifact-manifest.mts
}

# SHARD=i/n runs one node --test shard of the browser files only: CI's runtime web-backend job runs
# every other web test file against PostgreSQL.
check_web() {
  if [[ -n ${SHARD:-} ]]; then
    timed "Web browser tests $SHARD" corepack pnpm --filter @insignia/web exec node --test --test-shard="$SHARD" \
      'test/*browser*.test.mts' 'test/admin/*browser*.test.mts' 'test/artwork/*browser*.test.mts'
  else
    timed 'Web tests' corepack pnpm --filter @insignia/web test
  fi
}

# Storefront shards split by measured file weight, not --test-shard's round-robin (scripts/ci/test-shard.mts).
check_storefront() {
  if [[ -n ${SHARD:-} ]]; then
    local selected files
    selected=$(cd apps/storefront && node ../../scripts/ci/test-shard.mts "$SHARD" test/*.test.mts)
    mapfile -t files <<< "$selected"
    # A test that never ends is stopped and named after 3 minutes, not cancelled with the whole job after 25.
    timed "Storefront tests $SHARD" corepack pnpm --filter @insignia/storefront exec \
      node --test --test-timeout=180000 --test-force-exit "${files[@]}"
  else
    timed 'Storefront tests' corepack pnpm --filter @insignia/storefront test
  fi
}

case "${1:-all}" in
  build) build_workspace ;;
  workspace) check_workspace ;;
  workspace-static) check_workspace_static test:packages ;;
  workspace-ui) timed check:ui corepack pnpm check:ui ;;
  functions) check_functions ;;
  web) check_web ;;
  storefront) check_storefront ;;
  browser)
    check_web
    check_storefront
    ;;
  publication)
    # CI sets PUBLICATION_STRESS=false on pull requests that leave the release path alone.
    if [[ ${PUBLICATION_STRESS:-true} == true ]]; then
      timed 'Publication geometry stress' corepack pnpm test:publication-stress
    fi
    timed 'Missing renderer control' corepack pnpm test:renderer-control
    ;;
  all)
    build_workspace
    check_workspace
    check_functions
    check_web
    check_storefront
    ;;
  *) echo "Unknown workspace check suite: $1" >&2; exit 2 ;;
esac
