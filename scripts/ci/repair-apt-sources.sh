#!/usr/bin/env bash
# Some AWS-hosted ubuntu-26.04 runners boot with an empty ubuntu.sources. apt then sees no Ubuntu
# package and `playwright install --with-deps` fails (actions/runner-images#15501).
# Writes the source back only when it is missing or empty. It also disables the image's
# packages.microsoft.com sources: they intermittently return 403, which fails `apt-get update`, and
# Playwright's packages all come from Ubuntu. CI runs it with sudo, without arguments.
set -euo pipefail
apt="${1:-/etc/apt}"
release="${2:-/etc/os-release}"
# apt ignores a *.disabled file without complaint, and its contents stay available.
for file in "$apt"/sources.list.d/*.{list,sources}; do
  # One-line and deb822 entries both carry the host in a URI; commented lines do not count.
  if [[ -f "$file" ]] && grep -qE '^[^#]*//packages\.microsoft\.com([/[:space:]]|$)' "$file"; then
    mv "$file" "$file.disabled"
    echo "::notice::disabled $file (packages.microsoft.com is not needed and can return 403)"
  fi
done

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
