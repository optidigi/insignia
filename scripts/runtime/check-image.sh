#!/usr/bin/env bash
# check-image.sh web|worker PACKAGE NEW_DIRECTORY
# Builds the image from a packaged app, runs it locked down, as production does, and saves exactly the image it
# tested as NEW_DIRECTORY/<web|worker>-image.tar, which images.yml publishes with the same digest.
# The worker needs the PostgreSQL that .github/actions/postgres starts.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

app=$1 package=$2 out=$3
commit=${INSIGNIA_COMMIT:?}
name=insignia-check-$app
postgres=insignia-ci-postgres
fail() { echo "::error::$app image: $*" >&2; exit 1; }

context=$(mktemp -d)
cleanup() {
  local status=$?
  if ((status)); then docker logs --tail 200 "$name" >&2 || true; fi
  docker rm --force "$name" >/dev/null 2>&1 || true
  docker network disconnect --force "$name" "$postgres" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  rm -rf "$context"
  exit "$status"
}
trap cleanup EXIT

mkdir -m 700 "$out"
docker network create --internal "$name" >/dev/null
case $app in
  web)
    dockerfile=scripts/runtime/Dockerfile.web
    health=http://127.0.0.1:3000/live
    # Production runs web under an init, which passes the stop signal on.
    options=(--init --env SHOPIFY_CLIENT_ID=11111111111111111111111111111111)
    ;;
  worker)
    dockerfile=scripts/worker/Dockerfile
    health=http://127.0.0.1:4301/ready
    # A database of its own, and a login with only the worker's role.
    database=insignia_image_check
    export DATABASE_URL="postgres://synthetic_runtime_owner:insignia_test@localhost:5432/$database?sslmode=disable"
    node_modules/.bin/dbmate --no-dump-schema --migrations-dir packages/database/migrations up
    INSIGNIA_QUEUE_OWNER_INSTALL=explicit-reviewed-owner-operation node scripts/database/install-queue.mts
    {
      cat scripts/worker/queue-roles.sql
      echo "CREATE ROLE image_worker LOGIN PASSWORD 'synthetic-worker'; GRANT insignia_queue_consume TO image_worker;"
    } | docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U synthetic_runtime_owner -d "$database"
    docker network connect "$name" "$postgres"
    options=(
      --env "DATABASE_URL=postgres://image_worker:synthetic-worker@$postgres:5432/$database?sslmode=disable"
      --env APP_URL=https://synthetic.example
      --env SHOPIFY_CLIENT_ID=synthetic-client
      --env SHOPIFY_CLIENT_SECRET=synthetic-secret
      --env INSIGNIA_CREDENTIAL_KEY_ID=synthetic-k1
      --env "INSIGNIA_CREDENTIAL_KEY_BASE64=$(printf '%032d' 7 | base64)"
    )
    ;;
  *) fail 'unknown app' ;;
esac

# One OCI manifest without attestations, so the digest survives saving and publishing.
cp -a "$package" "$context/$app-package"
bash scripts/ci/docker-build.sh --network=none --provenance=false --sbom=false --build-arg="INSIGNIA_COMMIT=$commit" \
  --output "type=image,name=$name:check,oci-mediatypes=true" --file "$dockerfile" --iidfile "$context/image.id" "$context"
image=$(<"$context/image.id")

healthy() {
  local state
  for _ in $(seq 60); do
    state=$(docker inspect --format '{{.State.Running}} {{.State.Health.Status}}' "$name")
    case $state in
      'true healthy') return ;;
      false*) fail 'stopped before it was healthy' ;;
    esac
    sleep 1
  done
  fail 'not healthy within a minute'
}

docker run --detach --name "$name" --network "$name" --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  --health-cmd "node -e \"fetch('$health').then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))\"" \
  --health-interval 1s --health-timeout 3s --health-retries 60 "${options[@]}" "$image" >/dev/null
healthy
[[ $(docker exec "$name" id -u) == 1000 ]] || fail 'does not run as the user node'
[[ $(docker exec "$name" node --version) == "v$(<.node-version)" ]] || fail 'not the pinned Node'
[[ $(docker exec "$name" printenv INSIGNIA_COMMIT) == "$commit" ]] || fail 'does not name its commit'
if docker exec "$name" touch /tmp/probe 2>/dev/null; then fail 'its files can be changed'; fi

docker stop --time 40 "$name" >/dev/null
code=$(docker inspect --format '{{.State.ExitCode}}' "$name")
# 143 is web ending on the stop signal itself; 137 would be a forced kill.
[[ $code == 0 || ($app == web && $code == 143) ]] || fail "stopped with exit code $code"
docker start "$name" >/dev/null
healthy

tar=$out/$app-image.tar
docker save --platform=linux/amd64 --output "$tar" "$image"
# Docker names an image by its manifest or its config digest, depending on its store.
manifest=$(tar -xOf "$tar" index.json | jq -er 'select(.manifests | length == 1) | .manifests[0].digest')
config=$(tar -xOf "$tar" "blobs/sha256/${manifest#sha256:}" | jq -er .config.digest)
[[ $image == "$manifest" || $image == "$config" ]] || fail "the archive holds $manifest, tested $image"
echo "Tested $app image: manifest $manifest"
