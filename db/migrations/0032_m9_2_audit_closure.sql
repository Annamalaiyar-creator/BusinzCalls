-- Migration 0032: M9.2 Final Security Audit Closure
-- 1. Verify all dedicated service roles exist (never silently skip security grants)
-- 2. Drop duplicate permissive policies on platform admin tables
-- 3. Replace all remaining bare app.platform_admin_context / app.password_reset_fn
--    checks across pg_policies with verified trusted-role conditions
-- 4. Fix cross-company profile role fallback and add INSERT/DELETE guards on
--    profiles & account_memberships (including last-owner protection)
-- 5. Lock down AI provider quota functions to businzcalls_worker with
--    idempotent, bounded reconciliation
-- 6. Harden legacy SECURITY DEFINER functions (peek_account_invitation,
--    legacy redeem helpers, search_path, schema CREATE revocations)

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Enforce presence of required runtime & service roles
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_role TEXT;
BEGIN
  FOREACH v_role IN ARRAY ARRAY[
    'businzcalls_app',
    'businzcalls_admin',
    'businzcalls_auth',
    'businzcalls_worker',
    'businzcalls_webhook'
  ]
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
      RAISE EXCEPTION
        'Required database role "%" does not exist. Run scripts/native-migration/03b-provision-service-roles.sql before applying migration 0032.',
        v_role;
    END IF;
  END LOOP;
END $$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC, businzcalls_app, businzcalls_admin, businzcalls_auth, businzcalls_worker, businzcalls_webhook;

-- ---------------------------------------------------------------------------
-- 2. Drop duplicate permissive policies on platform admin tables
--    (platform_*_platform_isolation policies already enforce is_trusted_platform_admin())
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS platform_admin_context_isolation ON public.platform_admins;
DROP POLICY IF EXISTS platform_admin_context_isolation ON public.platform_admin_sessions;
DROP POLICY IF EXISTS platform_admin_context_isolation ON public.platform_audit_logs;

REVOKE ALL ON TABLE
  public.platform_admins,
  public.platform_admin_sessions,
  public.platform_audit_logs
FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_worker, businzcalls_webhook;

-- ---------------------------------------------------------------------------
-- 3. Replace remaining bare app.platform_admin_context / app.password_reset_fn
--    checks across all policies in public schema
-- ---------------------------------------------------------------------------

-- password_reset_tokens: require trusted auth/migrator role for app.password_reset_fn
DROP POLICY IF EXISTS password_reset_tokens_isolation ON public.password_reset_tokens;
CREATE POLICY password_reset_tokens_isolation ON public.password_reset_tokens
  USING (
    public.is_trusted_platform_admin()
    OR (
      current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres')
      AND current_setting('app.password_reset_fn', true) = '1'
    )
    OR user_id = public.current_user_id()
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (
      current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres')
      AND current_setting('app.password_reset_fn', true) = '1'
    )
    OR user_id = public.current_user_id()
  );

-- account_memberships
DROP POLICY IF EXISTS membership_isolation ON public.account_memberships;
CREATE POLICY membership_isolation ON public.account_memberships
  USING (
    public.is_trusted_platform_admin()
    OR account_id = public.current_account_id()
    OR user_id = public.current_user_id()
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR account_id = public.current_account_id()
  );

-- Direct account_id-scoped tables (RW for tenant + platform admin)
DROP POLICY IF EXISTS ai_knowledge_chunks_tenant_isolation ON public.ai_knowledge_chunks;
CREATE POLICY ai_knowledge_chunks_tenant_isolation ON public.ai_knowledge_chunks
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id());

DROP POLICY IF EXISTS company_quota_reservations_isolation ON public.company_quota_reservations;
CREATE POLICY company_quota_reservations_isolation ON public.company_quota_reservations
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id());

DROP POLICY IF EXISTS company_renewal_requests_isolation ON public.company_renewal_requests;
CREATE POLICY company_renewal_requests_isolation ON public.company_renewal_requests
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id());

DROP POLICY IF EXISTS company_subscriptions_isolation ON public.company_subscriptions;
CREATE POLICY company_subscriptions_isolation ON public.company_subscriptions
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id());

