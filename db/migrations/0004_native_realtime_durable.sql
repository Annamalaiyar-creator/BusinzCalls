-- Durable Realtime Event Log & Trigger Hardening (Step D)
-- Provides PostgreSQL-backed missed-event recovery across PM2 restarts
-- and >500-event bursts, plus restricted SECURITY DEFINER privileges.

CREATE TABLE IF NOT EXISTS public.realtime_events (
  seq BIGINT PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  table_name TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('INSERT', 'UPDATE', 'DELETE')),
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_realtime_events_account_seq
  ON public.realtime_events(account_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_realtime_events_created_at
  ON public.realtime_events(created_at);

ALTER TABLE public.realtime_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS realtime_events_tenant_select ON public.realtime_events;
CREATE POLICY realtime_events_tenant_select ON public.realtime_events
  FOR SELECT
  USING (account_id = public.current_account_id());

CREATE OR REPLACE FUNCTION public.notify_realtime_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account_id UUID;
  v_row JSONB;
  v_old JSONB;
  v_seq BIGINT;
  v_event JSONB;
  v_payload TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_old := to_jsonb(OLD);
    v_row := NULL;
  ELSE
    v_row := to_jsonb(NEW);
    v_old := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE NULL END;
  END IF;

  IF TG_TABLE_NAME = 'messages' OR TG_TABLE_NAME = 'message_reactions' THEN
    SELECT c.account_id INTO v_account_id
    FROM public.conversations c
    WHERE c.id = COALESCE(NEW.conversation_id, OLD.conversation_id)
    LIMIT 1;
  ELSIF TG_TABLE_NAME = 'broadcast_recipients' THEN
    SELECT b.account_id INTO v_account_id
    FROM public.broadcasts b
    WHERE b.id = COALESCE(NEW.broadcast_id, OLD.broadcast_id)
    LIMIT 1;
  ELSE
    v_account_id := NULLIF(COALESCE(v_row->>'account_id', v_old->>'account_id'), '')::uuid;
  END IF;

  IF v_account_id IS NULL THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF v_row IS NOT NULL AND length(v_row::text) > 5500 THEN
    v_row := v_row - 'content_text' - 'interactive_payload' - 'error_details';
  END IF;

  v_seq := nextval('public.realtime_event_seq');
  v_event := jsonb_build_object(
    'seq', v_seq,
    'table', TG_TABLE_NAME,
    'op', TG_OP,
    'account_id', v_account_id::text,
    'new', v_row,
    'old', v_old,
    'ts', extract(epoch from now())::bigint
  );

  INSERT INTO public.realtime_events (seq, account_id, table_name, op, payload)
  VALUES (v_seq, v_account_id, TG_TABLE_NAME, TG_OP, v_event);

  -- Opportunistic bounded retention (keep last 1 hour) on ~1% of writes.
  IF (v_seq % 100) = 0 THEN
    DELETE FROM public.realtime_events
    WHERE created_at < now() - interval '1 hour';
  END IF;

  v_payload := v_event::text;
  IF length(v_payload) <= 7800 THEN
    PERFORM pg_notify('businzcalls_realtime', v_payload);
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION public.notify_realtime_event() FROM PUBLIC;
