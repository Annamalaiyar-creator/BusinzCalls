-- Phase H: Official WhatsApp Embedded Signup, Business App Coexistence,
-- Token Lifecycle, Onboarding Session Correlation, and Meta Data Deletion.
-- Forward-only, idempotent, preserves all existing connections and data.

BEGIN;

ALTER TABLE public.whatsapp_config
  ADD COLUMN IF NOT EXISTS connection_method TEXT NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS connection_state TEXT NOT NULL DEFAULT 'connected',
  ADD COLUMN IF NOT EXISTS is_coexistence BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS token_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS token_type TEXT,
  ADD COLUMN IF NOT EXISTS last_health_check_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_health_error TEXT,
  ADD COLUMN IF NOT EXISTS history_sync_consent BOOLEAN NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_config_connection_method_check'
  ) THEN
    ALTER TABLE public.whatsapp_config
      ADD CONSTRAINT whatsapp_config_connection_method_check
      CHECK (connection_method IN ('manual', 'embedded_signup', 'coexistence'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_config_connection_state_check'
  ) THEN
    ALTER TABLE public.whatsapp_config
      ADD CONSTRAINT whatsapp_config_connection_state_check
      CHECK (
        connection_state IN (
          'connecting',
          'connected',
          'action_required',
          'token_expiring',
          'expired',
          'disconnected',
          'failed'
        )
      );
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.whatsapp_onboarding_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('embedded_signup', 'coexistence')),
  state_nonce TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'initiated'
    CHECK (status IN ('initiated', 'cancelled', 'failed', 'exchanging', 'partial', 'completed')),
  auth_code_hash TEXT UNIQUE,
  waba_id TEXT,
  phone_number_id TEXT,
  business_portfolio_id TEXT,
  whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE SET NULL,
  error_message TEXT,
  last_step TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_wa_onboarding_account
  ON public.whatsapp_onboarding_sessions(account_id, created_at DESC);

ALTER TABLE public.whatsapp_onboarding_sessions ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'whatsapp_onboarding_sessions'
      AND policyname = 'tenant_isolation'
  ) THEN
    EXECUTE 'CREATE POLICY tenant_isolation ON public.whatsapp_onboarding_sessions
      USING (account_id = public.current_account_id())
      WITH CHECK (account_id = public.current_account_id())';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.meta_data_deletion_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  confirmation_code TEXT NOT NULL UNIQUE,
  meta_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed'
    CHECK (status IN ('pending', 'completed', 'failed')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ DEFAULT now()
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.whatsapp_onboarding_sessions,
      public.meta_data_deletion_requests
    TO businzcalls_app;
  END IF;
END $$;

COMMIT;
