-- =============================================================================
-- Migration 0013: Phase K — Universal CRM, ERP, API & MCP Integration
-- Additive & idempotent. Preserves all existing integrations, AI agents,
-- WhatsApp configurations, and data.
-- =============================================================================

BEGIN;

-- 1. Extend public.integrations for universal connection methods & MCP
ALTER TABLE public.integrations
  ADD COLUMN IF NOT EXISTS connection_method TEXT NOT NULL DEFAULT 'rest_api',
  ADD COLUMN IF NOT EXISTS app_type TEXT NOT NULL DEFAULT 'custom',
  ADD COLUMN IF NOT EXISTS is_enabled BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS timeout_ms INTEGER NOT NULL DEFAULT 10000,
  ADD COLUMN IF NOT EXISTS custom_headers JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS mcp_transport TEXT,
  ADD COLUMN IF NOT EXISTS mcp_capabilities JSONB,
  ADD COLUMN IF NOT EXISTS last_connected_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'integrations_connection_method_check'
  ) THEN
    ALTER TABLE public.integrations
      ADD CONSTRAINT integrations_connection_method_check
      CHECK (connection_method IN ('rest_api', 'mcp_server', 'webhook', 'preset'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'integrations_account_id_unique'
  ) THEN
    ALTER TABLE public.integrations
      ADD CONSTRAINT integrations_account_id_unique UNIQUE (account_id, id);
  END IF;
END $$;

-- 2. Universal API & MCP Tools registry
CREATE TABLE IF NOT EXISTS public.integration_tools (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  integration_id UUID NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL DEFAULT 'rest_api' CHECK (source_type IN ('rest_api', 'mcp')),
  http_method TEXT NOT NULL DEFAULT 'GET' CHECK (http_method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')),
  endpoint_path TEXT NOT NULL DEFAULT '/',
  input_schema JSONB NOT NULL DEFAULT '{}'::jsonb,
  required_fields TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  response_mapping JSONB NOT NULL DEFAULT '{}'::jsonb,
  risk_level TEXT NOT NULL DEFAULT 'read_only' CHECK (risk_level IN ('read_only', 'low_risk_write', 'approval_required', 'prohibited')),
  requires_approval BOOLEAN NOT NULL DEFAULT false,
  is_approved BOOLEAN NOT NULL DEFAULT false,
  is_enabled BOOLEAN NOT NULL DEFAULT false,
  timeout_ms INTEGER NOT NULL DEFAULT 10000 CHECK (timeout_ms >= 500 AND timeout_ms <= 30000),
  rate_limit_per_min INTEGER NOT NULL DEFAULT 30 CHECK (rate_limit_per_min >= 1 AND rate_limit_per_min <= 600),
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (integration_id, name),
  CONSTRAINT integration_tools_account_integration_fkey
    FOREIGN KEY (account_id, integration_id)
    REFERENCES public.integrations(account_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_integration_tools_account_integration
  ON public.integration_tools(account_id, integration_id);

ALTER TABLE public.integration_tools ENABLE ROW LEVEL SECURITY;

-- 3. Agent-specific integration tool permissions
CREATE TABLE IF NOT EXISTS public.ai_agent_integration_tools (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL,
  integration_id UUID NOT NULL,
  tool_id UUID NOT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT true,
  allow_write BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, tool_id),
  CONSTRAINT ai_agent_int_tools_account_agent_fkey
    FOREIGN KEY (account_id, agent_id)
    REFERENCES public.ai_agents(account_id, id) ON DELETE CASCADE,
  CONSTRAINT ai_agent_int_tools_account_tool_fkey
    FOREIGN KEY (account_id, tool_id)
    REFERENCES public.integration_tools(account_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ai_agent_int_tools_agent
  ON public.ai_agent_integration_tools(account_id, agent_id);

ALTER TABLE public.ai_agent_integration_tools ENABLE ROW LEVEL SECURITY;

-- 4. Execution audit log & idempotency records
CREATE TABLE IF NOT EXISTS public.integration_tool_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  integration_id UUID NOT NULL,
  tool_id UUID NOT NULL,
  agent_id UUID REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  idempotency_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('success', 'failed', 'blocked', 'pending_approval', 'timeout', 'dry_run')),
  sanitized_input JSONB NOT NULL DEFAULT '{}'::jsonb,
  sanitized_output JSONB,
  error_message TEXT,
  duration_ms INTEGER,
  executed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT int_tool_exec_account_tool_fkey
    FOREIGN KEY (account_id, tool_id)
    REFERENCES public.integration_tools(account_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_int_tool_exec_idempotency
  ON public.integration_tool_executions(account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_int_tool_exec_account_created
  ON public.integration_tool_executions(account_id, created_at DESC);

ALTER TABLE public.integration_tool_executions ENABLE ROW LEVEL SECURITY;

-- 5. Human approval queue for sensitive/write tool calls
CREATE TABLE IF NOT EXISTS public.integration_tool_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  integration_id UUID NOT NULL,
  tool_id UUID NOT NULL,
  agent_id UUID REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  requested_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'executed')),
  sanitized_input JSONB NOT NULL DEFAULT '{}'::jsonb,
  reviewed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT int_tool_approvals_account_tool_fkey
    FOREIGN KEY (account_id, tool_id)
    REFERENCES public.integration_tools(account_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_int_tool_approvals_account_status
  ON public.integration_tool_approvals(account_id, status, created_at DESC);

ALTER TABLE public.integration_tool_approvals ENABLE ROW LEVEL SECURITY;

-- 6. Incoming webhook deduplication & audit log
CREATE TABLE IF NOT EXISTS public.integration_inbound_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  integration_id UUID NOT NULL,
  external_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processed', 'failed', 'duplicate')),
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, integration_id, external_event_id),
  CONSTRAINT int_inbound_events_account_int_fkey
    FOREIGN KEY (account_id, integration_id)
    REFERENCES public.integrations(account_id, id) ON DELETE CASCADE
);

ALTER TABLE public.integration_inbound_events ENABLE ROW LEVEL SECURITY;

-- 7. Tenant Isolation RLS policies
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY[
      'integration_tools',
      'ai_agent_integration_tools',
      'integration_tool_executions',
      'integration_tool_approvals',
      'integration_inbound_events'
    ])
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = tbl AND policyname = 'tenant_isolation'
    ) THEN
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON public.%I
         USING (account_id = public.current_account_id())
         WITH CHECK (account_id = public.current_account_id())',
        tbl
      );
    END IF;
  END LOOP;
END $$;

-- 8. Grants for restricted application role
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.integrations,
      public.integration_tools,
      public.ai_agent_integration_tools,
      public.integration_tool_executions,
      public.integration_tool_approvals,
      public.integration_inbound_events
    TO businzcalls_app;
  END IF;
END $$;

COMMIT;
