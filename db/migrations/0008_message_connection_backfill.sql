-- Phase G4: Backfill missing whatsapp_config_id on historical messages
-- Forward-only, transactional, idempotent, and preserves all existing valid
-- non-NULL connection references, message IDs, content, timestamps, sender
-- details, AI flags, and delivery statuses.

BEGIN;

DO $$
DECLARE
  total_before INTEGER := 0;
  total_after INTEGER := 0;
  backfilled_count INTEGER := 0;
  unresolved_count INTEGER := 0;
BEGIN
  SELECT count(*)::int INTO total_before FROM public.messages;

  UPDATE public.messages m
  SET whatsapp_config_id = c.whatsapp_config_id
  FROM public.conversations c
  INNER JOIN public.whatsapp_config wc
    ON wc.id = c.whatsapp_config_id
   AND wc.account_id = c.account_id
  WHERE m.conversation_id = c.id
    AND m.whatsapp_config_id IS NULL
    AND c.whatsapp_config_id IS NOT NULL;

  GET DIAGNOSTICS backfilled_count = ROW_COUNT;

  SELECT count(*)::int INTO total_after FROM public.messages;
  IF total_after <> total_before THEN
    RAISE EXCEPTION '[0008_message_connection_backfill] row count mismatch: before=% after=%',
      total_before, total_after;
  END IF;

  SELECT count(*)::int
    INTO unresolved_count
    FROM public.messages
   WHERE whatsapp_config_id IS NULL;

  RAISE NOTICE '[0008_message_connection_backfill] total_before=% backfilled=% unresolved=% total_after=%',
    total_before, backfilled_count, unresolved_count, total_after;
END $$;

COMMIT;
