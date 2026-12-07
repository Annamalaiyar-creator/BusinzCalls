-- Phase L1: Structured Sales Context, Lead Automation Settings & CRM Lead Sync
-- Additive, idempotent migration (safe to re-run, RLS enforced).

CREATE TABLE IF NOT EXISTS public.conversation_sales_context (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  selected_product_id TEXT,
  product_code TEXT,
  product_name TEXT,
  requested_quantity NUMERIC,
  unit TEXT,
  branch_preference TEXT,
  delivery_location TEXT,
  customer_name TEXT,
  company_name TEXT,
  email TEXT,
  alternative_phone TEXT,
  last_verified_stock_at TIMESTAMPTZ,
  last_verified_price_at TIMESTAMPTZ,
  stock_snapshot JSONB,
  pricing_snapshot JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, conversation_id)
);

CREATE TABLE IF NOT EXISTS public.lead_automation_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL UNIQUE REFERENCES public.accounts(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'disabled' CHECK (mode IN ('disabled', 'test_only', 'approval_required', 'automatic')),
  owner_authorized_automatic BOOLEAN NOT NULL DEFAULT FALSE,
  integration_id UUID REFERENCES public.integrations(id) ON DELETE SET NULL,
  participating_agent_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  qualifying_intents TEXT[] NOT NULL DEFAULT ARRAY['product_enquiry','price_enquiry','stock_enquiry','quotation_request','purchase_enquiry']::TEXT[],
  minimum_required_fields TEXT[] NOT NULL DEFAULT ARRAY['phone','product_requirements']::TEXT[],
  duplicate_rule TEXT NOT NULL DEFAULT 'update_same_product_new_for_different',
  assignment_mode TEXT NOT NULL DEFAULT 'unassigned' CHECK (assignment_mode IN ('unassigned','crm_default','specific_employee','existing_customer_owner','department','round_robin')),
  default_employee_id TEXT,
  default_employee_name TEXT,
  lead_source TEXT NOT NULL DEFAULT 'BusinzCalls WhatsApp AI',
  priority_rule TEXT NOT NULL DEFAULT 'medium',
  require_human_approval BOOLEAN NOT NULL DEFAULT TRUE,
  round_robin_cursor INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.conversation_crm_leads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  integration_id UUID REFERENCES public.integrations(id) ON DELETE SET NULL,
  crm_lead_id TEXT,
  crm_lead_number TEXT,
  crm_customer_id TEXT,
  intent TEXT,
  extracted_fields JSONB NOT NULL DEFAULT '{}'::JSONB,
  lead_status TEXT NOT NULL DEFAULT 'New',
  assigned_employee_id TEXT,
  assigned_employee_name TEXT,
  assignment_status TEXT NOT NULL DEFAULT 'unassigned' CHECK (assignment_status IN ('unassigned','assigned','pending')),
  sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('synced','pending','approval_required','failed','disabled')),
  automation_disabled_for_conversation BOOLEAN NOT NULL DEFAULT FALSE,
  idempotency_key TEXT NOT NULL,
  last_synced_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_sales_ctx_account_conv
  ON public.conversation_sales_context (account_id, conversation_id);

CREATE INDEX IF NOT EXISTS idx_crm_leads_account_conv
  ON public.conversation_crm_leads (account_id, conversation_id, updated_at DESC);

ALTER TABLE public.conversation_sales_context ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_sales_context FORCE ROW LEVEL SECURITY;
ALTER TABLE public.lead_automation_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lead_automation_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_crm_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_crm_leads FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'conversation_sales_context' AND policyname = 'account_isolation'
  ) THEN
    CREATE POLICY account_isolation ON public.conversation_sales_context
      USING (account_id = NULLIF(current_setting('app.current_account_id', true), '')::uuid)
      WITH CHECK (account_id = NULLIF(current_setting('app.current_account_id', true), '')::uuid);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'lead_automation_settings' AND policyname = 'account_isolation'
  ) THEN
    CREATE POLICY account_isolation ON public.lead_automation_settings
      USING (account_id = NULLIF(current_setting('app.current_account_id', true), '')::uuid)
      WITH CHECK (account_id = NULLIF(current_setting('app.current_account_id', true), '')::uuid);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'conversation_crm_leads' AND policyname = 'account_isolation'
  ) THEN
    CREATE POLICY account_isolation ON public.conversation_crm_leads
      USING (account_id = NULLIF(current_setting('app.current_account_id', true), '')::uuid)
      WITH CHECK (account_id = NULLIF(current_setting('app.current_account_id', true), '')::uuid);
  END IF;
END $$;
