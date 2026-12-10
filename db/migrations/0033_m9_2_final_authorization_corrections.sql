-- Migration 0033: M9.2.1 Final Authorization, Credential Security & Accounting Corrections
-- Preserves 0001-0032 untouched. Forward-only corrective migration.
-- Addresses:
--   S01/S02: Active membership as sole authorization source (remove profiles.account_role fallback)
--   S03/S04: Protect subscription, entitlement, pricing & usage tables (grants + operation-specific RLS)
--   S05-S07: Restrict legacy SECURITY DEFINER functions (webhook, phone owner, Meta deauth & deletion)
--   S09: Concurrency-safe last-active-owner protection via FOR UPDATE account lock
--   S10: AI reservation & reconciliation accounting with stable reservation identity & conflict rejection
--   S11: Harden persistent rate limiting (service-role-only + server-enforced bounds)

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. S01/S02/S09: Active membership as sole authorization source +
--    concurrency-safe last-active-owner protection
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

  -- Active membership in target account is the ONLY authorization source for ordinary users.
  SELECT m.role INTO v_caller_role
  FROM public.account_memberships m
  WHERE m.user_id = public.current_user_id()
    AND m.account_id = v_target_acct
    AND m.is_active = true
  LIMIT 1;

  IF TG_OP = 'INSERT' THEN
    IF NEW.account_role IS NOT NULL AND NEW.account_role IN ('owner', 'admin', 'manager') THEN
      IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
        RAISE EXCEPTION 'Active administrator membership required to assign privileged profile role'
          USING ERRCODE = '42501';
      END IF;
      IF NEW.account_role = 'owner' AND v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'Only an active owner can assign owner profile role'
          USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.user_id IS DISTINCT FROM public.current_user_id() THEN
      IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
        RAISE EXCEPTION 'Active administrator membership required to create another user profile'
          USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'Active administrator membership required to delete profile'
        USING ERRCODE = '42501';
    END IF;
    IF OLD.account_role = 'owner' THEN
      IF v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'Only an active owner can delete an owner profile'
          USING ERRCODE = '42501';
      END IF;
      PERFORM 1 FROM public.accounts WHERE id = OLD.account_id FOR UPDATE;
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
      RAISE EXCEPTION 'Active administrator membership required to modify account_role'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.account_role = 'owner' AND v_caller_role <> 'owner' THEN
      RAISE EXCEPTION 'Only an active owner can assign owner role'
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
  -- Trusted auth/admin/migrator workflows must still respect last-active-owner invariant on DELETE/demote
  IF NOT (
    public.is_trusted_platform_admin()
    OR current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres')
  ) THEN
    -- Active membership in target account is the ONLY authorization source for ordinary users.
    SELECT m.role INTO v_caller_role
    FROM public.account_memberships m
    WHERE m.user_id = public.current_user_id()
      AND m.account_id = v_target_acct
      AND m.is_active = true
    LIMIT 1;

    IF TG_OP = 'DELETE' THEN
      IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
        RAISE EXCEPTION 'Active administrator membership required to delete workspace memberships'
          USING ERRCODE = '42501';
      END IF;
      IF OLD.role = 'owner' AND v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'Only an active owner can remove an owner membership'
          USING ERRCODE = '42501';
      END IF;
    ELSE
      IF TG_OP = 'UPDATE' AND (NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.account_id IS DISTINCT FROM OLD.account_id) THEN
        RAISE EXCEPTION 'Cannot reassign membership user_id or account_id'
          USING ERRCODE = '42501';
      END IF;

      IF TG_OP = 'INSERT' OR NEW.role IS DISTINCT FROM OLD.role OR NEW.is_active IS DISTINCT FROM OLD.is_active THEN
        IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
          RAISE EXCEPTION 'Active administrator membership required to manage workspace memberships'
            USING ERRCODE = '42501';
        END IF;
        IF NEW.role = 'owner' AND v_caller_role <> 'owner' THEN
          RAISE EXCEPTION 'Only an active owner can grant owner membership'
            USING ERRCODE = '42501';
        END IF;
        IF TG_OP = 'UPDATE' AND NEW.user_id = public.current_user_id() AND NEW.role IS DISTINCT FROM OLD.role AND v_caller_role <> 'owner' THEN
          RAISE EXCEPTION 'Cannot elevate your own membership role'
            USING ERRCODE = '42501';
        END IF;
        IF TG_OP = 'UPDATE' AND OLD.role = 'owner' AND OLD.is_active = true
           AND (NEW.role <> 'owner' OR NEW.is_active = false) AND v_caller_role <> 'owner' THEN
          RAISE EXCEPTION 'Only an active owner can demote or deactivate an owner membership'
            USING ERRCODE = '42501';
        END IF;
      END IF;
    END IF;
  END IF;

  -- Concurrency-safe last-active-owner invariant (serializes concurrent DELETE/demote/deactivate on same account)
  IF (TG_OP = 'DELETE' AND OLD.role = 'owner' AND OLD.is_active = true)
     OR (TG_OP = 'UPDATE' AND OLD.role = 'owner' AND OLD.is_active = true
         AND (NEW.role <> 'owner' OR NEW.is_active = false)) THEN
    -- Allow cascade if parent account row itself is already deleted
    IF EXISTS (SELECT 1 FROM public.accounts WHERE id = OLD.account_id) THEN
      PERFORM 1 FROM public.accounts WHERE id = OLD.account_id FOR UPDATE;
      SELECT count(*) INTO v_other_owners
      FROM public.account_memberships m
      WHERE m.account_id = OLD.account_id
        AND m.role = 'owner'
        AND m.is_active = true
        AND m.id <> OLD.id;
      IF v_other_owners = 0 THEN
        RAISE EXCEPTION 'Cannot remove, demote, or deactivate the last active owner of an account'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

