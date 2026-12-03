#!/usr/bin/env bash
# 02-backup.sh — Create restricted DB/env backup, verify archive, and run isolated restore test.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

parse_common_flags "$@"
init_report "02-backup"

for cmd in docker pg_restore; do
  require_cmd "$cmd"
done
require_app_dir
require_db_container

BACKUP_DIR="/root/businzcalls-backups"
if [[ ! -w /root ]]; then
  BACKUP_DIR="/tmp/businzcalls-backups"
fi
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

TS="$(date -u +%Y%m%d_%H%M%S)"
DB_DUMP="${BACKUP_DIR}/db_${TS}.dump"
ENV_BAK="${BACKUP_DIR}/env_${TS}.env"
TEST_CONTAINER="businzcalls_restore_test_${TS}"

if [[ "$DRY_RUN" == true ]]; then
  info "[dry-run] Would dump ${DB_CONTAINER} to ${DB_DUMP}, verify via pg_restore --list, and test restore in ${TEST_CONTAINER}"
  pass "Dry-run completed"
  exit 0
fi

# 1. Backup .env.local and DB
cp "${APP_DIR}/.env.local" "$ENV_BAK"
chmod 600 "$ENV_BAK"
pass "Backed up .env.local to ${ENV_BAK}"

docker exec "$DB_CONTAINER" pg_dump -U postgres -d postgres -Fc > "$DB_DUMP"
chmod 600 "$DB_DUMP"
[[ -s "$DB_DUMP" ]] || die "Database dump is empty: ${DB_DUMP}"
pass "Created DB dump: ${DB_DUMP} ($(wc -c < "$DB_DUMP") bytes)"

# 2. Verify archive readability
pg_restore --list "$DB_DUMP" >/dev/null || die "Archive verification failed: ${DB_DUMP}"
pass "Archive integrity verified via pg_restore --list"

# 3. Isolated restoration test (no ignored errors)
cleanup_test() {
  docker rm -f "$TEST_CONTAINER" >/dev/null 2>&1 || true
}
trap cleanup_test EXIT

docker run -d --name "$TEST_CONTAINER" -e POSTGRES_PASSWORD=temp_restore_pw public.ecr.aws/supabase/postgres:17.12.0.006 >/dev/null 2>&1 || \
  docker run -d --name "$TEST_CONTAINER" -e POSTGRES_PASSWORD=temp_restore_pw postgres:17-alpine >/dev/null

for _ in $(seq 1 30); do
  if docker exec "$TEST_CONTAINER" pg_isready -U postgres >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
docker exec "$TEST_CONTAINER" pg_isready -U postgres >/dev/null 2>&1 || die "Isolated restore container failed to start"

# Pre-create Supabase roles if restoring into stock postgres image
docker exec -i "$TEST_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN CREATE ROLE supabase_admin WITH SUPERUSER; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN CREATE ROLE supabase_auth_admin WITH SUPERUSER; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_storage_admin') THEN CREATE ROLE supabase_storage_admin WITH SUPERUSER; END IF;
END $$;
SQL

if docker exec -i "$TEST_CONTAINER" pg_restore -U postgres -d postgres --no-owner --no-privileges --exit-on-error < "$DB_DUMP"; then
  pass "Isolated database restoration succeeded with zero errors"
else
  die "Isolated database restoration failed"
fi

RESTORED_TABLES="$(docker exec -i "$TEST_CONTAINER" psql -U postgres -d postgres -At -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public';")"
pass "Verified restored public schema tables: ${RESTORED_TABLES}"
info "Sanitized report written to: ${REPORT_FILE}"
