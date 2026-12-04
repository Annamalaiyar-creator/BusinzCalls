#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

log_info "=== 04-migrate-data (dry_run=$DRY_RUN) ==="
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would run idempotent DB, auth, and credential re-encryption migration into '$TARGET_DB'"
  exit 0
fi

confirm_production "Run database, auth, and credential migration into '$TARGET_DB'?"
prompt_secret SOURCE_DB_URL "Legacy Supabase PostgreSQL URL"
prompt_secret TARGET_DB_URL "Target Native PostgreSQL URL ($MIGRATOR_ROLE)"
prompt_secret OLD_ENCRYPTION_KEY "Legacy 64-hex ENCRYPTION_KEY"
prompt_secret NEW_ENCRYPTION_KEY "New 64-hex ENCRYPTION_KEY"

SOURCE_DB_URL="$SOURCE_DB_URL" \
TARGET_DB_URL="$TARGET_DB_URL" \
OLD_ENCRYPTION_KEY="$OLD_ENCRYPTION_KEY" \
NEW_ENCRYPTION_KEY="$NEW_ENCRYPTION_KEY" \
APP_ROLE="$APP_ROLE" \
"$SCRIPT_DIR/../../node_modules/.bin/jiti" "$SCRIPT_DIR/run-migration.mjs" db

unset SOURCE_DB_URL TARGET_DB_URL OLD_ENCRYPTION_KEY NEW_ENCRYPTION_KEY
log_pass "Database, auth, and credential migration finished."
