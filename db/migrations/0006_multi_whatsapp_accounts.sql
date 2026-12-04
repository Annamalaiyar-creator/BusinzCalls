-- Phase G: Multi-Number WhatsApp Business Account Architecture
-- Additive, idempotent, and rollback-compatible migration.

-- 1. Meta WABA Registry (one workspace -> many WABAs -> many phone numbers)
CREATE TABLE IF NOT EXISTS public.whatsapp_wabas (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  waba_id TEXT NOT NULL,
  name TEXT,
  business_portfolio_id TEXT,
  meta_app_id TEXT,
  encrypted_access_token TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, waba_id)
);

ALTER TABLE public.whatsapp_wabas ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'whatsapp_wabas' AND policyname = 'tenant_isolation'
  ) THEN
    EXECUTE 'CREATE POLICY tenant_isolation ON public.whatsapp_wabas
      USING (account_id = public.current_account_id())
      WITH CHECK (account_id = public.current_account_id())';
  END IF;
END $$;

-- 2. Enhance whatsapp_config for multi-number connections
ALTER TABLE public.whatsapp_config
  ADD COLUMN IF NOT EXISTS waba_ref_id UUID REFERENCES public.whatsapp_wabas(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS display_phone_number TEXT,
  ADD COLUMN IF NOT EXISTS business_portfolio_id TEXT,
  ADD COLUMN IF NOT EXISTS meta_app_id TEXT,
  ADD COLUMN IF NOT EXISTS quality_rating TEXT NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN IF NOT EXISTS registration_status TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS webhook_health TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS idx_whatsapp_config_account_active
  ON public.whatsapp_config(account_id, is_active, is_default DESC);

-- 3. Employee-to-WhatsApp-Account Assignments
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_config_account_id_id_key'
  ) THEN
    ALTER TABLE public.whatsapp_config
      ADD CONSTRAINT whatsapp_config_account_id_id_key UNIQUE (account_id, id);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.whatsapp_account_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  whatsapp_config_id UUID NOT NULL REFERENCES public.whatsapp_config(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (whatsapp_config_id, user_id),
  FOREIGN KEY (account_id, whatsapp_config_id)
    REFERENCES public.whatsapp_config(account_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_wa_assignments_user
  ON public.whatsapp_account_assignments(account_id, user_id);

ALTER TABLE public.whatsapp_account_assignments ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'whatsapp_account_assignments' AND policyname = 'tenant_isolation'
  ) THEN
    EXECUTE 'CREATE POLICY tenant_isolation ON public.whatsapp_account_assignments
      USING (account_id = public.current_account_id())
      WITH CHECK (account_id = public.current_account_id())';
  END IF;
END $$;

-- 4. Configuration Audit Log
CREATE TABLE IF NOT EXISTS public.whatsapp_config_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE SET NULL,
  actor_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_wa_audit_account_created
  ON public.whatsapp_config_audit_logs(account_id, created_at DESC);

ALTER TABLE public.whatsapp_config_audit_logs ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'whatsapp_config_audit_logs' AND policyname = 'tenant_isolation'
  ) THEN
    EXECUTE 'CREATE POLICY tenant_isolation ON public.whatsapp_config_audit_logs
      USING (account_id = public.current_account_id())
      WITH CHECK (account_id = public.current_account_id())';
  END IF;
END $$;

-- 5. Per-connection AI Configurations (preserving workspace default when whatsapp_config_id IS NULL)
ALTER TABLE public.ai_configs
  DROP CONSTRAINT IF EXISTS ai_configs_account_id_key;

ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS inherit_workspace_defaults BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS ai_configs_workspace_default_idx
  ON public.ai_configs(account_id)
  WHERE whatsapp_config_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ai_configs_connection_idx
  ON public.ai_configs(whatsapp_config_id)
  WHERE whatsapp_config_id IS NOT NULL;

-- 6. Channel-scoping columns across related tables
ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS primary_whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE SET NULL;

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE SET NULL;

ALTER TABLE public.stored_files
  ADD COLUMN IF NOT EXISTS whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE SET NULL;

