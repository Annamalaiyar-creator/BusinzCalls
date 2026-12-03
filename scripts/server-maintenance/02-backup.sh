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
RESTORE_DB="restore_test"

if [[ "$DRY_RUN" == true ]]; then
  info "[dry-run] Would dump ${DB_CONTAINER} to ${DB_DUMP}, verify via pg_restore --list, and test restore into clean DB '${RESTORE_DB}' inside ${TEST_CONTAINER}"
  pass "Dry-run completed"
  exit 0
fi

# 1. Backup .env.local and DB (read-only against production DB)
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

# 3. Isolated restoration test (no public ports, clean target DB, no ignored errors)
cleanup_test() {
  docker rm -f "$TEST_CONTAINER" >/dev/null 2>&1 || true
}
trap cleanup_test EXIT

SUPABASE_PG_IMAGE="$(docker inspect --format '{{.Config.Image}}' "$DB_CONTAINER" 2>/dev/null || echo 'public.ecr.aws/supabase/postgres:17.12.0.006')"
info "Starting isolated restore container (${SUPABASE_PG_IMAGE}, no published ports)"

docker run -d --name "$TEST_CONTAINER" --network none -e POSTGRES_PASSWORD=temp_restore_pw "$SUPABASE_PG_IMAGE" >/dev/null

# Supabase's Postgres entrypoint starts a temporary server during first-boot
# initialization and then restarts Postgres. Wait for stability across a 5s pause.
for _ in $(seq 1 60); do
  if docker exec "$TEST_CONTAINER" psql -U supabase_admin -d postgres -At -c "SELECT 1;" >/dev/null 2>&1 || \
     docker exec "$TEST_CONTAINER" psql -U postgres -d postgres -At -c "SELECT 1;" >/dev/null 2>&1; then
    sleep 5
    if docker exec "$TEST_CONTAINER" psql -U supabase_admin -d postgres -At -c "SELECT 1;" >/dev/null 2>&1 || \
       docker exec "$TEST_CONTAINER" psql -U postgres -d postgres -At -c "SELECT 1;" >/dev/null 2>&1; then
      break
    fi
  fi
  sleep 1
done
docker exec "$TEST_CONTAINER" pg_isready -U postgres >/dev/null 2>&1 || die "Isolated restore container failed to stabilize"

# In Supabase's Postgres image, `supabase_admin` is the superuser required
# to create extensions like pg_stat_statements (the `postgres` role is non-superuser).
RESTORE_USER="supabase_admin"
if ! docker exec -i "$TEST_CONTAINER" psql -U supabase_admin -d postgres -c "SELECT 1;" >/dev/null 2>&1; then
  RESTORE_USER="postgres"
fi

# Create a clean target database from template0 so pre-initialized Supabase
# schemas (auth, storage, realtime) in the default 'postgres' DB do not collide.
docker exec -i "$TEST_CONTAINER" psql -U "$RESTORE_USER" -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE ${RESTORE_DB} TEMPLATE template0;" >/dev/null
pass "Created clean target database '${RESTORE_DB}' in ${TEST_CONTAINER} (as ${RESTORE_USER})"

# Restore using the container's matching pg_restore 17.x with --exit-on-error
if docker exec -i "$TEST_CONTAINER" pg_restore -U "$RESTORE_USER" -d "$RESTORE_DB" --no-owner --no-privileges --exit-on-error < "$DB_DUMP"; then
  pass "Isolated database restoration succeeded with zero errors"
else
  die "Isolated database restoration failed"
fi

# 4. Compare restored table counts and critical table row counts against source
SRC_TABLES="$(docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -At -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public';")"
DST_TABLES="$(docker exec -i "$TEST_CONTAINER" psql -U "$RESTORE_USER" -d "$RESTORE_DB" -At -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public';")"
[[ "$SRC_TABLES" == "$DST_TABLES" ]] || die "Public table count mismatch: source=${SRC_TABLES}, restored=${DST_TABLES}"
pass "Public table count matches source (${DST_TABLES} tables)"

for tbl in public.whatsapp_config public.accounts public.profiles auth.users; do
  SRC_CNT="$(docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -At -c "SELECT count(*) FROM ${tbl};")"
  DST_CNT="$(docker exec -i "$TEST_CONTAINER" psql -U "$RESTORE_USER" -d "$RESTORE_DB" -At -c "SELECT count(*) FROM ${tbl};")"
  [[ "$SRC_CNT" == "$DST_CNT" ]] || die "Row count mismatch for ${tbl}: source=${SRC_CNT}, restored=${DST_CNT}"
  pass "Row count matches for ${tbl}: ${DST_CNT}"
done

info "Sanitized report written to: ${REPORT_FILE}"
