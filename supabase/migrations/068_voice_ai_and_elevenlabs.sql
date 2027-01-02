-- Phase 3: Dedicated Voice AI API key, Call Instructions,
-- ElevenLabs 50-100+ voices & Instant Voice Cloning.

ALTER TABLE public.whatsapp_calling_settings
  ADD COLUMN IF NOT EXISTS call_instructions text,
  ADD COLUMN IF NOT EXISTS voice_ai_provider text
    CHECK (voice_ai_provider IS NULL OR voice_ai_provider IN ('openai', 'anthropic', 'openai_compatible')),
  ADD COLUMN IF NOT EXISTS voice_ai_model text,
  ADD COLUMN IF NOT EXISTS voice_ai_base_url text,
  ADD COLUMN IF NOT EXISTS voice_ai_api_key text,
  ADD COLUMN IF NOT EXISTS elevenlabs_api_key text,
  ADD COLUMN IF NOT EXISTS elevenlabs_voice_id text,
  ADD COLUMN IF NOT EXISTS elevenlabs_model_id text NOT NULL DEFAULT 'eleven_multilingual_v2';
