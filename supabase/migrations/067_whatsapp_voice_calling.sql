-- Phase 2: Full WhatsApp Voice Calling API, Hybrid AI Routing,
-- Call Permissions, Consent Announcements, Recording/Transcript/Summary,
-- and per-contact calling preferences.

-- 1. Workspace-level calling settings (one row per account).
CREATE TABLE IF NOT EXISTS public.whatsapp_calling_settings (
  account_id uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  routing_mode text NOT NULL DEFAULT 'human'
    CHECK (routing_mode IN ('human', 'ai', 'hybrid')),
  no_agent_fallback text NOT NULL DEFAULT 'ai'
    CHECK (no_agent_fallback IN ('ai', 'queue', 'voicemail', 'callback')),
  default_ai_agent_id uuid,
  consent_enabled boolean NOT NULL DEFAULT true,
  consent_text text NOT NULL DEFAULT 'This call may be recorded for quality and training purposes.',
  consent_audio_url text,
  auto_grant_callback_permission boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.whatsapp_calling_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS whatsapp_calling_settings_select ON public.whatsapp_calling_settings;
CREATE POLICY whatsapp_calling_settings_select
  ON public.whatsapp_calling_settings
  FOR SELECT
  USING (is_account_member(account_id));

DROP POLICY IF EXISTS whatsapp_calling_settings_modify ON public.whatsapp_calling_settings;
CREATE POLICY whatsapp_calling_settings_modify
  ON public.whatsapp_calling_settings
  FOR ALL
  USING (is_account_member(account_id))
  WITH CHECK (is_account_member(account_id));

-- 2. Per-contact calling preferences & Meta call permission tracking.
ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS do_not_call boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_vip boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS call_permission_status text NOT NULL DEFAULT 'none'
    CHECK (call_permission_status IN ('none', 'requested', 'granted', 'denied', 'expired')),
  ADD COLUMN IF NOT EXISTS call_permission_permanent boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS call_permission_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS call_permission_requests_this_week integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS call_permission_week_started_at timestamptz;

-- 3. Extend public.voice_calls for WhatsApp Calling, inbound/outbound logs,
--    hybrid routing, recordings, Whisper transcripts, AI summaries & callbacks.
ALTER TABLE public.voice_calls
  ADD COLUMN IF NOT EXISTS direction text NOT NULL DEFAULT 'outbound'
    CHECK (direction IN ('outbound', 'inbound')),
  ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'pstn'
    CHECK (channel IN ('whatsapp', 'pstn')),
  ADD COLUMN IF NOT EXISTS conversation_id uuid REFERENCES public.conversations(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS whatsapp_config_id uuid REFERENCES public.whatsapp_config(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS handled_by text NOT NULL DEFAULT 'human'
    CHECK (handled_by IN ('human', 'ai', 'hybrid')),
  ADD COLUMN IF NOT EXISTS assigned_user_id uuid,
  ADD COLUMN IF NOT EXISTS from_number text,
  ADD COLUMN IF NOT EXISTS consent_played boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS recording_url text,
  ADD COLUMN IF NOT EXISTS transcript text,
  ADD COLUMN IF NOT EXISTS summary text,
  ADD COLUMN IF NOT EXISTS duration_seconds integer,
  ADD COLUMN IF NOT EXISTS callback_meta jsonb,
  ADD COLUMN IF NOT EXISTS ended_at timestamptz;

CREATE INDEX IF NOT EXISTS voice_calls_conversation_idx
  ON public.voice_calls (account_id, conversation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS voice_calls_provider_sid_idx
  ON public.voice_calls (provider_call_sid)
  WHERE provider_call_sid IS NOT NULL;

DROP POLICY IF EXISTS voice_calls_update ON public.voice_calls;
CREATE POLICY voice_calls_update
  ON public.voice_calls
  FOR UPDATE
  USING (is_account_member(account_id))
  WITH CHECK (is_account_member(account_id));