-- Allow trusted auth lookup functions to read active memberships during login/session validation
DROP POLICY IF EXISTS membership_isolation ON public.account_memberships;
CREATE POLICY membership_isolation ON public.account_memberships
  USING (
    public.is_trusted_platform_admin()
    OR (
      current_user IN ('businzcalls_auth', 'businzcalls_migrator', 'postgres')
      AND current_setting('app.auth_lookup_fn', true) = '1'
    )
    OR account_id = public.current_account_id()
    OR user_id = public.current_user_id()
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR account_id = public.current_account_id()
  );

-- Update session & login lookup functions to require active account_memberships (never fall back to profiles.account_role)
CREATE OR REPLACE FUNCTION public.lookup_active_native_session(p_token_hash text)
RETURNS TABLE(session_id uuid, user_id uuid, email text, account_id uuid, account_role text, full_name text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_token_hash IS NULL OR length(trim(p_token_hash)) < 32 THEN
    RETURN;
  END IF;

  PERFORM set_config('app.auth_lookup_fn', '1', true);
  RETURN QUERY
  SELECT
    s.id AS session_id,
    u.id AS user_id,
    u.email,
    s.account_id,
    m.role AS account_role,
    p.full_name
  FROM public.user_sessions s
  JOIN public.users u ON u.id = s.user_id
  JOIN public.profiles p ON p.user_id = u.id
  JOIN public.accounts a ON a.id = s.account_id
  JOIN public.account_memberships m
    ON m.user_id = u.id AND m.account_id = s.account_id AND m.is_active = true
  WHERE s.token_hash = p_token_hash
    AND s.revoked_at IS NULL
    AND s.expires_at > now()
    AND COALESCE(a.status, 'active') NOT IN ('suspended', 'cancelled')
  LIMIT 1;
  PERFORM set_config('app.auth_lookup_fn', '0', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.lookup_user_for_login(p_email text)
RETURNS TABLE(id uuid, email text, password_hash text, account_id uuid, account_role text, full_name text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_email IS NULL OR length(trim(p_email)) = 0 THEN
    RETURN;
  END IF;

  PERFORM set_config('app.auth_lookup_fn', '1', true);
  RETURN QUERY
  SELECT u.id, u.email, u.password_hash, m.account_id, m.role AS account_role, p.full_name
  FROM public.users u
  JOIN public.profiles p ON p.user_id = u.id
  JOIN public.account_memberships m ON m.user_id = u.id AND m.is_active = true
  WHERE lower(u.email) = lower(trim(p_email))
  ORDER BY (m.account_id = p.account_id) DESC, m.created_at ASC
  LIMIT 1;
  PERFORM set_config('app.auth_lookup_fn', '0', true);
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. S03/S04: Protect subscription, entitlement, pricing & usage tables
--    Revoke excessive table privileges from businzcalls_app and replace
--    FOR ALL policies with explicit operation-specific policies.
-- ---------------------------------------------------------------------------
REVOKE DELETE ON TABLE public.accounts FROM businzcalls_app;

REVOKE INSERT, UPDATE, DELETE ON TABLE
  public.ai_provider_pricing,
  public.subscription_plans,
  public.subscription_plan_versions,
  public.company_entitlement_history,
  public.company_entitlement_overrides,
  public.company_plan_assignments,
  public.company_subscriptions,
  public.company_usage_events,
  public.company_usage_periods,
  public.usage_alert_dispatches
FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_webhook;

GRANT SELECT ON TABLE
  public.ai_provider_pricing,
  public.subscription_plans,
  public.subscription_plan_versions,
  public.company_entitlement_history,
  public.company_entitlement_overrides,
  public.company_plan_assignments,
  public.company_subscriptions,
  public.company_usage_events,
  public.company_usage_periods,
  public.usage_alert_dispatches
TO businzcalls_app;

GRANT SELECT, INSERT, UPDATE ON TABLE
  public.company_subscriptions,
  public.company_entitlement_history,
  public.company_plan_assignments,
  public.company_usage_events,
  public.company_usage_periods,
  public.usage_alert_dispatches
TO businzcalls_worker;

GRANT SELECT ON TABLE
  public.ai_provider_pricing,
  public.subscription_plans,
  public.subscription_plan_versions,
  public.company_entitlement_overrides
TO businzcalls_worker;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.ai_provider_pricing,
  public.subscription_plans,
  public.subscription_plan_versions,
  public.company_entitlement_history,
  public.company_entitlement_overrides,
  public.company_plan_assignments,
  public.company_subscriptions,
  public.company_usage_events,
  public.company_usage_periods,
  public.usage_alert_dispatches
TO businzcalls_admin;

-- Renewal requests: tenants can SELECT & INSERT, cannot UPDATE or DELETE
REVOKE UPDATE, DELETE ON TABLE public.company_renewal_requests FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_webhook;
GRANT SELECT, INSERT ON TABLE public.company_renewal_requests TO businzcalls_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_renewal_requests TO businzcalls_admin;

-- Quota reservations: tenants can SELECT/INSERT/UPDATE, never DELETE
REVOKE DELETE ON TABLE public.company_quota_reservations FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_webhook;

-- Replace FOR ALL policies with explicit operation-specific policies

-- ai_provider_pricing
DROP POLICY IF EXISTS ai_provider_pricing_isolation ON public.ai_provider_pricing;
DROP POLICY IF EXISTS ai_provider_pricing_select ON public.ai_provider_pricing;
DROP POLICY IF EXISTS ai_provider_pricing_insert ON public.ai_provider_pricing;
DROP POLICY IF EXISTS ai_provider_pricing_update ON public.ai_provider_pricing;
DROP POLICY IF EXISTS ai_provider_pricing_delete ON public.ai_provider_pricing;
CREATE POLICY ai_provider_pricing_select ON public.ai_provider_pricing FOR SELECT
  USING (public.is_trusted_platform_admin() OR public.current_account_id() IS NOT NULL);
CREATE POLICY ai_provider_pricing_insert ON public.ai_provider_pricing FOR INSERT
  WITH CHECK (public.is_trusted_platform_admin());
CREATE POLICY ai_provider_pricing_update ON public.ai_provider_pricing FOR UPDATE
  USING (public.is_trusted_platform_admin()) WITH CHECK (public.is_trusted_platform_admin());
CREATE POLICY ai_provider_pricing_delete ON public.ai_provider_pricing FOR DELETE
  USING (public.is_trusted_platform_admin());

-- subscription_plans
DROP POLICY IF EXISTS subscription_plans_isolation ON public.subscription_plans;
DROP POLICY IF EXISTS subscription_plans_select ON public.subscription_plans;
DROP POLICY IF EXISTS subscription_plans_insert ON public.subscription_plans;
DROP POLICY IF EXISTS subscription_plans_update ON public.subscription_plans;
DROP POLICY IF EXISTS subscription_plans_delete ON public.subscription_plans;
CREATE POLICY subscription_plans_select ON public.subscription_plans FOR SELECT
  USING (public.is_trusted_platform_admin() OR public.current_account_id() IS NOT NULL);
CREATE POLICY subscription_plans_insert ON public.subscription_plans FOR INSERT
  WITH CHECK (public.is_trusted_platform_admin());
CREATE POLICY subscription_plans_update ON public.subscription_plans FOR UPDATE
  USING (public.is_trusted_platform_admin()) WITH CHECK (public.is_trusted_platform_admin());
CREATE POLICY subscription_plans_delete ON public.subscription_plans FOR DELETE
  USING (public.is_trusted_platform_admin());

-- subscription_plan_versions
DROP POLICY IF EXISTS subscription_plan_versions_isolation ON public.subscription_plan_versions;
DROP POLICY IF EXISTS subscription_plan_versions_select ON public.subscription_plan_versions;
DROP POLICY IF EXISTS subscription_plan_versions_insert ON public.subscription_plan_versions;
DROP POLICY IF EXISTS subscription_plan_versions_update ON public.subscription_plan_versions;
DROP POLICY IF EXISTS subscription_plan_versions_delete ON public.subscription_plan_versions;
CREATE POLICY subscription_plan_versions_select ON public.subscription_plan_versions FOR SELECT
  USING (public.is_trusted_platform_admin() OR public.current_account_id() IS NOT NULL);
CREATE POLICY subscription_plan_versions_insert ON public.subscription_plan_versions FOR INSERT
  WITH CHECK (public.is_trusted_platform_admin());
CREATE POLICY subscription_plan_versions_update ON public.subscription_plan_versions FOR UPDATE
  USING (public.is_trusted_platform_admin()) WITH CHECK (public.is_trusted_platform_admin());
CREATE POLICY subscription_plan_versions_delete ON public.subscription_plan_versions FOR DELETE
  USING (public.is_trusted_platform_admin());

-- company_entitlement_history (append-only for admin/worker; tenants SELECT only)
DROP POLICY IF EXISTS company_entitlement_history_isolation ON public.company_entitlement_history;
DROP POLICY IF EXISTS company_entitlement_history_select ON public.company_entitlement_history;
DROP POLICY IF EXISTS company_entitlement_history_insert ON public.company_entitlement_history;
DROP POLICY IF EXISTS company_entitlement_history_update ON public.company_entitlement_history;
DROP POLICY IF EXISTS company_entitlement_history_delete ON public.company_entitlement_history;
CREATE POLICY company_entitlement_history_select ON public.company_entitlement_history FOR SELECT
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id());
CREATE POLICY company_entitlement_history_insert ON public.company_entitlement_history FOR INSERT
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  );
CREATE POLICY company_entitlement_history_update ON public.company_entitlement_history FOR UPDATE
  USING (public.is_trusted_platform_admin()) WITH CHECK (public.is_trusted_platform_admin());
CREATE POLICY company_entitlement_history_delete ON public.company_entitlement_history FOR DELETE
  USING (public.is_trusted_platform_admin());

-- company_entitlement_overrides
DROP POLICY IF EXISTS company_entitlement_overrides_isolation ON public.company_entitlement_overrides;
DROP POLICY IF EXISTS company_entitlement_overrides_select ON public.company_entitlement_overrides;
DROP POLICY IF EXISTS company_entitlement_overrides_insert ON public.company_entitlement_overrides;
DROP POLICY IF EXISTS company_entitlement_overrides_update ON public.company_entitlement_overrides;
DROP POLICY IF EXISTS company_entitlement_overrides_delete ON public.company_entitlement_overrides;
CREATE POLICY company_entitlement_overrides_select ON public.company_entitlement_overrides FOR SELECT
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id());
CREATE POLICY company_entitlement_overrides_insert ON public.company_entitlement_overrides FOR INSERT
  WITH CHECK (public.is_trusted_platform_admin());
