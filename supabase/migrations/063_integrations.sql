-- Universal CRM/ERP integration engine (Phase 3).

CREATE TABLE IF NOT EXISTS public.integrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  name text NOT NULL,
  type text NOT NULL CHECK (type IN ('native','custom')),
  provider text NOT NULL,
  status text NOT NULL DEFAULT 'disconnected'
    CHECK (status IN ('connected','disconnected','error','testing')),
  base_url text,
  auth_type text NOT NULL DEFAULT 'none'
    CHECK (auth_type IN ('none','api_key','bearer','basic','oauth2','custom_header')),
  credentials text,                 -- AES-256-GCM encrypted JSON
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_tested_at timestamptz,
  last_test_result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS integrations_account_idx ON public.integrations (account_id, created_at DESC);

ALTER TABLE public.integrations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS integrations_select ON public.integrations;
CREATE POLICY integrations_select ON public.integrations
  FOR SELECT USING (is_account_member(account_id));
DROP POLICY IF EXISTS integrations_insert ON public.integrations;
CREATE POLICY integrations_insert ON public.integrations
  FOR INSERT WITH CHECK (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS integrations_update ON public.integrations;
CREATE POLICY integrations_update ON public.integrations
  FOR UPDATE USING (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS integrations_delete ON public.integrations;
CREATE POLICY integrations_delete ON public.integrations
  FOR DELETE USING (is_account_member(account_id, 'admin'));

-- Field mappings
CREATE TABLE IF NOT EXISTS public.integration_field_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  integration_id uuid NOT NULL REFERENCES public.integrations(id) ON DELETE CASCADE,
  internal_field text NOT NULL,
  external_field text NOT NULL,
  transform text NOT NULL DEFAULT 'none'
    CHECK (transform IN ('none','lowercase','uppercase','trim','phone_e164','date_iso','number','boolean','json')),
  default_value text,
  required boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ifm_integration_idx ON public.integration_field_mappings (integration_id);

ALTER TABLE public.integration_field_mappings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ifm_select ON public.integration_field_mappings;
CREATE POLICY ifm_select ON public.integration_field_mappings
  FOR SELECT USING (EXISTS (SELECT 1 FROM public.integrations i WHERE i.id = integration_id AND is_account_member(i.account_id)));
DROP POLICY IF EXISTS ifm_modify ON public.integration_field_mappings;
CREATE POLICY ifm_modify ON public.integration_field_mappings
  FOR ALL USING (EXISTS (SELECT 1 FROM public.integrations i WHERE i.id = integration_id AND is_account_member(i.account_id, 'admin')));

-- Sync logs
CREATE TABLE IF NOT EXISTS public.integration_sync_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  integration_id uuid NOT NULL REFERENCES public.integrations(id) ON DELETE CASCADE,
  direction text NOT NULL CHECK (direction IN ('inbound','outbound')),
  entity_type text NOT NULL,
  status text NOT NULL CHECK (status IN ('success','failed','pending','retrying')),
  request_payload jsonb,
  response_payload jsonb,
  error text,
  duration_ms integer,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS isl_integration_idx ON public.integration_sync_logs (integration_id, created_at DESC);

ALTER TABLE public.integration_sync_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS isl_select ON public.integration_sync_logs;
CREATE POLICY isl_select ON public.integration_sync_logs
  FOR SELECT USING (EXISTS (SELECT 1 FROM public.integrations i WHERE i.id = integration_id AND is_account_member(i.account_id)));

-- Sync queue
CREATE TABLE IF NOT EXISTS public.integration_sync_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  integration_id uuid NOT NULL REFERENCES public.integrations(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','done','failed')),
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  next_retry_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS isq_status_idx ON public.integration_sync_queue (status, next_retry_at);

ALTER TABLE public.integration_sync_queue ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS isq_select ON public.integration_sync_queue;
CREATE POLICY isq_select ON public.integration_sync_queue
  FOR SELECT USING (EXISTS (SELECT 1 FROM public.integrations i WHERE i.id = integration_id AND is_account_member(i.account_id)));