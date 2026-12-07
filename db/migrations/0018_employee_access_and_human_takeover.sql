-- Phase M: Employee Access Control & Intelligent Human Takeover
-- Additive, idempotent migration (RLS enforced on all tenant tables).

-- 1. Expand profiles.account_role and add access_mode + permissions
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  FOR v_conname IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.profiles'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%account_role%'
  LOOP
    EXECUTE format('ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS %I', v_conname);
  END LOOP;
END $$;

ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_account_role_check
    CHECK (account_role IN ('owner', 'admin', 'manager', 'agent', 'employee', 'viewer')),
  ADD COLUMN IF NOT EXISTS access_mode TEXT NOT NULL DEFAULT 'full_access'
    CHECK (access_mode IN ('whatsapp_only', 'limited_access', 'custom_access', 'full_access')),
  ADD COLUMN IF NOT EXISTS permissions JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 2. Workspace Employees (supports employees with or without BusinzCalls login)
CREATE TABLE IF NOT EXISTS public.workspace_employees (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id UUID NULL REFERENCES public.users(id) ON DELETE SET NULL,
  full_name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  role TEXT NOT NULL DEFAULT 'employee'
    CHECK (role IN ('owner', 'admin', 'manager', 'employee')),
  access_mode TEXT NOT NULL DEFAULT 'limited_access'
    CHECK (access_mode IN ('whatsapp_only', 'limited_access', 'custom_access', 'full_access')),
  permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
  assigned_whatsapp_config_ids UUID[] NOT NULL DEFAULT ARRAY[]::uuid[],
  is_active BOOLEAN NOT NULL DEFAULT true,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_employees_account_user
  ON public.workspace_employees (account_id, user_id)
  WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workspace_employees_account_mode
  ON public.workspace_employees (account_id, access_mode, is_active);

ALTER TABLE public.workspace_employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_employees FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'workspace_employees' AND policyname = 'tenant_isolation'
  ) THEN
    CREATE POLICY tenant_isolation ON public.workspace_employees
      USING (account_id = public.current_account_id())
      WITH CHECK (account_id = public.current_account_id());
  END IF;
END $$;

-- Backfill existing profiles into workspace_employees workspace by workspace
-- under forced RLS (restricted migrator role has NOBYPASSRLS).
DO $$
DECLARE
  v_account RECORD;
BEGIN
  FOR v_account IN
    SELECT id FROM public.accounts ORDER BY created_at ASC
  LOOP
    PERFORM set_config('app.account_id', v_account.id::text, true);

    INSERT INTO public.workspace_employees (
      account_id,
      user_id,
      full_name,
      email,
      role,
      access_mode,
      permissions,
      assigned_whatsapp_config_ids
    )
    SELECT
      v_account.id,
      p.user_id,
      COALESCE(NULLIF(TRIM(p.full_name), ''), p.email, 'Team Member'),
      p.email,
      CASE
        WHEN p.account_role IN ('owner', 'admin', 'manager') THEN p.account_role
        ELSE 'employee'
      END,
      CASE
        WHEN p.account_role IN ('owner', 'admin', 'manager') THEN 'full_access'
        ELSE COALESCE(p.access_mode, 'limited_access')
      END,
      COALESCE(p.permissions, '{}'::jsonb),
      COALESCE(
        (SELECT array_agg(waa.whatsapp_config_id ORDER BY waa.created_at)
         FROM public.whatsapp_account_assignments waa
         WHERE waa.account_id = v_account.id AND waa.user_id = p.user_id),
        ARRAY[]::uuid[]
      )
    FROM public.profiles p
    WHERE p.account_id = v_account.id
      AND NOT EXISTS (
        SELECT 1 FROM public.workspace_employees we
        WHERE we.account_id = v_account.id AND we.user_id = p.user_id
      );
  END LOOP;

  PERFORM set_config('app.account_id', '', true);
END $$;

