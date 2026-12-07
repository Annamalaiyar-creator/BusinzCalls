-- Phase M1: BusinzCalls Super Admin Foundation
-- Additive, idempotent migration (RLS enforced on all platform tables).

-- 1. Account lifecycle metadata on public.accounts (for real platform metrics)
ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'trial', 'suspended', 'cancelled')),
  ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS suspension_reason TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_accounts_status_trial
  ON public.accounts (status, trial_ends_at);

-- 2. Platform-level Super Admin accounts (strictly isolated from workspace profiles)
CREATE TABLE IF NOT EXISTS public.platform_admins (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'super_admin'
    CHECK (role IN ('super_admin', 'support_admin', 'billing_admin')),
  mfa_enabled BOOLEAN NOT NULL DEFAULT false,
  mfa_secret_enc TEXT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_login_at TIMESTAMPTZ NULL,
  created_by UUID NULL REFERENCES public.platform_admins(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Revocable Super Admin sessions (separate from workspace user_sessions)
CREATE TABLE IF NOT EXISTS public.platform_admin_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID NOT NULL REFERENCES public.platform_admins(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  mfa_verified BOOLEAN NOT NULL DEFAULT false,
  ip_address TEXT NULL,
  user_agent TEXT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_platform_admin_sessions_admin
  ON public.platform_admin_sessions (admin_id, revoked_at, expires_at);

-- 4. Platform-level Super Admin audit logs
CREATE TABLE IF NOT EXISTS public.platform_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID NULL REFERENCES public.platform_admins(id) ON DELETE SET NULL,
  admin_email TEXT NULL,
  action TEXT NOT NULL,
  target_type TEXT NULL,
  target_id TEXT NULL,
  ip_address TEXT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_platform_audit_logs_created
  ON public.platform_audit_logs (created_at DESC);

-- 5. Force RLS on platform tables so workspace queries can never access them
ALTER TABLE public.platform_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_admins FORCE ROW LEVEL SECURITY;
ALTER TABLE public.platform_admin_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_admin_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.platform_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_audit_logs FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS platform_admin_context_isolation ON public.platform_admins;
  CREATE POLICY platform_admin_context_isolation ON public.platform_admins
    USING (current_setting('app.platform_admin_context', true) = '1')
    WITH CHECK (current_setting('app.platform_admin_context', true) = '1');

  DROP POLICY IF EXISTS platform_admin_context_isolation ON public.platform_admin_sessions;
  CREATE POLICY platform_admin_context_isolation ON public.platform_admin_sessions
    USING (current_setting('app.platform_admin_context', true) = '1')
    WITH CHECK (current_setting('app.platform_admin_context', true) = '1');

  DROP POLICY IF EXISTS platform_admin_context_isolation ON public.platform_audit_logs;
  CREATE POLICY platform_admin_context_isolation ON public.platform_audit_logs
    USING (current_setting('app.platform_admin_context', true) = '1')
    WITH CHECK (current_setting('app.platform_admin_context', true) = '1');

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.platform_admins TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.platform_admin_sessions TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.platform_audit_logs TO businzcalls_app;
  END IF;
END $$;
