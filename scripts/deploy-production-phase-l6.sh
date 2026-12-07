#!/usr/bin/env bash
# Controlled Production Release Script — BusinzCalls Phase L6 + M (0011-0019)
# Only targets calls.businz.com. Does NOT touch Businz CRM, HRMS, or other VPS services.
# DO NOT run without explicit deployment approval.

set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/Annamalaiyar-creator/BusinzCalls.git}"
BRANCH="${BRANCH:-feat/phase-k-universal-integrations}"
TARGET_COMMIT="${TARGET_COMMIT:-12396a6}"
PM2_APP="${PM2_APP:-businzcalls}"
APP_PORT="${APP_PORT:-3000}"
CURRENT_RELEASE="${CURRENT_RELEASE:-/var/www/businzcalls-current}"
NEW_RELEASE="${NEW_RELEASE:-/var/www/businzcalls-phase-l6-$(date +%Y%m%d_%H%M%S)}"
DB_NAME="${DB_NAME:-businzcalls}"
MIGRATOR_URL="${MIGRATOR_URL:?Set MIGRATOR_URL (businzcalls_migrator connection string)}"
BACKUP_ROOT="${BACKUP_ROOT:-/root/businzcalls-l6-backups}"
TS="$(date +%Y%m%d_%H%M%S)"
BK_DIR="${BACKUP_ROOT}/${TS}"

echo "=== [1/7] Preflight & Backup (${BK_DIR}) ==="
df -h /var/www /root
free -m || true
mkdir -p "${BK_DIR}"
sudo -u postgres pg_dump -Fc -d "${DB_NAME}" > "${BK_DIR}/${DB_NAME}.dump"
test -s "${BK_DIR}/${DB_NAME}.dump"
pg_restore -l "${BK_DIR}/${DB_NAME}.dump" > /dev/null
cp "${CURRENT_RELEASE}/.env.local" "${BK_DIR}/.env.local.bak"
pm2 save
cp /root/.pm2/dump.pm2 "${BK_DIR}/dump.pm2.bak"

echo "=== [2/7] Clone & Build Standalone Release (${NEW_RELEASE}) ==="
rm -rf "${NEW_RELEASE}"
git clone --branch "${BRANCH}" --single-branch "${REPO_URL}" "${NEW_RELEASE}"
cd "${NEW_RELEASE}"
git checkout "${TARGET_COMMIT}"
cp "${CURRENT_RELEASE}/.env.local" .env.local
# Ensure dev-only flags remain disabled in production
grep -v '^BUSINZCALLS_DEV_ALLOW_LOCAL_CRM=' .env.local > .env.local.clean && mv .env.local.clean .env.local
npm ci
NEXT_PUBLIC_SUPABASE_URL= NEXT_PUBLIC_SUPABASE_ANON_KEY= npx next build --webpack
cp -r .next/static .next/standalone/.next/static
cp -r public .next/standalone/public
cp .env.local .next/standalone/.env.local

echo "=== [3/7] Isolated Migration Rehearsal (0011-0019) ==="
REHEARSAL_DB="${DB_NAME}_l6_rehearsal_${TS}"
sudo -u postgres createdb "${REHEARSAL_DB}"
trap 'sudo -u postgres dropdb --if-exists "${REHEARSAL_DB}"' EXIT
sudo -u postgres pg_restore -d "${REHEARSAL_DB}" "${BK_DIR}/${DB_NAME}.dump"
for m in "${NEW_RELEASE}"/db/migrations/001[1-9]*.sql; do
  sudo -u postgres psql -d "${REHEARSAL_DB}" -v ON_ERROR_STOP=1 -f "${m}"
done
sudo -u postgres dropdb --if-exists "${REHEARSAL_DB}"
trap - EXIT

echo "=== [4/7] Apply Additive Migrations 0011-0019 to ${DB_NAME} ==="
for m in "${NEW_RELEASE}"/db/migrations/001[1-9]*.sql; do
  psql "${MIGRATOR_URL}" -v ON_ERROR_STOP=1 -f "${m}"
done

echo "=== [5/7] Clean PM2 Cutover (no inherited env) ==="
pm2 delete "${PM2_APP}" || true
cd "${NEW_RELEASE}/.next/standalone"
NODE_ENV=production PORT="${APP_PORT}" HOSTNAME="127.0.0.1" pm2 start server.js --name "${PM2_APP}" --cwd "${NEW_RELEASE}/.next/standalone" --update-env
pm2 save

echo "=== [6/7] Post-Deploy Health Check ==="
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${APP_PORT}/api/health/db" > /dev/null; then
    echo "Health check OK on attempt ${i}"
    break
  fi
  sleep 1
  if [ "${i}" -eq 30 ]; then
    echo "ERROR: Health check failed! Rollback to ${CURRENT_RELEASE}:"
    echo "  pm2 delete ${PM2_APP} || true"
    echo "  cd ${CURRENT_RELEASE}/.next/standalone && NODE_ENV=production PORT=${APP_PORT} HOSTNAME=127.0.0.1 pm2 start server.js --name ${PM2_APP} --update-env"
    exit 1
  fi
done

echo "=== [7/7] Release Ready: ${NEW_RELEASE} (${TARGET_COMMIT}) ==="
