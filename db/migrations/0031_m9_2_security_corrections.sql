-- ============================================================
-- Phase M9.2 Final Security Corrections
-- 1. Replace mutable session-flag-only checks with trusted role
--    checks (`is_trusted_platform_admin()`, service-role checks).
-- 2. Restrict SECURITY DEFINER functions to dedicated service roles
--    (businzcalls_auth, businzcalls_webhook, businzcalls_worker, businzcalls_admin).
-- 3. Protect sensitive user/profile/membership columns & all 17
--    platform-controlled accounts lifecycle/billing columns.
-- 4. Fix deals_pipeline_account_fk ON DELETE CASCADE behavior.
-- 5. Restrict ai_provider_quota_windows to trusted quota functions.
-- ============================================================

-- 1. Trusted platform admin & service role check helpers
CREATE OR REPLACE FUNCTION public.is_trusted_platform_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT current_user IN ('businzcalls_admin', 'businzcalls_migrator', 'postgres')
     AND current_setting('app.platform_admin_context', true) = '1';
$$;

-- 2. Fix deals_pipeline_account_fk ON DELETE behavior (CASCADE, matching deals_pipeline_id_fkey)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deals_pipeline_account_fk') THEN
    ALTER TABLE public.deals DROP CONSTRAINT deals_pipeline_account_fk;
  END IF;
  IF to_regclass('public.deals') IS NOT NULL AND to_regclass('public.pipelines') IS NOT NULL THEN
    ALTER TABLE public.deals
      ADD CONSTRAINT deals_pipeline_account_fk
      FOREIGN KEY (pipeline_id, account_id) REFERENCES public.pipelines(id, account_id) ON DELETE CASCADE;
  END IF;
END $$;

-- 3. Protect ALL 17 platform-controlled columns on public.accounts
CREATE OR REPLACE FUNCTION public.enforce_accounts_protected_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF public.is_trusted_platform_admin()
     OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres')
         AND current_setting('app.lifecycle_fn', true) = '1') THEN
    RETURN NEW;
  END IF;

  IF NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
     OR NEW.status IS DISTINCT FROM OLD.status
     OR NEW.trial_ends_at IS DISTINCT FROM OLD.trial_ends_at
     OR NEW.suspended_at IS DISTINCT FROM OLD.suspended_at
     OR NEW.suspension_reason IS DISTINCT FROM OLD.suspension_reason
     OR NEW.access_type IS DISTINCT FROM OLD.access_type
     OR NEW.trial_days IS DISTINCT FROM OLD.trial_days
     OR NEW.configured_limits IS DISTINCT FROM OLD.configured_limits
     OR NEW.archived_at IS DISTINCT FROM OLD.archived_at
     OR NEW.trial_starts_at IS DISTINCT FROM OLD.trial_starts_at
     OR NEW.trial_start_policy IS DISTINCT FROM OLD.trial_start_policy
     OR NEW.trial_grace_days IS DISTINCT FROM OLD.trial_grace_days
     OR NEW.trial_grace_ends_at IS DISTINCT FROM OLD.trial_grace_ends_at
     OR NEW.expiry_behavior IS DISTINCT FROM OLD.expiry_behavior
     OR NEW.subscription_ends_at IS DISTINCT FROM OLD.subscription_ends_at
     OR NEW.lifecycle_version IS DISTINCT FROM OLD.lifecycle_version
     OR NEW.enabled_features IS DISTINCT FROM OLD.enabled_features THEN
    RAISE EXCEPTION 'Platform administrator privileges required to modify account lifecycle or entitlement fields'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

-- 4. Protect employee permissions & identity columns on profiles and account_memberships
CREATE OR REPLACE FUNCTION public.enforce_profiles_protected_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller_role TEXT;
BEGIN
  IF public.is_trusted_platform_admin()
     OR current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') THEN
    RETURN NEW;
  END IF;

  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.account_id IS DISTINCT FROM OLD.account_id THEN
    RAISE EXCEPTION 'Cannot reassign profile user_id or account_id'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.account_role IS DISTINCT FROM OLD.account_role THEN
    SELECT COALESCE(m.role, p.account_role) INTO v_caller_role
    FROM public.profiles p
    LEFT JOIN public.account_memberships m
      ON m.user_id = p.user_id AND m.account_id = OLD.account_id AND m.is_active = true
    WHERE p.user_id = public.current_user_id()
    LIMIT 1;

    IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'Administrator privileges required to modify account_role'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.account_role = 'owner' AND v_caller_role <> 'owner' THEN
      RAISE EXCEPTION 'Only an owner can assign owner role'
        USING ERRCODE = '42501';
    END IF;
    IF OLD.user_id = public.current_user_id() AND v_caller_role <> 'owner' THEN
      RAISE EXCEPTION 'Cannot elevate your own account_role'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_protected_columns ON public.profiles;
