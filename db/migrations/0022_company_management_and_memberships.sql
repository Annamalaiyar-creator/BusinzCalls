-- Phase M2: Super Admin Company Management, Owner Onboarding & Multi-Company Memberships
-- Additive, idempotent migration (RLS enforced).

-- 1. Extend public.accounts with company metadata, access_type, and configured_limits
ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS legal_name TEXT NULL,
  ADD COLUMN IF NOT EXISTS contact_email TEXT NULL,
  ADD COLUMN IF NOT EXISTS contact_phone TEXT NULL,
  ADD COLUMN IF NOT EXISTS country TEXT NULL,
  ADD COLUMN IF NOT EXISTS timezone TEXT NULL,
  ADD COLUMN IF NOT EXISTS company_address TEXT NULL,
  ADD COLUMN IF NOT EXISTS tax_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS access_type TEXT NOT NULL DEFAULT 'paid'
    CHECK (access_type IN ('free_trial', 'paid', 'complimentary', 'internal')),
  ADD COLUMN IF NOT EXISTS trial_days INTEGER NULL,
  ADD COLUMN IF NOT EXISTS configured_limits JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS owner_user_id UUID NULL REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ NULL;

-- Backfill owner_user_id from existing owner profiles where unset
UPDATE public.accounts a
SET owner_user_id = p.user_id
FROM public.profiles p
WHERE p.account_id = a.id
  AND p.account_role = 'owner'
  AND a.owner_user_id IS NULL;

-- 2. Expand account_invitations for Super Admin Owner Invitations + Revocation
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  FOR v_conname IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.account_invitations'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%role%'
  LOOP
    EXECUTE format('ALTER TABLE public.account_invitations DROP CONSTRAINT IF EXISTS %I', v_conname);
  END LOOP;
END $$;

ALTER TABLE public.account_invitations
  ADD CONSTRAINT account_invitations_role_check
    CHECK (role IN ('owner', 'admin', 'manager', 'agent', 'employee', 'viewer')),
  ADD COLUMN IF NOT EXISTS invitee_name TEXT NULL,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS invited_by_platform_admin UUID NULL REFERENCES public.platform_admins(id) ON DELETE SET NULL;

-- 3. Explicit Multi-Company Memberships (supports users belonging to multiple companies)
CREATE TABLE IF NOT EXISTS public.account_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'employee'
    CHECK (role IN ('owner', 'admin', 'manager', 'agent', 'employee', 'viewer')),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_account_memberships_user
  ON public.account_memberships (user_id, is_active);

ALTER TABLE public.account_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_memberships FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS membership_isolation ON public.account_memberships;
  CREATE POLICY membership_isolation ON public.account_memberships
    USING (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR user_id = public.current_user_id()
      OR account_id = public.current_account_id()
    )
    WITH CHECK (
      current_setting('app.platform_admin_context', true) = '1'
      OR public.current_user_id() IS NULL
      OR account_id = public.current_account_id()
    );

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.account_memberships TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE ON public.accounts TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE ON public.account_invitations TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE ON public.users TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE ON public.profiles TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE ON public.user_sessions TO businzcalls_app;
  END IF;
END $$;

-- Backfill existing profiles into account_memberships
INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
SELECT p.account_id, p.user_id, p.account_role, true
FROM public.profiles p
ON CONFLICT (account_id, user_id) DO NOTHING;

-- 4. Add peek_account_invitation_v2 to surface revoked_at without altering 0009's peek_account_invitation
CREATE OR REPLACE FUNCTION public.peek_account_invitation_v2(p_token_hash TEXT)
RETURNS TABLE (
  role TEXT,
  expires_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  redeemed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  account_name TEXT,
  invitee_email TEXT,
  invitee_name TEXT
)
LANGUAGE SQL STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT i.role,
         i.expires_at,
         i.accepted_at,
         i.redeemed_at,
         i.revoked_at,
         a.name AS account_name,
         i.email AS invitee_email,
         i.invitee_name
  FROM public.account_invitations i
  JOIN public.accounts a ON a.id = i.account_id
  WHERE i.token_hash = p_token_hash
  LIMIT 1;
$$;
