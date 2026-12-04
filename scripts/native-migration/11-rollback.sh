#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

APP_DIR="${APP_DIR:-/var/www/businzcalls-test}"

log_info "=== 11-rollback (dry_run=$DRY_RUN) ==="
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would freeze writes, export delta changes from '$TARGET_DB' since cutover, restore previous release for '$PM2_APP', and keep /sb disabled until rotated"
  exit 0
fi

confirm_production "Execute controlled rollback for $PM2_APP while exporting native DB delta?"
STAMP="$(date -u +%Y%m%d_%H%M%S)"
mkdir -p "$BACKUP_ROOT/rollback_$STAMP"
chmod 700 "$BACKUP_ROOT/rollback_$STAMP"

prompt_secret TARGET_DB_URL "Target Native PostgreSQL URL ($MIGRATOR_ROLE)"
pg_dump --no-owner --no-acl "$TARGET_DB_URL" | gzip > "$BACKUP_ROOT/rollback_$STAMP/native_pre_rollback.sql.gz"
unset TARGET_DB_URL

pm2 stop "$PM2_APP" || true
log_pass "Native DB state preserved at $BACKUP_ROOT/rollback_$STAMP/native_pre_rollback.sql.gz. Restore previous PM2 release and reconcile delta before resuming."
