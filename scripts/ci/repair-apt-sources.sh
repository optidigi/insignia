#!/usr/bin/env bash
# Some AWS-hosted ubuntu-26.04 runners boot with an empty ubuntu.sources. apt then sees no Ubuntu
# package and `playwright install --with-deps` fails (actions/runner-images#15501).
# Writes the source back only when it is missing or empty. CI runs it with sudo, without arguments.
set -euo pipefail
apt="${1:-/etc/apt}"
release="${2:-/etc/os-release}"
sources="$apt/sources.list.d/ubuntu.sources"
if [[ -s "$sources" ]]; then exit 0; fi

codename="$(sed -n 's/^VERSION_CODENAME=//p' "$release")"
test -n "$codename"
# The runner's mirror list survives the fault and keeps the region's mirror.
uri=http://archive.ubuntu.com/ubuntu
if [[ -s "$apt/apt-mirrors.txt" ]]; then uri="mirror+file:$apt/apt-mirrors.txt"; fi
printf '%s\n' \
  'Types: deb' \
  "URIs: $uri" \
  "Suites: $codename $codename-updates $codename-backports $codename-security" \
  'Components: main restricted universe multiverse' \
  'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg' > "$sources"
echo "::warning::$sources was empty; wrote $uri (actions/runner-images#15501)"
