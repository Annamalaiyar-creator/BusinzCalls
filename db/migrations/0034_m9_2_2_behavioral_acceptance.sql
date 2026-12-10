-- Migration 0034: M9.2.2 Final Behavioral Acceptance Corrections
-- Forward-only migration; preserves 0001-0033 byte-for-byte.
-- 1. Task 1: Make Meta data deletion idempotent on completed retries and
--    concurrency-safe via pg_advisory_xact_lock on confirmation_code.
-- 2. Task 2: Return already_reserved from reserve_ai_provider_quota and
--    serialize concurrent identical idempotency_key reservations.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Task 1: Idempotent & concurrency-safe Meta data deletion
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_meta_data_deletion_request(
  p_confirmation_code text,
  p_meta_user_id text,
  p_status text DEFAULT 'pending',
  p_details jsonb DEFAULT '{}'::jsonb
)
RETURNS TABLE(confirmation_code text, status text, created_at timestamp with time zone, completed_at timestamp with time zone)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_code text := trim(COALESCE(p_confirmation_code, ''));
  v_meta_uid text := trim(COALESCE(p_meta_user_id, ''));
  v_existing RECORD;
BEGIN
  IF length(v_code) < 8 OR length(v_code) > 128 THEN
    RAISE EXCEPTION 'Invalid confirmation_code' USING ERRCODE = '22023';
  END IF;
  IF length(v_meta_uid) = 0 OR length(v_meta_uid) > 128 THEN
    RAISE EXCEPTION 'Invalid meta_user_id' USING ERRCODE = '22023';
  END IF;
  IF p_status NOT IN ('pending', 'completed', 'failed') THEN
    RAISE EXCEPTION 'Invalid deletion status' USING ERRCODE = '22023';
  END IF;
  IF p_details IS NOT NULL AND pg_column_size(p_details) > 16384 THEN
    RAISE EXCEPTION 'Deletion details payload exceeds size limit' USING ERRCODE = '22023';
  END IF;

  -- Serialize concurrent callers for the same confirmation_code even before row creation
  PERFORM pg_advisory_xact_lock(hashtext('meta_del:' || v_code));

  SELECT r.meta_user_id, r.status INTO v_existing
  FROM public.meta_data_deletion_requests r
  WHERE r.confirmation_code = v_code
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.meta_user_id <> v_meta_uid THEN
      RAISE EXCEPTION 'Confirmation code belongs to a different Meta user' USING ERRCODE = '42501';
    END IF;
    IF v_existing.status = 'completed' AND p_status <> 'completed' THEN
      RAISE EXCEPTION 'Cannot transition a completed data deletion request back to %', p_status USING ERRCODE = '42501';
    END IF;
    IF v_existing.status = 'completed' AND p_status = 'completed' THEN
      RETURN QUERY
      SELECT r.confirmation_code, r.status, r.created_at, r.completed_at
      FROM public.meta_data_deletion_requests r
      WHERE r.confirmation_code = v_code;
      RETURN;
    END IF;
  END IF;

  RETURN QUERY
  INSERT INTO public.meta_data_deletion_requests (
    confirmation_code, meta_user_id, status, details, completed_at
  )
  VALUES (
    v_code,
    v_meta_uid,
    p_status,
    COALESCE(p_details, '{}'::jsonb),
    CASE WHEN p_status IN ('completed', 'failed') THEN NOW() ELSE NULL END
  )
  ON CONFLICT (confirmation_code) DO UPDATE SET
    status = EXCLUDED.status,
    details = COALESCE(public.meta_data_deletion_requests.details, '{}'::jsonb) || EXCLUDED.details,
    completed_at = CASE
      WHEN EXCLUDED.status IN ('completed', 'failed') THEN COALESCE(public.meta_data_deletion_requests.completed_at, NOW())
      ELSE public.meta_data_deletion_requests.completed_at
    END
  WHERE public.meta_data_deletion_requests.meta_user_id = EXCLUDED.meta_user_id
    AND public.meta_data_deletion_requests.status <> 'completed'
  RETURNING
    meta_data_deletion_requests.confirmation_code,
    meta_data_deletion_requests.status,
    meta_data_deletion_requests.created_at,
    meta_data_deletion_requests.completed_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.execute_meta_data_deletion(
  p_confirmation_code text,
  p_meta_user_id text
)
RETURNS TABLE(
  confirmation_code text,
  status text,
  deauthorized_connections integer,
  cleared_configs integer,
  deleted_onboarding_sessions integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_code text := trim(COALESCE(p_confirmation_code, ''));
  v_meta_uid text := trim(COALESCE(p_meta_user_id, ''));
  v_existing RECORD;
  v_deauth integer := 0;
  v_cleared integer := 0;
  v_sessions integer := 0;
  v_cleared_ids uuid[];
  v_rec RECORD;
BEGIN
  IF length(v_code) < 8 OR length(v_code) > 128 THEN
    RAISE EXCEPTION 'Invalid confirmation_code' USING ERRCODE = '22023';
  END IF;
  IF length(v_meta_uid) = 0 OR length(v_meta_uid) > 128 THEN
    RAISE EXCEPTION 'Invalid meta_user_id' USING ERRCODE = '22023';
  END IF;

  -- Serialize competing callbacks for the same confirmation_code before row exists
  PERFORM pg_advisory_xact_lock(hashtext('meta_del:' || v_code));

  SELECT r.confirmation_code, r.meta_user_id, r.status, r.details
  INTO v_existing
  FROM public.meta_data_deletion_requests r
  WHERE r.confirmation_code = v_code
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.meta_user_id <> v_meta_uid THEN
      RAISE EXCEPTION 'Confirmation code belongs to a different Meta user' USING ERRCODE = '42501';
    END IF;
    IF v_existing.status = 'completed' THEN
      RETURN QUERY SELECT
        v_existing.confirmation_code,
        v_existing.status,
        COALESCE((v_existing.details->>'deauthorizedConnections')::integer, 0),
        COALESCE((v_existing.details->>'clearedConfigs')::integer, 0),
        COALESCE((v_existing.details->>'deletedOnboardingSessions')::integer, 0);
      RETURN;
    END IF;
  END IF;

  PERFORM * FROM public.record_meta_data_deletion_request(
    v_code,
    v_meta_uid,
    'pending',
    jsonb_build_object('source', 'meta_signed_request')
  );

  v_deauth := public.deauthorize_meta_user_connections(v_meta_uid);

  PERFORM set_config('app.webhook_lookup_fn', '1', true);
  WITH cleared AS (
    UPDATE public.whatsapp_config
    SET access_token = '',
        is_active = false,
        status = 'disconnected',
        connection_state = 'disconnected',
        meta_user_id = 'deleted:' || v_code,
        updated_at = NOW()
    WHERE meta_user_id = v_meta_uid
    RETURNING id
  )
  SELECT array_agg(id), count(*)::integer INTO v_cleared_ids, v_cleared FROM cleared;

  IF v_cleared_ids IS NOT NULL AND array_length(v_cleared_ids, 1) > 0 THEN
    DELETE FROM public.whatsapp_onboarding_sessions
    WHERE whatsapp_config_id = ANY(v_cleared_ids);
    GET DIAGNOSTICS v_sessions = ROW_COUNT;
  END IF;
  PERFORM set_config('app.webhook_lookup_fn', '0', true);

  SELECT r.confirmation_code, r.status INTO v_rec
  FROM public.record_meta_data_deletion_request(
    v_code,
    v_meta_uid,
    'completed',
    jsonb_build_object(
      'source', 'meta_signed_request',
      'deauthorizedConnections', v_deauth,
      'clearedConfigs', v_cleared,
      'deletedOnboardingSessions', v_sessions,
      'processedAt', now()
    )
  ) r;

  RETURN QUERY SELECT v_rec.confirmation_code, v_rec.status, v_deauth, v_cleared, v_sessions;
END;
$$;

REVOKE ALL ON FUNCTION public.record_meta_data_deletion_request(text, text, text, jsonb)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_worker, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.record_meta_data_deletion_request(text, text, text, jsonb)
  TO businzcalls_webhook, businzcalls_migrator;

REVOKE ALL ON FUNCTION public.execute_meta_data_deletion(text, text)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_worker, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.execute_meta_data_deletion(text, text)
  TO businzcalls_webhook, businzcalls_migrator;

-- ---------------------------------------------------------------------------
-- 2. Task 2: Serialize concurrent identical AI reservations & flag duplicates
--    Use _v2 to preserve 0033 reserve_ai_provider_quota return type for replay safety
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reserve_ai_provider_quota_v2(
  p_quota_key TEXT,
  p_window_minute TIMESTAMPTZ,
  p_estimated_tokens INTEGER,
  p_account_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS TABLE (
  reservation_id UUID,
  request_count INTEGER,
  reserved_tokens INTEGER,
  window_minute TIMESTAMPTZ,
  already_reserved BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_existing RECORD;
  v_res_id UUID;
  v_req INTEGER;
  v_tok INTEGER;
  v_idem text := NULLIF(trim(COALESCE(p_idempotency_key, '')), '');
BEGIN
  IF p_quota_key IS NULL OR trim(p_quota_key) = '' OR length(p_quota_key) > 256 THEN
    RAISE EXCEPTION 'Invalid quota key' USING ERRCODE = '22023';
  END IF;
  IF p_window_minute IS NULL OR p_window_minute < now() - INTERVAL '1 day' OR p_window_minute > now() + INTERVAL '1 day' THEN
    RAISE EXCEPTION 'Invalid quota window_minute' USING ERRCODE = '22023';
  END IF;
  IF p_estimated_tokens IS NULL OR p_estimated_tokens < 0 OR p_estimated_tokens > 1000000 THEN
    RAISE EXCEPTION 'Invalid estimated_tokens bound' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('app.ai_quota_fn', '1', true);

  IF v_idem IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('ai_resv:' || v_idem));

    SELECT r.id, r.account_id, r.quota_key, r.window_minute, r.estimated_tokens, r.status,
           w.request_count, w.reserved_tokens
    INTO v_existing
    FROM public.ai_quota_reservations r
    JOIN public.ai_provider_quota_windows w
      ON w.quota_key = r.quota_key AND w.window_minute = r.window_minute
    WHERE r.idempotency_key = v_idem
    FOR UPDATE OF r;

    IF FOUND THEN
      IF v_existing.account_id IS DISTINCT FROM p_account_id
         OR v_existing.quota_key IS DISTINCT FROM p_quota_key
         OR v_existing.estimated_tokens IS DISTINCT FROM p_estimated_tokens THEN
        PERFORM set_config('app.ai_quota_fn', '0', true);
        RAISE EXCEPTION 'Conflicting reservation payload for idempotency_key' USING ERRCODE = '22023';
      END IF;
      IF v_existing.status IN ('released', 'reconciled') THEN
        PERFORM set_config('app.ai_quota_fn', '0', true);
        RAISE EXCEPTION 'Cannot reuse % AI quota reservation', v_existing.status USING ERRCODE = '22023';
      END IF;
      PERFORM set_config('app.ai_quota_fn', '0', true);
      RETURN QUERY SELECT v_existing.id, v_existing.request_count, v_existing.reserved_tokens, v_existing.window_minute, true;
      RETURN;
    END IF;
  END IF;

  INSERT INTO public.ai_provider_quota_windows (quota_key, window_minute, request_count, reserved_tokens)
  VALUES (p_quota_key, p_window_minute, 1, p_estimated_tokens)
  ON CONFLICT (quota_key, window_minute) DO UPDATE SET
    request_count = public.ai_provider_quota_windows.request_count + 1,
    reserved_tokens = public.ai_provider_quota_windows.reserved_tokens + EXCLUDED.reserved_tokens
  RETURNING
    public.ai_provider_quota_windows.request_count,
    public.ai_provider_quota_windows.reserved_tokens
  INTO v_req, v_tok;

  INSERT INTO public.ai_quota_reservations (
    account_id, quota_key, window_minute, estimated_tokens, status, idempotency_key
  )
  VALUES (
    p_account_id,
    p_quota_key,
    p_window_minute,
    p_estimated_tokens,
    'reserved',
    v_idem
  )
  RETURNING id INTO v_res_id;

  PERFORM set_config('app.ai_quota_fn', '0', true);
  RETURN QUERY SELECT v_res_id, v_req, v_tok, p_window_minute, false;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_ai_provider_quota_v2(TEXT, TIMESTAMPTZ, INTEGER, UUID, TEXT)
  FROM PUBLIC, businzcalls_app, businzcalls_auth, businzcalls_webhook, businzcalls_admin;
GRANT EXECUTE ON FUNCTION public.reserve_ai_provider_quota_v2(TEXT, TIMESTAMPTZ, INTEGER, UUID, TEXT)
  TO businzcalls_worker, businzcalls_migrator;

COMMIT;
