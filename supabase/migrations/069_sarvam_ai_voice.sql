-- Phase 4: Sarvam AI Bulbul TTS for native Tamil, Tanglish, Hindi,
-- Telugu, Malayalam, Kannada, and Indian English voices.

ALTER TABLE public.whatsapp_calling_settings
  ADD COLUMN IF NOT EXISTS sarvam_api_key text,
  ADD COLUMN IF NOT EXISTS sarvam_voice text NOT NULL DEFAULT 'shubh',
  ADD COLUMN IF NOT EXISTS sarvam_language text NOT NULL DEFAULT 'ta-IN',
  ADD COLUMN IF NOT EXISTS sarvam_model text NOT NULL DEFAULT 'bulbul:v3';
