#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

log_info "=== 01-preflight (read-only, dry_run=$DRY_RUN) ==="
log_info "Targets: db=$TARGET_DB role=$APP_ROLE storage=$STORAGE_ROOT pm2=$PM2_APP domain=$DOMAIN"

for cmd in node npm psql pg_dump pm2 nginx openssl; do
  if command -v "$cmd" >/dev/null 2>&1; then
    log_pass "Binary available: $cmd ($(command -v "$cmd"))"
  else
    log_warn "Binary not found on PATH: $cmd"
  fi
done

if command -v node >/dev/null 2>&1; then
  log_info "Node version: $(node -v)"
fi

if pg_isready -h "$PG_HOST" -p "$PG_PORT" >/dev/null 2>&1; then
  log_pass "PostgreSQL listening on $PG_HOST:$PG_PORT"
  if command -v sudo >/dev/null 2>&1 && sudo -n -u postgres psql -tAc "SELECT version()" >/dev/null 2>&1; then
    log_info "PostgreSQL version: $(sudo -n -u postgres psql -tAc 'SELECT version()')"
    log_info "Existing databases: $(sudo -n -u postgres psql -tAc "SELECT string_agg(datname, ', ' ORDER BY datname) FROM pg_database WHERE datistemplate = false")"
    log_info "Existing roles: $(sudo -n -u postgres psql -tAc "SELECT string_agg(rolname, ', ' ORDER BY rolname) FROM pg_roles WHERE rolname NOT LIKE 'pg_%'")"
  elif command -v psql >/dev/null 2>&1 && psql -h "$PG_HOST" -p "$PG_PORT" -U postgres -d postgres -tAc "SELECT version()" >/dev/null 2>&1; then
    log_info "PostgreSQL version: $(psql -h "$PG_HOST" -p "$PG_PORT" -U postgres -d postgres -tAc 'SELECT version()')"
    log_info "Existing databases: $(psql -h "$PG_HOST" -p "$PG_PORT" -U postgres -d postgres -tAc "SELECT string_agg(datname, ', ' ORDER BY datname) FROM pg_database WHERE datistemplate = false")"
    log_info "Existing roles: $(psql -h "$PG_HOST" -p "$PG_PORT" -U postgres -d postgres -tAc "SELECT string_agg(rolname, ', ' ORDER BY rolname) FROM pg_roles WHERE rolname NOT LIKE 'pg_%'")"
  else
    log_info "PostgreSQL metadata query skipped (requires postgres peer/password auth)"
  fi
else
  log_warn "PostgreSQL not reachable on $PG_HOST:$PG_PORT (expected if running outside VPS)"
fi

if [[ -d "$STORAGE_ROOT" ]]; then
  log_pass "Storage root exists: $STORAGE_ROOT ($(ls -ld "$STORAGE_ROOT" | awk '{print $1, $3, $4}'))"
else
  log_info "Storage root does not exist yet (will be created in Stage 3/7): $STORAGE_ROOT"
fi

if command -v free >/dev/null 2>&1; then
  free -h | awk '/^Mem:/ {printf "[INFO] Memory: total=%s used=%s available=%s\n", $2, $3, $7}'
fi

df -h / | awk 'NR==2 {printf "[INFO] Root disk: total=%s used=%s free=%s (%s)\n", $2, $3, $4, $5}'

if command -v pm2 >/dev/null 2>&1; then
  log_info "PM2 processes:"
  pm2 ls || true
fi

if [[ -d /etc/nginx/sites-enabled ]]; then
  log_info "Nginx enabled sites: $(ls -1 /etc/nginx/sites-enabled | tr '\n' ' ')"
fi

if command -v nginx >/dev/null 2>&1; then
  nginx -t 2>&1 || true
fi

log_pass "Preflight checks complete."
