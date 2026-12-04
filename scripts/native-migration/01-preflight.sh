#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

log_info "=== 01-preflight (dry_run=$DRY_RUN) ==="
log_info "Targets: db=$TARGET_DB role=$APP_ROLE storage=$STORAGE_ROOT pm2=$PM2_APP domain=$DOMAIN"

for cmd in node npm psql pg_dump pm2 nginx openssl; do
  if command -v "$cmd" >/dev/null 2>&1; then
    log_pass "Binary available: $cmd"
  else
    log_warn "Binary not found on PATH: $cmd"
  fi
done

if pg_isready -h "$PG_HOST" -p "$PG_PORT" >/dev/null 2>&1; then
  log_pass "PostgreSQL listening on $PG_HOST:$PG_PORT"
else
  log_warn "PostgreSQL not reachable on $PG_HOST:$PG_PORT (expected if running outside VPS)"
fi

if [[ -d "$STORAGE_ROOT" ]]; then
  log_pass "Storage root exists: $STORAGE_ROOT"
else
  log_info "Storage root does not exist yet (will be created in 03/05): $STORAGE_ROOT"
fi

df -h / | awk 'NR==2 {printf "[INFO] Root disk free: %s (%s used)\n", $4, $5}'
log_pass "Preflight checks complete."
