#!/usr/bin/env bash
# Controlled Production Release Script — BusinzCalls Phase L6 + M (0011-0020)
# Only targets calls.businz.com (PM2: businzcalls-test).
# Does NOT touch Businz CRM, HRMS, or other VPS services.
# Never executes `pm2 restart all` or `pm2 update`.
# Never deletes existing release directories.
#
# Modes (separate operations):
#   --preflight-only   Read-only VPS, PM2, Nginx, DB, WhatsApp, and safety audit
#   --backup-only      Create and verify pg_dump -Fc backup + .env.local + pm2 dump
#   --rehearsal-only   Restore backup into isolated DB and rehearse 0011-0020 as businzcalls_migrator
#   --prepare-release  Build immutable standalone release in NEW_RELEASE (no live changes)
#   --deploy           Requires CONFIRM_PRODUCTION_DEPLOY=YES; applies 0011-0020 + PM2 cutover

set -euo pipefail

MODE="${1:-}"
if [ -z "${MODE}" ]; then
  echo "Usage: $0 [--preflight-only | --backup-only | --rehearsal-only | --prepare-release | --deploy]"
  exit 1
fi

REPO_URL="${REPO_URL:-https://github.com/Annamalaiyar-creator/BusinzCalls.git}"
BRANCH="${BRANCH:-feat/phase-k-universal-integrations}"
TARGET_COMMIT="${TARGET_COMMIT:-HEAD}"
PM2_APP="${PM2_APP:-businzcalls-test}"
APP_PORT="${APP_PORT:-3000}"
CURRENT_RELEASE="${CURRENT_RELEASE:-/var/www/businzcalls-phase-h-a1c0bea}"
TS="$(date +%Y%m%d_%H%M%S)"
NEW_RELEASE="${NEW_RELEASE:-/var/www/businzcalls-phase-l6-${TS}}"
DB_NAME="${DB_NAME:-businzcalls}"
MIGRATOR_ROLE="${MIGRATOR_ROLE:-businzcalls_migrator}"
APP_ROLE="${APP_ROLE:-businzcalls_app}"
BACKUP_ROOT="${BACKUP_ROOT:-/root/businzcalls-l6-backups}"
BK_DIR="${BK_DIR:-${BACKUP_ROOT}/${TS}}"

verify_target_db() {
  local conn_url="$1"
  local expected_db="$2"
  local actual_db
  actual_db="$(psql "${conn_url}" -Atqc "SELECT current_database();")"
  if [ "${actual_db}" != "${expected_db}" ]; then
    echo "ERROR: Database mismatch! Expected '${expected_db}', got '${actual_db}'."
    exit 1
  fi
}

apply_migrations_as_migrator() {
  local conn_url="$1"
  local expected_db="$2"
  local migrations_dir="$3"
  verify_target_db "${conn_url}" "${expected_db}"

  psql "${conn_url}" -v ON_ERROR_STOP=1 -c "
    CREATE TABLE IF NOT EXISTS public._native_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  "

  shopt -s nullglob
  local files=("${migrations_dir}"/001[1-9]*.sql "${migrations_dir}"/002[0-9]*.sql)
  shopt -u nullglob
  if [ "${#files[@]}" -eq 0 ]; then
    echo "ERROR: No migrations 0011-0020 found in ${migrations_dir}"
    exit 1
  fi

  for m in "${files[@]}"; do
    local m_name
    m_name="$(basename "${m}")"
    echo "  -> Applying ${m_name} on ${expected_db}..."
    psql "${conn_url}" -v ON_ERROR_STOP=1 -1 -f "${m}"
    psql "${conn_url}" -v ON_ERROR_STOP=1 -v mname="${m_name}" -c \
      "INSERT INTO public._native_migrations (name) VALUES (:'mname') ON CONFLICT (name) DO NOTHING;"
  done
}

