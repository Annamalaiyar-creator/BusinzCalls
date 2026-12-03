-- Phase 1 WhatsApp foundation controls:
--   1. Independent enable/disable toggles for messaging automation and
--      voice calling (both default FALSE so live auto-replies and
--      calling remain off until explicitly enabled).
--   2. Safe dry-run mode toggle for webhook testing without mutating
--      customer data or sending outbound replies.
--   3. Sanitized webhook event log table for observability across
--      messages, calls, template updates, test events, and unknown
--      webhook fields.

ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS messaging_automation_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS voice_calling_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS dry_run_mode BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS whatsapp_webhook_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID REFERENCES accounts(id) ON DELETE CASCADE,
  phone_number_id TEXT,
  field TEXT NOT NULL,
  api_version TEXT,
  event_type TEXT NOT NULL,
  is_test BOOLEAN NOT NULL DEFAULT false,
  is_dry_run BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL,
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_webhook_logs_account_created
  ON whatsapp_webhook_logs(account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_whatsapp_webhook_logs_created
  ON whatsapp_webhook_logs(created_at DESC);

ALTER TABLE whatsapp_webhook_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS whatsapp_webhook_logs_select ON whatsapp_webhook_logs;
CREATE POLICY whatsapp_webhook_logs_select
  ON whatsapp_webhook_logs
  FOR SELECT
  USING (account_id IS NOT NULL AND is_account_member(account_id));