CREATE TRIGGER trg_profiles_protected_columns
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_profiles_protected_columns();

CREATE OR REPLACE FUNCTION public.enforce_memberships_protected_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller_role TEXT;
  v_target_acct UUID := COALESCE(NEW.account_id, OLD.account_id);
BEGIN
  IF public.is_trusted_platform_admin()
     OR current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND (NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.account_id IS DISTINCT FROM OLD.account_id) THEN
    RAISE EXCEPTION 'Cannot reassign membership user_id or account_id'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' OR NEW.role IS DISTINCT FROM OLD.role OR NEW.is_active IS DISTINCT FROM OLD.is_active THEN
    SELECT COALESCE(m.role, p.account_role) INTO v_caller_role
    FROM public.profiles p
    LEFT JOIN public.account_memberships m
      ON m.user_id = p.user_id AND m.account_id = v_target_acct AND m.is_active = true
    WHERE p.user_id = public.current_user_id()
    LIMIT 1;

    IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'Administrator privileges required to manage workspace memberships'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.role = 'owner' AND v_caller_role <> 'owner' THEN
      RAISE EXCEPTION 'Only an owner can grant owner membership'
        USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.user_id = public.current_user_id() AND NEW.role IS DISTINCT FROM OLD.role AND v_caller_role <> 'owner' THEN
      RAISE EXCEPTION 'Cannot elevate your own membership role'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_memberships_protected_columns ON public.account_memberships;
CREATE TRIGGER trg_memberships_protected_columns
  BEFORE INSERT OR UPDATE ON public.account_memberships
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_memberships_protected_columns();

-- 5. Shared AI provider quota windows: revoke direct table access from businzcalls_app
--    and provide SECURITY DEFINER atomic quota functions.
CREATE OR REPLACE FUNCTION public.reserve_ai_provider_quota(
  p_quota_key TEXT,
  p_window_minute TIMESTAMPTZ,
  p_estimated_tokens INTEGER
)
RETURNS TABLE (
  request_count INTEGER,
  reserved_tokens INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_quota_key IS NULL OR trim(p_quota_key) = '' OR p_window_minute IS NULL OR COALESCE(p_estimated_tokens, -1) < 0 THEN
    RAISE EXCEPTION 'Invalid quota reservation parameters';
  END IF;

  PERFORM set_config('app.ai_quota_fn', '1', true);
  RETURN QUERY
  INSERT INTO public.ai_provider_quota_windows (quota_key, window_minute, request_count, reserved_tokens)
  VALUES (p_quota_key, p_window_minute, 1, p_estimated_tokens)
  ON CONFLICT (quota_key, window_minute) DO UPDATE SET
    request_count = public.ai_provider_quota_windows.request_count + 1,
    reserved_tokens = public.ai_provider_quota_windows.reserved_tokens + EXCLUDED.reserved_tokens
  RETURNING public.ai_provider_quota_windows.request_count, public.ai_provider_quota_windows.reserved_tokens;
  PERFORM set_config('app.ai_quota_fn', '0', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.reconcile_ai_provider_quota(
  p_quota_key TEXT,
  p_window_minute TIMESTAMPTZ,
  p_actual_tokens INTEGER,
  p_delta_tokens INTEGER
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_quota_key IS NULL OR trim(p_quota_key) = '' OR p_window_minute IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('app.ai_quota_fn', '1', true);
  UPDATE public.ai_provider_quota_windows
  SET actual_tokens = actual_tokens + GREATEST(0, COALESCE(p_actual_tokens, 0)),
      reserved_tokens = GREATEST(0, reserved_tokens + COALESCE(p_delta_tokens, 0))
  WHERE quota_key = p_quota_key AND window_minute = p_window_minute;
  PERFORM set_config('app.ai_quota_fn', '0', true);
END;
$$;

DROP POLICY IF EXISTS ai_provider_quota_windows_tenant_isolation ON public.ai_provider_quota_windows;
CREATE POLICY ai_provider_quota_windows_tenant_isolation ON public.ai_provider_quota_windows
  USING (
    public.is_trusted_platform_admin()
    OR current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres')
    OR (current_user IN ('businzcalls_migrator', 'postgres') AND current_setting('app.ai_quota_fn', true) = '1')
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres')
    OR (current_user IN ('businzcalls_migrator', 'postgres') AND current_setting('app.ai_quota_fn', true) = '1')
  );

-- 6. Replace bare session-flag bypasses with trusted-role + flag checks on core/specialised tables
DROP POLICY IF EXISTS accounts_select_policy ON public.accounts;
CREATE POLICY accounts_select_policy ON public.accounts
  FOR SELECT
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.auth_lookup_fn', true) = '1')
    OR id = public.current_account_id()
    OR (
      public.current_user_id() IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.account_memberships m
        WHERE m.account_id = accounts.id
          AND m.user_id = public.current_user_id()
          AND m.is_active = true
      )
    )
  );

DROP POLICY IF EXISTS accounts_insert_policy ON public.accounts;
CREATE POLICY accounts_insert_policy ON public.accounts
  FOR INSERT
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.auth_lookup_fn', true) = '1')
  );

