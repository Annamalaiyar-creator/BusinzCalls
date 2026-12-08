-- Phase M6: Platform Usage, Analytics, Cost Estimation & Monitoring
-- Additive, idempotent migration (RLS enforced, safe under NOSUPERUSER NOBYPASSRLS).

-- 1. Configurable AI Provider Pricing Metadata (versioned estimates)
CREATE TABLE IF NOT EXISTS public.ai_provider_pricing (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_price_per_1m NUMERIC(12, 6) NOT NULL DEFAULT 0,
  output_price_per_1m NUMERIC(12, 6) NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  pricing_version INTEGER NOT NULL DEFAULT 1,
  effective_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_by_admin_id UUID NULL REFERENCES public.platform_admins(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, model, pricing_version)
);

CREATE INDEX IF NOT EXISTS idx_ai_provider_pricing_lookup
  ON public.ai_provider_pricing (provider, model, is_active, effective_from DESC);

-- 2. Idempotent Quota & Platform Alert Dispatches
CREATE TABLE IF NOT EXISTS public.usage_alert_dispatches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_key TEXT NOT NULL CHECK (scope_key IN ('company', 'platform')),
  account_id UUID NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  alert_key TEXT NOT NULL,
  threshold_pct INTEGER NULL,
  severity TEXT NOT NULL DEFAULT 'warning' CHECK (severity IN ('info', 'warning', 'critical')),
  title TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  acknowledged_at TIMESTAMPTZ NULL,
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (scope_key, account_id, alert_key)
);

-- Handle NULL account_id uniqueness for platform-wide alerts
CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_alert_dispatches_platform_unique
  ON public.usage_alert_dispatches (scope_key, alert_key)
  WHERE account_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_usage_alert_dispatches_lookup
  ON public.usage_alert_dispatches (scope_key, dispatched_at DESC);

-- 3. Expand public.notifications.type CHECK constraint for quota alerts
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  FOR v_conname IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.notifications'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%type%'
  LOOP
    EXECUTE format('ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS %I', v_conname);
  END LOOP;
END $$;

ALTER TABLE public.notifications
  ADD CONSTRAINT notifications_type_check
    CHECK (
      type IN (
        'conversation_assigned',
        'trial_expiry_warning',
        'trial_expired',
        'grace_period_warning',
        'subscription_activated',
        'quota_alert'
      )
    );

-- 4. Bounded Monitoring Indexes
CREATE INDEX IF NOT EXISTS idx_messages_created_sender_status
  ON public.messages (created_at DESC, sender_type, status);

CREATE INDEX IF NOT EXISTS idx_ai_reply_logs_created_status
  ON public.ai_reply_logs (created_at DESC, reply_status);

CREATE INDEX IF NOT EXISTS idx_integration_sync_logs_acct_created
  ON public.integration_sync_logs (account_id, created_at DESC, status);

-- 5. Enable & Force RLS + Grants
ALTER TABLE public.ai_provider_pricing ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_provider_pricing FORCE ROW LEVEL SECURITY;
ALTER TABLE public.usage_alert_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_alert_dispatches FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS ai_provider_pricing_isolation ON public.ai_provider_pricing;
  CREATE POLICY ai_provider_pricing_isolation ON public.ai_provider_pricing
    USING (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR public.current_account_id() IS NOT NULL
    )
    WITH CHECK (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
    );

  DROP POLICY IF EXISTS usage_alert_dispatches_isolation ON public.usage_alert_dispatches;
  CREATE POLICY usage_alert_dispatches_isolation ON public.usage_alert_dispatches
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
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_provider_pricing TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.usage_alert_dispatches TO businzcalls_app;
  END IF;
END $$;
