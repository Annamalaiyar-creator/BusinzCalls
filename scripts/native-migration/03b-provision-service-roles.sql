-- Provision dedicated restricted service roles for BusinzCalls M9.2+
-- Run once as a PostgreSQL superuser or CREATEROLE administrator before applying 0031/0032.
-- Replace '<REPLACE_STRONG_PASSWORD_*>' with unique high-entropy passwords per environment.

DO $$
DECLARE
  v_bad RECORD;
BEGIN
  FOR v_bad IN
    SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb
    FROM pg_roles
    WHERE rolname IN (
      'businzcalls_app',
      'businzcalls_admin',
      'businzcalls_auth',
      'businzcalls_worker',
      'businzcalls_webhook'
    )
      AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)
  LOOP
    RAISE EXCEPTION
      'Pre-existing role % has unexpected elevated privileges (super=%, bypassrls=%, createrole=%, createdb=%)',
      v_bad.rolname, v_bad.rolsuper, v_bad.rolbypassrls, v_bad.rolcreaterole, v_bad.rolcreatedb;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_admin') THEN
    CREATE ROLE businzcalls_admin LOGIN PASSWORD '<REPLACE_STRONG_PASSWORD_ADMIN>'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_auth') THEN
    CREATE ROLE businzcalls_auth LOGIN PASSWORD '<REPLACE_STRONG_PASSWORD_AUTH>'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_worker') THEN
    CREATE ROLE businzcalls_worker LOGIN PASSWORD '<REPLACE_STRONG_PASSWORD_WORKER>'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_webhook') THEN
    CREATE ROLE businzcalls_webhook LOGIN PASSWORD '<REPLACE_STRONG_PASSWORD_WEBHOOK>'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
END $$;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC, businzcalls_app, businzcalls_admin, businzcalls_auth, businzcalls_worker, businzcalls_webhook;
GRANT USAGE ON SCHEMA public TO businzcalls_app, businzcalls_admin, businzcalls_auth, businzcalls_worker, businzcalls_webhook;