DROP POLICY IF EXISTS company_usage_events_isolation ON public.company_usage_events;
CREATE POLICY company_usage_events_isolation ON public.company_usage_events
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id());

DROP POLICY IF EXISTS company_usage_periods_isolation ON public.company_usage_periods;
CREATE POLICY company_usage_periods_isolation ON public.company_usage_periods
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id());

DROP POLICY IF EXISTS integration_field_mappings_tenant_isolation ON public.integration_field_mappings;
CREATE POLICY integration_field_mappings_tenant_isolation ON public.integration_field_mappings
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id());

DROP POLICY IF EXISTS integration_sync_logs_tenant_isolation ON public.integration_sync_logs;
CREATE POLICY integration_sync_logs_tenant_isolation ON public.integration_sync_logs
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id());

DROP POLICY IF EXISTS integration_sync_queue_tenant_isolation ON public.integration_sync_queue;
CREATE POLICY integration_sync_queue_tenant_isolation ON public.integration_sync_queue
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id());

DROP POLICY IF EXISTS team_whatsapp_accounts_isolation ON public.team_whatsapp_accounts;
CREATE POLICY team_whatsapp_accounts_isolation ON public.team_whatsapp_accounts
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id());

DROP POLICY IF EXISTS trial_notification_dispatches_isolation ON public.trial_notification_dispatches;
CREATE POLICY trial_notification_dispatches_isolation ON public.trial_notification_dispatches
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id());

DROP POLICY IF EXISTS workspace_access_audit_logs_isolation ON public.workspace_access_audit_logs;
CREATE POLICY workspace_access_audit_logs_isolation ON public.workspace_access_audit_logs
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id());

DROP POLICY IF EXISTS workspace_teams_isolation ON public.workspace_teams;
CREATE POLICY workspace_teams_isolation ON public.workspace_teams
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin() OR account_id = public.current_account_id());

-- Direct account_id-scoped tables (tenant SELECT only, platform admin RW)
DROP POLICY IF EXISTS company_entitlement_history_isolation ON public.company_entitlement_history;
CREATE POLICY company_entitlement_history_isolation ON public.company_entitlement_history
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin());

DROP POLICY IF EXISTS company_entitlement_overrides_isolation ON public.company_entitlement_overrides;
CREATE POLICY company_entitlement_overrides_isolation ON public.company_entitlement_overrides
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin());

DROP POLICY IF EXISTS company_plan_assignments_isolation ON public.company_plan_assignments;
CREATE POLICY company_plan_assignments_isolation ON public.company_plan_assignments
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin());

DROP POLICY IF EXISTS usage_alert_dispatches_isolation ON public.usage_alert_dispatches;
CREATE POLICY usage_alert_dispatches_isolation ON public.usage_alert_dispatches
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id())
  WITH CHECK (public.is_trusted_platform_admin());

-- Platform catalog tables (any authenticated tenant SELECT, platform admin RW)
DROP POLICY IF EXISTS ai_provider_pricing_isolation ON public.ai_provider_pricing;
CREATE POLICY ai_provider_pricing_isolation ON public.ai_provider_pricing
  USING (public.is_trusted_platform_admin() OR public.current_account_id() IS NOT NULL)
  WITH CHECK (public.is_trusted_platform_admin());

DROP POLICY IF EXISTS subscription_plan_versions_isolation ON public.subscription_plan_versions;
CREATE POLICY subscription_plan_versions_isolation ON public.subscription_plan_versions
  USING (public.is_trusted_platform_admin() OR public.current_account_id() IS NOT NULL)
  WITH CHECK (public.is_trusted_platform_admin());

DROP POLICY IF EXISTS subscription_plans_isolation ON public.subscription_plans;
CREATE POLICY subscription_plans_isolation ON public.subscription_plans
  USING (public.is_trusted_platform_admin() OR public.current_account_id() IS NOT NULL)
  WITH CHECK (public.is_trusted_platform_admin());

