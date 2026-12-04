#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

log_info "=== 06-verify-migration (dry_run=$DRY_RUN) ==="
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would verify row counts, FK integrity, admin membership, credential decryption, and storage checksums on '$TARGET_DB'"
  exit 0
fi

prompt_secret TARGET_DB_URL "Target Native PostgreSQL URL ($APP_ROLE)"
prompt_secret NEW_ENCRYPTION_KEY "New 64-hex ENCRYPTION_KEY"

TARGET_DB_URL="$TARGET_DB_URL" \
NEW_ENCRYPTION_KEY="$NEW_ENCRYPTION_KEY" \
STORAGE_ROOT="$STORAGE_ROOT" \
"$SCRIPT_DIR/../../node_modules/.bin/jiti" "$SCRIPT_DIR/run-migration.mjs" verify

unset TARGET_DB_URL NEW_ENCRYPTION_KEY
log_pass "Migration verification passed."
