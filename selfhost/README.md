# Self-hosting Morrow

Morrow keeps notes as plain markdown files and only touches the disk through one interface
(`VaultBridge`). The desktop app implements it in Rust (Tauri). This folder implements the same
thing as a small Node server plus a browser-side bridge, so the **current** Morrow runs in a browser.

- `server/server.mjs`: zero-dependency Node server. Reads and writes the vault folder, watches it for
  outside edits (git, Syncthing, another tab), serves the built app. Optional password.
- `overlay/src/app/platform/web.ts`: the browser bridge, a new file.
- `apply.mjs`: adds that file and makes 5 one-line edits (`desktop.ts` x3, `main.tsx`, `App.tsx`).
  Safe to run twice, works with LF or CRLF.
- `Dockerfile`, `docker-compose.yml`.

## Install

Copy this `selfhost/` folder into the root of your Morrow checkout (next to `package.json`), then:

    node selfhost/apply.mjs .
    # edit MORROW_PASSWORD in selfhost/docker-compose.yml
    mkdir -p selfhost/data && chown -R 1000:1000 selfhost/data
    docker compose -f selfhost/docker-compose.yml up -d --build

Open http://localhost:3000. Put it behind HTTPS (Caddy, Traefik, nginx) before exposing it, basic
auth sends the password with every request.

Without Docker: `npx vite build`, then
`VAULT_DIR=./notes MORROW_PASSWORD=... node selfhost/server/server.mjs`.

Already have notes? Point `VAULT_DIR` (or the `./data/vault` volume) at that folder. Morrow adds a
`.morrow/` folder inside it for its own metadata.

## What changes vs the desktop app

Works: pages, databases, canvas, editor, search, history, attachments, encryption, export
(PDF goes through the browser's print dialog), link previews (fetched by the server, private
addresses blocked), auto-backups to `data/backups`, live pickup of outside edits.

Not available in a browser: computer-to-computer sync (the server is the one copy), quick capture
window, launch at login, "show in folder", auto-update, native spellcheck dictionaries (the browser's
own spellcheck is used). The AI/MCP panels need the desktop shell, so they do nothing here.

## Notes

- The server follows `src-tauri/src/vault.rs` rule for rule (scan, write/rename/remove/rmdir/delete, what
  the watcher reports), so the app sees the same behaviour as in the desktop build. `delete` is limited to
  `.morrow/` and links inside the vault are skipped, as on desktop.
- The page is served with the same content security policy as `tauri.conf.json`.

- Removed attachments are moved to `data/removed/`, not deleted, the desktop app used the system trash.
- Preferences (theme, accent, ...) are stored per browser, not in the vault.
- If a bind mount does not deliver file events (Docker Desktop on macOS), edits made *outside*
  Morrow on the host show up after a reload.
