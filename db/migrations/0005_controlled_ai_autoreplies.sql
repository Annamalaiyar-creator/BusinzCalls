-- Phase F: Controlled WhatsApp AI Automatic Replies
-- Adds reply_mode ('disabled' | 'test' | 'live'), approved_test_numbers, and ai_reply_logs.

ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS reply_mode TEXT NOT NULL DEFAULT 'disabled'
    CHECK (reply_mode IN ('disabled', 'test', 'live')),
  ADD COLUMN IF NOT EXISTS approved_test_numbers TEXT[] NOT NULL DEFAULT ARRAY['+917092996057']::TEXT[];

UPDATE public.ai_configs
SET reply_mode = CASE WHEN auto_reply_enabled = true THEN 'live' ELSE 'disabled' END
WHERE reply_mode = 'disabled' AND auto_reply_enabled = true;

CREATE TABLE IF NOT EXISTS public.ai_reply_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  incoming_message_id TEXT,
  outgoing_message_id TEXT,
  provider TEXT,
  model TEXT,
  response_time_ms INTEGER,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  total_tokens INTEGER,
  reply_status TEXT NOT NULL CHECK (reply_status IN ('sent', 'skipped', 'failed', 'handoff')),
  failure_reason TEXT,
  skipped_reason TEXT,
  human_takeover BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_reply_logs_account_created_idx
  ON public.ai_reply_logs(account_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS ai_reply_logs_dedup_sent_idx
  ON public.ai_reply_logs(account_id, incoming_message_id)
  WHERE incoming_message_id IS NOT NULL AND reply_status = 'sent';

ALTER TABLE public.ai_reply_logs ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ai_reply_logs' AND policyname = 'tenant_isolation'
  ) THEN
    EXECUTE 'CREATE POLICY tenant_isolation ON public.ai_reply_logs
      USING (account_id = public.current_account_id())
      WITH CHECK (account_id = public.current_account_id())';
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_reply_logs TO businzcalls_app;
  END IF;
END $$;
