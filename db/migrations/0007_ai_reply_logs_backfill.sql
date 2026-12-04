-- Phase G2: Backfill missing whatsapp_config_id in historical ai_reply_logs
-- Idempotent, transaction-safe, and preserves all existing valid connection references.

DO $$
DECLARE
  backfilled_count INTEGER := 0;
  unresolved_count INTEGER := 0;
BEGIN
  UPDATE public.ai_reply_logs arl
  SET whatsapp_config_id = c.whatsapp_config_id
  FROM public.conversations c
  INNER JOIN public.whatsapp_config wc
    ON wc.id = c.whatsapp_config_id
   AND wc.account_id = c.account_id
  WHERE arl.conversation_id = c.id
    AND arl.account_id = c.account_id
    AND arl.whatsapp_config_id IS NULL
    AND c.whatsapp_config_id IS NOT NULL;

  GET DIAGNOSTICS backfilled_count = ROW_COUNT;

  SELECT count(*)::int
    INTO unresolved_count
    FROM public.ai_reply_logs
   WHERE whatsapp_config_id IS NULL;

  RAISE NOTICE '[0007_ai_reply_logs_backfill] backfilled=% unresolved=%',
    backfilled_count, unresolved_count;
END $$;
