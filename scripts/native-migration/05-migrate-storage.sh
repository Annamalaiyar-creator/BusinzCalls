#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

NATIVE_CREDS_FILE="${NATIVE_CREDS_FILE:-/root/businzcalls-migration-backups/20261204_044012/native-db-credentials.env}"
LEGACY_STORAGE_ROOT="${LEGACY_STORAGE_ROOT:-/var/lib/docker/volumes/supabase_storage_wacrm/_data}"

log_info "=== 05-migrate-storage (dry_run=$DRY_RUN) ==="
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would migrate physical storage objects and rewrite exact Supabase URLs into '$STORAGE_ROOT'"
  exit 0
fi

confirm_production "Migrate physical storage objects into '$STORAGE_ROOT' and rewrite URLs?"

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

[[ -n "${SOURCE_DB_URL:-}" ]] || prompt_secret SOURCE_DB_URL "Legacy Supabase PostgreSQL URL"
[[ -n "${TARGET_DB_URL:-}" ]] || prompt_secret TARGET_DB_URL "Target Native PostgreSQL URL ($MIGRATOR_ROLE)"
[[ -d "$LEGACY_STORAGE_ROOT" ]] || log_fail "Legacy storage root not found: $LEGACY_STORAGE_ROOT"

SOURCE_DB_URL="$SOURCE_DB_URL" \
TARGET_DB_URL="$TARGET_DB_URL" \
LEGACY_STORAGE_ROOT="$LEGACY_STORAGE_ROOT" \
STORAGE_ROOT="$STORAGE_ROOT" \
"$SCRIPT_DIR/../../node_modules/.bin/jiti" "$SCRIPT_DIR/run-migration.mjs" storage

unset SOURCE_DB_URL TARGET_DB_URL
log_pass "Storage migration finished."
