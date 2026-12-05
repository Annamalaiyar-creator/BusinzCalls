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
  ADD COLUMN IF NOT EXISTS history_sync_consent BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS meta_user_id TEXT;

CREATE INDEX IF NOT EXISTS idx_whatsapp_config_meta_user_id
  ON public.whatsapp_config(meta_user_id)
  WHERE meta_user_id IS NOT NULL;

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
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_onboarding_sessions_account_user_fkey
    FOREIGN KEY (account_id, user_id)
    REFERENCES public.profiles(account_id, user_id) ON DELETE CASCADE,
  CONSTRAINT whatsapp_onboarding_sessions_account_wa_config_fkey
    FOREIGN KEY (account_id, whatsapp_config_id)
    REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id)
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_onboarding_sessions_account_user_fkey'
  ) THEN
    ALTER TABLE public.whatsapp_onboarding_sessions
      ADD CONSTRAINT whatsapp_onboarding_sessions_account_user_fkey
      FOREIGN KEY (account_id, user_id)
      REFERENCES public.profiles(account_id, user_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_onboarding_sessions_account_wa_config_fkey'
  ) THEN
    ALTER TABLE public.whatsapp_onboarding_sessions
      ADD CONSTRAINT whatsapp_onboarding_sessions_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id);
  END IF;
END $$;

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
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'completed', 'failed')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

ALTER TABLE public.meta_data_deletion_requests
  ALTER COLUMN status SET DEFAULT 'pending',
  ALTER COLUMN completed_at DROP DEFAULT;

ALTER TABLE public.meta_data_deletion_requests ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.meta_data_deletion_requests FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.record_meta_data_deletion_request(
  p_confirmation_code TEXT,
  p_meta_user_id TEXT,
  p_status TEXT DEFAULT 'pending',
  p_details JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
  confirmation_code TEXT,
  status TEXT,
  created_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  IF p_confirmation_code IS NULL OR btrim(p_confirmation_code) = '' THEN
    RAISE EXCEPTION 'confirmation_code is required';
  END IF;
  IF p_meta_user_id IS NULL OR btrim(p_meta_user_id) = '' THEN
    RAISE EXCEPTION 'meta_user_id is required';
  END IF;
  IF p_status NOT IN ('pending', 'completed', 'failed') THEN
    RAISE EXCEPTION 'invalid deletion request status: %', p_status;
  END IF;

  RETURN QUERY
  INSERT INTO public.meta_data_deletion_requests (
    confirmation_code,
    meta_user_id,
    status,
    details,
    completed_at
  )
  VALUES (
    btrim(p_confirmation_code),
    btrim(p_meta_user_id),
    p_status,
    COALESCE(p_details, '{}'::jsonb),
    CASE WHEN p_status = 'completed' THEN now() ELSE NULL END
  )
  ON CONFLICT (confirmation_code) DO UPDATE
    SET status = EXCLUDED.status,
        details = EXCLUDED.details,
        completed_at = CASE
          WHEN EXCLUDED.status = 'completed' THEN COALESCE(public.meta_data_deletion_requests.completed_at, now())
          ELSE NULL
        END
  RETURNING
    public.meta_data_deletion_requests.confirmation_code,
    public.meta_data_deletion_requests.status,
    public.meta_data_deletion_requests.created_at,
    public.meta_data_deletion_requests.completed_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_meta_data_deletion_status(
  p_confirmation_code TEXT
)
RETURNS TABLE (
  confirmation_code TEXT,
  status TEXT,
  created_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    r.confirmation_code,
    r.status,
    r.created_at,
    r.completed_at
  FROM public.meta_data_deletion_requests r
  WHERE r.confirmation_code = btrim(p_confirmation_code)
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.record_meta_data_deletion_request(TEXT, TEXT, TEXT, JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_meta_data_deletion_status(TEXT) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.deauthorize_meta_user_connections(
  p_meta_user_id TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_trimmed TEXT := btrim(COALESCE(p_meta_user_id, ''));
  v_count INTEGER := 0;
  v_rec RECORD;
BEGIN
  IF v_trimmed = '' THEN
    RETURN 0;
  END IF;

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

  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.deauthorize_meta_user_connections(TEXT) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.check_whatsapp_phone_owner(
  p_phone_number_id TEXT
)
RETURNS TABLE (
  id UUID,
  account_id UUID
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT wc.id, wc.account_id
  FROM public.whatsapp_config wc
  WHERE wc.phone_number_id = btrim(p_phone_number_id)
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.check_whatsapp_phone_owner(TEXT) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.whatsapp_onboarding_sessions
    TO businzcalls_app;

    REVOKE ALL ON public.meta_data_deletion_requests FROM businzcalls_app;
    GRANT EXECUTE ON FUNCTION public.record_meta_data_deletion_request(TEXT, TEXT, TEXT, JSONB) TO businzcalls_app;
    GRANT EXECUTE ON FUNCTION public.get_meta_data_deletion_status(TEXT) TO businzcalls_app;
    GRANT EXECUTE ON FUNCTION public.deauthorize_meta_user_connections(TEXT) TO businzcalls_app;
    GRANT EXECUTE ON FUNCTION public.check_whatsapp_phone_owner(TEXT) TO businzcalls_app;
  END IF;
END $$;

COMMIT;
