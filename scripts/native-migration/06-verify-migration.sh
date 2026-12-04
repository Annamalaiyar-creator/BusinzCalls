#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

NATIVE_CREDS_FILE="${NATIVE_CREDS_FILE:-/root/businzcalls-migration-backups/20261204_044012/native-db-credentials.env}"

log_info "=== 06-verify-migration (dry_run=$DRY_RUN) ==="
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would verify row counts, FK integrity, WhatsApp safety flags, admin membership, and credential decryption on '$TARGET_DB'"
  exit 0
fi

if [[ -f "$NATIVE_CREDS_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$NATIVE_CREDS_FILE"
fi
TARGET_DB_URL="${TARGET_DB_URL:-${DATABASE_URL:-}}"

[[ -n "${TARGET_DB_URL:-}" ]] || prompt_secret TARGET_DB_URL "Target Native PostgreSQL URL ($APP_ROLE)"
[[ -n "${NEW_ENCRYPTION_KEY:-}" ]] || prompt_secret NEW_ENCRYPTION_KEY "New 64-hex ENCRYPTION_KEY"

TARGET_DB_URL="$TARGET_DB_URL" \
NEW_ENCRYPTION_KEY="$NEW_ENCRYPTION_KEY" \
STORAGE_ROOT="$STORAGE_ROOT" \
"$SCRIPT_DIR/../../node_modules/.bin/jiti" "$SCRIPT_DIR/run-migration.mjs" verify

unset TARGET_DB_URL NEW_ENCRYPTION_KEY
log_pass "Migration verification passed."
