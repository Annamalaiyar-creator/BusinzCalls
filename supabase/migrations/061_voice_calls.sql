-- Voice call log for outbound automated calls (Twilio).
CREATE TABLE IF NOT EXISTS public.voice_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  initiated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  contact_id uuid REFERENCES public.contacts(id) ON DELETE SET NULL,
  to_number text NOT NULL,
  message text NOT NULL,
  provider text NOT NULL DEFAULT 'twilio',
  provider_call_sid text,
  status text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS voice_calls_account_idx ON public.voice_calls (account_id, created_at DESC);

ALTER TABLE public.voice_calls ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS voice_calls_select ON public.voice_calls;
DROP POLICY IF EXISTS voice_calls_insert ON public.voice_calls;

-- Account members can read their account's calls.
CREATE POLICY voice_calls_select ON public.voice_calls
  FOR SELECT USING (
    account_id IN (SELECT account_id FROM public.profiles WHERE user_id = auth.uid())
  );

-- Agents+ can insert.
CREATE POLICY voice_calls_insert ON public.voice_calls
  FOR INSERT WITH CHECK (
    account_id IN (SELECT account_id FROM public.profiles WHERE user_id = auth.uid())
  );
