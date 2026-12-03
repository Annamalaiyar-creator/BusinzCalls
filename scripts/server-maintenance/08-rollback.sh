#!/usr/bin/env bash
# 08-rollback.sh — Targeted rollback for BusinzCalls (code + optional targeted cipher restore; never drops tables/columns).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

parse_common_flags "$@"
init_report "08-rollback"

for cmd in git npm pm2; do
  require_cmd "$cmd"
done
require_app_dir

TARGET_COMMIT="${1:-$ROLLBACK_COMMIT}"
if [[ "$TARGET_COMMIT" == "--dry-run" || "$TARGET_COMMIT" == "--yes" ]]; then
  TARGET_COMMIT="$ROLLBACK_COMMIT"
fi

if [[ "$DRY_RUN" == true ]]; then
  info "[dry-run] Would checkout '${TARGET_COMMIT}' in '${APP_DIR}', run npm ci && npm run build, and restart '${PM2_APP}' (retaining backward-compatible DB schema)"
  pass "Dry-run completed"
  exit 0
fi

confirm_action "Roll back '${APP_DIR}' to commit '${TARGET_COMMIT}' and restart ONLY '${PM2_APP}'? (DB schema additions are retained safely.)"

cd "$APP_DIR"
git fetch origin dev
git checkout "$TARGET_COMMIT"
pass "Checked out rollback commit $(git rev-parse --short HEAD)"

npm ci
npm run build
pass "Rollback build succeeded"

pm2 restart "$PM2_APP" --update-env
pass "Restarted ONLY PM2 process '${PM2_APP}'"
info "Sanitized report written to: ${REPORT_FILE}"
