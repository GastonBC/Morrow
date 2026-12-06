#!/usr/bin/env bash
# Looks for a new Morrow release and tells you whether it is safe to pull into main. It only reads and tests:
# your branches, your running container, your images and your notes are never touched.
#
#   selfhost/check-release.sh            test the newest release tag, if main does not have it yet
#   selfhost/check-release.sh v2.4.0     test that tag (or any branch or commit) whether or not main has it
#
# What it does: fetches tags from the upstream remote, builds the release with selfhost/ added in a temporary
# folder, starts it on an empty vault, runs the smoke test, and checks whether the code the server copies
# (vault.rs and the bridge interface) changed. Needs git, docker and node. Run it from the branch that has selfhost/.
#
# Settings:  MORROW_UPSTREAM_REMOTE (the remote that points at Aarav2709/Morrow, found by itself),
#            MORROW_BASE (the branch you merge releases into, default main), SMOKE_PORT (default 7790).
# Exit code: 0 safe to pull, 1 builds and works but read the notes first, 2 do not pull yet.
set -uo pipefail
cd "$(dirname "$0")/.."
BASE="${MORROW_BASE:-main}"
SMOKE_PORT="${SMOKE_PORT:-7790}"
TEST_IMAGE="morrow-release-test"

say() { printf '\n== %s\n' "$*"; }
fail() { printf '\n✘ DO NOT PULL YET: %s\n' "$*"; exit 2; }

# the remote that points at the original project
REMOTE="${MORROW_UPSTREAM_REMOTE:-$(git remote -v | awk '/Aarav2709\/[Mm]orrow/ && /fetch/ {print $1; exit}')}"
[ -n "$REMOTE" ] || fail "no git remote points at github.com/Aarav2709/Morrow. Add one: git remote add upstream https://github.com/Aarav2709/Morrow.git"

say "Fetching releases from $REMOTE"
git fetch "$REMOTE" --tags --quiet || echo "(could not reach $REMOTE, using the tags already here)"

REF="${1:-}"
if [ -z "$REF" ]; then
  # newest release tag, release candidates and betas left out
  REF="$(git tag --list 'v[0-9]*' --sort=-v:refname | grep -v -- '-' | head -1)"
  [ -n "$REF" ] || fail "no release tags found"
  if git rev-parse --verify --quiet "$BASE^{commit}" >/dev/null && git merge-base --is-ancestor "$REF" "$BASE" 2>/dev/null; then
    echo "$BASE already has $REF, the newest release. Nothing to test."
    echo "(to test it anyway: selfhost/check-release.sh $REF)"
    exit 0
  fi
fi
git rev-parse --verify --quiet "$REF^{commit}" >/dev/null || fail "$REF is not a tag, branch or commit here"

BUILD="$(mktemp -d)"
SMOKE_DATA="$(mktemp -d)"
cleanup() {
  docker rm -f morrow-smoke >/dev/null 2>&1
  docker rmi "$TEST_IMAGE:$$" >/dev/null 2>&1
  rm -rf "$BUILD" "$SMOKE_DATA"
}
trap cleanup EXIT

say "Taking $REF out of git and adding selfhost/"
git archive "$REF" | tar -x -C "$BUILD"
rm -rf "$BUILD/selfhost"
mkdir -p "$BUILD/selfhost"
tar -C selfhost --exclude=./data -c . | tar -x -C "$BUILD/selfhost"
VERSION="$(node -p "require('$BUILD/package.json').version" 2>/dev/null || echo unknown)"
echo "Release $REF (Morrow $VERSION)"

say "Did the code the server copies change?"
CHANGED=0
node "$BUILD/selfhost/check-upstream.mjs" "$BUILD" || CHANGED=1
say "Does web.ts still cover the interface?"
node "$BUILD/selfhost/check-bridge.mjs" "$BUILD" || fail "web.ts is missing something the new release requires (see above)"

say "Building the image"
docker build -f selfhost/Dockerfile -t "$TEST_IMAGE:$$" "$BUILD" > "$BUILD/build.log" 2>&1 || { tail -25 "$BUILD/build.log"; fail "the image did not build (last lines above). If apply.mjs failed, a line it edits changed upstream"; }
echo "built"

say "Running it on an empty vault"
docker run -d --rm --name morrow-smoke --user "$(id -u):$(id -g)" -p "127.0.0.1:$SMOKE_PORT:3000" -v "$SMOKE_DATA:/data" "$TEST_IMAGE:$$" >/dev/null || fail "could not start the test container (is port $SMOKE_PORT free? set SMOKE_PORT)"
HEALTHY=0
for _ in $(seq 1 40); do
  [ "$(docker inspect --format '{{.State.Health.Status}}' morrow-smoke 2>/dev/null)" = "healthy" ] && { HEALTHY=1; break; }
  sleep 1
done
[ "$HEALTHY" = 1 ] || { docker logs morrow-smoke 2>&1 | tail -15; fail "the container never became healthy"; }
node selfhost/smoke-test.mjs "http://127.0.0.1:$SMOKE_PORT" || fail "the smoke test failed (see above)"

echo
if [ "$CHANGED" = 0 ]; then
  echo "✔ SAFE TO PULL: $REF builds, passes the smoke test, and nothing the server depends on changed."
  echo "  git switch $BASE && git merge $REF"
  exit 0
fi
echo "⚠ PULL WITH CARE: $REF builds and passes the smoke test, but files the server copies changed (listed above)."
echo "  Read those diffs. If the behaviour moved, adjust selfhost/server/server.mjs or the overlay, then record the new"
echo "  baseline:  node selfhost/check-upstream.mjs --update"
echo "  git switch $BASE && git merge $REF"
exit 1
