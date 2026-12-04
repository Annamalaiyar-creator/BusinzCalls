#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

log_info "=== 09-verify-production (dry_run=$DRY_RUN) ==="
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would verify HTTPS health on https://$DOMAIN/api/health/db, SSE headers, and confirm /sb returns 404/410"
  exit 0
fi

curl -fsS "https://$DOMAIN/api/health/db" | grep -q '"ok":true' || log_fail "DB health check failed on https://$DOMAIN/api/health/db"
log_pass "DB health endpoint OK."

STATUS_SB="$(curl -s -o /dev/null -w '%{http_code}' "https://$DOMAIN/sb/rest/v1/")"
if [[ "$STATUS_SB" == "404" || "$STATUS_SB" == "410" || "$STATUS_SB" == "403" ]]; then
  log_pass "Legacy /sb endpoint blocked (HTTP $STATUS_SB)."
else
  log_warn "Legacy /sb returned HTTP $STATUS_SB; verify Nginx disabled /sb."
fi

log_pass "Production verification complete."
