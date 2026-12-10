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
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO $APP_ROLE;
DO \$\$
DECLARE
  v_tbl RECORD;
  v_fn REGPROCEDURE;
BEGIN
  FOR v_tbl IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename NOT IN (
        '_native_migrations',
        'auth_rate_limits',
        'password_reset_tokens',
        'meta_data_deletion_requests'
      )
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO %I', v_tbl.tablename, '$APP_ROLE');
  END LOOP;

  FOR v_tbl IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename IN (
        '_native_migrations',
        'auth_rate_limits',
        'password_reset_tokens',
        'meta_data_deletion_requests'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', v_tbl.tablename);
    EXECUTE format('REVOKE ALL ON public.%I FROM %I', v_tbl.tablename, '$APP_ROLE');
  END LOOP;

  IF to_regprocedure('public.peek_account_invitation_v2(text)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.peek_account_invitation_v2(TEXT) FROM PUBLIC;
  END IF;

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
        'check_persistent_rate_limit',
        'create_password_reset_token',
        'consume_password_reset_token'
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