-- Child & junction tables
DROP POLICY IF EXISTS automation_steps_tenant_isolation ON public.automation_steps;
CREATE POLICY automation_steps_tenant_isolation ON public.automation_steps
  USING (
    public.is_trusted_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.automations p
      WHERE p.id = automation_steps.automation_id
        AND p.account_id = public.current_account_id()
    )
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.automations p
      WHERE p.id = automation_steps.automation_id
        AND p.account_id = public.current_account_id()
    )
  );

DROP POLICY IF EXISTS broadcast_recipients_tenant_isolation ON public.broadcast_recipients;
CREATE POLICY broadcast_recipients_tenant_isolation ON public.broadcast_recipients
  USING (
    public.is_trusted_platform_admin()
    OR (
      EXISTS (
        SELECT 1 FROM public.broadcasts b
        WHERE b.id = broadcast_recipients.broadcast_id
          AND b.account_id = public.current_account_id()
      )
      AND (
        contact_id IS NULL
        OR EXISTS (
          SELECT 1 FROM public.contacts c
          WHERE c.id = broadcast_recipients.contact_id
            AND c.account_id = public.current_account_id()
        )
      )
    )
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (
      EXISTS (
        SELECT 1 FROM public.broadcasts b
        WHERE b.id = broadcast_recipients.broadcast_id
          AND b.account_id = public.current_account_id()
      )
      AND (
        contact_id IS NULL
        OR EXISTS (
          SELECT 1 FROM public.contacts c
          WHERE c.id = broadcast_recipients.contact_id
            AND c.account_id = public.current_account_id()
        )
      )
    )
  );

DROP POLICY IF EXISTS contact_custom_values_tenant_isolation ON public.contact_custom_values;
CREATE POLICY contact_custom_values_tenant_isolation ON public.contact_custom_values
  USING (
    public.is_trusted_platform_admin()
    OR (
      EXISTS (
        SELECT 1 FROM public.contacts c
        WHERE c.id = contact_custom_values.contact_id
          AND c.account_id = public.current_account_id()
      )
      AND EXISTS (
        SELECT 1 FROM public.custom_fields cf
        WHERE cf.id = contact_custom_values.custom_field_id
          AND cf.account_id = public.current_account_id()
      )
    )
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (
      EXISTS (
        SELECT 1 FROM public.contacts c
        WHERE c.id = contact_custom_values.contact_id
          AND c.account_id = public.current_account_id()
      )
      AND EXISTS (
        SELECT 1 FROM public.custom_fields cf
        WHERE cf.id = contact_custom_values.custom_field_id
          AND cf.account_id = public.current_account_id()
      )
    )
  );

DROP POLICY IF EXISTS contact_tags_tenant_isolation ON public.contact_tags;
CREATE POLICY contact_tags_tenant_isolation ON public.contact_tags
  USING (
    public.is_trusted_platform_admin()
    OR (
      EXISTS (
        SELECT 1 FROM public.contacts c
        WHERE c.id = contact_tags.contact_id
          AND c.account_id = public.current_account_id()
      )
      AND EXISTS (
        SELECT 1 FROM public.tags t
        WHERE t.id = contact_tags.tag_id
          AND t.account_id = public.current_account_id()
      )
    )
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (
      EXISTS (
        SELECT 1 FROM public.contacts c
        WHERE c.id = contact_tags.contact_id
          AND c.account_id = public.current_account_id()
      )
      AND EXISTS (
        SELECT 1 FROM public.tags t
        WHERE t.id = contact_tags.tag_id
          AND t.account_id = public.current_account_id()
      )
    )
  );

DROP POLICY IF EXISTS flow_nodes_tenant_isolation ON public.flow_nodes;
CREATE POLICY flow_nodes_tenant_isolation ON public.flow_nodes
  USING (
    public.is_trusted_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.flows p
      WHERE p.id = flow_nodes.flow_id
        AND p.account_id = public.current_account_id()
    )
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.flows p
      WHERE p.id = flow_nodes.flow_id
        AND p.account_id = public.current_account_id()
    )
  );

