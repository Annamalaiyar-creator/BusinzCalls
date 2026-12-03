-- Hardening for voice calls (061) and integrations (063).

-- 061 let any member, viewers included, insert call records.
DROP POLICY IF EXISTS voice_calls_insert ON public.voice_calls;
CREATE POLICY voice_calls_insert ON public.voice_calls
  FOR INSERT WITH CHECK (
    is_account_member(account_id, 'agent')
    AND initiated_by = auth.uid()
  );

-- 063 had no insert policy, so every log write was rejected by RLS.
DROP POLICY IF EXISTS isl_insert ON public.integration_sync_logs;
CREATE POLICY isl_insert ON public.integration_sync_logs
  FOR INSERT WITH CHECK (EXISTS (
    SELECT 1 FROM public.integrations i
    WHERE i.id = integration_id AND is_account_member(i.account_id, 'admin')
  ));

-- Replace all of an integration's mappings in one transaction, so a failed
-- insert cannot lose the old set. SECURITY INVOKER: RLS still applies.
CREATE OR REPLACE FUNCTION public.replace_integration_mappings(
  p_integration_id uuid,
  p_mappings jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  -- Serialise concurrent saves; returns no row when RLS hides it.
  PERFORM 1 FROM integrations WHERE id = p_integration_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Integration not found' USING ERRCODE = '42501';
  END IF;

  DELETE FROM integration_field_mappings
  WHERE integration_id = p_integration_id;

  -- Offset created_at by position so reads (ordered by it) keep the order.
  INSERT INTO integration_field_mappings (
    integration_id, internal_field, external_field,
    transform, default_value, required, created_at
  )
  SELECT
    p_integration_id,
    m.value->>'internal_field',
    m.value->>'external_field',
    m.value->>'transform',
    m.value->>'default_value',
    (m.value->>'required')::boolean,
    now() + m.ordinality * interval '1 microsecond'
  FROM jsonb_array_elements(p_mappings) WITH ORDINALITY AS m(value, ordinality);
END;
$$;

REVOKE ALL ON FUNCTION public.replace_integration_mappings(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.replace_integration_mappings(uuid, jsonb) TO authenticated;
