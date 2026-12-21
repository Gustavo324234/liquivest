#!/usr/bin/env bash
# Online SQLite backup script for LiquiVest backend (LV-22).
# Safe to run while the server is serving WAL-mode traffic.
#
# Example cron (hourly):
#   0 * * * * /opt/liquivest/deploy/backup-sqlite.sh >> /var/log/liquivest-backup.log 2>&1

set -euo pipefail

DB_PATH="${DB_PATH:-/opt/liquivest/server/data/liquivest.sqlite}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/liquivest}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

if [[ ! -f "$DB_PATH" ]]; then
  echo "ERROR: SQLite database not found at $DB_PATH" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

TIMESTAMP="$(date -u +%Y%m%d-%H%M%S)"
BACKUP_FILE="${BACKUP_DIR}/liquivest-${TIMESTAMP}.sqlite"

sqlite3 "$DB_PATH" ".backup '${BACKUP_FILE}'"
INTEGRITY="$(sqlite3 "$BACKUP_FILE" "PRAGMA integrity_check;")"
if [[ "$INTEGRITY" != "ok" ]]; then
  echo "ERROR: Backup integrity check failed: $INTEGRITY" >&2
  rm -f "$BACKUP_FILE"
  exit 1
fi

chmod 600 "$BACKUP_FILE"
find "$BACKUP_DIR" -name 'liquivest-*.sqlite' -type f -mtime "+${RETENTION_DAYS}" -delete

echo "OK: Backed up ${DB_PATH} -> ${BACKUP_FILE} (integrity: ok)"