DROP POLICY IF EXISTS flow_run_events_tenant_isolation ON public.flow_run_events;
CREATE POLICY flow_run_events_tenant_isolation ON public.flow_run_events
  USING (
    public.is_trusted_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.flow_runs p
      WHERE p.id = flow_run_events.flow_run_id
        AND p.account_id = public.current_account_id()
    )
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.flow_runs p
      WHERE p.id = flow_run_events.flow_run_id
        AND p.account_id = public.current_account_id()
    )
  );

DROP POLICY IF EXISTS message_reactions_tenant_isolation ON public.message_reactions;
CREATE POLICY message_reactions_tenant_isolation ON public.message_reactions
  USING (
    public.is_trusted_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = message_reactions.conversation_id
        AND c.account_id = public.current_account_id()
    )
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = message_reactions.conversation_id
        AND c.account_id = public.current_account_id()
    )
  );

DROP POLICY IF EXISTS messages_tenant_isolation ON public.messages;
CREATE POLICY messages_tenant_isolation ON public.messages
  USING (
    public.is_trusted_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = messages.conversation_id
        AND c.account_id = public.current_account_id()
    )
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = messages.conversation_id
        AND c.account_id = public.current_account_id()
    )
  );

DROP POLICY IF EXISTS pipeline_stages_tenant_isolation ON public.pipeline_stages;
CREATE POLICY pipeline_stages_tenant_isolation ON public.pipeline_stages
  USING (
    public.is_trusted_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.pipelines p
      WHERE p.id = pipeline_stages.pipeline_id
        AND p.account_id = public.current_account_id()
    )
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR EXISTS (
      SELECT 1 FROM public.pipelines p
      WHERE p.id = pipeline_stages.pipeline_id
        AND p.account_id = public.current_account_id()
    )
  );

-- ---------------------------------------------------------------------------
-- 4. Complete employee & membership authorization (INSERT/UPDATE/DELETE)
--    Fix cross-company profile role inheritance & add last-owner protection
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_profiles_protected_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller_role TEXT;
  v_target_acct UUID := COALESCE(NEW.account_id, OLD.account_id);
  v_other_owners INTEGER;
BEGIN
  IF public.is_trusted_platform_admin()
     OR current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  SELECT COALESCE(
    (SELECT m.role FROM public.account_memberships m
     WHERE m.user_id = public.current_user_id()
       AND m.account_id = v_target_acct
       AND m.is_active = true
     LIMIT 1),
    (SELECT p.account_role FROM public.profiles p
     WHERE p.user_id = public.current_user_id()
       AND p.account_id = v_target_acct
     LIMIT 1)
  ) INTO v_caller_role;

  IF TG_OP = 'INSERT' THEN
    IF NEW.account_role IS NOT NULL AND NEW.account_role IN ('owner', 'admin', 'manager') THEN
      IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
        RAISE EXCEPTION 'Administrator privileges required to assign privileged profile role'
          USING ERRCODE = '42501';
      END IF;
      IF NEW.account_role = 'owner' AND v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'Only an owner can assign owner profile role'
          USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'Administrator privileges required to delete profile'
        USING ERRCODE = '42501';
    END IF;
    IF OLD.account_role = 'owner' THEN
      IF v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'Only an owner can delete an owner profile'
          USING ERRCODE = '42501';
      END IF;
      SELECT count(*) INTO v_other_owners
      FROM public.account_memberships m
      WHERE m.account_id = OLD.account_id
        AND m.role = 'owner'
        AND m.is_active = true
        AND m.user_id <> OLD.user_id;
      IF v_other_owners = 0 THEN
        RAISE EXCEPTION 'Cannot delete the last active owner profile of an account'
          USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.account_id IS DISTINCT FROM OLD.account_id THEN
    RAISE EXCEPTION 'Cannot reassign profile user_id or account_id'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.account_role IS DISTINCT FROM OLD.account_role THEN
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
  BEFORE INSERT OR UPDATE OR DELETE ON public.profiles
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
  v_other_owners INTEGER;
