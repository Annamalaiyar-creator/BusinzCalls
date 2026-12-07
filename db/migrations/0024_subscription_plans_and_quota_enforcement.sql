-- Phase M4: Dynamic Subscription Plans, Plan Versioning & Quota Enforcement
-- Additive, idempotent migration (RLS enforced, safe under NOSUPERUSER NOBYPASSRLS).

-- 1. Subscription Plans
CREATE TABLE IF NOT EXISTS public.subscription_plans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NULL,
  plan_type TEXT NOT NULL DEFAULT 'commercial'
    CHECK (plan_type IN ('commercial', 'trial', 'enterprise', 'complimentary', 'internal', 'legacy')),
  currency TEXT NOT NULL DEFAULT 'INR',
  price_monthly NUMERIC(12, 2) NULL,
  price_quarterly NUMERIC(12, 2) NULL,
  price_annual NUMERIC(12, 2) NULL,
  custom_duration_days INTEGER NULL CHECK (custom_duration_days IS NULL OR custom_duration_days > 0),
  trial_days INTEGER NULL CHECK (trial_days IS NULL OR trial_days > 0),
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  archived_at TIMESTAMPTZ NULL,
  current_version_id UUID NULL,
  created_by_admin_id UUID NULL REFERENCES public.platform_admins(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Immutable Plan Versions
CREATE TABLE IF NOT EXISTS public.subscription_plan_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id UUID NOT NULL REFERENCES public.subscription_plans(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  limits JSONB NOT NULL DEFAULT '{}'::jsonb,
  features JSONB NOT NULL DEFAULT '{}'::jsonb,
  change_notes TEXT NULL,
  created_by_admin_id UUID NULL REFERENCES public.platform_admins(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (plan_id, version_number)
);

-- 3. Company Plan Assignments (with optional scheduled downgrade/change at next renewal)
CREATE TABLE IF NOT EXISTS public.company_plan_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL UNIQUE REFERENCES public.accounts(id) ON DELETE CASCADE,
  plan_id UUID NOT NULL REFERENCES public.subscription_plans(id) ON DELETE RESTRICT,
  plan_version_id UUID NOT NULL REFERENCES public.subscription_plan_versions(id) ON DELETE RESTRICT,
  pending_plan_id UUID NULL REFERENCES public.subscription_plans(id) ON DELETE SET NULL,
  pending_plan_version_id UUID NULL REFERENCES public.subscription_plan_versions(id) ON DELETE SET NULL,
  pending_effective_at TIMESTAMPTZ NULL,
  entitlement_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  assigned_by_admin_id UUID NULL REFERENCES public.platform_admins(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. Company-Specific Entitlement Overrides
CREATE TABLE IF NOT EXISTS public.company_entitlement_overrides (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL UNIQUE REFERENCES public.accounts(id) ON DELETE CASCADE,
  limit_overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
  feature_overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by_admin_id UUID NULL REFERENCES public.platform_admins(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 5. Billing-Period Usage Tracking (UTC subscription-aligned periods)
CREATE TABLE IF NOT EXISTS public.company_usage_periods (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  ai_requests_used INTEGER NOT NULL DEFAULT 0,
  ai_requests_reserved INTEGER NOT NULL DEFAULT 0,
  ai_input_tokens_used BIGINT NOT NULL DEFAULT 0,
  ai_output_tokens_used BIGINT NOT NULL DEFAULT 0,
  ai_tokens_reserved BIGINT NOT NULL DEFAULT 0,
  broadcast_recipients_used INTEGER NOT NULL DEFAULT 0,
  broadcast_recipients_reserved INTEGER NOT NULL DEFAULT 0,
  api_requests_used INTEGER NOT NULL DEFAULT 0,
  crm_operations_used INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, period_start)
);

CREATE INDEX IF NOT EXISTS idx_company_usage_periods_lookup
  ON public.company_usage_periods (account_id, period_start DESC, period_end DESC);

-- 6. Persistent Usage Events with Idempotency Keys
CREATE TABLE IF NOT EXISTS public.company_usage_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  period_id UUID NOT NULL REFERENCES public.company_usage_periods(id) ON DELETE CASCADE,
  metric_key TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved', 'committed', 'released', 'unknown')),
  reserved_amount BIGINT NOT NULL DEFAULT 0,
  committed_amount BIGINT NOT NULL DEFAULT 0,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, idempotency_key)
);

-- 7. Concurrent Resource Quota Reservations (for onboarding, invitations, uploads)
CREATE TABLE IF NOT EXISTS public.company_quota_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  resource_key TEXT NOT NULL,
  idempotency_key TEXT NULL,
  amount INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved', 'committed', 'released', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_company_quota_reservations_active
  ON public.company_quota_reservations (account_id, resource_key, status, expires_at);

-- 8. Administrative Entitlement History
CREATE TABLE IF NOT EXISTS public.company_entitlement_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  admin_id UUID NULL REFERENCES public.platform_admins(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  reason TEXT NOT NULL,
  previous_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  new_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_company_entitlement_history_account
  ON public.company_entitlement_history (account_id, created_at DESC);

-- 9. Enable & Force RLS on all new tables
ALTER TABLE public.subscription_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_plans FORCE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_plan_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_plan_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.company_plan_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_plan_assignments FORCE ROW LEVEL SECURITY;
ALTER TABLE public.company_entitlement_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_entitlement_overrides FORCE ROW LEVEL SECURITY;
ALTER TABLE public.company_usage_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_usage_periods FORCE ROW LEVEL SECURITY;
ALTER TABLE public.company_usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_usage_events FORCE ROW LEVEL SECURITY;
ALTER TABLE public.company_quota_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_quota_reservations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.company_entitlement_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_entitlement_history FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  -- Plans & versions: readable by platform admins and workspace queries, writable only by platform admin context
  DROP POLICY IF EXISTS subscription_plans_isolation ON public.subscription_plans;
  CREATE POLICY subscription_plans_isolation ON public.subscription_plans
    USING (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR public.current_account_id() IS NOT NULL
    )
    WITH CHECK (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
    );

  DROP POLICY IF EXISTS subscription_plan_versions_isolation ON public.subscription_plan_versions;
  CREATE POLICY subscription_plan_versions_isolation ON public.subscription_plan_versions
    USING (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR public.current_account_id() IS NOT NULL
    )
    WITH CHECK (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
    );

  DROP POLICY IF EXISTS company_plan_assignments_isolation ON public.company_plan_assignments;
  CREATE POLICY company_plan_assignments_isolation ON public.company_plan_assignments
    USING (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR account_id = public.current_account_id()
    )
    WITH CHECK (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
    );

  DROP POLICY IF EXISTS company_entitlement_overrides_isolation ON public.company_entitlement_overrides;
  CREATE POLICY company_entitlement_overrides_isolation ON public.company_entitlement_overrides
    USING (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR account_id = public.current_account_id()
    )
    WITH CHECK (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
    );

  DROP POLICY IF EXISTS company_usage_periods_isolation ON public.company_usage_periods;
  CREATE POLICY company_usage_periods_isolation ON public.company_usage_periods
    USING (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR account_id = public.current_account_id()
    )
    WITH CHECK (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR account_id = public.current_account_id()
    );

  DROP POLICY IF EXISTS company_usage_events_isolation ON public.company_usage_events;
  CREATE POLICY company_usage_events_isolation ON public.company_usage_events
    USING (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR account_id = public.current_account_id()
    )
    WITH CHECK (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR account_id = public.current_account_id()
    );

  DROP POLICY IF EXISTS company_quota_reservations_isolation ON public.company_quota_reservations;
  CREATE POLICY company_quota_reservations_isolation ON public.company_quota_reservations
    USING (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR account_id = public.current_account_id()
    )
    WITH CHECK (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR account_id = public.current_account_id()
    );

  DROP POLICY IF EXISTS company_entitlement_history_isolation ON public.company_entitlement_history;
  CREATE POLICY company_entitlement_history_isolation ON public.company_entitlement_history
    USING (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR account_id = public.current_account_id()
    )
    WITH CHECK (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
    );

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.subscription_plans TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.subscription_plan_versions TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_plan_assignments TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_entitlement_overrides TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_usage_periods TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_usage_events TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_quota_reservations TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_entitlement_history TO businzcalls_app;
  END IF;
END $$;

-- 10. Legacy / Internal Entitlement Backfill for Existing Companies
-- Ensures pre-M4 active companies retain their authorized access without
-- hardcoding commercial packages or altering existing automation settings.
DO $$
DECLARE
  v_legacy_plan_id UUID;
  v_legacy_version_id UUID;
  v_limits JSONB := '{
    "employees": {"mode": "unlimited", "limit": null},
    "admins": {"mode": "unlimited", "limit": null},
    "managers": {"mode": "unlimited", "limit": null},
    "whatsapp_accounts": {"mode": "unlimited", "limit": null},
    "ai_agents": {"mode": "unlimited", "limit": null},
    "ai_requests": {"mode": "unlimited", "limit": null},
    "ai_tokens": {"mode": "unlimited", "limit": null},
    "crm_integrations": {"mode": "unlimited", "limit": null},
    "api_keys": {"mode": "unlimited", "limit": null},
    "mcp_connections": {"mode": "unlimited", "limit": null},
    "broadcast_recipients": {"mode": "unlimited", "limit": null},
    "storage_mb": {"mode": "unlimited", "limit": null}
  }'::jsonb;
  v_features JSONB := '{
    "shared_inbox": true,
    "whatsapp_coexistence": true,
    "ai_agents": true,
    "ai_auto_replies": true,
    "human_takeover": true,
    "crm_integrations": true,
    "mcp_integrations": true,
    "public_api": true,
    "voice_calling": true,
    "broadcasts": true,
    "workflow_automation": true,
    "lead_automation": true,
    "quotation_automation": true,
    "knowledge_base": true,
    "advanced_analytics": true,
    "data_export": true,
    "custom_permissions": true
  }'::jsonb;
  v_acct RECORD;
  v_ov_limits JSONB;
BEGIN
  PERFORM set_config('app.platform_admin_context', '1', true);

  INSERT INTO public.subscription_plans (
    code, name, description, plan_type, is_active, display_order
  ) VALUES (
    'legacy_unrestricted',
    'Legacy / Internal Entitlement',
    'System compatibility plan preserving existing pre-M4 customer and internal company access.',
    'legacy',
    false,
    999
  )
  ON CONFLICT (code) DO NOTHING;

  SELECT id INTO v_legacy_plan_id
  FROM public.subscription_plans
  WHERE code = 'legacy_unrestricted'
  LIMIT 1;

  SELECT id INTO v_legacy_version_id
  FROM public.subscription_plan_versions
  WHERE plan_id = v_legacy_plan_id AND version_number = 1
  LIMIT 1;

  IF v_legacy_version_id IS NULL THEN
    INSERT INTO public.subscription_plan_versions (
      plan_id, version_number, limits, features, change_notes
    ) VALUES (
      v_legacy_plan_id, 1, v_limits, v_features, 'Initial legacy compatibility snapshot'
    )
    RETURNING id INTO v_legacy_version_id;

    UPDATE public.subscription_plans
    SET current_version_id = v_legacy_version_id
    WHERE id = v_legacy_plan_id;
  END IF;

  FOR v_acct IN
    SELECT id, configured_limits, enabled_features
    FROM public.accounts
    WHERE NOT EXISTS (
      SELECT 1 FROM public.company_plan_assignments cpa WHERE cpa.account_id = accounts.id
    )
  LOOP
    INSERT INTO public.company_plan_assignments (
      account_id, plan_id, plan_version_id, entitlement_snapshot
    ) VALUES (
      v_acct.id,
      v_legacy_plan_id,
      v_legacy_version_id,
      jsonb_build_object('limits', v_limits, 'features', v_features, 'planCode', 'legacy_unrestricted', 'version', 1)
    )
    ON CONFLICT (account_id) DO NOTHING;

    -- Carry forward any explicit Phase M2/M3 configured_limits as company overrides
    v_ov_limits := '{}'::jsonb;
    IF (v_acct.configured_limits->>'employee_limit') IS NOT NULL THEN
      v_ov_limits := v_ov_limits || jsonb_build_object('employees', jsonb_build_object('mode', 'limited', 'limit', (v_acct.configured_limits->>'employee_limit')::int));
    END IF;
    IF (v_acct.configured_limits->>'whatsapp_account_limit') IS NOT NULL THEN
      v_ov_limits := v_ov_limits || jsonb_build_object('whatsapp_accounts', jsonb_build_object('mode', 'limited', 'limit', (v_acct.configured_limits->>'whatsapp_account_limit')::int));
    END IF;
    IF (v_acct.configured_limits->>'ai_agent_limit') IS NOT NULL THEN
      v_ov_limits := v_ov_limits || jsonb_build_object('ai_agents', jsonb_build_object('mode', 'limited', 'limit', (v_acct.configured_limits->>'ai_agent_limit')::int));
    END IF;
    IF (v_acct.configured_limits->>'ai_request_limit') IS NOT NULL THEN
      v_ov_limits := v_ov_limits || jsonb_build_object('ai_requests', jsonb_build_object('mode', 'limited', 'limit', (v_acct.configured_limits->>'ai_request_limit')::int));
    END IF;
    IF (v_acct.configured_limits->>'crm_integration_limit') IS NOT NULL THEN
      v_ov_limits := v_ov_limits || jsonb_build_object('crm_integrations', jsonb_build_object('mode', 'limited', 'limit', (v_acct.configured_limits->>'crm_integration_limit')::int));
    END IF;
    IF (v_acct.configured_limits->>'storage_limit_mb') IS NOT NULL THEN
      v_ov_limits := v_ov_limits || jsonb_build_object('storage_mb', jsonb_build_object('mode', 'limited', 'limit', (v_acct.configured_limits->>'storage_limit_mb')::int));
    END IF;

    IF v_ov_limits <> '{}'::jsonb THEN
      INSERT INTO public.company_entitlement_overrides (account_id, limit_overrides)
      VALUES (v_acct.id, v_ov_limits)
      ON CONFLICT (account_id) DO NOTHING;
    END IF;
  END LOOP;
END $$;