CREATE POLICY company_entitlement_overrides_update ON public.company_entitlement_overrides FOR UPDATE
  USING (public.is_trusted_platform_admin()) WITH CHECK (public.is_trusted_platform_admin());
CREATE POLICY company_entitlement_overrides_delete ON public.company_entitlement_overrides FOR DELETE
  USING (public.is_trusted_platform_admin());

-- company_plan_assignments
DROP POLICY IF EXISTS company_plan_assignments_isolation ON public.company_plan_assignments;
DROP POLICY IF EXISTS company_plan_assignments_select ON public.company_plan_assignments;
DROP POLICY IF EXISTS company_plan_assignments_insert ON public.company_plan_assignments;
DROP POLICY IF EXISTS company_plan_assignments_update ON public.company_plan_assignments;
DROP POLICY IF EXISTS company_plan_assignments_delete ON public.company_plan_assignments;
CREATE POLICY company_plan_assignments_select ON public.company_plan_assignments FOR SELECT
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id());
CREATE POLICY company_plan_assignments_insert ON public.company_plan_assignments FOR INSERT
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  );
CREATE POLICY company_plan_assignments_update ON public.company_plan_assignments FOR UPDATE
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  );
CREATE POLICY company_plan_assignments_delete ON public.company_plan_assignments FOR DELETE
  USING (public.is_trusted_platform_admin());