BEGIN
  IF public.is_trusted_platform_admin()
     OR current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres') THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  SELECT COALESCE(
    (SELECT m.role FROM public.account_memberships m
     WHERE m.user_id = public.current_user_id()
       AND m.account_id = v_target_acct
       AND m.is_active = true
     LIMIT 1),
    (SELECT p.account_role FROM public.profiles p
     WHERE p.user_id = public.current_user_id()
       AND p.account_id = v_target_acct
     LIMIT 1)
  ) INTO v_caller_role;

  IF TG_OP = 'DELETE' THEN
    IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'Administrator privileges required to delete workspace memberships'
        USING ERRCODE = '42501';
    END IF;
    IF OLD.role = 'owner' THEN
      IF v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'Only an owner can remove an owner membership'
          USING ERRCODE = '42501';
      END IF;
      SELECT count(*) INTO v_other_owners
      FROM public.account_memberships m
      WHERE m.account_id = OLD.account_id
        AND m.role = 'owner'
        AND m.is_active = true
        AND m.id <> OLD.id;
      IF v_other_owners = 0 THEN
        RAISE EXCEPTION 'Cannot remove the last active owner of an account'
          USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND (NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.account_id IS DISTINCT FROM OLD.account_id) THEN
    RAISE EXCEPTION 'Cannot reassign membership user_id or account_id'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' OR NEW.role IS DISTINCT FROM OLD.role OR NEW.is_active IS DISTINCT FROM OLD.is_active THEN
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
    IF TG_OP = 'UPDATE' AND OLD.role = 'owner' AND OLD.is_active = true
       AND (NEW.role <> 'owner' OR NEW.is_active = false) THEN
      IF v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'Only an owner can demote or deactivate an owner membership'
          USING ERRCODE = '42501';
      END IF;
      SELECT count(*) INTO v_other_owners
      FROM public.account_memberships m
      WHERE m.account_id = OLD.account_id
        AND m.role = 'owner'
        AND m.is_active = true
        AND m.id <> OLD.id;
      IF v_other_owners = 0 THEN
        RAISE EXCEPTION 'Cannot demote or deactivate the last active owner of an account'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_memberships_protected_columns ON public.account_memberships;
CREATE TRIGGER trg_memberships_protected_columns
  BEFORE INSERT OR UPDATE OR DELETE ON public.account_memberships
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_memberships_protected_columns();

-- ---------------------------------------------------------------------------
-- 5. Lock down AI provider quota functions to businzcalls_worker with
--    idempotent, bounded reconciliation
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_quota_reconciliations (
  idempotency_key TEXT PRIMARY KEY,
  quota_key TEXT NOT NULL,
  window_minute TIMESTAMPTZ NOT NULL,
  actual_tokens INTEGER NOT NULL,
  delta_tokens INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.ai_quota_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_quota_reconciliations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_quota_reconciliations_isolation ON public.ai_quota_reconciliations;
CREATE POLICY ai_quota_reconciliations_isolation ON public.ai_quota_reconciliations
  USING (
    public.is_trusted_platform_admin()
    OR current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres')
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres')
  );

REVOKE ALL ON TABLE public.ai_quota_reconciliations FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_webhook, businzcalls_admin;
GRANT SELECT, INSERT ON TABLE public.ai_quota_reconciliations TO businzcalls_worker;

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
  IF p_quota_key IS NULL OR trim(p_quota_key) = '' OR length(p_quota_key) > 256 THEN
    RAISE EXCEPTION 'Invalid quota key' USING ERRCODE = '22023';
  END IF;
  IF p_window_minute IS NULL OR p_window_minute < now() - INTERVAL '1 day' OR p_window_minute > now() + INTERVAL '1 day' THEN
    RAISE EXCEPTION 'Invalid quota window_minute' USING ERRCODE = '22023';
  END IF;
  IF p_estimated_tokens IS NULL OR p_estimated_tokens < 0 OR p_estimated_tokens > 1000000 THEN
    RAISE EXCEPTION 'Invalid estimated_tokens bound' USING ERRCODE = '22023';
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

DROP FUNCTION IF EXISTS public.reconcile_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER, INTEGER);

