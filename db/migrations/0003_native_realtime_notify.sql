-- Native PostgreSQL Realtime (LISTEN/NOTIFY) triggers for Step C
-- Replaces Supabase Realtime with in-database change notifications
-- scoped by account_id, without pgvector or Supabase extensions.

CREATE SEQUENCE IF NOT EXISTS public.realtime_event_seq;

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

  -- Keep payload compact for pg_notify's 8000-byte limit.
  IF v_row IS NOT NULL AND length(v_row::text) > 5500 THEN
    v_row := v_row - 'content_text' - 'interactive_payload' - 'error_details';
  END IF;

  v_payload := json_build_object(
    'seq', nextval('public.realtime_event_seq'),
    'table', TG_TABLE_NAME,
    'op', TG_OP,
    'account_id', v_account_id::text,
    'new', v_row,
    'old', v_old,
    'ts', extract(epoch from now())::bigint
  )::text;

  IF length(v_payload) <= 7800 THEN
    PERFORM pg_notify('businzcalls_realtime', v_payload);
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'messages',
    'message_reactions',
    'conversations',
    'notifications',
    'member_presence',
    'broadcasts',
    'broadcast_recipients',
    'integration_sync_logs'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_realtime_%I ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE TRIGGER trg_realtime_%I AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.notify_realtime_event()',
      tbl, tbl
    );
  END LOOP;
END $$;