DROP POLICY IF EXISTS accounts_update_policy ON public.accounts;
CREATE POLICY accounts_update_policy ON public.accounts
  FOR UPDATE
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.lifecycle_fn', true) = '1')
    OR id = public.current_account_id()
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.lifecycle_fn', true) = '1')
    OR id = public.current_account_id()
  );

DROP POLICY IF EXISTS accounts_delete_policy ON public.accounts;
CREATE POLICY accounts_delete_policy ON public.accounts
  FOR DELETE
  USING (public.is_trusted_platform_admin());

DROP POLICY IF EXISTS users_select_policy ON public.users;
CREATE POLICY users_select_policy ON public.users
  FOR SELECT
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.auth_lookup_fn', true) = '1')
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.password_reset_fn', true) = '1')
    OR id = public.current_user_id()
    OR (
      public.current_account_id() IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.account_memberships m
        WHERE m.user_id = users.id AND m.account_id = public.current_account_id()
      )
    )
    OR (
      public.current_account_id() IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.user_id = users.id AND p.account_id = public.current_account_id()
      )
    )
  );

DROP POLICY IF EXISTS users_insert_policy ON public.users;
CREATE POLICY users_insert_policy ON public.users
  FOR INSERT
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.auth_lookup_fn', true) = '1')
  );

DROP POLICY IF EXISTS users_update_policy ON public.users;
CREATE POLICY users_update_policy ON public.users
  FOR UPDATE
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.password_reset_fn', true) = '1')
    OR (current_user = 'businzcalls_auth' AND id = public.current_user_id())
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.password_reset_fn', true) = '1')
    OR (current_user = 'businzcalls_auth' AND id = public.current_user_id())
  );

DROP POLICY IF EXISTS users_delete_policy ON public.users;
CREATE POLICY users_delete_policy ON public.users
  FOR DELETE
  USING (public.is_trusted_platform_admin());

DROP POLICY IF EXISTS profiles_select_policy ON public.profiles;
CREATE POLICY profiles_select_policy ON public.profiles
  FOR SELECT
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.auth_lookup_fn', true) = '1')
    OR user_id = public.current_user_id()
    OR account_id = public.current_account_id()
  );

DROP POLICY IF EXISTS profiles_insert_policy ON public.profiles;
CREATE POLICY profiles_insert_policy ON public.profiles
  FOR INSERT
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.auth_lookup_fn', true) = '1')
    OR (public.current_account_id() IS NOT NULL AND account_id = public.current_account_id())
  );

DROP POLICY IF EXISTS profiles_update_policy ON public.profiles;
CREATE POLICY profiles_update_policy ON public.profiles
  FOR UPDATE
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.auth_lookup_fn', true) = '1')
    OR user_id = public.current_user_id()
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.auth_lookup_fn', true) = '1')
    OR user_id = public.current_user_id()
    OR account_id = public.current_account_id()
  );