CREATE OR REPLACE FUNCTION public.reconcile_ai_provider_quota(
  p_quota_key TEXT,
  p_window_minute TIMESTAMPTZ,
  p_actual_tokens INTEGER,
  p_delta_tokens INTEGER,
  p_idempotency_key TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_inserted TEXT;
BEGIN
  IF p_quota_key IS NULL OR trim(p_quota_key) = '' OR length(p_quota_key) > 256 THEN
    RAISE EXCEPTION 'Invalid quota key' USING ERRCODE = '22023';
  END IF;
  IF p_window_minute IS NULL OR p_window_minute < now() - INTERVAL '1 day' OR p_window_minute > now() + INTERVAL '1 day' THEN
    RAISE EXCEPTION 'Invalid quota window_minute' USING ERRCODE = '22023';
  END IF;
  IF p_actual_tokens IS NULL OR p_actual_tokens < 0 OR p_actual_tokens > 1000000 THEN
    RAISE EXCEPTION 'Invalid actual_tokens bound' USING ERRCODE = '22023';
  END IF;
  IF p_delta_tokens IS NULL OR p_delta_tokens < -1000000 OR p_delta_tokens > 1000000 THEN
    RAISE EXCEPTION 'Invalid delta_tokens bound' USING ERRCODE = '22023';
  END IF;
  IF p_idempotency_key IS NULL OR trim(p_idempotency_key) = '' OR length(p_idempotency_key) > 256 THEN
    RAISE EXCEPTION 'Invalid reconciliation idempotency_key' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('app.ai_quota_fn', '1', true);
  INSERT INTO public.ai_quota_reconciliations (
    idempotency_key, quota_key, window_minute, actual_tokens, delta_tokens
  )
  VALUES (
    p_idempotency_key, p_quota_key, p_window_minute, p_actual_tokens, p_delta_tokens
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING idempotency_key INTO v_inserted;

  IF v_inserted IS NULL THEN
    PERFORM set_config('app.ai_quota_fn', '0', true);
    RETURN false;
  END IF;

  UPDATE public.ai_provider_quota_windows
  SET actual_tokens = actual_tokens + p_actual_tokens,
      reserved_tokens = GREATEST(0, reserved_tokens + p_delta_tokens)
  WHERE quota_key = p_quota_key AND window_minute = p_window_minute;

  PERFORM set_config('app.ai_quota_fn', '0', true);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_webhook, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.reserve_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER)
  TO businzcalls_worker, businzcalls_migrator;

REVOKE ALL ON FUNCTION public.reconcile_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER, INTEGER, TEXT)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_webhook, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.reconcile_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER, INTEGER, TEXT)
  TO businzcalls_worker, businzcalls_migrator;

-- ---------------------------------------------------------------------------
-- 6. Harden legacy SECURITY DEFINER functions (grants & search_path)
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.peek_account_invitation(TEXT)
  FROM PUBLIC, businzcalls_app, businzcalls_worker, businzcalls_webhook, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.peek_account_invitation(TEXT)
  TO businzcalls_auth, businzcalls_migrator;

REVOKE ALL ON FUNCTION public.redeem_account_invitation(TEXT, UUID, TEXT)
  FROM PUBLIC, businzcalls_app, businzcalls_worker, businzcalls_webhook, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.redeem_account_invitation(TEXT, UUID, TEXT)
  TO businzcalls_auth, businzcalls_migrator;

REVOKE ALL ON FUNCTION public.redeem_invitation_new_user(TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, businzcalls_app, businzcalls_worker, businzcalls_webhook, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.redeem_invitation_new_user(TEXT, TEXT, TEXT, TEXT)
  TO businzcalls_auth, businzcalls_migrator;

ALTER FUNCTION public.check_whatsapp_phone_owner(TEXT)
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.deauthorize_meta_user_connections(TEXT)
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.get_meta_data_deletion_status(TEXT)
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.lookup_whatsapp_config_for_webhook(TEXT, TEXT)
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.notify_realtime_event()
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.record_meta_data_deletion_request(TEXT, TEXT, TEXT, JSONB)
  SET search_path = pg_catalog, public, pg_temp;

COMMIT;
