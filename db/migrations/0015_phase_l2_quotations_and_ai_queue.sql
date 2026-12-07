-- Phase L2: Persistent AI Request Manager, Quotation Context, Settings & CRM Quotation Sync
-- Additive, idempotent migration (RLS enforced on tenant tables).

CREATE TABLE IF NOT EXISTS public.ai_request_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  org_quota_key TEXT NOT NULL,
  idempotency_key TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','claimed','completed','failed','expired')),
  estimated_tokens INTEGER NOT NULL DEFAULT 1000,
  actual_tokens INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  worker_id TEXT,
  lease_expires_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '5 minutes'),
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_req_queue_idem
  ON public.ai_request_queue (account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ai_req_queue_claim
  ON public.ai_request_queue (status, created_at ASC)
  WHERE status IN ('queued','claimed');

CREATE TABLE IF NOT EXISTS public.ai_provider_quota_windows (
  quota_key TEXT NOT NULL,
  window_minute TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  reserved_tokens INTEGER NOT NULL DEFAULT 0,
  actual_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (quota_key, window_minute)
);

ALTER TABLE public.conversation_sales_context
  ADD COLUMN IF NOT EXISTS quotation_line_items JSONB NOT NULL DEFAULT '[]'::JSONB,
  ADD COLUMN IF NOT EXISTS billing_address TEXT,
  ADD COLUMN IF NOT EXISTS delivery_address TEXT,
  ADD COLUMN IF NOT EXISTS gstin TEXT,
  ADD COLUMN IF NOT EXISTS linked_crm_lead_id TEXT,
  ADD COLUMN IF NOT EXISTS linked_crm_quotation_id TEXT;

CREATE TABLE IF NOT EXISTS public.quotation_automation_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL UNIQUE REFERENCES public.accounts(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'disabled' CHECK (mode IN ('disabled','test_only','draft_only','approval_required','automatic')),
  owner_authorized_automatic BOOLEAN NOT NULL DEFAULT FALSE,
  integration_id UUID REFERENCES public.integrations(id) ON DELETE SET NULL,
  create_on_price_enquiry BOOLEAN NOT NULL DEFAULT FALSE,
  require_human_approval BOOLEAN NOT NULL DEFAULT TRUE,
  default_payment_terms TEXT NOT NULL DEFAULT '100% Advance against Proforma Invoice',
  default_validity_days INTEGER NOT NULL DEFAULT 15,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.conversation_crm_quotations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  integration_id UUID REFERENCES public.integrations(id) ON DELETE SET NULL,
  crm_quotation_id TEXT,
  crm_quotation_number TEXT,
  crm_lead_id TEXT,
  crm_customer_id TEXT,
  line_items JSONB NOT NULL DEFAULT '[]'::JSONB,
  subtotal NUMERIC NOT NULL DEFAULT 0,
  tax_amount NUMERIC NOT NULL DEFAULT 0,
  total_amount NUMERIC NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'INR',
  quotation_status TEXT NOT NULL DEFAULT 'Draft',
  approval_status TEXT NOT NULL DEFAULT 'Pending',
  pdf_url TEXT,
  share_url TEXT,
  sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('draft','pending_approval','approved','sent','failed','pending')),
  idempotency_key TEXT NOT NULL,
  last_synced_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_crm_quotations_account_conv
  ON public.conversation_crm_quotations (account_id, conversation_id, updated_at DESC);

ALTER TABLE public.quotation_automation_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quotation_automation_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_crm_quotations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_crm_quotations FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS account_isolation ON public.quotation_automation_settings;
  CREATE POLICY account_isolation ON public.quotation_automation_settings
    USING (account_id = public.current_account_id())
    WITH CHECK (account_id = public.current_account_id());

  DROP POLICY IF EXISTS account_isolation ON public.conversation_crm_quotations;
  CREATE POLICY account_isolation ON public.conversation_crm_quotations
    USING (account_id = public.current_account_id())
    WITH CHECK (account_id = public.current_account_id());

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.quotation_automation_settings TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.conversation_crm_quotations TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_request_queue TO businzcalls_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_provider_quota_windows TO businzcalls_app;
  END IF;
END $$;
