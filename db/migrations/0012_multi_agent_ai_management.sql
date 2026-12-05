-- Phase J: Advanced Multi-Agent AI Management
-- Forward-only, idempotent, preserves all existing ai_configs, conversations,
-- employee assignments, audit logs, and VRM production settings.

BEGIN;

-- 1. Multi-Agent Definitions
CREATE TABLE IF NOT EXISTS public.ai_agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  description TEXT,
  department TEXT,
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic', 'openai_compatible')),
  model TEXT NOT NULL,
  base_url TEXT,
  api_key TEXT NOT NULL,
  embeddings_api_key TEXT,
  system_prompt TEXT,
  language TEXT NOT NULL DEFAULT 'auto',
  temperature NUMERIC(3,2) NOT NULL DEFAULT 0.40
    CHECK (temperature >= 0 AND temperature <= 2),
  max_tokens INTEGER NOT NULL DEFAULT 500
    CHECK (max_tokens BETWEEN 50 AND 4096),
  context_window_messages INTEGER NOT NULL DEFAULT 12
    CHECK (context_window_messages BETWEEN 1 AND 50),
  reply_mode TEXT NOT NULL DEFAULT 'disabled'
    CHECK (reply_mode IN ('disabled', 'test', 'draft', 'live')),
  approved_test_numbers TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  auto_reply_max_per_conversation INTEGER NOT NULL DEFAULT 3
    CHECK (auto_reply_max_per_conversation BETWEEN 1 AND 20),
  working_hours JSONB NOT NULL DEFAULT '{"enabled":false}'::jsonb,
  handover_rules JSONB NOT NULL DEFAULT '{"keywords":["human","agent","complaint","dispute","refund"],"auto_pause_on_takeover":true}'::jsonb,
  handoff_agent_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  crm_tools_enabled JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT true,
  is_default BOOLEAN NOT NULL DEFAULT false,
  archived_at TIMESTAMPTZ,
  legacy_ai_config_id UUID UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ai_agents_openai_compatible_base_url_check
    CHECK (provider <> 'openai_compatible' OR (base_url IS NOT NULL AND btrim(base_url) <> '')),
  CONSTRAINT ai_agents_account_id_id_key UNIQUE (account_id, id)
);

CREATE INDEX IF NOT EXISTS idx_ai_agents_account_active
  ON public.ai_agents(account_id, is_active, is_default DESC)
  WHERE archived_at IS NULL;

ALTER TABLE public.ai_agents ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ai_agents' AND policyname = 'tenant_isolation'
  ) THEN
    EXECUTE 'CREATE POLICY tenant_isolation ON public.ai_agents
      USING (account_id = public.current_account_id())
      WITH CHECK (account_id = public.current_account_id())';
  END IF;
END $$;

-- 2. Deterministic Agent Assignments (workspace, whatsapp_config, department, employee, conversation)
CREATE TABLE IF NOT EXISTS public.ai_agent_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL,
  scope_type TEXT NOT NULL
    CHECK (scope_type IN ('conversation', 'employee', 'department', 'whatsapp_config', 'workspace')),
  scope_id TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, scope_type, scope_id),
  CONSTRAINT ai_agent_assignments_account_agent_fkey
    FOREIGN KEY (account_id, agent_id)
    REFERENCES public.ai_agents(account_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ai_agent_assignments_lookup
  ON public.ai_agent_assignments(account_id, scope_type, scope_id);

ALTER TABLE public.ai_agent_assignments ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ai_agent_assignments' AND policyname = 'tenant_isolation'
  ) THEN
    EXECUTE 'CREATE POLICY tenant_isolation ON public.ai_agent_assignments
      USING (account_id = public.current_account_id())
      WITH CHECK (account_id = public.current_account_id())';
  END IF;
END $$;

-- 3. Knowledge Base Categories, Approval, and Agent-Specific Access Links
ALTER TABLE public.ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'general',
  ADD COLUMN IF NOT EXISTS is_shared BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS is_approved BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS public.ai_agent_knowledge_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL,
  document_id UUID NOT NULL REFERENCES public.ai_knowledge_documents(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, document_id),
  CONSTRAINT ai_agent_knowledge_links_account_agent_fkey
    FOREIGN KEY (account_id, agent_id)
    REFERENCES public.ai_agents(account_id, id) ON DELETE CASCADE
);

