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
  UNIQUE (account_id, waba_id),
  UNIQUE (account_id, id)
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

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'profiles_account_id_user_id_key'
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_account_id_user_id_key UNIQUE (account_id, user_id);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_account_assignments_account_member_fkey'
  ) THEN
    ALTER TABLE public.whatsapp_account_assignments
      ADD CONSTRAINT whatsapp_account_assignments_account_member_fkey
      FOREIGN KEY (account_id, user_id)
      REFERENCES public.profiles(account_id, user_id) ON DELETE CASCADE;
  END IF;
END $$;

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
WHERE ac.account_id = p.account_id
  AND ac.whatsapp_config_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.ai_configs existing
    WHERE existing.account_id = ac.account_id
      AND existing.whatsapp_config_id IS NOT NULL
  );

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

-- 7B. Tenant-Consistent Composite Foreign Keys & Messages Consistency Trigger
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_config_account_waba_fkey') THEN
    ALTER TABLE public.whatsapp_config
      ADD CONSTRAINT whatsapp_config_account_waba_fkey
      FOREIGN KEY (account_id, waba_ref_id)
      REFERENCES public.whatsapp_wabas(account_id, id) ON DELETE SET NULL (waba_ref_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'conversations_account_wa_config_fkey') THEN
    ALTER TABLE public.conversations
      ADD CONSTRAINT conversations_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_configs_account_wa_config_fkey') THEN
    ALTER TABLE public.ai_configs
      ADD CONSTRAINT ai_configs_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_reply_logs_account_wa_config_fkey') THEN
    ALTER TABLE public.ai_reply_logs
      ADD CONSTRAINT ai_reply_logs_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'automations_account_wa_config_fkey') THEN
    ALTER TABLE public.automations
      ADD CONSTRAINT automations_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'broadcasts_account_wa_config_fkey') THEN
    ALTER TABLE public.broadcasts
      ADD CONSTRAINT broadcasts_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contacts_account_primary_wa_fkey') THEN
    ALTER TABLE public.contacts
      ADD CONSTRAINT contacts_account_primary_wa_fkey
      FOREIGN KEY (account_id, primary_whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (primary_whatsapp_config_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'flows_account_wa_config_fkey') THEN
    ALTER TABLE public.flows
      ADD CONSTRAINT flows_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'flow_runs_account_wa_config_fkey') THEN
    ALTER TABLE public.flow_runs
      ADD CONSTRAINT flow_runs_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'integration_field_mappings_account_wa_config_fkey') THEN
    ALTER TABLE public.integration_field_mappings
      ADD CONSTRAINT integration_field_mappings_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'message_templates_account_wa_config_fkey') THEN
    ALTER TABLE public.message_templates
      ADD CONSTRAINT message_templates_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pending_message_statuses_account_wa_config_fkey') THEN
    ALTER TABLE public.pending_message_statuses
      ADD CONSTRAINT pending_message_statuses_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stored_files_account_wa_config_fkey') THEN
    ALTER TABLE public.stored_files
      ADD CONSTRAINT stored_files_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_webhook_logs_account_wa_config_fkey') THEN
    ALTER TABLE public.whatsapp_webhook_logs
      ADD CONSTRAINT whatsapp_webhook_logs_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_config_audit_logs_account_wa_config_fkey') THEN
    ALTER TABLE public.whatsapp_config_audit_logs
      ADD CONSTRAINT whatsapp_config_audit_logs_account_wa_config_fkey
      FOREIGN KEY (account_id, whatsapp_config_id)
      REFERENCES public.whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.enforce_message_whatsapp_config_consistency()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  conv_account_id UUID;
  conv_wa_id UUID;
  wa_account_id UUID;
BEGIN
  IF NEW.whatsapp_config_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT account_id, whatsapp_config_id
    INTO conv_account_id, conv_wa_id
    FROM public.conversations
   WHERE id = NEW.conversation_id;

  IF conv_account_id IS NULL THEN
    RAISE EXCEPTION 'Conversation % not found for message', NEW.conversation_id
      USING ERRCODE = '23503';
  END IF;

  IF conv_wa_id IS NOT NULL AND conv_wa_id <> NEW.whatsapp_config_id THEN
    RAISE EXCEPTION 'messages.whatsapp_config_id (%) must match parent conversation.whatsapp_config_id (%)',
      NEW.whatsapp_config_id, conv_wa_id
      USING ERRCODE = '23514';
  END IF;

  SELECT account_id
    INTO wa_account_id
    FROM public.whatsapp_config
   WHERE id = NEW.whatsapp_config_id;

  IF wa_account_id IS NULL OR wa_account_id <> conv_account_id THEN
    RAISE EXCEPTION 'messages.whatsapp_config_id (%) does not belong to conversation tenant (%)',
      NEW.whatsapp_config_id, conv_account_id
      USING ERRCODE = '23503';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_messages_whatsapp_config_consistency ON public.messages;
CREATE TRIGGER trg_messages_whatsapp_config_consistency
  BEFORE INSERT OR UPDATE OF conversation_id, whatsapp_config_id
  ON public.messages
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_message_whatsapp_config_consistency();

CREATE OR REPLACE FUNCTION public.enforce_conversation_update_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.account_id IS DISTINCT FROM OLD.account_id THEN
    IF EXISTS (
      SELECT 1 FROM public.messages m
      WHERE m.conversation_id = NEW.id AND m.whatsapp_config_id IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'Cannot change conversations.account_id when connection-scoped messages exist'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.whatsapp_config_id IS DISTINCT FROM OLD.whatsapp_config_id THEN
    IF NEW.whatsapp_config_id IS NULL THEN
      -- Allow ON DELETE SET NULL when the referenced whatsapp_config has been deleted,
      -- preserving historical conversations and messages; block manual nullification
      -- while the connection still exists and messages reference it.
      IF OLD.whatsapp_config_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM public.whatsapp_config wc WHERE wc.id = OLD.whatsapp_config_id)
         AND EXISTS (
           SELECT 1 FROM public.messages m
           WHERE m.conversation_id = NEW.id AND m.whatsapp_config_id IS NOT NULL
         ) THEN
        RAISE EXCEPTION 'Cannot clear conversations.whatsapp_config_id while connection % exists and messages reference it',
          OLD.whatsapp_config_id
          USING ERRCODE = '23514';
      END IF;
    ELSE
      IF EXISTS (
        SELECT 1 FROM public.messages m
        WHERE m.conversation_id = NEW.id
          AND m.whatsapp_config_id IS NOT NULL
          AND m.whatsapp_config_id <> NEW.whatsapp_config_id
      ) THEN
        RAISE EXCEPTION 'Cannot change conversations.whatsapp_config_id to % because existing messages belong to another connection',
          NEW.whatsapp_config_id
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_conversations_update_integrity ON public.conversations;
CREATE TRIGGER trg_conversations_update_integrity
  BEFORE UPDATE OF account_id, whatsapp_config_id
  ON public.conversations
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_conversation_update_integrity();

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
