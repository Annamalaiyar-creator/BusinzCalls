-- Phase I1: Universal WhatsApp / Multi-Provider Messaging Schema
-- Forward-only, idempotent, preserves all existing connections, VRM production number, and RLS.

BEGIN;

-- 1. Extend public.whatsapp_config with universal provider metadata & metrics
ALTER TABLE public.whatsapp_config
  ADD COLUMN IF NOT EXISTS provider_key TEXT NOT NULL DEFAULT 'meta_cloud',
  ADD COLUMN IF NOT EXISTS capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS external_session_ref TEXT,
  ADD COLUMN IF NOT EXISTS last_sync_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS messages_sent_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS messages_received_count BIGINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_whatsapp_config_account_provider
  ON public.whatsapp_config(account_id, provider_key, is_active);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_config_connection_method_check'
  ) THEN
    ALTER TABLE public.whatsapp_config
      DROP CONSTRAINT whatsapp_config_connection_method_check;
  END IF;

  ALTER TABLE public.whatsapp_config
    ADD CONSTRAINT whatsapp_config_connection_method_check
    CHECK (
      connection_method IN (
        'manual',
        'embedded_signup',
        'coexistence',
        'bsp',
        'bsp_360dialog',
        'bsp_twilio',
        'mock_qr',
        'whatsapp_web_manual'
      )
    );
END $$;

-- 2. Provider Feature Flags (system defaults + workspace overrides)
CREATE TABLE IF NOT EXISTS public.provider_feature_flags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID REFERENCES public.accounts(id) ON DELETE CASCADE,
  provider_key TEXT NOT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT false,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_flags_system_unique
  ON public.provider_feature_flags(provider_key)
  WHERE account_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_flags_account_unique
  ON public.provider_feature_flags(account_id, provider_key)
  WHERE account_id IS NOT NULL;

ALTER TABLE public.provider_feature_flags ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'provider_feature_flags'
      AND policyname = 'provider_flags_read'
  ) THEN
    EXECUTE 'CREATE POLICY provider_flags_read ON public.provider_feature_flags
      FOR SELECT
      USING (account_id IS NULL OR account_id = public.current_account_id())';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'provider_feature_flags'
      AND policyname = 'provider_flags_workspace_write'
  ) THEN
    EXECUTE 'CREATE POLICY provider_flags_workspace_write ON public.provider_feature_flags
      FOR ALL
      USING (account_id = public.current_account_id())
      WITH CHECK (account_id = public.current_account_id())';
  END IF;
END $$;

-- Seed default system-level provider flags idempotently
INSERT INTO public.provider_feature_flags (account_id, provider_key, is_enabled, config)
VALUES
  (NULL, 'meta_cloud', true, '{"label":"Meta WhatsApp Cloud API"}'::jsonb),
  (NULL, 'whatsapp_web_manual', true, '{"label":"Official WhatsApp Web (Manual Launch)"}'::jsonb),
  (NULL, 'assisted_onboarding', true, '{"label":"Assisted Personal WhatsApp Onboarding"}'::jsonb),
  (NULL, 'mock_qr', false, '{"label":"Isolated Mock QR Provider (Dev/Test Only)"}'::jsonb),
  (NULL, 'bsp', false, '{"label":"Authorized Solution Provider (BSP)"}'::jsonb),
  (NULL, 'bsp_360dialog', false, '{"label":"360dialog WhatsApp Cloud API (Optional)"}'::jsonb),
  (NULL, 'bsp_twilio', false, '{"label":"Twilio WhatsApp API (Optional)"}'::jsonb)
ON CONFLICT (provider_key) WHERE account_id IS NULL DO NOTHING;

-- 3. QR Pairing Sessions (for capability-gated QR providers)
CREATE TABLE IF NOT EXISTS public.messaging_qr_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  whatsapp_config_id UUID,
  provider_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_qr'
    CHECK (status IN ('pending_qr', 'scanned', 'connected', 'expired', 'cancelled', 'failed')),
  qr_payload TEXT,
  phone_number TEXT,
  error_message TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT messaging_qr_sessions_account_user_fkey
    FOREIGN KEY (account_id, user_id)
    REFERENCES public.profiles(account_id, user_id) ON DELETE CASCADE,
  CONSTRAINT messaging_qr_sessions_account_wa_config_fkey
    FOREIGN KEY (account_id, whatsapp_config_id)
    REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id)
);

CREATE INDEX IF NOT EXISTS idx_messaging_qr_sessions_account
  ON public.messaging_qr_sessions(account_id, created_at DESC);

ALTER TABLE public.messaging_qr_sessions ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'messaging_qr_sessions'
      AND policyname = 'tenant_isolation'
  ) THEN
    EXECUTE 'CREATE POLICY tenant_isolation ON public.messaging_qr_sessions
      USING (account_id = public.current_account_id())
      WITH CHECK (account_id = public.current_account_id())';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.lookup_whatsapp_config_for_webhook(
  p_provider_key TEXT,
  p_external_id TEXT
)
RETURNS TABLE (
  id UUID,
  account_id UUID,
  user_id UUID,
  provider_key TEXT,
  waba_id TEXT,
  access_token TEXT,
  is_active BOOLEAN,
  connection_state TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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
$$;

REVOKE ALL ON FUNCTION public.lookup_whatsapp_config_for_webhook(TEXT, TEXT) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.provider_feature_flags,
      public.messaging_qr_sessions
    TO businzcalls_app;

    GRANT EXECUTE ON FUNCTION public.lookup_whatsapp_config_for_webhook(TEXT, TEXT) TO businzcalls_app;
  END IF;
END $$;

COMMIT;
