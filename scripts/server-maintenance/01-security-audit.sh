#!/usr/bin/env bash
# 01-security-audit.sh — Read-only security & environment audit for BusinzCalls.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

parse_common_flags "$@"
init_report "01-security-audit"

for cmd in git docker node npm pm2 ss curl; do
  require_cmd "$cmd"
done
require_app_dir

info "App dir: $APP_DIR"
CURRENT_COMMIT="$(git -C "$APP_DIR" rev-parse --short HEAD)"
CURRENT_BRANCH="$(git -C "$APP_DIR" rev-parse --abbrev-ref HEAD)"
pass "Git state: branch=${CURRENT_BRANCH} commit=${CURRENT_COMMIT}"

# Check PM2 process
if pm2 jlist | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.exit(d.some(p=>p.name==='${PM2_APP}' && p.pm2_env?.status==='online')?0:1)"; then
  pass "PM2 process '${PM2_APP}' is online"
else
  fail "PM2 process '${PM2_APP}' is not online"
fi

# Check DB container
if docker ps --format '{{.Names}}' | grep -qx "$DB_CONTAINER"; then
  pass "Database container '${DB_CONTAINER}' is running"
else
  fail "Database container '${DB_CONTAINER}' is not running"
fi

# Check HRMS isolation
if docker ps --format '{{.Names}}' | grep -q '^businz_hrms_'; then
  pass "BUSINZ HRMS containers present and untouched"
else
  info "No businz_hrms_* containers detected"
fi

# Check .env.local keys without printing values
ENV_FILE="${APP_DIR}/.env.local"
if [[ -f "$ENV_FILE" ]]; then
  for k in NEXT_PUBLIC_SUPABASE_URL NEXT_PUBLIC_SUPABASE_ANON_KEY SUPABASE_SERVICE_ROLE_KEY ENCRYPTION_KEY META_APP_SECRET NEXT_PUBLIC_SITE_URL; do
    val="$(grep -E "^${k}=" "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
    if [[ -z "$val" || "$val" == "your-meta-app-secret" ]]; then
      fail "Env var ${k} is missing or still placeholder"
    else
      pass "Env var ${k} is set (len=${#val})"
    fi
  done
else
  fail "Missing ${ENV_FILE}"
fi

# Check Supabase CLI & port bindings
SB_VER="$(npx --yes supabase --version 2>/dev/null || echo 'unknown')"
info "Supabase CLI version: ${SB_VER}"
EXPOSED_PORTS="$(ss -tulpn | grep -E '0\.0\.0\.0:5432[1-4]|\[::\]:5432[1-4]' || true)"
if [[ -n "$EXPOSED_PORTS" ]]; then
  fail "Supabase local ports 54321-54324 are bound to 0.0.0.0/:: (restrict via firewall or localhost)"
else
  pass "Supabase ports 54321-54324 are not bound to public interfaces"
fi

# Check auth users & audit log metadata (no secrets)
if docker ps --format '{{.Names}}' | grep -qx "$DB_CONTAINER"; then
  USER_COUNT="$(docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -At -c "SELECT count(*) FROM auth.users;" 2>/dev/null || echo 'err')"
  info "auth.users count: ${USER_COUNT}"
  docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -At -F ' | ' -c "SELECT created_at, COALESCE(payload->>'action','unknown'), COALESCE(ip_address,'-') FROM auth.audit_log_entries ORDER BY created_at DESC LIMIT 10;" 2>/dev/null | while IFS= read -r row; do
    info "audit: $row"
  done
fi

info "Sanitized report written to: ${REPORT_FILE}"
