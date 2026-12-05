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
| `update.sh` | update to a release, test it, switch, roll back |
| `smoke-test.mjs` | checks a running server end to end |
| `check-upstream.mjs`, `UPSTREAM.json` | tells you when Morrow changed what the server copies |
| `check-bridge.mjs` | tells you when the interface grew something `web.ts` lacks |
| `backup.sh`, `restore-test.sh` | dated archives of the vault, and a proof they restore |
| `ci/check-morrow-update.yml` | optional weekly check on GitHub that tells you before an update breaks |
| `examples/` | Caddy and nginx for HTTPS |

## Run it

From the repo root (next to `package.json`):

    docker compose -f selfhost/docker-compose.yml up -d --build

The notes are plain files in `selfhost/data/vault`, app backups in `selfhost/data/backups`. The container
runs as the user set in the compose file, make `selfhost/data` writable by it.

Settings (environment in the compose file): `MORROW_PASSWORD` (and `MORROW_USER`) turn on a login,
`VAULT_NAME`, `MORROW_REMOVED_KEEP_DAYS` (default 30), `MORROW_ALLOW_PRIVATE_FETCH=1`, `MORROW_CSP=off`.
Without `MORROW_PASSWORD` anyone who can reach the port can read and change your notes, so only expose it
on a network you trust or behind a proxy that logs people in.

## Updating safely

Develop in the original repo as usual. To move the hosted copy to a new Morrow release:

    selfhost/update.sh v2.4.0 --check    # what changed upstream that the server depends on, builds nothing
    selfhost/update.sh v2.4.0            # build it, test it on an empty vault, back up, switch, wait for healthy
    selfhost/update.sh --rollback        # back to the previous image, one command

`update.sh` builds from `git archive`, so your working copy, branch and uncommitted work are never touched.
It stops before building when `check-upstream` reports that `vault.rs` or the bridge interface changed:

1. read the diff it points to (`git diff <old>..<new> -- src-tauri/src/vault.rs`),
2. change `server/server.mjs` or `overlay/.../web.ts` if the behaviour moved,
3. `node selfhost/check-upstream.mjs --update` to record the new baseline, then run the update again.

Images are kept as `morrow:<version>`, `morrow:latest` (running) and `morrow:previous` (one step back).

## Looking after the data

    selfhost/backup.sh /mnt/other-disk/morrow-backups 30     # dated archive, keeps the newest 30
    selfhost/restore-test.sh /mnt/other-disk/morrow-backups/morrow-vault-....tar.gz

Schedule the first with cron (`17 3 * * * /path/to/Morrow/selfhost/backup.sh /mnt/other-disk/morrow-backups`),
keep the archives on a different disk, and run the restore test once now and after big changes.
Attachments removed in the app wait in `data/removed/` for `MORROW_REMOVED_KEEP_DAYS` days, then are deleted.

## HTTPS

Browsers hide some features from plain http (clipboard, notifications, `crypto.randomUUID`, which `web.ts`
fills in because saving needs it). Put Morrow behind HTTPS: see `examples/Caddyfile` and `examples/nginx.conf`.
For uptime alerts, point a monitor (Uptime Kuma, healthchecks.io) at `/healthz`, which needs no login.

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