DROP POLICY IF EXISTS profiles_delete_policy ON public.profiles;
CREATE POLICY profiles_delete_policy ON public.profiles
  FOR DELETE
  USING (
    public.is_trusted_platform_admin()
    OR account_id = public.current_account_id()
  );

-- Update platform admin tables to require is_trusted_platform_admin()
DO $$
DECLARE
  v_tbl TEXT;
  v_admin_tables TEXT[] := ARRAY[
    'platform_admins',
    'platform_admin_sessions',
    'platform_audit_logs',
    'trial_notifications'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_admin_tables LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_tbl || '_admin_only', v_tbl);
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_tbl || '_platform_isolation', v_tbl);
      EXECUTE format(
        'CREATE POLICY %I ON public.%I
         USING (public.is_trusted_platform_admin())
         WITH CHECK (public.is_trusted_platform_admin())',
        v_tbl || '_platform_isolation',
        v_tbl
      );
    END IF;
  END LOOP;
END $$;

-- Update all 23 standard tenant tables to use is_trusted_platform_admin()
DO $$
DECLARE
  v_tbl TEXT;
  v_standard_tables TEXT[] := ARRAY[
    'ai_configs',
    'ai_knowledge_documents',
    'ai_usage_log',
    'automation_logs',
    'automations',
    'broadcasts',
    'contact_notes',
    'contacts',
    'conversations',
    'custom_fields',
    'deals',
    'integrations',
    'member_presence',
    'message_templates',
    'notifications',
    'pending_message_statuses',
    'pipelines',
    'quick_replies',
    'stored_files',
    'tags',
    'voice_calls',
    'webhook_endpoints',
    'whatsapp_webhook_logs'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_standard_tables LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_tbl || '_tenant_isolation', v_tbl);
      EXECUTE format(
        'CREATE POLICY %I ON public.%I
         USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
         WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id())',
        v_tbl || '_tenant_isolation',
        v_tbl
      );
    END IF;
  END LOOP;
END $$;

-- Update specialised tables so businzcalls_app cannot spoof lookup flags
DROP POLICY IF EXISTS api_keys_tenant_isolation ON public.api_keys;
CREATE POLICY api_keys_tenant_isolation ON public.api_keys
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.auth_lookup_fn', true) = '1')
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR account_id = public.current_account_id()
  );

DROP POLICY IF EXISTS account_invitations_tenant_isolation ON public.account_invitations;
CREATE POLICY account_invitations_tenant_isolation ON public.account_invitations
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.auth_lookup_fn', true) = '1')
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND current_setting('app.auth_lookup_fn', true) = '1')
    OR account_id = public.current_account_id()
  );

DROP POLICY IF EXISTS user_sessions_tenant_isolation ON public.user_sessions;
CREATE POLICY user_sessions_tenant_isolation ON public.user_sessions
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND (
      current_setting('app.auth_lookup_fn', true) = '1'
      OR current_setting('app.password_reset_fn', true) = '1'
    ))
    OR account_id = public.current_account_id()
    OR (public.current_user_id() IS NOT NULL AND user_id = public.current_user_id())
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') AND (
      current_setting('app.auth_lookup_fn', true) = '1'
      OR current_setting('app.password_reset_fn', true) = '1'
      OR (public.current_user_id() IS NOT NULL AND user_id = public.current_user_id())
    ))
    OR account_id = public.current_account_id()
    OR (public.current_user_id() IS NOT NULL AND user_id = public.current_user_id())
  );

DROP POLICY IF EXISTS whatsapp_config_tenant_isolation ON public.whatsapp_config;
CREATE POLICY whatsapp_config_tenant_isolation ON public.whatsapp_config
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_webhook', 'businzcalls_migrator', 'postgres') AND current_setting('app.webhook_lookup_fn', true) = '1')
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_webhook', 'businzcalls_migrator', 'postgres') AND current_setting('app.webhook_lookup_fn', true) = '1')
    OR account_id = public.current_account_id()
  );

DROP POLICY IF EXISTS automation_pending_executions_tenant_isolation ON public.automation_pending_executions;
CREATE POLICY automation_pending_executions_tenant_isolation ON public.automation_pending_executions
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND current_setting('app.cron_lookup_fn', true) = '1')
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR account_id = public.current_account_id()
  );

DROP POLICY IF EXISTS flows_tenant_isolation ON public.flows;
CREATE POLICY flows_tenant_isolation ON public.flows
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND current_setting('app.cron_lookup_fn', true) = '1')
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR account_id = public.current_account_id()
  );

