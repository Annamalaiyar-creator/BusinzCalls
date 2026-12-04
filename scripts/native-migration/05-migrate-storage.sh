#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

log_info "=== 05-migrate-storage (dry_run=$DRY_RUN) ==="
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would migrate physical storage objects and rewrite Supabase URLs into '$STORAGE_ROOT'"
  exit 0
fi

confirm_production "Migrate physical storage objects into '$STORAGE_ROOT' and rewrite URLs?"
prompt_secret SOURCE_DB_URL "Legacy Supabase PostgreSQL URL"
prompt_secret TARGET_DB_URL "Target Native PostgreSQL URL ($MIGRATOR_ROLE)"
printf 'Legacy Storage Root Directory: '
read -r LEGACY_STORAGE_ROOT

SOURCE_DB_URL="$SOURCE_DB_URL" \
TARGET_DB_URL="$TARGET_DB_URL" \
LEGACY_STORAGE_ROOT="$LEGACY_STORAGE_ROOT" \
STORAGE_ROOT="$STORAGE_ROOT" \
"$SCRIPT_DIR/../../node_modules/.bin/jiti" "$SCRIPT_DIR/run-migration.mjs" storage

unset SOURCE_DB_URL TARGET_DB_URL
log_pass "Storage migration finished."