-- company_subscriptions
DROP POLICY IF EXISTS company_subscriptions_isolation ON public.company_subscriptions;
DROP POLICY IF EXISTS company_subscriptions_select ON public.company_subscriptions;
DROP POLICY IF EXISTS company_subscriptions_insert ON public.company_subscriptions;
DROP POLICY IF EXISTS company_subscriptions_update ON public.company_subscriptions;
DROP POLICY IF EXISTS company_subscriptions_delete ON public.company_subscriptions;
CREATE POLICY company_subscriptions_select ON public.company_subscriptions FOR SELECT
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id());
CREATE POLICY company_subscriptions_insert ON public.company_subscriptions FOR INSERT
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  );
CREATE POLICY company_subscriptions_update ON public.company_subscriptions FOR UPDATE
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  );
CREATE POLICY company_subscriptions_delete ON public.company_subscriptions FOR DELETE
  USING (public.is_trusted_platform_admin());

-- company_usage_events
DROP POLICY IF EXISTS company_usage_events_isolation ON public.company_usage_events;
DROP POLICY IF EXISTS company_usage_events_select ON public.company_usage_events;
DROP POLICY IF EXISTS company_usage_events_insert ON public.company_usage_events;
DROP POLICY IF EXISTS company_usage_events_update ON public.company_usage_events;
DROP POLICY IF EXISTS company_usage_events_delete ON public.company_usage_events;
CREATE POLICY company_usage_events_select ON public.company_usage_events FOR SELECT
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id());
CREATE POLICY company_usage_events_insert ON public.company_usage_events FOR INSERT
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  );
CREATE POLICY company_usage_events_update ON public.company_usage_events FOR UPDATE
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  );
CREATE POLICY company_usage_events_delete ON public.company_usage_events FOR DELETE
  USING (public.is_trusted_platform_admin());

-- company_usage_periods
DROP POLICY IF EXISTS company_usage_periods_isolation ON public.company_usage_periods;
DROP POLICY IF EXISTS company_usage_periods_select ON public.company_usage_periods;
DROP POLICY IF EXISTS company_usage_periods_insert ON public.company_usage_periods;
DROP POLICY IF EXISTS company_usage_periods_update ON public.company_usage_periods;
DROP POLICY IF EXISTS company_usage_periods_delete ON public.company_usage_periods;
CREATE POLICY company_usage_periods_select ON public.company_usage_periods FOR SELECT
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id());
CREATE POLICY company_usage_periods_insert ON public.company_usage_periods FOR INSERT
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  );
CREATE POLICY company_usage_periods_update ON public.company_usage_periods FOR UPDATE
  USING (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  );
CREATE POLICY company_usage_periods_delete ON public.company_usage_periods FOR DELETE
  USING (public.is_trusted_platform_admin());

-- usage_alert_dispatches
DROP POLICY IF EXISTS usage_alert_dispatches_isolation ON public.usage_alert_dispatches;
DROP POLICY IF EXISTS usage_alert_dispatches_select ON public.usage_alert_dispatches;
DROP POLICY IF EXISTS usage_alert_dispatches_insert ON public.usage_alert_dispatches;
DROP POLICY IF EXISTS usage_alert_dispatches_update ON public.usage_alert_dispatches;
DROP POLICY IF EXISTS usage_alert_dispatches_delete ON public.usage_alert_dispatches;
CREATE POLICY usage_alert_dispatches_select ON public.usage_alert_dispatches FOR SELECT
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id());
CREATE POLICY usage_alert_dispatches_insert ON public.usage_alert_dispatches FOR INSERT
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') AND account_id = public.current_account_id())
  );
CREATE POLICY usage_alert_dispatches_update ON public.usage_alert_dispatches FOR UPDATE
  USING (public.is_trusted_platform_admin()) WITH CHECK (public.is_trusted_platform_admin());
CREATE POLICY usage_alert_dispatches_delete ON public.usage_alert_dispatches FOR DELETE
  USING (public.is_trusted_platform_admin());

-- company_renewal_requests
DROP POLICY IF EXISTS company_renewal_requests_isolation ON public.company_renewal_requests;
DROP POLICY IF EXISTS company_renewal_requests_select ON public.company_renewal_requests;
DROP POLICY IF EXISTS company_renewal_requests_insert ON public.company_renewal_requests;
DROP POLICY IF EXISTS company_renewal_requests_update ON public.company_renewal_requests;
DROP POLICY IF EXISTS company_renewal_requests_delete ON public.company_renewal_requests;
CREATE POLICY company_renewal_requests_select ON public.company_renewal_requests FOR SELECT
  USING (public.is_trusted_platform_admin() OR account_id = public.current_account_id());
CREATE POLICY company_renewal_requests_insert ON public.company_renewal_requests FOR INSERT
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR (
      account_id = public.current_account_id()
      AND status = 'pending'
      AND requested_by_user_id = public.current_user_id()
    )
  );
CREATE POLICY company_renewal_requests_update ON public.company_renewal_requests FOR UPDATE
  USING (public.is_trusted_platform_admin()) WITH CHECK (public.is_trusted_platform_admin());
CREATE POLICY company_renewal_requests_delete ON public.company_renewal_requests FOR DELETE
  USING (public.is_trusted_platform_admin());

CREATE OR REPLACE FUNCTION public.enforce_quota_reservations_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF public.is_trusted_platform_admin()
     OR current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres') THEN
    RETURN NEW;
  END IF;

  IF NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.resource_key IS DISTINCT FROM OLD.resource_key
     OR NEW.amount IS DISTINCT FROM OLD.amount THEN
    RAISE EXCEPTION 'Cannot alter protected quota reservation identity or amount'
      USING ERRCODE = '42501';
  END IF;

  IF OLD.status <> 'reserved' OR NEW.status NOT IN ('committed', 'released', 'expired') THEN
    RAISE EXCEPTION 'Invalid quota reservation status transition'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_company_quota_reservations_guard ON public.company_quota_reservations;
CREATE TRIGGER trg_company_quota_reservations_guard
  BEFORE UPDATE ON public.company_quota_reservations
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_quota_reservations_guard();