run_preflight() {
  echo "=== [PREFLIGHT ONLY] Read-only VPS Audit for calls.businz.com ==="
  echo "--- Release & Git ---"
  if [ -d "${CURRENT_RELEASE}/.git" ]; then
    git -C "${CURRENT_RELEASE}" rev-parse --short HEAD || true
  else
    readlink -f "${CURRENT_RELEASE}" || ls -ld "${CURRENT_RELEASE}" || true
  fi

  echo "--- PM2 Process (${PM2_APP}) ---"
  pm2 describe "${PM2_APP}" 2>/dev/null | grep -E "status|exec cwd|script path|pid|restarts" || true

  echo "--- Listening Port (${APP_PORT}) ---"
  ss -tlnp 2>/dev/null | grep ":${APP_PORT} " || lsof -i ":${APP_PORT}" 2>/dev/null || true

  echo "--- Nginx Site (calls.businz.com) ---"
  grep -rn "calls.businz.com" /etc/nginx/sites-enabled/ /etc/nginx/conf.d/ 2>/dev/null || true

  echo "--- Disk & RAM ---"
  df -h /var/www /root
  free -m || true

  echo "--- Database Connectivity & Roles ---"
  sudo -u postgres psql -d "${DB_NAME}" -c "SELECT current_database(), current_user;"
  sudo -u postgres psql -d "${DB_NAME}" -c \
    "SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('${APP_ROLE}', '${MIGRATOR_ROLE}');"
  sudo -u postgres psql -d "${DB_NAME}" -c \
    "SELECT name, applied_at FROM public._native_migrations ORDER BY name;" 2>/dev/null || true

  echo "--- WhatsApp Connections (Non-Secret Summary) ---"
  sudo -u postgres psql -d "${DB_NAME}" -c \
    "SELECT id, display_name, display_phone_number, status, is_active, is_coexistence, dry_run_mode FROM public.whatsapp_config ORDER BY is_default DESC, created_at ASC;"

  echo "--- AI Safety Defaults ---"
  sudo -u postgres psql -d "${DB_NAME}" -c \
    "SELECT reply_mode, auto_reply_enabled, count(*) FROM public.ai_configs GROUP BY reply_mode, auto_reply_enabled;"

  echo "--- Production Env Safety Flags (Presence Only) ---"
  if [ -f "${CURRENT_RELEASE}/.env.local" ]; then
    grep -E "^(BUSINZCALLS_DEV_ALLOW_LOCAL_CRM|ENABLE_MOCK_QR_PROVIDER|ENABLE_TWILIO_PROVIDER|ENABLE_360DIALOG_PROVIDER|META_APP_ID)=" "${CURRENT_RELEASE}/.env.local" || true
  fi
  echo "=== [PREFLIGHT ONLY] Complete. Zero changes made. ==="
}

run_backup() {
  echo "=== [BACKUP ONLY] Creating verified backup in ${BK_DIR} ==="
  mkdir -p "${BK_DIR}"
  sudo -u postgres pg_dump -Fc -d "${DB_NAME}" > "${BK_DIR}/${DB_NAME}.dump"
  test -s "${BK_DIR}/${DB_NAME}.dump"
  pg_restore -l "${BK_DIR}/${DB_NAME}.dump" > /dev/null
  if [ -f "${CURRENT_RELEASE}/.env.local" ]; then
    cp "${CURRENT_RELEASE}/.env.local" "${BK_DIR}/.env.local.bak"
  fi
  pm2 dump || true
  if [ -f /root/.pm2/dump.pm2 ]; then
    cp /root/.pm2/dump.pm2 "${BK_DIR}/dump.pm2.bak"
  fi
  echo "Backup verified at: ${BK_DIR}/${DB_NAME}.dump"
}

run_rehearsal() {
  local dump_file="${BACKUP_DUMP:-${BK_DIR}/${DB_NAME}.dump}"
  if [ ! -s "${dump_file}" ]; then
    echo "ERROR: Set BACKUP_DUMP=/path/to/${DB_NAME}.dump or run --backup-only first."
    exit 1
  fi
  local rehearsal_db="${DB_NAME}_l6_rehearsal_${TS}"
  local rehearsal_migrator_url="${REHEARSAL_MIGRATOR_URL:?Set REHEARSAL_MIGRATOR_URL pointing to ${rehearsal_db} as ${MIGRATOR_ROLE}}"

  echo "=== [REHEARSAL ONLY] Restoring ${dump_file} into ${rehearsal_db} ==="
  sudo -u postgres createdb -O "${MIGRATOR_ROLE}" "${rehearsal_db}"
  trap 'sudo -u postgres dropdb --if-exists "'"${rehearsal_db}"'"' EXIT
  sudo -u postgres pg_restore --exit-on-error --no-owner --role="${MIGRATOR_ROLE}" -d "${rehearsal_db}" "${dump_file}"

  local migrations_dir="${MIGRATIONS_DIR:-${CURRENT_RELEASE}/db/migrations}"
  if [ -d "${NEW_RELEASE}/db/migrations" ]; then
    migrations_dir="${NEW_RELEASE}/db/migrations"
  fi

  echo "--- Applying 0011-0020 as ${MIGRATOR_ROLE} (Pass 1) ---"
  apply_migrations_as_migrator "${rehearsal_migrator_url}" "${rehearsal_db}" "${migrations_dir}"

  echo "--- Applying 0011-0020 as ${MIGRATOR_ROLE} (Pass 2: Idempotency Check) ---"
  apply_migrations_as_migrator "${rehearsal_migrator_url}" "${rehearsal_db}" "${migrations_dir}"

  echo "--- Post-Rehearsal Integrity & Safety Checks ---"
  psql "${rehearsal_migrator_url}" -v ON_ERROR_STOP=1 -c "
    SELECT count(*) AS whatsapp_connections FROM public.whatsapp_config;
    SELECT count(*) AS contacts FROM public.contacts;
    SELECT count(*) AS conversations FROM public.conversations;
    SELECT count(*) AS messages FROM public.messages;
    SELECT count(*) AS workspace_employees FROM public.workspace_employees;
    SELECT reply_mode, count(*) FROM public.ai_configs GROUP BY reply_mode;
    SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('${APP_ROLE}', '${MIGRATOR_ROLE}');
  "
  sudo -u postgres dropdb --if-exists "${rehearsal_db}"
  trap - EXIT
  echo "=== [REHEARSAL ONLY] Passed cleanly under ${MIGRATOR_ROLE}. Live DB untouched. ==="
}

