-- Phase M9.1: MFA Pending/Recovery Hardening, Persistent Rate Limits, Child-Table RLS & Password Reset Security

-- 1. Separate pending MFA secret & single-use recovery codes on platform_admins
ALTER TABLE public.platform_admins
  ADD COLUMN IF NOT EXISTS mfa_pending_secret_enc TEXT NULL,
  ADD COLUMN IF NOT EXISTS mfa_pending_created_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS mfa_recovery_codes_hashes JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 2. Pending owner mobile number support on account_invitations
ALTER TABLE public.account_invitations
  ADD COLUMN IF NOT EXISTS invitee_phone TEXT NULL;

-- 3. Persistent rate-limiting table + atomic SECURITY DEFINER checker with parameter validation & bounded cleanup
CREATE TABLE IF NOT EXISTS public.auth_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reset_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_reset_at
  ON public.auth_rate_limits (reset_at);

REVOKE ALL ON public.auth_rate_limits FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    REVOKE ALL ON public.auth_rate_limits FROM businzcalls_app;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.check_persistent_rate_limit(
  p_bucket_key TEXT,
  p_limit INTEGER,
  p_window_ms INTEGER
)
RETURNS TABLE (
  allowed BOOLEAN,
  remaining INTEGER,
  reset_epoch_ms BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_window INTERVAL;
  v_count INTEGER;
  v_reset TIMESTAMPTZ;
BEGIN
  IF p_bucket_key IS NULL OR length(trim(p_bucket_key)) = 0 OR length(p_bucket_key) > 256 THEN
    RAISE EXCEPTION 'Invalid rate-limit bucket key';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100000 THEN
    RAISE EXCEPTION 'Invalid rate-limit threshold';
  END IF;
  IF p_window_ms IS NULL OR p_window_ms < 1000 OR p_window_ms > 86400000 THEN
    RAISE EXCEPTION 'Invalid rate-limit window';
  END IF;

  v_window := (p_window_ms || ' milliseconds')::interval;

  -- Bounded opportunistic cleanup of expired buckets to prevent unbounded growth
  IF random() < 0.05 THEN
    DELETE FROM public.auth_rate_limits
    WHERE ctid IN (
      SELECT ctid
      FROM public.auth_rate_limits
      WHERE reset_at <= v_now - interval '5 minutes'
      LIMIT 500
    );
  END IF;

  INSERT INTO public.auth_rate_limits (bucket_key, attempt_count, window_started_at, reset_at)
  VALUES (p_bucket_key, 1, v_now, v_now + v_window)
  ON CONFLICT (bucket_key) DO UPDATE
    SET attempt_count = CASE
          WHEN public.auth_rate_limits.reset_at <= v_now THEN 1
          ELSE public.auth_rate_limits.attempt_count + 1
        END,
        window_started_at = CASE
          WHEN public.auth_rate_limits.reset_at <= v_now THEN v_now
          ELSE public.auth_rate_limits.window_started_at
        END,
        reset_at = CASE
          WHEN public.auth_rate_limits.reset_at <= v_now THEN v_now + v_window
          ELSE public.auth_rate_limits.reset_at
        END
  RETURNING attempt_count, reset_at INTO v_count, v_reset;

  RETURN QUERY SELECT
    (v_count <= p_limit),
    GREATEST(0, p_limit - v_count),
    (EXTRACT(EPOCH FROM v_reset) * 1000)::BIGINT;
END;
$$;

REVOKE ALL ON FUNCTION public.check_persistent_rate_limit(TEXT, INTEGER, INTEGER) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT EXECUTE ON FUNCTION public.check_persistent_rate_limit(TEXT, INTEGER, INTEGER) TO businzcalls_app;
  END IF;
END $$;

-- 4. Password reset token protection (no null-user RLS bypass; narrow SECURITY DEFINER helpers)
DO $$
BEGIN
  IF to_regclass('public.password_reset_tokens') IS NOT NULL THEN
    REVOKE ALL ON public.password_reset_tokens FROM PUBLIC;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
      REVOKE ALL ON public.password_reset_tokens FROM businzcalls_app;
    END IF;
    ALTER TABLE public.password_reset_tokens ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.password_reset_tokens FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS password_reset_tokens_isolation ON public.password_reset_tokens;
    CREATE POLICY password_reset_tokens_isolation ON public.password_reset_tokens
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR current_setting('app.password_reset_fn', true) = '1'
        OR user_id = public.current_user_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR current_setting('app.password_reset_fn', true) = '1'
        OR user_id = public.current_user_id()
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.create_password_reset_token(
  p_email TEXT,
  p_token_hash TEXT,
  p_expires_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_user_id UUID;
BEGIN
  IF p_email IS NULL OR p_token_hash IS NULL OR length(trim(p_token_hash)) < 32 OR p_expires_at IS NULL THEN
    RETURN FALSE;
  END IF;

  SELECT id INTO v_user_id
  FROM public.users
  WHERE lower(email) = lower(trim(p_email))
  LIMIT 1;

  IF v_user_id IS NULL THEN
    RETURN FALSE;
  END IF;

  PERFORM set_config('app.password_reset_fn', '1', true);
  INSERT INTO public.password_reset_tokens (user_id, token_hash, expires_at)
  VALUES (v_user_id, p_token_hash, p_expires_at);
  PERFORM set_config('app.password_reset_fn', '0', true);

  RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION public.consume_password_reset_token(
  p_token_hash TEXT,
  p_new_password_hash TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_token_id UUID;
  v_user_id UUID;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  IF p_token_hash IS NULL OR length(trim(p_token_hash)) < 32 OR p_new_password_hash IS NULL OR length(p_new_password_hash) < 10 THEN
    RETURN NULL;
  END IF;

  PERFORM set_config('app.password_reset_fn', '1', true);
  SELECT id, user_id
  INTO v_token_id, v_user_id
  FROM public.password_reset_tokens
  WHERE token_hash = p_token_hash
    AND used_at IS NULL
    AND expires_at > v_now
  LIMIT 1
  FOR UPDATE;

  IF v_token_id IS NULL THEN
    PERFORM set_config('app.password_reset_fn', '0', true);
    RETURN NULL;
  END IF;

  UPDATE public.password_reset_tokens
  SET used_at = v_now
  WHERE id = v_token_id;
  PERFORM set_config('app.password_reset_fn', '0', true);

  PERFORM set_config('app.user_id', v_user_id::text, true);
  UPDATE public.users
  SET password_hash = p_new_password_hash,
      updated_at = v_now
  WHERE id = v_user_id;

  UPDATE public.user_sessions
  SET revoked_at = v_now
  WHERE user_id = v_user_id
    AND revoked_at IS NULL;
  PERFORM set_config('app.user_id', '', true);

  RETURN v_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_password_reset_token(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_password_reset_token(TEXT, TEXT) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT EXECUTE ON FUNCTION public.create_password_reset_token(TEXT, TEXT, TIMESTAMPTZ) TO businzcalls_app;
    GRANT EXECUTE ON FUNCTION public.consume_password_reset_token(TEXT, TEXT) TO businzcalls_app;
  END IF;
END $$;

-- 5. Enable + FORCE RLS on tenant-scoped child tables (STRICT: no current_account_id() IS NULL bypass)
DO $$
DECLARE
  v_spec RECORD;
BEGIN
  FOR v_spec IN
    SELECT * FROM (VALUES
      ('contact_tags', 'EXISTS (SELECT 1 FROM public.contacts p WHERE p.id = contact_id AND p.account_id = public.current_account_id())'),
      ('contact_custom_values', 'EXISTS (SELECT 1 FROM public.contacts p WHERE p.id = contact_id AND p.account_id = public.current_account_id())'),
      ('message_reactions', 'EXISTS (SELECT 1 FROM public.conversations c WHERE c.id = message_reactions.conversation_id AND c.account_id = public.current_account_id())'),
      ('broadcast_recipients', 'EXISTS (SELECT 1 FROM public.broadcasts p WHERE p.id = broadcast_id AND p.account_id = public.current_account_id())'),
      ('pipeline_stages', 'EXISTS (SELECT 1 FROM public.pipelines p WHERE p.id = pipeline_id AND p.account_id = public.current_account_id())'),
      ('automation_steps', 'EXISTS (SELECT 1 FROM public.automations p WHERE p.id = automation_id AND p.account_id = public.current_account_id())'),
      ('flow_nodes', 'EXISTS (SELECT 1 FROM public.flows p WHERE p.id = flow_id AND p.account_id = public.current_account_id())'),
      ('flow_run_events', 'EXISTS (SELECT 1 FROM public.flow_runs p WHERE p.id = flow_run_id AND p.account_id = public.current_account_id())'),
      ('ai_knowledge_chunks', 'account_id = public.current_account_id()'),
      ('integration_field_mappings', 'account_id = public.current_account_id()'),
      ('integration_sync_logs', 'account_id = public.current_account_id()'),
      ('integration_sync_queue', 'account_id = public.current_account_id()')
    ) AS t(tbl, pred)
  LOOP
    IF to_regclass(format('public.%I', v_spec.tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_spec.tbl);
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_spec.tbl);
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_spec.tbl || '_tenant_isolation', v_spec.tbl);
      EXECUTE format(
        'CREATE POLICY %I ON public.%I
           USING (
             current_setting(''app.platform_admin_context'', true) = ''1''
             OR %s
           )
           WITH CHECK (
             current_setting(''app.platform_admin_context'', true) = ''1''
             OR %s
           )',
        v_spec.tbl || '_tenant_isolation',
        v_spec.tbl,
        v_spec.pred,
        v_spec.pred
      );
    END IF;
  END LOOP;
END $$;
