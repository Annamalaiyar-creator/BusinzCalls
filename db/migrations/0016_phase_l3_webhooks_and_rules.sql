-- Phase L3: Universal CRM Webhook Automation Rules, Activity Runs & Explicit AI Quota Groups
-- Additive, idempotent migration (RLS enforced on all tenant tables).

ALTER TABLE public.ai_agents
  ADD COLUMN IF NOT EXISTS quota_group TEXT;

ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS quota_group TEXT;

CREATE TABLE IF NOT EXISTS public.integration_automation_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  integration_id UUID REFERENCES public.integrations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  trigger_event TEXT NOT NULL,
  conditions JSONB NOT NULL DEFAULT '{}'::JSONB,
  action_type TEXT NOT NULL DEFAULT 'prepare_template_message',
  template_name TEXT,
  message_template TEXT,
  document_type TEXT,
  assigned_agent_id UUID REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  require_approval BOOLEAN NOT NULL DEFAULT TRUE,
  delay_seconds INTEGER NOT NULL DEFAULT 0,
  is_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.integration_automation_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  rule_id UUID REFERENCES public.integration_automation_rules(id) ON DELETE SET NULL,
  inbound_event_id UUID REFERENCES public.integration_inbound_events(id) ON DELETE SET NULL,
  integration_id UUID REFERENCES public.integrations(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  customer_phone TEXT,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','queued','processing','awaiting_approval','completed','failed','cancelled','dead_letter')),
  document_status TEXT,
  notification_status TEXT,
  dry_run_payload JSONB NOT NULL DEFAULT '{}'::JSONB,
  retry_count INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT,
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_int_auto_rules_account_event
  ON public.integration_automation_rules (account_id, trigger_event, is_enabled);

CREATE INDEX IF NOT EXISTS idx_int_auto_runs_account_created
  ON public.integration_automation_runs (account_id, created_at DESC);

ALTER TABLE public.integration_automation_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_automation_rules FORCE ROW LEVEL SECURITY;
ALTER TABLE public.integration_automation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_automation_runs FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'integration_automation_rules' AND policyname = 'account_isolation'
  ) THEN
    CREATE POLICY account_isolation ON public.integration_automation_rules
      USING (account_id = NULLIF(current_setting('app.current_account_id', true), '')::uuid)
      WITH CHECK (account_id = NULLIF(current_setting('app.current_account_id', true), '')::uuid);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'integration_automation_runs' AND policyname = 'account_isolation'
  ) THEN
    CREATE POLICY account_isolation ON public.integration_automation_runs
      USING (account_id = NULLIF(current_setting('app.current_account_id', true), '')::uuid)
      WITH CHECK (account_id = NULLIF(current_setting('app.current_account_id', true), '')::uuid);
  END IF;
END $$;