DROP POLICY IF EXISTS flow_runs_tenant_isolation ON public.flow_runs;
CREATE POLICY flow_runs_tenant_isolation ON public.flow_runs
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND current_setting('app.cron_lookup_fn', true) = '1')
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR account_id = public.current_account_id()
  );

DROP POLICY IF EXISTS ai_request_queue_tenant_isolation ON public.ai_request_queue;
CREATE POLICY ai_request_queue_tenant_isolation ON public.ai_request_queue
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND current_setting('app.cron_lookup_fn', true) = '1')
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND current_setting('app.cron_lookup_fn', true) = '1')
    OR account_id = public.current_account_id()
  );

-- Fix consume_password_reset_token so app.password_reset_fn remains '1' across users & user_sessions updates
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
  PERFORM set_config('app.password_reset_fn', '0', true);

  RETURN v_user_id;
END;
$$;

-- 7. Least-privilege table & function permissions across all roles
REVOKE ALL ON FUNCTION public.reserve_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reconcile_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER, INTEGER) FROM PUBLIC;

DO $$
DECLARE
  v_tbl RECORD;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    -- Column-level restriction on users: hide password_hash from businzcalls_app
    REVOKE ALL ON TABLE public.users FROM businzcalls_app;
    GRANT SELECT (id, email, created_at, updated_at) ON TABLE public.users TO businzcalls_app;

    -- Revoke direct access to ai_provider_quota_windows from businzcalls_app
    REVOKE ALL ON TABLE public.ai_provider_quota_windows FROM PUBLIC, businzcalls_app;

    -- Revoke privileged cross-tenant SECURITY DEFINER functions from businzcalls_app
    REVOKE ALL ON FUNCTION
      public.lookup_active_native_session(TEXT),
      public.lookup_user_for_login(TEXT),
      public.create_workspace_signup(TEXT, TEXT, TEXT, TEXT),
      public.lookup_api_key_by_hash(TEXT),
      public.create_password_reset_token(TEXT, TEXT, TIMESTAMPTZ),
      public.consume_password_reset_token(TEXT, TEXT),
      public.redeem_invitation_new_user_v2(TEXT, TEXT, TEXT, TEXT),
      public.redeem_invitation_existing_user_v2(TEXT, UUID, TEXT),
      public.lookup_whatsapp_verify_tokens(),
      public.upgrade_whatsapp_verify_token(UUID, TEXT),
      public.resolve_account_for_phone_number(TEXT),
      public.list_due_automation_executions(INTEGER),
      public.list_timed_out_flow_runs(TIMESTAMPTZ, INTEGER),
      public.claim_next_queued_ai_job(TEXT, INTEGER),
      public.reclaim_expired_ai_queue_leases()
    FROM PUBLIC, businzcalls_app;

    IF to_regprocedure('public.peek_account_invitation_v2(text)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION public.peek_account_invitation_v2(TEXT) FROM PUBLIC, businzcalls_app;
    END IF;
    IF to_regprocedure('public.lookup_whatsapp_config_for_webhook(text)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION public.lookup_whatsapp_config_for_webhook(TEXT) FROM PUBLIC, businzcalls_app;
    END IF;

    GRANT EXECUTE ON FUNCTION
      public.is_trusted_platform_admin(),
      public.reserve_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER),
      public.reconcile_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER, INTEGER)
    TO businzcalls_app;
  END IF;

  -- Grant dedicated service roles only what they require
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_admin') THEN
    GRANT USAGE ON SCHEMA public TO businzcalls_admin;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO businzcalls_admin;
    FOR v_tbl IN
      SELECT tablename FROM pg_tables
      WHERE schemaname = 'public' AND tablename NOT IN ('_native_migrations')
    LOOP
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO businzcalls_admin', v_tbl.tablename);
    END LOOP;
    GRANT EXECUTE ON FUNCTION
      public.is_trusted_platform_admin(),
      public.current_account_id(),
      public.current_user_id(),
      public.check_persistent_rate_limit(TEXT, INTEGER, INTEGER)
    TO businzcalls_admin;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_auth') THEN
    GRANT USAGE ON SCHEMA public TO businzcalls_auth;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO businzcalls_auth;
    FOR v_tbl IN
      SELECT unnest(ARRAY[
        'users', 'profiles', 'accounts', 'user_sessions',
        'account_invitations', 'account_memberships', 'workspace_employees', 'api_keys'
      ]) AS tablename
    LOOP
      IF to_regclass('public.' || v_tbl.tablename) IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO businzcalls_auth', v_tbl.tablename);
      END IF;
    END LOOP;
    GRANT EXECUTE ON FUNCTION
      public.is_trusted_platform_admin(),
      public.current_account_id(),
      public.current_user_id(),
      public.check_persistent_rate_limit(TEXT, INTEGER, INTEGER),
      public.lookup_active_native_session(TEXT),
      public.lookup_user_for_login(TEXT),
      public.create_workspace_signup(TEXT, TEXT, TEXT, TEXT),
      public.lookup_api_key_by_hash(TEXT),
      public.create_password_reset_token(TEXT, TEXT, TIMESTAMPTZ),
      public.consume_password_reset_token(TEXT, TEXT),
      public.redeem_invitation_new_user_v2(TEXT, TEXT, TEXT, TEXT),
      public.redeem_invitation_existing_user_v2(TEXT, UUID, TEXT)
    TO businzcalls_auth;
    IF to_regprocedure('public.peek_account_invitation_v2(text)') IS NOT NULL THEN
      GRANT EXECUTE ON FUNCTION public.peek_account_invitation_v2(TEXT) TO businzcalls_auth;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_webhook') THEN
    GRANT USAGE ON SCHEMA public TO businzcalls_webhook;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO businzcalls_webhook;
    FOR v_tbl IN
      SELECT unnest(ARRAY[
        'whatsapp_config', 'whatsapp_webhook_logs', 'contacts',
        'conversations', 'messages', 'message_reactions',
        'message_templates', 'broadcast_recipients', 'pending_message_statuses',
        'automations', 'automation_steps', 'automation_logs',
        'automation_pending_executions', 'flows', 'flow_nodes',
        'flow_runs', 'flow_run_events', 'ai_configs',
        'ai_request_queue', 'accounts', 'stored_files',
        'webhook_endpoints', 'tags', 'contact_tags'
      ]) AS tablename
    LOOP
      IF to_regclass('public.' || v_tbl.tablename) IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO businzcalls_webhook', v_tbl.tablename);
      END IF;
    END LOOP;
    GRANT EXECUTE ON FUNCTION
      public.is_trusted_platform_admin(),
      public.current_account_id(),
      public.current_user_id(),
      public.lookup_whatsapp_verify_tokens(),
      public.upgrade_whatsapp_verify_token(UUID, TEXT),
      public.resolve_account_for_phone_number(TEXT)
    TO businzcalls_webhook;
    IF to_regprocedure('public.lookup_whatsapp_config_for_webhook(text)') IS NOT NULL THEN
      GRANT EXECUTE ON FUNCTION public.lookup_whatsapp_config_for_webhook(TEXT) TO businzcalls_webhook;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_worker') THEN
    GRANT USAGE ON SCHEMA public TO businzcalls_worker;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO businzcalls_worker;
    FOR v_tbl IN
      SELECT unnest(ARRAY[
        'automations', 'automation_steps', 'automation_logs',
        'automation_pending_executions', 'flows', 'flow_nodes',
        'flow_runs', 'flow_run_events', 'ai_request_queue',
        'ai_provider_quota_windows', 'contacts', 'conversations',
        'messages', 'contact_tags', 'tags', 'whatsapp_config',
        'accounts', 'company_usage_events', 'company_usage_periods', 'company_quota_reservations'
      ]) AS tablename
    LOOP
      IF to_regclass('public.' || v_tbl.tablename) IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO businzcalls_worker', v_tbl.tablename);
      END IF;
    END LOOP;
    GRANT EXECUTE ON FUNCTION
      public.is_trusted_platform_admin(),
      public.current_account_id(),
      public.current_user_id(),
      public.list_due_automation_executions(INTEGER),
      public.list_timed_out_flow_runs(TIMESTAMPTZ, INTEGER),
      public.claim_next_queued_ai_job(TEXT, INTEGER),
      public.reclaim_expired_ai_queue_leases(),
      public.reserve_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER),
      public.reconcile_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER, INTEGER)
    TO businzcalls_worker;
  END IF;
END $$;