-- ---------------------------------------------------------------------------
-- 3. S05/S06/S07: Restrict legacy SECURITY DEFINER functions
--    Ensure forced RLS on whatsapp_config is satisfied via app.webhook_lookup_fn
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lookup_whatsapp_config_for_webhook(p_provider_key text, p_external_id text)
RETURNS TABLE(id uuid, account_id uuid, user_id uuid, provider_key text, waba_id text, access_token text, is_active boolean, connection_state text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_external_id IS NULL OR length(btrim(p_external_id)) = 0 THEN
    RETURN;
  END IF;

  PERFORM set_config('app.webhook_lookup_fn', '1', true);
  RETURN QUERY
  SELECT
    wc.id,
    wc.account_id,
    wc.user_id,
    wc.provider_key,
    wc.waba_id,
    wc.access_token,
    COALESCE(wc.is_active, true) AS is_active,
    COALESCE(wc.connection_state, 'connected') AS connection_state
  FROM public.whatsapp_config wc
  WHERE (p_provider_key IS NULL OR wc.provider_key = btrim(p_provider_key))
    AND (wc.phone_number_id = btrim(p_external_id) OR wc.display_phone_number = btrim(p_external_id))
  ORDER BY COALESCE(wc.is_active, true) DESC, wc.updated_at DESC
  LIMIT 1;
  PERFORM set_config('app.webhook_lookup_fn', '0', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.check_whatsapp_phone_owner(p_phone_number_id text)
RETURNS TABLE(id uuid, account_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_phone_number_id IS NULL OR length(btrim(p_phone_number_id)) = 0 THEN
    RETURN;
  END IF;

  PERFORM set_config('app.webhook_lookup_fn', '1', true);
  RETURN QUERY
  SELECT wc.id, wc.account_id
  FROM public.whatsapp_config wc
  WHERE wc.phone_number_id = btrim(p_phone_number_id)
  LIMIT 1;
  PERFORM set_config('app.webhook_lookup_fn', '0', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.deauthorize_meta_user_connections(p_meta_user_id text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_trimmed TEXT := btrim(COALESCE(p_meta_user_id, ''));
  v_count INTEGER := 0;
  v_rec RECORD;
  v_prev_acct TEXT := COALESCE(current_setting('app.account_id', true), '');
BEGIN
  IF v_trimmed = '' THEN
    RETURN 0;
  END IF;

  PERFORM set_config('app.webhook_lookup_fn', '1', true);
  FOR v_rec IN
    UPDATE public.whatsapp_config
    SET is_active = false,
        status = 'disconnected',
        connection_state = 'disconnected',
        last_health_error = 'Meta app authorization was revoked by the user.',
        last_health_check_at = now(),
        updated_at = now()
    WHERE meta_user_id = v_trimmed
      AND connection_method IN ('embedded_signup', 'coexistence')
      AND (is_active = true OR connection_state <> 'disconnected')
    RETURNING id, account_id, phone_number_id, waba_id
  LOOP
    v_count := v_count + 1;
    PERFORM set_config('app.account_id', v_rec.account_id::text, true);
    INSERT INTO public.whatsapp_config_audit_logs (
      account_id,
      whatsapp_config_id,
      actor_user_id,
      action,
      details
    ) VALUES (
      v_rec.account_id,
      v_rec.id,
      NULL,
      'meta_deauthorized',
      jsonb_build_object(
        'phone_number_id', v_rec.phone_number_id,
        'waba_id', v_rec.waba_id,
        'source', 'meta_deauthorize_callback'
      )
    );
  END LOOP;
  PERFORM set_config('app.account_id', v_prev_acct, true);
  PERFORM set_config('app.webhook_lookup_fn', '0', true);

  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_meta_data_deletion_request(
  p_confirmation_code text,
  p_meta_user_id text,
  p_status text DEFAULT 'pending',
  p_details jsonb DEFAULT '{}'::jsonb
)
RETURNS TABLE(confirmation_code text, status text, created_at timestamp with time zone, completed_at timestamp with time zone)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_existing RECORD;
BEGIN
  IF p_confirmation_code IS NULL OR length(trim(p_confirmation_code)) < 8 OR length(trim(p_confirmation_code)) > 128 THEN
    RAISE EXCEPTION 'Invalid confirmation_code' USING ERRCODE = '22023';
  END IF;
  IF p_meta_user_id IS NULL OR length(trim(p_meta_user_id)) = 0 OR length(trim(p_meta_user_id)) > 128 THEN
    RAISE EXCEPTION 'Invalid meta_user_id' USING ERRCODE = '22023';
  END IF;
  IF p_status NOT IN ('pending', 'completed', 'failed') THEN
    RAISE EXCEPTION 'Invalid deletion status' USING ERRCODE = '22023';
  END IF;
  IF p_details IS NOT NULL AND pg_column_size(p_details) > 16384 THEN
    RAISE EXCEPTION 'Deletion details payload exceeds size limit' USING ERRCODE = '22023';
  END IF;

  SELECT r.meta_user_id, r.status INTO v_existing
  FROM public.meta_data_deletion_requests r
  WHERE r.confirmation_code = trim(p_confirmation_code)
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.meta_user_id <> trim(p_meta_user_id) THEN
      RAISE EXCEPTION 'Confirmation code belongs to a different Meta user' USING ERRCODE = '42501';
    END IF;
    IF v_existing.status = 'completed' AND p_status <> 'completed' THEN
      RAISE EXCEPTION 'Cannot transition a completed data deletion request back to %', p_status USING ERRCODE = '42501';
    END IF;
    IF v_existing.status = 'completed' AND p_status = 'completed' THEN
      -- Idempotent return without overwriting completed record
      RETURN QUERY
      SELECT r.confirmation_code, r.status, r.created_at, r.completed_at
      FROM public.meta_data_deletion_requests r
      WHERE r.confirmation_code = trim(p_confirmation_code);
      RETURN;
    END IF;
  END IF;

  RETURN QUERY
  INSERT INTO public.meta_data_deletion_requests (
    confirmation_code, meta_user_id, status, details, completed_at
  )
  VALUES (
    trim(p_confirmation_code),
    trim(p_meta_user_id),
    p_status,
    COALESCE(p_details, '{}'::jsonb),
    CASE WHEN p_status IN ('completed', 'failed') THEN NOW() ELSE NULL END
  )
  ON CONFLICT (confirmation_code) DO UPDATE SET
    status = EXCLUDED.status,
    details = COALESCE(public.meta_data_deletion_requests.details, '{}'::jsonb) || EXCLUDED.details,
    completed_at = CASE
      WHEN EXCLUDED.status IN ('completed', 'failed') THEN COALESCE(public.meta_data_deletion_requests.completed_at, NOW())
      ELSE public.meta_data_deletion_requests.completed_at
    END
  RETURNING
    meta_data_deletion_requests.confirmation_code,
    meta_data_deletion_requests.status,
    meta_data_deletion_requests.created_at,
    meta_data_deletion_requests.completed_at;
END;
$$;

REVOKE ALL ON FUNCTION public.lookup_whatsapp_config_for_webhook(text, text)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_worker, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.lookup_whatsapp_config_for_webhook(text, text)
  TO businzcalls_webhook, businzcalls_migrator;

REVOKE ALL ON FUNCTION public.check_whatsapp_phone_owner(text)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_worker, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.check_whatsapp_phone_owner(text)
  TO businzcalls_webhook, businzcalls_migrator;

REVOKE ALL ON FUNCTION public.deauthorize_meta_user_connections(text)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_worker, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.deauthorize_meta_user_connections(text)
  TO businzcalls_webhook, businzcalls_migrator;

REVOKE ALL ON FUNCTION public.record_meta_data_deletion_request(text, text, text, jsonb)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_worker, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.record_meta_data_deletion_request(text, text, text, jsonb)
  TO businzcalls_webhook, businzcalls_migrator;

REVOKE ALL ON FUNCTION public.get_meta_data_deletion_status(text)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_worker, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.get_meta_data_deletion_status(text)
  TO businzcalls_webhook, businzcalls_migrator;

-- Narrowly scoped trusted Meta data deletion workflow (replaces broad webhook table writes)
CREATE OR REPLACE FUNCTION public.execute_meta_data_deletion(
  p_confirmation_code text,
  p_meta_user_id text
)
RETURNS TABLE(
  confirmation_code text,
  status text,
  deauthorized_connections integer,
  cleared_configs integer,
  deleted_onboarding_sessions integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_code text := trim(COALESCE(p_confirmation_code, ''));
  v_meta_uid text := trim(COALESCE(p_meta_user_id, ''));
  v_deauth integer := 0;
  v_cleared integer := 0;
  v_sessions integer := 0;
  v_cleared_ids uuid[];
  v_rec RECORD;
BEGIN
  PERFORM * FROM public.record_meta_data_deletion_request(
    v_code,
    v_meta_uid,
    'pending',
    jsonb_build_object('source', 'meta_signed_request')
  );

  v_deauth := public.deauthorize_meta_user_connections(v_meta_uid);

  PERFORM set_config('app.webhook_lookup_fn', '1', true);
  WITH cleared AS (
    UPDATE public.whatsapp_config
    SET access_token = '',
        is_active = false,
        status = 'disconnected',
        connection_state = 'disconnected',
        meta_user_id = 'deleted:' || v_code,
        updated_at = NOW()
    WHERE meta_user_id = v_meta_uid
    RETURNING id
  )
  SELECT array_agg(id), count(*)::integer INTO v_cleared_ids, v_cleared FROM cleared;

  IF v_cleared_ids IS NOT NULL AND array_length(v_cleared_ids, 1) > 0 THEN
    DELETE FROM public.whatsapp_onboarding_sessions
    WHERE whatsapp_config_id = ANY(v_cleared_ids);
    GET DIAGNOSTICS v_sessions = ROW_COUNT;
  END IF;
  PERFORM set_config('app.webhook_lookup_fn', '0', true);

  SELECT r.confirmation_code, r.status INTO v_rec
  FROM public.record_meta_data_deletion_request(
    v_code,
    v_meta_uid,
    'completed',
    jsonb_build_object(
      'source', 'meta_signed_request',
      'deauthorizedConnections', v_deauth,
      'clearedConfigs', v_cleared,
      'deletedOnboardingSessions', v_sessions,
      'processedAt', now()
    )
  ) r;

  RETURN QUERY SELECT v_rec.confirmation_code, v_rec.status, v_deauth, v_cleared, v_sessions;
END;
$$;

REVOKE ALL ON FUNCTION public.execute_meta_data_deletion(text, text)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_worker, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.execute_meta_data_deletion(text, text)
  TO businzcalls_webhook, businzcalls_migrator;

-- Revoke direct webhook write permissions on whatsapp_config / onboarding_sessions (narrowly scoped functions handle writes)
REVOKE INSERT, UPDATE, DELETE ON TABLE public.whatsapp_config, public.whatsapp_onboarding_sessions
  FROM businzcalls_webhook;

-- ---------------------------------------------------------------------------
-- 4. S10: AI Reservation & Reconciliation Accounting
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_quota_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID REFERENCES public.accounts(id) ON DELETE CASCADE,
  quota_key TEXT NOT NULL,
  window_minute TIMESTAMPTZ NOT NULL,
  estimated_tokens INTEGER NOT NULL CHECK (estimated_tokens >= 0 AND estimated_tokens <= 1000000),
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'reconciled', 'released')),
  actual_tokens INTEGER,
  delta_tokens INTEGER,
  idempotency_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reconciled_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ai_quota_reservations_lookup
  ON public.ai_quota_reservations (quota_key, window_minute, status);

ALTER TABLE public.ai_quota_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_quota_reservations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_quota_reservations_isolation ON public.ai_quota_reservations;
CREATE POLICY ai_quota_reservations_isolation ON public.ai_quota_reservations
  USING (
    public.is_trusted_platform_admin()
    OR current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres')
  )
  WITH CHECK (
    public.is_trusted_platform_admin()
    OR current_user IN ('businzcalls_worker', 'businzcalls_migrator', 'postgres')
  );

REVOKE ALL ON TABLE public.ai_quota_reservations FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_webhook, businzcalls_admin;
GRANT SELECT, INSERT, UPDATE ON TABLE public.ai_quota_reservations TO businzcalls_worker;

DROP FUNCTION IF EXISTS public.reserve_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER);
CREATE OR REPLACE FUNCTION public.reserve_ai_provider_quota(
  p_quota_key TEXT,
  p_window_minute TIMESTAMPTZ,
  p_estimated_tokens INTEGER,
  p_account_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS TABLE (
  reservation_id UUID,
  request_count INTEGER,
  reserved_tokens INTEGER,
  window_minute TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_existing RECORD;
  v_res_id UUID;
  v_req INTEGER;
  v_tok INTEGER;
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

  IF p_idempotency_key IS NOT NULL AND trim(p_idempotency_key) <> '' THEN
    SELECT r.id, r.account_id, r.quota_key, r.window_minute, r.estimated_tokens, r.status,
           w.request_count, w.reserved_tokens
    INTO v_existing
    FROM public.ai_quota_reservations r
    JOIN public.ai_provider_quota_windows w
      ON w.quota_key = r.quota_key AND w.window_minute = r.window_minute
    WHERE r.idempotency_key = p_idempotency_key
    FOR UPDATE OF r;

    IF FOUND THEN
      IF v_existing.account_id IS DISTINCT FROM p_account_id
         OR v_existing.quota_key IS DISTINCT FROM p_quota_key
         OR v_existing.estimated_tokens IS DISTINCT FROM p_estimated_tokens THEN
        PERFORM set_config('app.ai_quota_fn', '0', true);
        RAISE EXCEPTION 'Conflicting reservation payload for idempotency_key' USING ERRCODE = '22023';
      END IF;
      IF v_existing.status IN ('released', 'reconciled') THEN
        PERFORM set_config('app.ai_quota_fn', '0', true);
        RAISE EXCEPTION 'Cannot reuse % AI quota reservation', v_existing.status USING ERRCODE = '22023';
      END IF;
      PERFORM set_config('app.ai_quota_fn', '0', true);
      RETURN QUERY SELECT v_existing.id, v_existing.request_count, v_existing.reserved_tokens, v_existing.window_minute;
      RETURN;
    END IF;
  END IF;

  INSERT INTO public.ai_provider_quota_windows (quota_key, window_minute, request_count, reserved_tokens)
  VALUES (p_quota_key, p_window_minute, 1, p_estimated_tokens)
  ON CONFLICT (quota_key, window_minute) DO UPDATE SET
    request_count = public.ai_provider_quota_windows.request_count + 1,
    reserved_tokens = public.ai_provider_quota_windows.reserved_tokens + EXCLUDED.reserved_tokens
  RETURNING
    public.ai_provider_quota_windows.request_count,
    public.ai_provider_quota_windows.reserved_tokens
  INTO v_req, v_tok;

  INSERT INTO public.ai_quota_reservations (
    account_id, quota_key, window_minute, estimated_tokens, status, idempotency_key
  )
  VALUES (
    p_account_id,
    p_quota_key,
    p_window_minute,
    p_estimated_tokens,
    'reserved',
    NULLIF(trim(COALESCE(p_idempotency_key, '')), '')
  )
  RETURNING id INTO v_res_id;

  PERFORM set_config('app.ai_quota_fn', '0', true);
  RETURN QUERY SELECT v_res_id, v_req, v_tok, p_window_minute;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_ai_provider_quota(
  p_reservation_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_res RECORD;
BEGIN
  IF p_reservation_id IS NULL THEN
    RETURN false;
  END IF;

  PERFORM set_config('app.ai_quota_fn', '1', true);
  SELECT id, quota_key, window_minute, estimated_tokens, status INTO v_res
  FROM public.ai_quota_reservations
  WHERE id = p_reservation_id
  FOR UPDATE;

  IF NOT FOUND OR v_res.status <> 'reserved' THEN
    PERFORM set_config('app.ai_quota_fn', '0', true);
    RETURN false;
  END IF;

  UPDATE public.ai_quota_reservations
  SET status = 'released', reconciled_at = now()
  WHERE id = v_res.id;

  UPDATE public.ai_provider_quota_windows
  SET request_count = GREATEST(0, request_count - 1),
      reserved_tokens = GREATEST(0, reserved_tokens - v_res.estimated_tokens)
  WHERE quota_key = v_res.quota_key AND window_minute = v_res.window_minute;

  PERFORM set_config('app.ai_quota_fn', '0', true);
  RETURN true;
END;
$$;

DROP FUNCTION IF EXISTS public.reconcile_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER, INTEGER, TEXT);
CREATE OR REPLACE FUNCTION public.reconcile_ai_provider_quota(
  p_quota_key TEXT,
  p_window_minute TIMESTAMPTZ,
  p_actual_tokens INTEGER,
  p_idempotency_key TEXT,
  p_reservation_id UUID,
  p_account_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_existing_rec RECORD;
  v_res RECORD;
  v_win RECORD;
  v_delta_tokens INTEGER;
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
  IF p_idempotency_key IS NULL OR trim(p_idempotency_key) = '' OR length(p_idempotency_key) > 256 THEN
    RAISE EXCEPTION 'Invalid reconciliation idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF p_reservation_id IS NULL THEN
    RAISE EXCEPTION 'Reservation identity is required for reconciliation' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('app.ai_quota_fn', '1', true);

  -- 1. Check existing reconciliation idempotency record
  SELECT quota_key, window_minute, actual_tokens
  INTO v_existing_rec
  FROM public.ai_quota_reconciliations
  WHERE idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing_rec.quota_key IS DISTINCT FROM p_quota_key
       OR v_existing_rec.window_minute IS DISTINCT FROM p_window_minute
       OR v_existing_rec.actual_tokens IS DISTINCT FROM p_actual_tokens THEN
      PERFORM set_config('app.ai_quota_fn', '0', true);
      RAISE EXCEPTION 'Conflicting reconciliation payload for idempotency_key'
        USING ERRCODE = '22023';
    END IF;
    PERFORM set_config('app.ai_quota_fn', '0', true);
    RETURN false;
  END IF;

  -- 2. Verify matching active reservation and derive delta from stored estimated_tokens
  SELECT id, account_id, estimated_tokens, status INTO v_res
  FROM public.ai_quota_reservations
  WHERE id = p_reservation_id
    AND quota_key = p_quota_key
    AND window_minute = p_window_minute
    AND (p_account_id IS NULL OR account_id = p_account_id)
  FOR UPDATE;

  IF NOT FOUND OR v_res.status <> 'reserved' THEN
    PERFORM set_config('app.ai_quota_fn', '0', true);
    RETURN false;
  END IF;

  v_delta_tokens := p_actual_tokens - v_res.estimated_tokens;

  SELECT quota_key, window_minute INTO v_win
  FROM public.ai_provider_quota_windows
  WHERE quota_key = p_quota_key AND window_minute = p_window_minute
  FOR UPDATE;

  IF NOT FOUND THEN
    PERFORM set_config('app.ai_quota_fn', '0', true);
    RETURN false;
  END IF;

  -- 3. Atomically record reconciliation and update window + reservation
  INSERT INTO public.ai_quota_reconciliations (
    idempotency_key, quota_key, window_minute, actual_tokens, delta_tokens
  )
  VALUES (
    p_idempotency_key, p_quota_key, p_window_minute, p_actual_tokens, v_delta_tokens
  );

  UPDATE public.ai_provider_quota_windows
  SET actual_tokens = actual_tokens + p_actual_tokens,
      reserved_tokens = GREATEST(0, reserved_tokens + v_delta_tokens)
  WHERE quota_key = p_quota_key AND window_minute = p_window_minute;

  UPDATE public.ai_quota_reservations
  SET status = 'reconciled',
      actual_tokens = p_actual_tokens,
      delta_tokens = v_delta_tokens,
      reconciled_at = now()
  WHERE id = p_reservation_id;

  PERFORM set_config('app.ai_quota_fn', '0', true);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER, UUID, TEXT)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_webhook, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.reserve_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER, UUID, TEXT)
  TO businzcalls_worker, businzcalls_migrator;

REVOKE ALL ON FUNCTION public.release_ai_provider_quota(UUID)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_webhook, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.release_ai_provider_quota(UUID)
  TO businzcalls_worker, businzcalls_migrator;

REVOKE ALL ON FUNCTION public.reconcile_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER, TEXT, UUID, UUID)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_webhook, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.reconcile_ai_provider_quota(TEXT, TIMESTAMPTZ, INTEGER, TEXT, UUID, UUID)
  TO businzcalls_worker, businzcalls_migrator;

-- ---------------------------------------------------------------------------
-- 5. S11: Harden persistent rate limiting (actual auth_rate_limits schema +
--    service-role-only + server bounds)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_persistent_rate_limit(
  p_bucket_key text,
  p_limit integer,
  p_window_ms integer
)
RETURNS TABLE(allowed boolean, remaining integer, reset_epoch_ms bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_window INTERVAL;
  v_reset_at TIMESTAMPTZ;
  v_count INTEGER;
  v_is_auth_bucket BOOLEAN;
BEGIN
  IF p_bucket_key IS NULL OR length(trim(p_bucket_key)) = 0 OR length(p_bucket_key) > 200 THEN
    RAISE EXCEPTION 'Invalid rate limit bucket key' USING ERRCODE = '22023';
  END IF;
  IF p_bucket_key !~ '^(admin-login|admin-mfa|admin-mfa-setup|admin-mfa-recover|native-forgot|native-reset|native-login|native-invite|webhook|api):[A-Za-z0-9._:@-]+$' THEN
    RAISE EXCEPTION 'Disallowed rate limit bucket prefix or format' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'Rate limit threshold out of bounds' USING ERRCODE = '22023';
  END IF;
  IF p_window_ms IS NULL OR p_window_ms < 1000 OR p_window_ms > 86400000 THEN
    RAISE EXCEPTION 'Rate limit window out of bounds' USING ERRCODE = '22023';
  END IF;

  v_is_auth_bucket := p_bucket_key ~ '^(admin-|native-)';
  IF v_is_auth_bucket AND (p_limit > 50 OR p_window_ms < 60000) THEN
    RAISE EXCEPTION 'Authentication rate limit policy bounds exceeded' USING ERRCODE = '22023';
  END IF;

  v_window := (p_window_ms || ' milliseconds')::interval;

  -- Bounded cleanup of expired buckets to prevent unbounded table growth
  DELETE FROM public.auth_rate_limits
  WHERE bucket_key IN (
    SELECT bucket_key FROM public.auth_rate_limits
    WHERE reset_at < v_now - INTERVAL '1 hour'
    LIMIT 50
  );

  INSERT INTO public.auth_rate_limits (bucket_key, attempt_count, window_started_at, reset_at)
  VALUES (
    p_bucket_key,
    1,
    v_now,
    v_now + v_window
  )
  ON CONFLICT (bucket_key) DO UPDATE SET
    attempt_count = CASE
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
  RETURNING attempt_count, reset_at INTO v_count, v_reset_at;

  allowed := v_count <= p_limit;
  remaining := GREATEST(0, p_limit - v_count);
  reset_epoch_ms := (EXTRACT(EPOCH FROM v_reset_at) * 1000)::bigint;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.check_persistent_rate_limit(text, integer, integer)
  FROM PUBLIC, businzcalls_app;
GRANT EXECUTE ON FUNCTION public.check_persistent_rate_limit(text, integer, integer)
  TO businzcalls_auth, businzcalls_admin, businzcalls_webhook, businzcalls_worker, businzcalls_migrator;

COMMIT;
