#!/usr/bin/env bash
# `docker build` for CI. Base pins stay on Amazon ECR Public, which counts anonymous pulls per runner
# address, so a build a registry refuses runs again with the same digest from a mirror.
# Usage: bash scripts/ci/docker-build.sh [--file <Dockerfile>] <other build options> <context>
set -euo pipefail

dockerfile=${!#}/Dockerfile
args=("$@")
for ((i = 0; i < $#; i++)); do
  [[ ${args[i]} != --file ]] || dockerfile=${args[i + 1]}
done

from=$(awk 'toupper($1) == "FROM" { $1 = ""; print substr($0, 2) }' "$dockerfile")
pin='^public\.ecr\.aws/([a-z0-9./_-]+):[A-Za-z0-9._-]+@(sha256:[0-9a-f]{64})$'
if [[ ! $from =~ $pin ]]; then
  echo "::error::$dockerfile needs exactly one FROM, pinned as public.ecr.aws/<name>:<tag>@sha256:<digest>" >&2
  exit 2
fi
digest=${BASH_REMATCH[2]}
case ${BASH_REMATCH[1]} in
  docker/library/node) repository=library/node ;;
  docker/library/postgres) repository=library/postgres ;;
  nginx/nginx-unprivileged) repository=nginxinc/nginx-unprivileged ;;
  *) echo "::error::No other registry is known for $from" >&2 && exit 2 ;;
esac

log=$(mktemp)
trap 'rm -f "$log"' EXIT
# Both streams reach the job log as they come; BuildKit reports on stderr, which is also kept.
build() {
  { docker build "$@" 2>&1 >&3 3>&- | tee "$log" >&2 3>&-; } 3>&1
}
refused() {
  grep -qE 'toomanyrequests|429 Too Many Requests' "$log"
}

status=0
build "$@" || status=$?
if ((status == 0)) || ! refused; then exit "$status"; fi
for registry in mirror.gcr.io docker.io; do
  echo "::warning::A registry refused the base image; building again with $digest from $registry" >&2
  status=0
  build --build-context "$from=docker-image://$registry/$repository@$digest" "$@" || status=$?
  ((status != 0)) || exit 0
  # A mirror may also lack the digest. Anything past resolving the base is a real build failure.
  refused || grep -q 'failed to resolve source metadata' "$log" || exit "$status"
done
exit "$status"
