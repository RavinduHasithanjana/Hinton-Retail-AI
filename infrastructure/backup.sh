#!/usr/bin/env bash
# Hinton Retail — production database backup (Phase 7).
#
# Dumps the configured PostgreSQL database in custom format (compressed,
# pg_restore-able) with a SHA-256 checksum, and prunes old backups to the
# retention limit. Credentials come ONLY from apps/backend/.env (git-ignored).
#
# Usage:
#   ./infrastructure/backup.sh                 # latest backup to ./backups/
#   RETENTION_DAYS=30 ./infrastructure/backup.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/apps/backend/.env"
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "ERROR: $ENV_FILE not found — configure DATABASE_URL first." >&2
  exit 1
fi

# Extract DATABASE_URL from the backend .env without printing it.
DATABASE_URL="$(grep -E '^DATABASE_URL=' "$ENV_FILE" | head -1 | cut -d= -f2- | tr -d '"' | tr -d "'")"
if [[ -z "$DATABASE_URL" ]]; then
  echo "ERROR: DATABASE_URL missing in $ENV_FILE" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
OUT="$BACKUP_DIR/hinton-$(date -u +%Y-%m-%d)-$STAMP.dump"

echo "[backup] dumping to $OUT …"
pg_dump --no-owner --no-privileges --format=custom --file="$OUT" "$DATABASE_URL"
SIZE="$(du -h "$OUT" | cut -f1)"

# Integrity checksum — restore-drill.sh verifies this before restoring.
shasum -a 256 "$OUT" > "$OUT.sha256"

echo "[backup] done: $OUT ($SIZE)"
echo "[backup] pruning backups older than $RETENTION_DAYS days …"
find "$BACKUP_DIR" -name 'hinton-*.dump' -mtime "+$RETENTION_DAYS" -delete
find "$BACKUP_DIR" -name 'hinton-*.dump.sha256' -mtime "+$RETENTION_DAYS" -delete
echo "[backup] retention: $(ls "$BACKUP_DIR" | grep -c 'hinton-.*\.dump$' || true) backup(s) kept"

# Remind (never store) — production practice: copy the dump + checksum to
# off-site storage (encrypted volume/cloud bucket) and test restores monthly.
echo "[backup] NEXT: copy $OUT{,.sha256} to off-site storage and run ./infrastructure/restore-drill.sh"
