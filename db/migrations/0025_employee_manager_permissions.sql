-- Phase M5: Employee, Manager, Team & WhatsApp Account Access Management
-- Additive, idempotent migration (RLS enforced, safe under NOSUPERUSER NOBYPASSRLS).

-- 1. Teams within a workspace
CREATE TABLE IF NOT EXISTS public.workspace_teams (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NULL,
  manager_employee_id UUID NULL,
  is_archived BOOLEAN NOT NULL DEFAULT false,
  created_by UUID NULL REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, name)
);

CREATE INDEX IF NOT EXISTS idx_workspace_teams_account
  ON public.workspace_teams (account_id, is_archived);

-- 2. Extend public.workspace_employees with employee_code, reporting_manager_id, team_id, last_activity_at
ALTER TABLE public.workspace_employees
  ADD COLUMN IF NOT EXISTS employee_code TEXT NULL,
  ADD COLUMN IF NOT EXISTS reporting_manager_id UUID NULL REFERENCES public.workspace_employees(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS team_id UUID NULL REFERENCES public.workspace_teams(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ NULL;

-- Link workspace_teams.manager_employee_id FK safely if not already present
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'workspace_teams_manager_fk'
  ) THEN
    ALTER TABLE public.workspace_teams
      ADD CONSTRAINT workspace_teams_manager_fk
      FOREIGN KEY (manager_employee_id) REFERENCES public.workspace_employees(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_workspace_employees_team_manager
  ON public.workspace_employees (account_id, team_id, reporting_manager_id, is_active);

-- 3. Extend whatsapp_account_assignments with granular access_level (read_only | reply | manage)
ALTER TABLE public.whatsapp_account_assignments
  ADD COLUMN IF NOT EXISTS access_level TEXT NOT NULL DEFAULT 'reply'
    CHECK (access_level IN ('read_only', 'reply', 'manage'));

-- 4. Team-level WhatsApp Account Assignments
CREATE TABLE IF NOT EXISTS public.team_whatsapp_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  team_id UUID NOT NULL REFERENCES public.workspace_teams(id) ON DELETE CASCADE,
  whatsapp_config_id UUID NOT NULL REFERENCES public.whatsapp_config(id) ON DELETE CASCADE,
  access_level TEXT NOT NULL DEFAULT 'reply'
    CHECK (access_level IN ('read_only', 'reply', 'manage')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (team_id, whatsapp_config_id)
);

CREATE INDEX IF NOT EXISTS idx_team_whatsapp_accounts_lookup
  ON public.team_whatsapp_accounts (account_id, team_id);

-- 5. Workspace Access & Security Audit Logs (never stores passwords/tokens/message bodies)
CREATE TABLE IF NOT EXISTS public.workspace_access_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  actor_user_id UUID NULL REFERENCES public.users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NULL,
  previous_value JSONB NOT NULL DEFAULT '{}'::jsonb,
  new_value JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workspace_access_audit_logs_account
  ON public.workspace_access_audit_logs (account_id, created_at DESC);

-- 6. Enable & Force RLS + Grants on all new tables
ALTER TABLE public.workspace_teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_teams FORCE ROW LEVEL SECURITY;
ALTER TABLE public.team_whatsapp_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_whatsapp_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_access_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_access_audit_logs FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS workspace_teams_isolation ON public.workspace_teams;
  CREATE POLICY workspace_teams_isolation ON public.workspace_teams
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

  DROP POLICY IF EXISTS team_whatsapp_accounts_isolation ON public.team_whatsapp_accounts;
  CREATE POLICY team_whatsapp_accounts_isolation ON public.team_whatsapp_accounts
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

  DROP POLICY IF EXISTS workspace_access_audit_logs_isolation ON public.workspace_access_audit_logs;
  CREATE POLICY workspace_access_audit_logs_isolation ON public.workspace_access_audit_logs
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
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.workspace_teams TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.team_whatsapp_accounts TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.workspace_access_audit_logs TO businzcalls_app;
  END IF;
END $$;
