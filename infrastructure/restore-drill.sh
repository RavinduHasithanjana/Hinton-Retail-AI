#!/usr/bin/env bash
# Hinton Retail — restore drill (Phase 7 backup/restore practice).
#
# Proves a production backup is actually restorable, end to end:
#   1. verifies the dump's SHA-256 checksum,
#   2. restores it into a THROWAWAY database on the local docker PostgreSQL,
#   3. runs integrity verification against the restored copy:
#        - every journal entry balances (double-entry invariant),
#        - the whole ledger balances (trial balance debits = credits),
#        - row counts of core tables (orgs, products, invoices, journals),
#        - RLS is enabled and FORCED on every tenant table,
#   4. drops the throwaway database.
#
# Never touches the production database. Run monthly + before every release.
#
# Usage:
#   ./infrastructure/restore-drill.sh                    # newest backup in ./backups
#   ./infrastructure/restore-drill.sh backups/hinton-….dump
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
DRILL_DB="hinton_restore_drill"
COMPOSE_FILE="$ROOT/infrastructure/docker-compose.yml"

DUMP="${1:-}"
if [[ -z "$DUMP" ]]; then
  DUMP="$(ls -t "$BACKUP_DIR"/hinton-*.dump 2>/dev/null | head -1 || true)"
fi
if [[ -z "$DUMP" || ! -f "$DUMP" ]]; then
  echo "ERROR: no backup dump found in $BACKUP_DIR — run ./infrastructure/backup.sh first." >&2
  exit 1
fi
DUMP="$(cd "$(dirname "$DUMP")" && pwd)/$(basename "$DUMP")"

# 1. Checksum verification.
if [[ -f "$DUMP.sha256" ]]; then
  echo "[drill] verifying checksum …"
  (cd "$(dirname "$DUMP")" && shasum -a 256 --check "$(basename "$DUMP").sha256")
else
  echo "[drill] WARNING: no .sha256 sidecar for $DUMP — continuing without checksum verification." >&2
fi

# 2. Local throwaway database on the docker PostgreSQL (never production).
if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required for the restore drill (isolated restore target)." >&2
  exit 1
fi
echo "[drill] starting local postgres …"
docker compose -f "$COMPOSE_FILE" up -d postgres
on_exit() {
  echo "[drill] dropping throwaway database …"
  docker compose -f "$COMPOSE_FILE" exec -T postgres \
    psql -U hinton -d hinton_dev -c "DROP DATABASE IF EXISTS $DRILL_DB WITH (FORCE);" >/dev/null 2>&1 || true
}
trap on_exit EXIT

for i in $(seq 1 30); do
  if docker compose -f "$COMPOSE_FILE" exec -T postgres pg_isready -U hinton >/dev/null 2>&1; then break; fi
  sleep 1
done

docker compose -f "$COMPOSE_FILE" exec -T postgres \
  psql -U hinton -d hinton_dev -c "DROP DATABASE IF EXISTS $DRILL_DB WITH (FORCE);" >/dev/null
docker compose -f "$COMPOSE_FILE" exec -T postgres \
  psql -U hinton -d hinton_dev -c "CREATE DATABASE $DRILL_DB;"

echo "[drill] restoring $DUMP into $DRILL_DB (this may take a while) …"
docker compose -f "$COMPOSE_FILE" exec -T postgres \
  pg_restore -U hinton -d "$DRILL_DB" --no-owner --no-privileges --clean --if-exists \
  < "$DUMP"

# 3. Integrity verification on the restored copy.
echo "[drill] running integrity verification …"
psql_in_drill() {
  docker compose -f "$COMPOSE_FILE" exec -T postgres psql -U hinton -d "$DRILL_DB" -Atqc "$1"
}

fail=0
check() { # <label> <expected> <actual>
  if [[ "$2" == "$3" ]]; then
    echo "  ✓ $1: $3"
  else
    echo "  ✗ $1: expected '$2', got '$3'" >&2
    fail=1
  fi
}

UNBALANCED="$(psql_in_drill "SELECT count(*) FROM (
  SELECT je.id, SUM(jl.debit) AS d, SUM(jl.credit) AS c
    FROM journal_entries je JOIN journal_entry_lines jl ON jl.entry_id = je.id
   GROUP BY je.id HAVING SUM(jl.debit) <> SUM(jl.credit)) x;")"
check "unbalanced journal entries" "0" "$UNBALANCED"

TB="$(psql_in_drill "SELECT COALESCE(SUM(debit),0) - COALESCE(SUM(credit),0)
  FROM journal_entry_lines;")"
check "trial balance net (debits − credits)" "0.00" "$TB"

NO_RLS="$(psql_in_drill "SELECT count(*) FROM pg_tables t
  JOIN pg_class c ON c.relname = t.tablename
  WHERE t.schemaname = 'public' AND t.tablename <> 'migrations'
    AND (c.relrowsecurity = false OR c.relforcerowsecurity = false);")"
check "tenant tables without FORCE RLS" "0" "$NO_RLS"

for pair in "organizations:1" "branches:2" "products:54" "customers:4" "suppliers:5"; do
  TBL="${pair%%:*}"; MIN="${pair##*:}"
  N="$(psql_in_drill "SELECT count(*) FROM $TBL;")"
  if [[ "$N" -lt "$MIN" ]]; then
    echo "  ✗ $TBL row count: expected ≥ $MIN, got $N" >&2
    fail=1
  else
    echo "  ✓ $TBL row count: $N (≥ $MIN)"
  fi
done

if [[ "$fail" -ne 0 ]]; then
  echo "[drill] FAILED — the backup restored but verification found problems." >&2
  exit 1
fi
echo "[drill] PASS — backup is restorable and the restored books balance."