run_prepare_release() {
  if [ -e "${NEW_RELEASE}" ]; then
    echo "ERROR: ${NEW_RELEASE} already exists. Refusing to overwrite or delete existing release directories."
    exit 1
  fi
  echo "=== [PREPARE RELEASE] Building immutable standalone release in ${NEW_RELEASE} ==="
  git clone --branch "${BRANCH}" --single-branch "${REPO_URL}" "${NEW_RELEASE}"
  cd "${NEW_RELEASE}"
  git checkout "${TARGET_COMMIT}"

  cp "${CURRENT_RELEASE}/.env.local" .env.local
  grep -vE '^(BUSINZCALLS_DEV_ALLOW_LOCAL_CRM|ENABLE_MOCK_QR_PROVIDER|ENABLE_TWILIO_PROVIDER|ENABLE_360DIALOG_PROVIDER)=' .env.local > .env.local.clean
  mv .env.local.clean .env.local

  npm ci
  NEXT_PUBLIC_SUPABASE_URL= NEXT_PUBLIC_SUPABASE_ANON_KEY= npx next build --webpack
  cp -r .next/static .next/standalone/.next/static
  cp -r public .next/standalone/public
  cp .env.local .next/standalone/.env.local

  test -f .next/standalone/server.js
  test -f .next/standalone/public/logo.png
  test -f src/app/icon.png
  echo "=== [PREPARE RELEASE] Ready: ${NEW_RELEASE} ($(git rev-parse --short HEAD)) ==="
}

run_deploy() {
  if [ "${CONFIRM_PRODUCTION_DEPLOY:-}" != "YES" ]; then
    echo "ERROR: Refusing to deploy without CONFIRM_PRODUCTION_DEPLOY=YES"
    exit 1
  fi
  local release_dir="${RELEASE_DIR:-}"
  if [ -z "${release_dir}" ] || [ ! -f "${release_dir}/.next/standalone/server.js" ]; then
    echo "ERROR: Set RELEASE_DIR to a prepared standalone release directory."
    exit 1
  fi
  if [ ! -f "${CURRENT_RELEASE}/.next/standalone/server.js" ] && [ ! -f "${CURRENT_RELEASE}/package.json" ]; then
    echo "ERROR: Rollback target ${CURRENT_RELEASE} not verified! Aborting cutover."
    exit 1
  fi
  local migrator_url="${MIGRATOR_URL:?Set MIGRATOR_URL (${MIGRATOR_ROLE} connection string for ${DB_NAME})}"

  echo "=== [DEPLOY] Applying additive migrations 0011-0020 to ${DB_NAME} as ${MIGRATOR_ROLE} ==="
  apply_migrations_as_migrator "${migrator_url}" "${DB_NAME}" "${release_dir}/db/migrations"

  echo "=== [DEPLOY] Clean PM2 Cutover for ${PM2_APP} only ==="
  pm2 delete "${PM2_APP}" || true
  cd "${release_dir}/.next/standalone"
  NODE_ENV=production PORT="${APP_PORT}" HOSTNAME="127.0.0.1" \
    pm2 start server.js --name "${PM2_APP}" --cwd "${release_dir}/.next/standalone" --update-env
  pm2 save

  for i in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:${APP_PORT}/api/health/db" > /dev/null; then
      echo "Health check OK on attempt ${i}"
      exit 0
    fi
    sleep 1
  done

  echo "ERROR: Health check failed! Rollback to ${CURRENT_RELEASE}:"
  echo "  pm2 delete ${PM2_APP} || true"
  echo "  cd ${CURRENT_RELEASE} && pm2 start ... --name ${PM2_APP} --update-env"
  exit 1
}

case "${MODE}" in
  --preflight-only)  run_preflight ;;
  --backup-only)     run_backup ;;
  --rehearsal-only)  run_rehearsal ;;
  --prepare-release) run_prepare_release ;;
  --deploy)          run_deploy ;;
  *)
    echo "Unknown mode: ${MODE}"
    exit 1
    ;;
esac
