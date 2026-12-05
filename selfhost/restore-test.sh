#!/usr/bin/env bash
# Proves a backup can be restored: unpacks it somewhere temporary, starts a throwaway Morrow server on it,
# and checks the server sees every page. Nothing touches your real vault.
#
#   selfhost/restore-test.sh [archive]        defaults to the newest in selfhost/backups
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ARCHIVE="${1:-$(ls -1t "$HERE"/backups/morrow-vault-*.tar.gz 2>/dev/null | head -1)}"
[ -n "$ARCHIVE" ] && [ -f "$ARCHIVE" ] || { echo "No archive found. Pass one, or run selfhost/backup.sh first." >&2; exit 1; }

WORK="$(mktemp -d)"
PORT="${PORT:-$((20000 + RANDOM % 20000))}"
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT

tar -xzf "$ARCHIVE" -C "$WORK"
WANT=$(find "$WORK/vault" \( -name '*.md' -o -name '*.canvas' \) -not -path '*/.*' | wc -l)
echo "Archive $(basename "$ARCHIVE"): $WANT pages"

VAULT_DIR="$WORK/vault" DATA_DIR="$WORK" STATIC_DIR="$WORK/none" PORT="$PORT" HOST=127.0.0.1 node "$HERE/server/server.mjs" >"$WORK/server.log" 2>&1 &
PID=$!
for _ in $(seq 1 50); do curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && break; sleep 0.2; done

GOT=$(node -e '
fetch(process.argv[1] + "/api/vault/scan", { method: "POST", headers: { "X-Morrow": "1", "Content-Type": "application/json" }, body: "{}" })
  .then((r) => r.json()).then((s) => console.log(s.files.length)).catch(() => console.log("error"));
' "http://127.0.0.1:$PORT")

if [ "$GOT" = "$WANT" ]; then
  echo "Restore works: the server read all $GOT pages from the backup."
else
  echo "Restore PROBLEM: the archive holds $WANT pages but the server read $GOT. See $WORK/server.log" >&2
  trap - EXIT; kill "$PID" 2>/dev/null || true
  exit 1
fi
