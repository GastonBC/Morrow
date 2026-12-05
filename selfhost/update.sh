#!/usr/bin/env bash
# Updates the self-hosted Morrow to a release you choose, and only switches to it if it passes the checks.
# Your working copy is never touched: the release is built from `git archive` in a temporary folder.
#
#   selfhost/update.sh v2.4.0            check, build, test and switch to that tag (or any branch or commit)
#   selfhost/update.sh v2.4.0 --check    only report what changed upstream, build nothing
#   selfhost/update.sh v2.4.0 --force    carry on even though check-upstream reports changes
#   selfhost/update.sh --rollback        go back to the image that was running before the last update
#
# Run it from anywhere inside the Morrow checkout. Needs git, docker (with compose) and node on this machine.
set -euo pipefail
cd "$(dirname "$0")/.."
COMPOSE="selfhost/docker-compose.yml"
IMAGE="morrow"
SMOKE_PORT="${SMOKE_PORT:-7790}"
SERVICE="${MORROW_SERVICE:-morrow}"

say() { printf '\n== %s\n' "$*"; }
die() { printf '\nStopped: %s\n' "$*" >&2; exit 1; }

wait_healthy() {  # container id, seconds
  local id="$1" tries="$2"
  for _ in $(seq 1 "$tries"); do
    [ "$(docker inspect --format '{{.State.Health.Status}}' "$id" 2>/dev/null || true)" = "healthy" ] && return 0
    sleep 1
  done
  return 1
}

switch_to() {  # recreate the service from morrow:latest, without building
  docker compose -f "$COMPOSE" up -d --no-build --force-recreate "$SERVICE"
}

if [ "${1:-}" = "--rollback" ]; then
  docker image inspect "$IMAGE:previous" >/dev/null 2>&1 || die "there is no $IMAGE:previous image, nothing to go back to"
  docker tag "$IMAGE:previous" "$IMAGE:latest"
  switch_to
  say "Rolled back to the previous image."
  exit 0
fi

REF="${1:-}"
[ -n "$REF" ] || die "give a tag or branch, for example: selfhost/update.sh v2.4.0   (or --rollback)"
shift || true
CHECK_ONLY=0; FORCE=0
for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=1 ;;
    --force) FORCE=1 ;;
    *) die "unknown option $arg" ;;
  esac
done

git fetch --tags --quiet 2>/dev/null || echo "(could not fetch, using what is already here)"
git rev-parse --verify --quiet "$REF^{commit}" >/dev/null || die "$REF is not a tag, branch or commit in this repository"

BUILD="$(mktemp -d)"
SMOKE_DATA="$(mktemp -d)"
cleanup() {
  docker rm -f morrow-smoke >/dev/null 2>&1 || true
  rm -rf "$BUILD" "$SMOKE_DATA"
}
trap cleanup EXIT

say "Taking $REF out of git"
git archive "$REF" | tar -x -C "$BUILD"
rm -rf "$BUILD/selfhost"
mkdir -p "$BUILD/selfhost"
tar -C selfhost --exclude=./data --exclude=./backups -c . | tar -x -C "$BUILD/selfhost"
VERSION="$(node -p "require('$BUILD/package.json').version")"
echo "Morrow $VERSION"

say "Does the server still match what Morrow depends on?"
CHANGED=0
node "$BUILD/selfhost/check-upstream.mjs" "$BUILD" || CHANGED=1
node "$BUILD/selfhost/check-bridge.mjs" "$BUILD" || die "web.ts no longer covers the interface, fix it before updating"
if [ "$CHANGED" = 1 ] && [ "$FORCE" = 0 ]; then
  die "files the server copies changed (see above). Read the diffs, adjust selfhost/, run: node selfhost/check-upstream.mjs --update, then try again. Use --force to build anyway."
fi
[ "$CHECK_ONLY" = 1 ] && { say "Check only, nothing built."; exit 0; }

say "Building $IMAGE:candidate"
docker build -f selfhost/Dockerfile -t "$IMAGE:candidate" "$BUILD"

say "Testing the candidate on an empty vault"
docker run -d --rm --name morrow-smoke --user "$(id -u):$(id -g)" -p "127.0.0.1:$SMOKE_PORT:3000" -v "$SMOKE_DATA:/data" "$IMAGE:candidate" >/dev/null
wait_healthy morrow-smoke 40 || { docker logs morrow-smoke | tail -20; die "the candidate never became healthy"; }
node selfhost/smoke-test.mjs "http://127.0.0.1:$SMOKE_PORT" || die "the smoke test failed, nothing was switched"
docker rm -f morrow-smoke >/dev/null

say "Backing up the vault before switching"
if [ -d selfhost/data/vault ]; then selfhost/backup.sh; else echo "(no vault at selfhost/data/vault, skipped)"; fi

say "Switching to Morrow $VERSION"
if docker image inspect "$IMAGE:latest" >/dev/null 2>&1; then docker tag "$IMAGE:latest" "$IMAGE:previous"; fi
docker tag "$IMAGE:candidate" "$IMAGE:$VERSION"
docker tag "$IMAGE:candidate" "$IMAGE:latest"
switch_to
CID="$(docker compose -f "$COMPOSE" ps -q "$SERVICE")"
if [ -n "$CID" ] && wait_healthy "$CID" 60; then
  say "Done. Morrow $VERSION is running. If anything looks wrong: selfhost/update.sh --rollback"
else
  echo "The new container did not become healthy, going back." >&2
  docker image inspect "$IMAGE:previous" >/dev/null 2>&1 && { docker tag "$IMAGE:previous" "$IMAGE:latest"; switch_to; }
  die "update to $VERSION failed and was rolled back"
fi