-- 3. Automatic AI Resume & Control Modes on ai_configs and whatsapp_config
ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS auto_resume_minutes INTEGER DEFAULT NULL
    CHECK (auto_resume_minutes IS NULL OR auto_resume_minutes > 0),
  ADD COLUMN IF NOT EXISTS ai_control_mode TEXT NOT NULL DEFAULT 'ai_active'
    CHECK (ai_control_mode IN ('ai_active', 'draft_only', 'ai_disabled')),
  ADD COLUMN IF NOT EXISTS employee_can_toggle_ai BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE public.whatsapp_config
  ADD COLUMN IF NOT EXISTS ai_control_mode TEXT NOT NULL DEFAULT 'ai_active'
    CHECK (ai_control_mode IN ('ai_active', 'draft_only', 'ai_disabled')),
  ADD COLUMN IF NOT EXISTS ai_disabled_by UUID NULL REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS ai_disabled_at TIMESTAMPTZ NULL;

-- 4. Conversation-level Human Takeover & Automatic AI Resume state
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS human_takeover_active BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS human_takeover_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS takeover_source TEXT NULL
    CHECK (takeover_source IS NULL OR takeover_source IN ('manual_dashboard', 'whatsapp_business_app', 'whatsapp_web', 'linked_device', 'escalation', 'api')),
  ADD COLUMN IF NOT EXISTS takeover_by_user_id UUID NULL REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS last_human_reply_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS ai_resume_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS manual_pause BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS escalation_locked BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ai_control_mode TEXT NOT NULL DEFAULT 'ai_active'
    CHECK (ai_control_mode IN ('ai_active', 'human_active', 'draft_only', 'ai_disabled'));

CREATE INDEX IF NOT EXISTS idx_conversations_takeover_resume
  ON public.conversations (account_id, human_takeover_active, ai_resume_at)
  WHERE human_takeover_active = true;

-- 5. Takeover & AI State Audit History
CREATE TABLE IF NOT EXISTS public.conversation_takeover_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  whatsapp_config_id UUID NULL REFERENCES public.whatsapp_config(id) ON DELETE SET NULL,
  actor_user_id UUID NULL REFERENCES public.users(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'human_takeover',
    'human_reply_extended',
    'manual_pause',
    'manual_resume',
    'auto_resume',
    'escalation_lock',
    'draft_mode_enabled',
    'number_ai_disabled',
    'number_ai_enabled'
  )),
  source TEXT NOT NULL,
  resume_at TIMESTAMPTZ NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_takeover_events_account_created
  ON public.conversation_takeover_events (account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_takeover_events_conv_created
  ON public.conversation_takeover_events (conversation_id, created_at DESC);

ALTER TABLE public.conversation_takeover_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_takeover_events FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'conversation_takeover_events' AND policyname = 'tenant_isolation'
  ) THEN
    CREATE POLICY tenant_isolation ON public.conversation_takeover_events
      USING (account_id = public.current_account_id())
      WITH CHECK (account_id = public.current_account_id());
  END IF;
END $$;

-- 6. AI Request Queue: allow cancelling pending queued AI replies on takeover
ALTER TABLE public.ai_request_queue
  ADD COLUMN IF NOT EXISTS conversation_id UUID NULL;

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  FOR v_conname IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.ai_request_queue'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.ai_request_queue DROP CONSTRAINT IF EXISTS %I', v_conname);
  END LOOP;
END $$;

ALTER TABLE public.ai_request_queue
  ADD CONSTRAINT ai_request_queue_status_check
    CHECK (status IN ('queued', 'claimed', 'completed', 'failed', 'expired', 'cancelled'));

CREATE INDEX IF NOT EXISTS idx_ai_req_queue_conv_active
  ON public.ai_request_queue (account_id, conversation_id, status)
  WHERE conversation_id IS NOT NULL AND status IN ('queued', 'claimed');

-- 7. Grants for restricted runtime role
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.workspace_employees TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.conversation_takeover_events TO businzcalls_app;
  END IF;
END $$;
