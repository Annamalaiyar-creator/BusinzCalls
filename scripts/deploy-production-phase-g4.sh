#!/usr/bin/env bash
# Consolidated Production Deployment Script — BusinzCalls Phase G4 Hotfix
# Covers: backup verification, isolated migration rehearsal, release build,
# migrations 0008 + 0009, PM2 deployment, health checks, and rollback protection.
# DO NOT run against production without reviewing environment variables below.

set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/Annamalaiyar-creator/BusinzCalls.git}"
BRANCH="${BRANCH:-feat/multi-whatsapp-accounts}"
TARGET_COMMIT="${TARGET_COMMIT:?Set TARGET_COMMIT to the verified release SHA}"
PM2_APP="${PM2_APP:-businzcalls-test}"
APP_PORT="${APP_PORT:-3000}"
CURRENT_RELEASE="${CURRENT_RELEASE:-/var/www/businzcalls-phase-g-release}"
NEW_RELEASE="${NEW_RELEASE:-/var/www/businzcalls-phase-g4-release}"
DB_NAME="${DB_NAME:-businzcalls}"
MIGRATOR_URL="${MIGRATOR_URL:?Set MIGRATOR_URL (businzcalls_migrator connection string)}"
BACKUP_ROOT="${BACKUP_ROOT:-/root/businzcalls-phase-g4-backups}"
TS="$(date +%Y%m%d_%H%M%S)"
BK_DIR="${BACKUP_ROOT}/${TS}"

echo "=== [1/7] Backup & Rollback Snapshot (${BK_DIR}) ==="
mkdir -p "${BK_DIR}"
sudo -u postgres pg_dump -Fc -d "${DB_NAME}" > "${BK_DIR}/${DB_NAME}.dump"
test -s "${BK_DIR}/${DB_NAME}.dump"
pg_restore -l "${BK_DIR}/${DB_NAME}.dump" > /dev/null
cp "${CURRENT_RELEASE}/.env.local" "${BK_DIR}/.env.local.bak"
pm2 save
cp /root/.pm2/dump.pm2 "${BK_DIR}/dump.pm2.bak"
ls -lh "${BK_DIR}"

echo "=== [2/7] Clone & Build ${TARGET_COMMIT} in ${NEW_RELEASE} ==="
rm -rf "${NEW_RELEASE}"
git clone --branch "${BRANCH}" --single-branch "${REPO_URL}" "${NEW_RELEASE}"
cd "${NEW_RELEASE}"
git checkout "${TARGET_COMMIT}"
cp "${CURRENT_RELEASE}/.env.local" .env.local
npm ci
NEXT_PUBLIC_SUPABASE_URL= NEXT_PUBLIC_SUPABASE_ANON_KEY= npx next build --webpack
cp -r .next/static .next/standalone/.next/static
cp -r public .next/standalone/public
cp .env.local .next/standalone/.env.local

echo "=== [3/7] Isolated Migration Rehearsal (temp DB from backup) ==="
REHEARSAL_DB="${DB_NAME}_rehearsal_${TS}"
sudo -u postgres createdb "${REHEARSAL_DB}"
trap 'sudo -u postgres dropdb --if-exists "${REHEARSAL_DB}"' EXIT
sudo -u postgres pg_restore -d "${REHEARSAL_DB}" "${BK_DIR}/${DB_NAME}.dump"
sudo -u postgres psql -d "${REHEARSAL_DB}" -v ON_ERROR_STOP=1 -f "${NEW_RELEASE}/db/migrations/0008_message_connection_backfill.sql"
sudo -u postgres psql -d "${REHEARSAL_DB}" -v ON_ERROR_STOP=1 -f "${NEW_RELEASE}/db/migrations/0009_secure_invitation_redemption.sql"
sudo -u postgres dropdb --if-exists "${REHEARSAL_DB}"
trap - EXIT

echo "=== [4/7] Apply Forward-Only Migrations 0008 & 0009 to ${DB_NAME} ==="
psql "${MIGRATOR_URL}" -v ON_ERROR_STOP=1 -f "${NEW_RELEASE}/db/migrations/0008_message_connection_backfill.sql"
psql "${MIGRATOR_URL}" -v ON_ERROR_STOP=1 -f "${NEW_RELEASE}/db/migrations/0009_secure_invitation_redemption.sql"

echo "=== [5/7] Switch PM2 to ${NEW_RELEASE} ==="
pm2 delete "${PM2_APP}" || true
cd "${NEW_RELEASE}/.next/standalone"
PORT="${APP_PORT}" HOSTNAME="127.0.0.1" pm2 start server.js --name "${PM2_APP}" --update-env
pm2 save

echo "=== [6/7] Post-Deploy Health & Integrity Checks ==="
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${APP_PORT}/api/health/db" > /dev/null; then
    echo "Health check OK on attempt ${i}"
    break
  fi
  sleep 1
  if [ "${i}" -eq 30 ]; then
    echo "ERROR: Health check failed! Rollback command:"
    echo "  pm2 resurrect (or restore ${BK_DIR}/dump.pm2.bak)"
    exit 1
  fi
done

echo "=== [7/7] Deployment Complete ==="
echo "Release: ${NEW_RELEASE} (${TARGET_COMMIT})"
echo "Backup:  ${BK_DIR}"
echo "Rollback note: Do NOT restore ${BK_DIR}/${DB_NAME}.dump during normal app rollback;"
echo "               0008 and 0009 are forward-only and non-destructive."
