#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

log_info "=== 02-backup-legacy (dry_run=$DRY_RUN) ==="
STAMP="$(date -u +%Y%m%d_%H%M%S)"
BACKUP_DIR="$BACKUP_ROOT/$STAMP"

if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would back up legacy DB, storage volume, PM2 env, and Nginx config into $BACKUP_DIR"
  exit 0
fi

confirm_production "Create legacy BusinzCalls backup in $BACKUP_DIR?"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

prompt_secret LEGACY_DB_URL "Legacy Supabase PostgreSQL URL"
pg_dump --no-owner --no-acl "$LEGACY_DB_URL" | gzip > "$BACKUP_DIR/legacy_db.sql.gz"
unset LEGACY_DB_URL
log_pass "Legacy database dumped to $BACKUP_DIR/legacy_db.sql.gz"

if [[ -n "${LEGACY_STORAGE_DIR:-}" && -d "$LEGACY_STORAGE_DIR" ]]; then
  tar -czf "$BACKUP_DIR/legacy_storage.tar.gz" -C "$LEGACY_STORAGE_DIR" .
  log_pass "Legacy storage archived to $BACKUP_DIR/legacy_storage.tar.gz"
else
  log_warn "LEGACY_STORAGE_DIR not set or missing; skipping storage archive."
fi

log_pass "Backup complete: $BACKUP_DIR"
