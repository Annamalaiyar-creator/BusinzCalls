-- Phase M3: Trial Management & Subscription Lifecycle
-- Additive, idempotent migration (RLS enforced, preserves existing active companies).

-- 1. Extend public.accounts with trial lifecycle, grace period, expiry behavior,
--    subscription end timestamp, feature flags, and optimistic concurrency version.
ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS trial_starts_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS trial_start_policy TEXT NOT NULL DEFAULT 'on_owner_accept'
    CHECK (trial_start_policy IN ('on_owner_accept', 'on_creation', 'manual')),
  ADD COLUMN IF NOT EXISTS trial_grace_days INTEGER NOT NULL DEFAULT 0
    CHECK (trial_grace_days >= 0 AND trial_grace_days <= 90),
  ADD COLUMN IF NOT EXISTS trial_grace_ends_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS expiry_behavior TEXT NOT NULL DEFAULT 'read_only'
    CHECK (expiry_behavior IN ('read_only', 'blocked')),
  ADD COLUMN IF NOT EXISTS subscription_ends_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS lifecycle_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS enabled_features JSONB NOT NULL DEFAULT '{"mcp":true,"voice_calling":true,"broadcasts":true,"ai_automation":true,"crm_integrations":true}'::jsonb;

-- Preserve existing active companies and backfill trial_starts_at only when a
-- trial was already started (owner already exists and trial_ends_at is set).
UPDATE public.accounts
SET trial_starts_at = COALESCE(trial_starts_at, created_at)
WHERE access_type = 'free_trial'
  AND owner_user_id IS NOT NULL
  AND trial_ends_at IS NOT NULL
  AND trial_starts_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_accounts_lifecycle_dates
  ON public.accounts (access_type, status, trial_ends_at, trial_grace_ends_at, subscription_ends_at);

-- 2. Expand public.notifications.type CHECK constraint for trial/subscription alerts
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
        'subscription_activated'
      )
    );

-- 3. Subscription History & Manual Activations
CREATE TABLE IF NOT EXISTS public.company_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  access_type TEXT NOT NULL
    CHECK (access_type IN ('free_trial', 'paid', 'complimentary', 'internal')),
  billing_cycle TEXT NOT NULL
    CHECK (billing_cycle IN ('trial', 'monthly', 'quarterly', 'annual', 'custom', 'complimentary', 'internal')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'expired', 'superseded', 'cancelled', 'suspended')),
  subscription_reference TEXT NULL,
  amount_received NUMERIC(12, 2) NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  payment_date TIMESTAMPTZ NULL,
  payment_reference TEXT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NULL,
  notes TEXT NULL,
  created_by_admin_id UUID NULL REFERENCES public.platform_admins(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_company_subscriptions_account
  ON public.company_subscriptions (account_id, status, created_at DESC);

-- Prevent duplicate active subscriptions for the same account
CREATE UNIQUE INDEX IF NOT EXISTS idx_company_subscriptions_one_active
  ON public.company_subscriptions (account_id)
  WHERE status = 'active';

-- 4. Trial Notification Idempotency Tracking
CREATE TABLE IF NOT EXISTS public.trial_notification_dispatches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  milestone_key TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'in_app',
  recipient_user_id UUID NULL REFERENCES public.users(id) ON DELETE SET NULL,
  recipient_email TEXT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, milestone_key)
);

CREATE INDEX IF NOT EXISTS idx_trial_notification_dispatches_account
  ON public.trial_notification_dispatches (account_id, dispatched_at DESC);

-- 5. Company Owner Upgrade / Renewal Requests
CREATE TABLE IF NOT EXISTS public.company_renewal_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  requested_by_user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  requested_plan TEXT NOT NULL DEFAULT 'paid',
  notes TEXT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'reviewed', 'completed', 'dismissed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_company_renewal_requests_account
  ON public.company_renewal_requests (account_id, created_at DESC);

-- 6. Enable & Force RLS + Grants on new tables
ALTER TABLE public.company_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_subscriptions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.trial_notification_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_notification_dispatches FORCE ROW LEVEL SECURITY;
ALTER TABLE public.company_renewal_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_renewal_requests FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS company_subscriptions_isolation ON public.company_subscriptions;
  CREATE POLICY company_subscriptions_isolation ON public.company_subscriptions
    USING (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR account_id = public.current_account_id()
    )
    WITH CHECK (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
    );

  DROP POLICY IF EXISTS trial_notification_dispatches_isolation ON public.trial_notification_dispatches;
  CREATE POLICY trial_notification_dispatches_isolation ON public.trial_notification_dispatches
    USING (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR account_id = public.current_account_id()
    )
    WITH CHECK (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
    );

  DROP POLICY IF EXISTS company_renewal_requests_isolation ON public.company_renewal_requests;
  CREATE POLICY company_renewal_requests_isolation ON public.company_renewal_requests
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

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_subscriptions TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.trial_notification_dispatches TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_renewal_requests TO businzcalls_app;
  END IF;
END $$;
