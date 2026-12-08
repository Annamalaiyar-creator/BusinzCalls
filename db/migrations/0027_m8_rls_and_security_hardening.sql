-- Phase M8: RLS Hardening, TOTP Replay Tracking & Function Grant Hardening
-- 1. Removes permissive `OR public.current_user_id() IS NULL` from M2-M6 RLS policies.
-- 2. Revokes PUBLIC execute on peek_account_invitation_v2.
-- 3. Adds mfa_last_used_step on platform_admins for TOTP replay prevention.

ALTER TABLE public.platform_admins
  ADD COLUMN IF NOT EXISTS mfa_last_used_step BIGINT;

DO $$
BEGIN
  IF to_regprocedure('public.peek_account_invitation_v2(text)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.peek_account_invitation_v2(TEXT) FROM PUBLIC;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
      GRANT EXECUTE ON FUNCTION public.peek_account_invitation_v2(TEXT) TO businzcalls_app;
    END IF;
  END IF;
END $$;

DO $$
BEGIN
  -- 0022: account_memberships (scoped by platform admin, tenant account_id, or own user_id)
  IF to_regclass('public.account_memberships') IS NOT NULL THEN
    DROP POLICY IF EXISTS membership_isolation ON public.account_memberships;
    DROP POLICY IF EXISTS account_memberships_isolation ON public.account_memberships;
    CREATE POLICY membership_isolation ON public.account_memberships
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
        OR user_id = public.current_user_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      );
  END IF;

  -- 0023: trial & subscription lifecycle tables
  IF to_regclass('public.company_subscriptions') IS NOT NULL THEN
    DROP POLICY IF EXISTS company_subscriptions_isolation ON public.company_subscriptions;
    CREATE POLICY company_subscriptions_isolation ON public.company_subscriptions
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      );
  END IF;

  IF to_regclass('public.trial_notification_dispatches') IS NOT NULL THEN
    DROP POLICY IF EXISTS trial_notification_dispatches_isolation ON public.trial_notification_dispatches;
    CREATE POLICY trial_notification_dispatches_isolation ON public.trial_notification_dispatches
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      );
  END IF;

  IF to_regclass('public.company_renewal_requests') IS NOT NULL THEN
    DROP POLICY IF EXISTS company_renewal_requests_isolation ON public.company_renewal_requests;
    CREATE POLICY company_renewal_requests_isolation ON public.company_renewal_requests
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      );
  END IF;

  -- 0024: plans, assignments, overrides, usage, reservations, history
  IF to_regclass('public.subscription_plans') IS NOT NULL THEN
    DROP POLICY IF EXISTS subscription_plans_isolation ON public.subscription_plans;
    CREATE POLICY subscription_plans_isolation ON public.subscription_plans
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR public.current_account_id() IS NOT NULL
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
      );
  END IF;

  IF to_regclass('public.subscription_plan_versions') IS NOT NULL THEN
    DROP POLICY IF EXISTS subscription_plan_versions_isolation ON public.subscription_plan_versions;
    CREATE POLICY subscription_plan_versions_isolation ON public.subscription_plan_versions
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR public.current_account_id() IS NOT NULL
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
      );
  END IF;

  IF to_regclass('public.company_plan_assignments') IS NOT NULL THEN
    DROP POLICY IF EXISTS company_plan_assignments_isolation ON public.company_plan_assignments;
    CREATE POLICY company_plan_assignments_isolation ON public.company_plan_assignments
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
      );
  END IF;

  IF to_regclass('public.company_entitlement_overrides') IS NOT NULL THEN
    DROP POLICY IF EXISTS company_entitlement_overrides_isolation ON public.company_entitlement_overrides;
    CREATE POLICY company_entitlement_overrides_isolation ON public.company_entitlement_overrides
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
      );
  END IF;

  IF to_regclass('public.company_usage_periods') IS NOT NULL THEN
    DROP POLICY IF EXISTS company_usage_periods_isolation ON public.company_usage_periods;
    CREATE POLICY company_usage_periods_isolation ON public.company_usage_periods
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      );
  END IF;

  IF to_regclass('public.company_usage_events') IS NOT NULL THEN
    DROP POLICY IF EXISTS company_usage_events_isolation ON public.company_usage_events;
    CREATE POLICY company_usage_events_isolation ON public.company_usage_events
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      );
  END IF;

  IF to_regclass('public.company_quota_reservations') IS NOT NULL THEN
    DROP POLICY IF EXISTS company_quota_reservations_isolation ON public.company_quota_reservations;
    CREATE POLICY company_quota_reservations_isolation ON public.company_quota_reservations
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      );
  END IF;

  IF to_regclass('public.company_entitlement_history') IS NOT NULL THEN
    DROP POLICY IF EXISTS company_entitlement_history_isolation ON public.company_entitlement_history;
    CREATE POLICY company_entitlement_history_isolation ON public.company_entitlement_history
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
      );
  END IF;

  -- 0025: teams, team whatsapp accounts, access audit logs
  IF to_regclass('public.workspace_teams') IS NOT NULL THEN
    DROP POLICY IF EXISTS workspace_teams_isolation ON public.workspace_teams;
    CREATE POLICY workspace_teams_isolation ON public.workspace_teams
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      );
  END IF;

  IF to_regclass('public.team_whatsapp_accounts') IS NOT NULL THEN
    DROP POLICY IF EXISTS team_whatsapp_accounts_isolation ON public.team_whatsapp_accounts;
    CREATE POLICY team_whatsapp_accounts_isolation ON public.team_whatsapp_accounts
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      );
  END IF;

  IF to_regclass('public.workspace_access_audit_logs') IS NOT NULL THEN
    DROP POLICY IF EXISTS workspace_access_audit_logs_isolation ON public.workspace_access_audit_logs;
    CREATE POLICY workspace_access_audit_logs_isolation ON public.workspace_access_audit_logs
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      );
  END IF;

  -- 0026: AI provider pricing & usage alert dispatches
  IF to_regclass('public.ai_provider_pricing') IS NOT NULL THEN
    DROP POLICY IF EXISTS ai_provider_pricing_isolation ON public.ai_provider_pricing;
    CREATE POLICY ai_provider_pricing_isolation ON public.ai_provider_pricing
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR public.current_account_id() IS NOT NULL
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
      );
  END IF;

  IF to_regclass('public.usage_alert_dispatches') IS NOT NULL THEN
    DROP POLICY IF EXISTS usage_alert_dispatches_isolation ON public.usage_alert_dispatches;
    CREATE POLICY usage_alert_dispatches_isolation ON public.usage_alert_dispatches
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
      );
  END IF;
END $$;
