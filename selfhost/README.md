# Self-hosting Morrow

Morrow keeps notes as plain markdown files and only touches the disk through one interface
(`VaultBridge`). The desktop app implements it in Rust (Tauri). This folder implements the same thing
as a small Node server plus a browser-side bridge, so Morrow runs in a browser while the original repo
stays exactly as upstream ships it: the Dockerfile adds this overlay to a fresh copy at build time.

## What is here

| | |
|---|---|
| `server/server.mjs` | zero-dependency Node server: reads and writes the vault folder, watches it for outside edits, serves the app, optional password |
| `overlay/src/app/platform/web.ts` | the browser bridge, a new file added at build time |
| `apply.mjs` | adds `web.ts` and makes 5 one-line edits (`desktop.ts` x3, `main.tsx`, `App.tsx`). Stops with an error if a line it edits is gone |
| `Dockerfile`, `docker-compose.yml` | build and run |
| `check-release.sh` | finds a new release tag, builds it, tests it, says whether to pull it into main |
| `smoke-test.mjs` | checks a running server end to end (used by `check-release.sh`) |
| `check-upstream.mjs`, `UPSTREAM.json` | tells you when Morrow changed what the server copies |
| `check-bridge.mjs` | tells you when the interface grew something `web.ts` lacks |
| `ci/check-morrow-update.yml` | optional: the same checks weekly on GitHub |
| `examples/` | Caddy and nginx for HTTPS |

## Run it

From the repo root (next to `package.json`):

    docker compose -f selfhost/docker-compose.yml up -d --build

The notes are plain files in the folder mounted at `/data` (`data/vault`), app backups in `data/backups`.
Settings (environment in the compose file): `MORROW_PASSWORD` (and `MORROW_USER`) turn on a login,
`VAULT_NAME`, `MORROW_REMOVED_KEEP_DAYS` (default 30), `MORROW_ALLOW_PRIVATE_FETCH=1`, `MORROW_CSP=off`.
Without `MORROW_PASSWORD` anyone who can reach the port can read and change your notes.

## When a new Morrow release comes out

    selfhost/check-release.sh

It fetches tags from the remote that points at Aarav2709/Morrow, and if main does not have the newest tag yet
it builds that release with `selfhost/` added, starts it on an empty vault, runs the smoke test and compares
the files the server copies. It never touches your branches, your running container, your images or your notes.

- `SAFE TO PULL` (exit 0): builds, passes, nothing the server depends on changed.
- `PULL WITH CARE` (exit 1): builds and passes, but `vault.rs` or the bridge interface changed. Read the diffs it
  names, adjust `server/server.mjs` or the overlay if the behaviour moved, then
  `node selfhost/check-upstream.mjs --update` to record the new baseline.
- `DO NOT PULL YET` (exit 2): the build, the bridge check or the smoke test failed, the reason is printed.

Test a specific tag with `selfhost/check-release.sh v2.4.0`. After a good result, merge it into main as usual and
rebuild with the compose command above. Upstream's own tests (types, lint, unit tests) run in Morrow's CI.

## HTTPS

Browsers hide some features from plain http (clipboard, notifications, `crypto.randomUUID`, which `web.ts`
fills in because saving needs it). Put Morrow behind HTTPS: see `examples/Caddyfile` and `examples/nginx.conf`.
`/healthz` needs no login, point an uptime monitor at it.

## What changes vs the desktop app

Works: pages, databases, canvas, editor, search, history, attachments, encryption, export (PDF goes
through the browser's print dialog), link previews (fetched by the server, private addresses blocked),
auto-backups to `data/backups`, live pickup of outside edits.

Not available in a browser: computer-to-computer sync (the server is the one copy), quick capture,
launch at login, "show in folder", auto-update, native spellcheck dictionaries (the browser's is used).
The AI/MCP panels need the desktop shell and do nothing here.

## Notes

- The server follows `src-tauri/src/vault.rs` rule for rule, so the app sees the same behaviour as the
  desktop build. `delete` is limited to `.morrow/` and links inside the vault are skipped, as on desktop.
- The page is served with the same content security policy as `tauri.conf.json`.
- Removed attachments move to `data/removed/`, the desktop app used the system trash.
- Preferences (theme, accent, ...) are stored per browser, not in the vault.
- If a bind mount does not deliver file events (Docker Desktop on macOS), edits made outside Morrow on the
  host show up after a reload.
