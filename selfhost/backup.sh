#!/usr/bin/env bash
# Makes a dated archive of the vault and keeps the newest few. Safe while Morrow is running, notes are
# plain files and Morrow writes each one in a single step.
#
#   selfhost/backup.sh [where to put it] [how many to keep]
#   selfhost/backup.sh /mnt/other-disk/morrow-backups 30
#
# Put it on a schedule, for example nightly:   17 3 * * *  /path/to/Morrow/selfhost/backup.sh /mnt/other-disk/morrow-backups
# The archives should live on a different disk than the vault, that is the point of a backup.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DATA="${MORROW_DATA:-$HERE/data}"
DEST="${1:-$HERE/backups}"
KEEP="${2:-14}"

[ -d "$DATA/vault" ] || { echo "No vault at $DATA/vault (set MORROW_DATA if your data folder is elsewhere)." >&2; exit 1; }
mkdir -p "$DEST"
OUT="$DEST/morrow-vault-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
tar -C "$DATA" -czf "$OUT.partial" vault
tar -tzf "$OUT.partial" >/dev/null   # an archive that cannot be read back is no backup
mv "$OUT.partial" "$OUT"

# keep the newest $KEEP, remove the rest
ls -1t "$DEST"/morrow-vault-*.tar.gz 2>/dev/null | tail -n +"$((KEEP + 1))" | while read -r old; do rm -f -- "$old"; done
echo "$OUT ($(du -h "$OUT" | cut -f1)), $(ls -1 "$DEST"/morrow-vault-*.tar.gz | wc -l) kept"