ALTER TABLE public.ai_reply_logs
  ADD COLUMN IF NOT EXISTS whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE SET NULL;

ALTER TABLE public.automations
  ADD COLUMN IF NOT EXISTS whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE SET NULL;

ALTER TABLE public.flows
  ADD COLUMN IF NOT EXISTS whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE SET NULL;

ALTER TABLE public.flow_runs
  ADD COLUMN IF NOT EXISTS whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE SET NULL;

ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE SET NULL;

ALTER TABLE public.message_templates
  ADD COLUMN IF NOT EXISTS whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE SET NULL;

ALTER TABLE public.pending_message_statuses
  ADD COLUMN IF NOT EXISTS whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE SET NULL;

ALTER TABLE public.integration_field_mappings
  ADD COLUMN IF NOT EXISTS whatsapp_config_id UUID REFERENCES public.whatsapp_config(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_account_contact_wa
  ON public.conversations(account_id, contact_id, whatsapp_config_id)
  WHERE whatsapp_config_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_conversations_wa_config
  ON public.conversations(account_id, whatsapp_config_id, last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_wa_config
  ON public.messages(conversation_id, whatsapp_config_id);

-- 7. Backfill existing production data to each workspace's primary whatsapp_config
INSERT INTO public.whatsapp_wabas (account_id, waba_id, name, business_portfolio_id, meta_app_id)
SELECT DISTINCT ON (wc.account_id, wc.waba_id)
  wc.account_id,
  wc.waba_id,
  COALESCE(wc.display_name, 'Primary WABA'),
  wc.business_portfolio_id,
  wc.meta_app_id
FROM public.whatsapp_config wc
WHERE wc.waba_id IS NOT NULL AND btrim(wc.waba_id) <> ''
ON CONFLICT (account_id, waba_id) DO NOTHING;

UPDATE public.whatsapp_config wc
SET waba_ref_id = ww.id,
    registration_status = CASE WHEN wc.registered_at IS NOT NULL THEN 'registered' ELSE 'pending' END
FROM public.whatsapp_wabas ww
WHERE ww.account_id = wc.account_id
  AND ww.waba_id = wc.waba_id
  AND wc.waba_ref_id IS NULL;

WITH primary_wa AS (
  SELECT DISTINCT ON (account_id) account_id, id AS whatsapp_config_id
  FROM public.whatsapp_config
  ORDER BY account_id, is_default DESC, created_at ASC
)
UPDATE public.conversations c
SET whatsapp_config_id = p.whatsapp_config_id
FROM primary_wa p
WHERE c.account_id = p.account_id AND c.whatsapp_config_id IS NULL;

UPDATE public.messages m
SET whatsapp_config_id = c.whatsapp_config_id
FROM public.conversations c
WHERE m.conversation_id = c.id
  AND m.whatsapp_config_id IS NULL
  AND c.whatsapp_config_id IS NOT NULL;

WITH primary_wa AS (
  SELECT DISTINCT ON (account_id) account_id, id AS whatsapp_config_id
  FROM public.whatsapp_config
  ORDER BY account_id, is_default DESC, created_at ASC
)
UPDATE public.contacts ct
SET primary_whatsapp_config_id = p.whatsapp_config_id
FROM primary_wa p
WHERE ct.account_id = p.account_id AND ct.primary_whatsapp_config_id IS NULL;

WITH primary_wa AS (
  SELECT DISTINCT ON (account_id) account_id, id AS whatsapp_config_id
  FROM public.whatsapp_config
  ORDER BY account_id, is_default DESC, created_at ASC
)
UPDATE public.ai_configs ac
SET whatsapp_config_id = p.whatsapp_config_id
FROM primary_wa p
WHERE ac.account_id = p.account_id AND ac.whatsapp_config_id IS NULL;

WITH primary_wa AS (
  SELECT DISTINCT ON (account_id) account_id, id AS whatsapp_config_id
  FROM public.whatsapp_config
  ORDER BY account_id, is_default DESC, created_at ASC
)
UPDATE public.ai_reply_logs arl
SET whatsapp_config_id = COALESCE(
  (SELECT c.whatsapp_config_id FROM public.conversations c WHERE c.id = arl.conversation_id),
  p.whatsapp_config_id
)
FROM primary_wa p
WHERE arl.account_id = p.account_id AND arl.whatsapp_config_id IS NULL;

WITH primary_wa AS (
  SELECT DISTINCT ON (account_id) account_id, id AS whatsapp_config_id
  FROM public.whatsapp_config
  ORDER BY account_id, is_default DESC, created_at ASC
)
UPDATE public.automations a
SET whatsapp_config_id = p.whatsapp_config_id
FROM primary_wa p
WHERE a.account_id = p.account_id AND a.whatsapp_config_id IS NULL;

WITH primary_wa AS (
  SELECT DISTINCT ON (account_id) account_id, id AS whatsapp_config_id
  FROM public.whatsapp_config
  ORDER BY account_id, is_default DESC, created_at ASC
)
UPDATE public.flows f
SET whatsapp_config_id = p.whatsapp_config_id
FROM primary_wa p
WHERE f.account_id = p.account_id AND f.whatsapp_config_id IS NULL;

WITH primary_wa AS (
  SELECT DISTINCT ON (account_id) account_id, id AS whatsapp_config_id
  FROM public.whatsapp_config
  ORDER BY account_id, is_default DESC, created_at ASC
)
UPDATE public.flow_runs fr
SET whatsapp_config_id = p.whatsapp_config_id
FROM primary_wa p
WHERE fr.account_id = p.account_id AND fr.whatsapp_config_id IS NULL;

WITH primary_wa AS (
  SELECT DISTINCT ON (account_id) account_id, id AS whatsapp_config_id
  FROM public.whatsapp_config
  ORDER BY account_id, is_default DESC, created_at ASC
)
UPDATE public.broadcasts b
SET whatsapp_config_id = p.whatsapp_config_id
FROM primary_wa p
WHERE b.account_id = p.account_id AND b.whatsapp_config_id IS NULL;

WITH primary_wa AS (
  SELECT DISTINCT ON (account_id) account_id, id AS whatsapp_config_id
  FROM public.whatsapp_config
  ORDER BY account_id, is_default DESC, created_at ASC
)
UPDATE public.message_templates mt
SET whatsapp_config_id = p.whatsapp_config_id
FROM primary_wa p
WHERE mt.account_id = p.account_id AND mt.whatsapp_config_id IS NULL;

WITH primary_wa AS (
  SELECT DISTINCT ON (account_id) account_id, id AS whatsapp_config_id
  FROM public.whatsapp_config
  ORDER BY account_id, is_default DESC, created_at ASC
)
UPDATE public.stored_files sf
SET whatsapp_config_id = p.whatsapp_config_id
FROM primary_wa p
WHERE sf.account_id = p.account_id AND sf.whatsapp_config_id IS NULL;

WITH primary_wa AS (
  SELECT DISTINCT ON (account_id) account_id, id AS whatsapp_config_id
  FROM public.whatsapp_config
  ORDER BY account_id, is_default DESC, created_at ASC
)
UPDATE public.pending_message_statuses pms
SET whatsapp_config_id = p.whatsapp_config_id
FROM primary_wa p
WHERE pms.account_id = p.account_id AND pms.whatsapp_config_id IS NULL;

WITH primary_wa AS (
  SELECT DISTINCT ON (account_id) account_id, id AS whatsapp_config_id
  FROM public.whatsapp_config
  ORDER BY account_id, is_default DESC, created_at ASC
)
UPDATE public.integration_field_mappings ifm
SET whatsapp_config_id = p.whatsapp_config_id
FROM primary_wa p
WHERE ifm.account_id = p.account_id AND ifm.whatsapp_config_id IS NULL;

-- 8. Runtime role grants
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.whatsapp_wabas,
      public.whatsapp_account_assignments,
      public.whatsapp_config_audit_logs
    TO businzcalls_app;
  END IF;
END $$;