ALTER TABLE public.ai_agent_knowledge_links ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ai_agent_knowledge_links' AND policyname = 'tenant_isolation'
  ) THEN
    EXECUTE 'CREATE POLICY tenant_isolation ON public.ai_agent_knowledge_links
      USING (account_id = public.current_account_id())
      WITH CHECK (account_id = public.current_account_id())';
  END IF;
END $$;

-- 4. Conversation-level Agent & Department + Handover Tracking
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS ai_agent_id UUID,
  ADD COLUMN IF NOT EXISTS department TEXT,
  ADD COLUMN IF NOT EXISTS ai_handover_reason TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'conversations_account_ai_agent_fkey'
  ) THEN
    ALTER TABLE public.conversations
      ADD CONSTRAINT conversations_account_ai_agent_fkey
      FOREIGN KEY (account_id, ai_agent_id)
      REFERENCES public.ai_agents(account_id, id) ON DELETE SET NULL (ai_agent_id);
  END IF;
END $$;

-- 5. Extend AI Reply Logs for Multi-Agent Routing, Cost & Handover Audits
ALTER TABLE public.ai_reply_logs
  ADD COLUMN IF NOT EXISTS agent_id UUID REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS assigned_employee_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS routing_reason TEXT,
  ADD COLUMN IF NOT EXISTS reply_mode TEXT,
  ADD COLUMN IF NOT EXISTS handover_reason TEXT,
  ADD COLUMN IF NOT EXISTS estimated_cost_usd NUMERIC(10,6);

CREATE INDEX IF NOT EXISTS idx_ai_reply_logs_agent_created
  ON public.ai_reply_logs(account_id, agent_id, created_at DESC)
  WHERE agent_id IS NOT NULL;

-- 6. Backward-compatible idempotent migration of existing ai_configs into ai_agents
-- Preserves exact reply_mode and is_active without enabling any disabled automation.
INSERT INTO public.ai_agents (
  account_id,
  created_by,
  name,
  description,
  provider,
  model,
  base_url,
  api_key,
  embeddings_api_key,
  system_prompt,
  reply_mode,
  approved_test_numbers,
  auto_reply_max_per_conversation,
  handoff_agent_id,
  is_active,
  is_default,
  legacy_ai_config_id
)
SELECT
  c.account_id,
  c.created_by,
  CASE
    WHEN c.whatsapp_config_id IS NULL THEN 'Default Workspace AI Agent'
    ELSE COALESCE('Agent — ' || COALESCE(wc.display_name, wc.display_phone_number, wc.phone_number_id), 'Connection AI Agent')
  END,
  'Migrated from existing AI configuration',
  c.provider,
  c.model,
  c.base_url,
  c.api_key,
  c.embeddings_api_key,
  c.system_prompt,
  CASE
    WHEN c.reply_mode IN ('disabled', 'test', 'live') THEN c.reply_mode
    WHEN c.auto_reply_enabled THEN 'live'
    ELSE 'disabled'
  END,
  COALESCE(c.approved_test_numbers, ARRAY[]::TEXT[]),
  COALESCE(c.auto_reply_max_per_conversation, 3),
  c.handoff_agent_id,
  COALESCE(c.is_active, false),
  (c.whatsapp_config_id IS NULL),
  c.id
FROM public.ai_configs c
LEFT JOIN public.whatsapp_config wc ON wc.id = c.whatsapp_config_id
WHERE c.api_key IS NOT NULL AND btrim(c.api_key) <> ''
ON CONFLICT (legacy_ai_config_id) DO NOTHING;

-- Backfill assignments for migrated agents
INSERT INTO public.ai_agent_assignments (account_id, agent_id, scope_type, scope_id, priority)
SELECT
  a.account_id,
  a.id,
  CASE WHEN c.whatsapp_config_id IS NULL THEN 'workspace' ELSE 'whatsapp_config' END,
  CASE WHEN c.whatsapp_config_id IS NULL THEN 'default' ELSE c.whatsapp_config_id::text END,
  CASE WHEN c.whatsapp_config_id IS NULL THEN 500 ELSE 400 END
FROM public.ai_agents a
JOIN public.ai_configs c ON c.id = a.legacy_ai_config_id
ON CONFLICT (account_id, scope_type, scope_id) DO NOTHING;

-- 7. Grants for restricted application role
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.ai_agents,
      public.ai_agent_assignments,
      public.ai_agent_knowledge_links
    TO businzcalls_app;
  END IF;
END $$;

COMMIT;
