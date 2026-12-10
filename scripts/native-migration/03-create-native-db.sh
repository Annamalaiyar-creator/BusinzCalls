#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

log_info "=== 03-create-native-db (dry_run=$DRY_RUN) ==="
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would create database '$TARGET_DB', roles '$MIGRATOR_ROLE' and '$APP_ROLE' (NOSUPERUSER NOBYPASSRLS), apply migrations 0001..0004, and create '$STORAGE_ROOT'"
  exit 0
fi

confirm_production "Create database '$TARGET_DB' and roles '$MIGRATOR_ROLE' / '$APP_ROLE'?"
prompt_secret MIGRATOR_PW "Password for $MIGRATOR_ROLE"
prompt_secret APP_PW "Password for $APP_ROLE"

sudo -u postgres psql -v ON_ERROR_STOP=1 <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$MIGRATOR_ROLE') THEN
    EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE', '$MIGRATOR_ROLE', '$MIGRATOR_PW');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$APP_ROLE') THEN
    EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE', '$APP_ROLE', '$APP_PW');
  END IF;
END \$\$;
SQL

if ! sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='$TARGET_DB'" | grep -q 1; then
  sudo -u postgres createdb -O "$MIGRATOR_ROLE" "$TARGET_DB"
fi

for mig in "$SCRIPT_DIR"/../../db/migrations/*.sql; do
  log_info "Applying migration: $(basename "$mig")"
  PGPASSWORD="$MIGRATOR_PW" psql -h "$PG_HOST" -p "$PG_PORT" -U "$MIGRATOR_ROLE" -d "$TARGET_DB" -v ON_ERROR_STOP=1 -f "$mig"
done

PGPASSWORD="$MIGRATOR_PW" psql -h "$PG_HOST" -p "$PG_PORT" -U "$MIGRATOR_ROLE" -d "$TARGET_DB" -v ON_ERROR_STOP=1 <<SQL
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO $APP_ROLE;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO $APP_ROLE;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO $APP_ROLE;
REVOKE ALL ON FUNCTION public.peek_account_invitation_v2(TEXT) FROM PUBLIC;
DO \$\$
DECLARE
  v_fn REGPROCEDURE;
BEGIN
  FOR v_fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'current_account_id',
        'current_user_id',
        'peek_account_invitation',
        'peek_account_invitation_v2',
        'redeem_account_invitation',
        'redeem_invitation_new_user',
        'lookup_whatsapp_config_for_webhook',
        'check_whatsapp_phone_owner',
        'check_persistent_rate_limit'
      )
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', v_fn, '$APP_ROLE');
  END LOOP;
END \$\$;
SQL

unset MIGRATOR_PW APP_PW
mkdir -p "$STORAGE_ROOT"
chmod 750 "$STORAGE_ROOT"
log_pass "Native database '$TARGET_DB' and storage '$STORAGE_ROOT' provisioned."
