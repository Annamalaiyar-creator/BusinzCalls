#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

NATIVE_CREDS_FILE="${NATIVE_CREDS_FILE:-/root/businzcalls-migration-backups/20261204_044012/native-db-credentials.env}"
LEGACY_ENV_FILE="${LEGACY_ENV_FILE:-/var/www/businzcalls-test/.env.local}"
ADMIN_RESET_OUTPUT_PATH="${ADMIN_RESET_OUTPUT_PATH:-/root/businzcalls-migration-backups/20261204_044012/admin-reset-links.json}"

log_info "=== 04-migrate-data (dry_run=$DRY_RUN) ==="
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would run transactional DB, auth, safety-flag, and credential re-encryption migration into '$TARGET_DB'"
  exit 0
fi

confirm_production "Run transactional database, auth, and credential migration into '$TARGET_DB'?"

if [[ -f "$NATIVE_CREDS_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$NATIVE_CREDS_FILE"
fi
TARGET_DB_URL="${TARGET_DB_URL:-${MIGRATION_DATABASE_URL:-}}"
if [[ -z "${SOURCE_DB_URL:-}" ]] && command -v docker >/dev/null 2>&1; then
  SUPA_PW="$(docker exec supabase_db_wacrm printenv POSTGRES_PASSWORD 2>/dev/null || true)"
  if [[ -n "$SUPA_PW" ]]; then
    SOURCE_DB_URL="postgresql://supabase_admin:${SUPA_PW}@127.0.0.1:54322/postgres"
  fi
  unset SUPA_PW
fi
if [[ -z "${OLD_ENCRYPTION_KEY:-}" && -f "$LEGACY_ENV_FILE" ]]; then
  OLD_ENCRYPTION_KEY="$(grep -E '^ENCRYPTION_KEY=' "$LEGACY_ENV_FILE" | head -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" || true)"
fi

[[ -n "${SOURCE_DB_URL:-}" ]] || prompt_secret SOURCE_DB_URL "Legacy Supabase PostgreSQL URL"
[[ -n "${TARGET_DB_URL:-}" ]] || prompt_secret TARGET_DB_URL "Target Native PostgreSQL URL ($MIGRATOR_ROLE)"
[[ -n "${OLD_ENCRYPTION_KEY:-}" ]] || prompt_secret OLD_ENCRYPTION_KEY "Legacy 64-hex ENCRYPTION_KEY"
[[ -n "${NEW_ENCRYPTION_KEY:-}" ]] || prompt_secret NEW_ENCRYPTION_KEY "New 64-hex ENCRYPTION_KEY"

SOURCE_DB_URL="$SOURCE_DB_URL" \
TARGET_DB_URL="$TARGET_DB_URL" \
OLD_ENCRYPTION_KEY="$OLD_ENCRYPTION_KEY" \
NEW_ENCRYPTION_KEY="$NEW_ENCRYPTION_KEY" \
APP_ROLE="$APP_ROLE" \
ADMIN_RESET_OUTPUT_PATH="$ADMIN_RESET_OUTPUT_PATH" \
"$SCRIPT_DIR/../../node_modules/.bin/jiti" "$SCRIPT_DIR/run-migration.mjs" db

unset SOURCE_DB_URL TARGET_DB_URL OLD_ENCRYPTION_KEY NEW_ENCRYPTION_KEY
log_pass "Database, auth, safety flags, and credential migration finished."
