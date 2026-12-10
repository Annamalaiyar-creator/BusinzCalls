-- ============================================================
-- Phase M9.2: Complete Multi-Tenant Database Security Hardening
-- 1. Fix search_path on peek_account_invitation SECURITY DEFINER.
-- 2. Add narrowly scoped SECURITY DEFINER auth/webhook/cron helpers.
-- 3. Enable & force RLS on accounts, users, profiles, ai_request_queue,
--    and ai_provider_quota_windows, plus protected-column trigger on accounts.
-- 4. Remove current_account_id() IS NULL from all 31 remaining RLS policies.
-- 5. Enforce same-tenant foreign keys / triggers across child tables
--    (including contact_tags, contact_custom_values, broadcast_recipients,
--     message_reactions, automation_steps, ai_knowledge_chunks,
--     integration_sync_logs, integration_sync_queue, conversations,
--     deals, contact_notes, and messages).
-- ============================================================

-- 1. Fix missing search_path on legacy peek_account_invitation
DO $$
BEGIN
  IF to_regprocedure('public.peek_account_invitation(text)') IS NOT NULL THEN
    ALTER FUNCTION public.peek_account_invitation(TEXT)
      SET search_path = pg_catalog, public, pg_temp;
  END IF;
EXCEPTION
  WHEN insufficient_privilege THEN
    NULL;
END $$;

-- 2. Narrowly scoped SECURITY DEFINER helpers for pre-tenant auth,
--    webhook routing, and multi-tenant cron scanning.

CREATE OR REPLACE FUNCTION public.create_password_reset_token(
  p_email TEXT,
  p_token_hash TEXT,
  p_expires_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_user_id UUID;
BEGIN
  IF p_email IS NULL OR p_token_hash IS NULL OR length(trim(p_token_hash)) < 32 OR p_expires_at IS NULL THEN
    RETURN FALSE;
  END IF;

  PERFORM set_config('app.password_reset_fn', '1', true);

  SELECT id INTO v_user_id
  FROM public.users
  WHERE lower(email) = lower(trim(p_email))
  LIMIT 1;

  IF v_user_id IS NULL THEN
    PERFORM set_config('app.password_reset_fn', '0', true);
    RETURN FALSE;
  END IF;

  INSERT INTO public.password_reset_tokens (user_id, token_hash, expires_at)
  VALUES (v_user_id, p_token_hash, p_expires_at);
  PERFORM set_config('app.password_reset_fn', '0', true);

  RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION public.redeem_invitation_new_user_v2(
  p_token_hash TEXT,
  p_email_input TEXT,
  p_password_hash TEXT,
  p_full_name TEXT
)
RETURNS TABLE (
  status INTEGER,
  error_message TEXT,
  user_id UUID,
  account_id UUID,
  role TEXT,
  email TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_inv RECORD;
  v_target_email TEXT;
  v_input_email TEXT;
  v_existing UUID;
  v_user_id UUID;
  v_display_name TEXT;
BEGIN
  PERFORM set_config('app.auth_lookup_fn', '1', true);
  PERFORM set_config('app.lifecycle_fn', '1', true);

  SELECT id, account_id, email, role, invitee_name, expires_at, accepted_at, redeemed_at, revoked_at
  INTO v_inv
  FROM public.account_invitations
  WHERE token_hash = p_token_hash
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 404, 'Invitation not found.'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF v_inv.revoked_at IS NOT NULL THEN
    RETURN QUERY SELECT 410, 'This invitation has been revoked.'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF v_inv.accepted_at IS NOT NULL OR v_inv.redeemed_at IS NOT NULL THEN
    RETURN QUERY SELECT 410, 'This invitation has already been accepted.'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF v_inv.expires_at <= now() THEN
    RETURN QUERY SELECT 410, 'This invitation has expired.'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;

  v_target_email := lower(trim(v_inv.email));
  v_input_email := lower(trim(COALESCE(p_email_input, '')));
  IF v_input_email = '' OR v_input_email <> v_target_email THEN
    RETURN QUERY SELECT 403, 'Email does not match the invited recipient.'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT u.id INTO v_existing FROM public.users u WHERE lower(u.email) = v_target_email LIMIT 1;
  IF v_existing IS NOT NULL THEN
    RETURN QUERY SELECT 409, 'An account with this email already exists. Please sign in first to accept this invitation.'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;

  PERFORM set_config('app.account_id', v_inv.account_id::text, true);
  v_display_name := COALESCE(NULLIF(trim(COALESCE(p_full_name, '')), ''), NULLIF(trim(COALESCE(v_inv.invitee_name, '')), ''), split_part(v_target_email, '@', 1));

  INSERT INTO public.users (email, password_hash)
  VALUES (v_target_email, p_password_hash)
  RETURNING id INTO v_user_id;

  INSERT INTO public.profiles (user_id, account_id, account_role, full_name)
  VALUES (v_user_id, v_inv.account_id, v_inv.role, v_display_name);

  INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
  VALUES (v_inv.account_id, v_user_id, v_inv.role, true)
  ON CONFLICT (account_id, user_id) DO UPDATE SET role = EXCLUDED.role, is_active = true;

  BEGIN
    INSERT INTO public.workspace_employees (account_id, user_id, full_name, email, role, access_mode)
    VALUES (
      v_inv.account_id,
      v_user_id,
      v_display_name,
      v_target_email,
      CASE WHEN v_inv.role IN ('owner','admin','manager') THEN v_inv.role ELSE 'employee' END,
      CASE WHEN v_inv.role IN ('owner','admin','manager') THEN 'full_access' ELSE 'limited_access' END
    )
    ON CONFLICT DO NOTHING;
  EXCEPTION WHEN others THEN
    NULL;
  END;

  IF v_inv.role = 'owner' THEN
    UPDATE public.accounts
    SET owner_user_id = COALESCE(owner_user_id, v_user_id),
        trial_starts_at = CASE
          WHEN access_type = 'free_trial' AND trial_start_policy = 'on_owner_accept'
               AND trial_starts_at IS NULL AND trial_ends_at IS NULL AND status NOT IN ('suspended', 'cancelled')
          THEN now() ELSE trial_starts_at END,
        trial_ends_at = CASE
          WHEN access_type = 'free_trial' AND trial_start_policy = 'on_owner_accept'
               AND trial_starts_at IS NULL AND trial_ends_at IS NULL AND status NOT IN ('suspended', 'cancelled')
          THEN now() + (COALESCE(trial_days, 14) || ' days')::interval ELSE trial_ends_at END,
        trial_grace_ends_at = CASE
          WHEN access_type = 'free_trial' AND trial_start_policy = 'on_owner_accept'
               AND trial_starts_at IS NULL AND trial_ends_at IS NULL AND status NOT IN ('suspended', 'cancelled')
               AND COALESCE(trial_grace_days, 0) > 0
          THEN now() + ((COALESCE(trial_days, 14) + trial_grace_days) || ' days')::interval ELSE trial_grace_ends_at END,
        updated_at = now()
    WHERE id = v_inv.account_id;
  END IF;

  UPDATE public.account_invitations
  SET accepted_at = now(), redeemed_at = now()
  WHERE id = v_inv.id;

  PERFORM set_config('app.account_id', '', true);
  PERFORM set_config('app.auth_lookup_fn', '0', true);
  PERFORM set_config('app.lifecycle_fn', '0', true);

  RETURN QUERY SELECT 201, NULL::text, v_user_id, v_inv.account_id, v_inv.role, v_target_email;
END;
$$;

CREATE OR REPLACE FUNCTION public.redeem_invitation_existing_user_v2(
  p_token_hash TEXT,
  p_user_id UUID,
  p_user_email TEXT
)
RETURNS TABLE (
  status INTEGER,
  error_message TEXT,
  user_id UUID,
  account_id UUID,
  role TEXT,
  email TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_inv RECORD;
  v_target_email TEXT;
  v_caller_email TEXT;
BEGIN
  PERFORM set_config('app.auth_lookup_fn', '1', true);
  PERFORM set_config('app.lifecycle_fn', '1', true);

  SELECT id, account_id, email, role, invitee_name, expires_at, accepted_at, redeemed_at, revoked_at
  INTO v_inv
  FROM public.account_invitations
  WHERE token_hash = p_token_hash
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 404, 'Invitation not found.'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF v_inv.revoked_at IS NOT NULL THEN
    RETURN QUERY SELECT 410, 'This invitation has been revoked.'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF v_inv.accepted_at IS NOT NULL OR v_inv.redeemed_at IS NOT NULL THEN
    RETURN QUERY SELECT 410, 'This invitation has already been accepted.'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF v_inv.expires_at <= now() THEN
    RETURN QUERY SELECT 410, 'This invitation has expired.'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;

  v_target_email := lower(trim(v_inv.email));
  v_caller_email := lower(trim(COALESCE(p_user_email, '')));
  IF v_caller_email <> v_target_email THEN
    RETURN QUERY SELECT 403, 'Signed-in account email does not match this invitation.'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::text;
    RETURN;
  END IF;

  PERFORM set_config('app.account_id', v_inv.account_id::text, true);

  INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
  VALUES (v_inv.account_id, p_user_id, v_inv.role, true)
  ON CONFLICT (account_id, user_id) DO UPDATE SET role = EXCLUDED.role, is_active = true;

  BEGIN
    INSERT INTO public.workspace_employees (account_id, user_id, full_name, email, role, access_mode)
    VALUES (
      v_inv.account_id,
      p_user_id,
      COALESCE(NULLIF(trim(COALESCE(v_inv.invitee_name, '')), ''), v_target_email),
      v_target_email,
      CASE WHEN v_inv.role IN ('owner','admin','manager') THEN v_inv.role ELSE 'employee' END,
      CASE WHEN v_inv.role IN ('owner','admin','manager') THEN 'full_access' ELSE 'limited_access' END
    )
    ON CONFLICT DO NOTHING;
  EXCEPTION WHEN others THEN
    NULL;
  END;

  IF v_inv.role = 'owner' THEN
    UPDATE public.accounts
    SET owner_user_id = COALESCE(owner_user_id, p_user_id),
        trial_starts_at = CASE
          WHEN access_type = 'free_trial' AND trial_start_policy = 'on_owner_accept'
               AND trial_starts_at IS NULL AND trial_ends_at IS NULL AND status NOT IN ('suspended', 'cancelled')
          THEN now() ELSE trial_starts_at END,
        trial_ends_at = CASE
          WHEN access_type = 'free_trial' AND trial_start_policy = 'on_owner_accept'
               AND trial_starts_at IS NULL AND trial_ends_at IS NULL AND status NOT IN ('suspended', 'cancelled')
          THEN now() + (COALESCE(trial_days, 14) || ' days')::interval ELSE trial_ends_at END,
        trial_grace_ends_at = CASE
          WHEN access_type = 'free_trial' AND trial_start_policy = 'on_owner_accept'
               AND trial_starts_at IS NULL AND trial_ends_at IS NULL AND status NOT IN ('suspended', 'cancelled')
               AND COALESCE(trial_grace_days, 0) > 0
          THEN now() + ((COALESCE(trial_days, 14) + trial_grace_days) || ' days')::interval ELSE trial_grace_ends_at END,
        updated_at = now()
    WHERE id = v_inv.account_id;
  END IF;

  UPDATE public.account_invitations
  SET accepted_at = now(), redeemed_at = now()
  WHERE id = v_inv.id;

  PERFORM set_config('app.account_id', '', true);
  PERFORM set_config('app.auth_lookup_fn', '0', true);
  PERFORM set_config('app.lifecycle_fn', '0', true);

  RETURN QUERY SELECT 200, NULL::text, p_user_id, v_inv.account_id, v_inv.role, v_target_email;
END;
$$;

CREATE OR REPLACE FUNCTION public.lookup_active_native_session(p_token_hash TEXT)
RETURNS TABLE (
  session_id UUID,
  user_id UUID,
  email TEXT,
  account_id UUID,
  account_role TEXT,
  full_name TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_token_hash IS NULL OR length(trim(p_token_hash)) < 32 THEN
    RETURN;
  END IF;

  PERFORM set_config('app.auth_lookup_fn', '1', true);
  RETURN QUERY
  SELECT
    s.id AS session_id,
    u.id AS user_id,
    u.email,
    s.account_id,
    COALESCE(m.role, p.account_role) AS account_role,
    p.full_name
  FROM public.user_sessions s
  JOIN public.users u ON u.id = s.user_id
  JOIN public.profiles p ON p.user_id = u.id
  JOIN public.accounts a ON a.id = s.account_id
  LEFT JOIN public.account_memberships m
    ON m.user_id = u.id AND m.account_id = s.account_id AND m.is_active = true
  LEFT JOIN public.account_memberships m_any
    ON m_any.user_id = u.id AND m_any.account_id = s.account_id
  WHERE s.token_hash = p_token_hash
    AND s.revoked_at IS NULL
    AND s.expires_at > now()
    AND (m.id IS NOT NULL OR (p.account_id = s.account_id AND m_any.id IS NULL))
    AND COALESCE(a.status, 'active') NOT IN ('suspended', 'cancelled')
  LIMIT 1;
  PERFORM set_config('app.auth_lookup_fn', '0', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.lookup_user_for_login(p_email TEXT)
RETURNS TABLE (
  id UUID,
  email TEXT,
  password_hash TEXT,
  account_id UUID,
  account_role TEXT,
  full_name TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_email IS NULL OR length(trim(p_email)) = 0 THEN
    RETURN;
  END IF;

  PERFORM set_config('app.auth_lookup_fn', '1', true);
  RETURN QUERY
  SELECT u.id, u.email, u.password_hash, p.account_id, p.account_role, p.full_name
  FROM public.users u
  JOIN public.profiles p ON p.user_id = u.id
  WHERE lower(u.email) = lower(trim(p_email))
  LIMIT 1;
  PERFORM set_config('app.auth_lookup_fn', '0', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.create_workspace_signup(
  p_email TEXT,
  p_password_hash TEXT,
  p_full_name TEXT,
  p_company_name TEXT
)
RETURNS TABLE (
  user_id UUID,
  account_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_email TEXT := lower(trim(p_email));
  v_existing UUID;
  v_account_id UUID;
  v_user_id UUID;
BEGIN
  IF v_email = '' OR p_password_hash IS NULL OR p_company_name IS NULL OR trim(p_company_name) = '' THEN
    RAISE EXCEPTION 'INVALID_SIGNUP_INPUT';
  END IF;

  PERFORM set_config('app.auth_lookup_fn', '1', true);

  SELECT u.id INTO v_existing
  FROM public.users u
  WHERE lower(u.email) = v_email
  LIMIT 1;

  IF v_existing IS NOT NULL THEN
    PERFORM set_config('app.auth_lookup_fn', '0', true);
    RAISE EXCEPTION 'EMAIL_ALREADY_EXISTS' USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.accounts (name)
  VALUES (trim(p_company_name))
  RETURNING id INTO v_account_id;

  INSERT INTO public.users (email, password_hash)
  VALUES (v_email, p_password_hash)
  RETURNING id INTO v_user_id;

  INSERT INTO public.profiles (user_id, account_id, account_role, full_name)
  VALUES (v_user_id, v_account_id, 'owner', NULLIF(trim(COALESCE(p_full_name, '')), ''));

  IF to_regclass('public.account_memberships') IS NOT NULL THEN
    PERFORM set_config('app.account_id', v_account_id::text, true);
    INSERT INTO public.account_memberships (user_id, account_id, role, is_active)
    VALUES (v_user_id, v_account_id, 'owner', true)
    ON CONFLICT (user_id, account_id) DO NOTHING;
    PERFORM set_config('app.account_id', '', true);
  END IF;

  PERFORM set_config('app.auth_lookup_fn', '0', true);
  RETURN QUERY SELECT v_user_id, v_account_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.lookup_api_key_by_hash(p_key_hash TEXT)
RETURNS TABLE (
  id UUID,
  account_id UUID,
  created_by UUID,
  name TEXT,
  scopes TEXT[],
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_key_hash IS NULL OR length(trim(p_key_hash)) < 16 THEN
    RETURN;
  END IF;

  PERFORM set_config('app.auth_lookup_fn', '1', true);
  RETURN QUERY
  SELECT k.id, k.account_id, k.created_by, k.name, k.scopes, k.expires_at, k.revoked_at
  FROM public.api_keys k
  WHERE k.key_hash = p_key_hash
  LIMIT 1;
  PERFORM set_config('app.auth_lookup_fn', '0', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.lookup_whatsapp_verify_tokens()
RETURNS TABLE (
  id UUID,
  verify_token TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.webhook_lookup_fn', '1', true);
  RETURN QUERY
  SELECT wc.id, wc.verify_token
  FROM public.whatsapp_config wc
  WHERE wc.verify_token IS NOT NULL;
  PERFORM set_config('app.webhook_lookup_fn', '0', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.upgrade_whatsapp_verify_token(
  p_config_id UUID,
  p_encrypted_token TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_config_id IS NULL OR p_encrypted_token IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('app.webhook_lookup_fn', '1', true);
  UPDATE public.whatsapp_config
  SET verify_token = p_encrypted_token
  WHERE id = p_config_id;
  PERFORM set_config('app.webhook_lookup_fn', '0', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.resolve_account_for_phone_number(p_phone_number_id TEXT)
RETURNS TABLE (account_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_phone_number_id IS NULL OR trim(p_phone_number_id) = '' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.webhook_lookup_fn', '1', true);
  RETURN QUERY
  SELECT wc.account_id
  FROM public.whatsapp_config wc
  WHERE wc.phone_number_id = p_phone_number_id;
  PERFORM set_config('app.webhook_lookup_fn', '0', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.list_due_automation_executions(p_limit INTEGER DEFAULT 50)
RETURNS SETOF public.automation_pending_executions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
BEGIN
  PERFORM set_config('app.cron_lookup_fn', '1', true);
  RETURN QUERY
  SELECT *
  FROM public.automation_pending_executions
  WHERE status = 'pending' AND run_at <= now()
  ORDER BY run_at ASC
  LIMIT v_limit;
  PERFORM set_config('app.cron_lookup_fn', '0', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.list_timed_out_flow_runs(
  p_now TIMESTAMPTZ,
  p_limit INTEGER DEFAULT 500
)
RETURNS TABLE (
  id UUID,
  account_id UUID,
  last_advanced_at TEXT,
  fallback_policy JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
BEGIN
  PERFORM set_config('app.cron_lookup_fn', '1', true);
  RETURN QUERY
  SELECT r.id, r.account_id, r.last_advanced_at::text AS last_advanced_at, f.fallback_policy
  FROM public.flow_runs r
  INNER JOIN public.flows f ON f.id = r.flow_id
  WHERE r.status = 'active'
    AND r.last_advanced_at <= p_now - (
      COALESCE((f.fallback_policy->>'on_timeout_hours')::numeric, 24) * interval '1 hour'
    )
  ORDER BY r.last_advanced_at ASC
  LIMIT v_limit;
  PERFORM set_config('app.cron_lookup_fn', '0', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_next_queued_ai_job(
  p_worker_id TEXT,
  p_lease_seconds INTEGER DEFAULT 60
)
RETURNS TABLE (
  id UUID,
  account_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_lease INTEGER := LEAST(GREATEST(COALESCE(p_lease_seconds, 60), 5), 600);
BEGIN
  IF p_worker_id IS NULL OR trim(p_worker_id) = '' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.cron_lookup_fn', '1', true);
  RETURN QUERY
  WITH next_job AS (
    SELECT q.id
    FROM public.ai_request_queue q
    WHERE q.status = 'queued' AND q.expires_at > NOW()
    ORDER BY q.created_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.ai_request_queue q
  SET status = 'claimed',
      worker_id = p_worker_id,
      lease_expires_at = NOW() + make_interval(secs => v_lease),
      attempts = q.attempts + 1,
      updated_at = NOW()
  FROM next_job
  WHERE q.id = next_job.id
  RETURNING q.id, q.account_id;
  PERFORM set_config('app.cron_lookup_fn', '0', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.reclaim_expired_ai_queue_leases()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_count INTEGER := 0;
BEGIN
  PERFORM set_config('app.cron_lookup_fn', '1', true);
  UPDATE public.ai_request_queue
  SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
      worker_id = NULL,
      lease_expires_at = NULL,
      updated_at = NOW()
  WHERE status = 'claimed' AND lease_expires_at < NOW();
  GET DIAGNOSTICS v_count = ROW_COUNT;

  UPDATE public.ai_request_queue
  SET status = 'expired',
      updated_at = NOW()
  WHERE status = 'queued' AND expires_at <= NOW();
  PERFORM set_config('app.cron_lookup_fn', '0', true);
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.redeem_invitation_new_user_v2(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.redeem_invitation_existing_user_v2(TEXT, UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.lookup_active_native_session(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.lookup_user_for_login(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_workspace_signup(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.lookup_api_key_by_hash(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.lookup_whatsapp_verify_tokens() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.upgrade_whatsapp_verify_token(UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_account_for_phone_number(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.list_due_automation_executions(INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.list_timed_out_flow_runs(TIMESTAMPTZ, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_next_queued_ai_job(TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reclaim_expired_ai_queue_leases() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT EXECUTE ON FUNCTION
      public.redeem_invitation_new_user_v2(TEXT, TEXT, TEXT, TEXT),
      public.redeem_invitation_existing_user_v2(TEXT, UUID, TEXT),
      public.lookup_active_native_session(TEXT),
      public.lookup_user_for_login(TEXT),
      public.create_workspace_signup(TEXT, TEXT, TEXT, TEXT),
      public.lookup_api_key_by_hash(TEXT),
      public.lookup_whatsapp_verify_tokens(),
      public.upgrade_whatsapp_verify_token(UUID, TEXT),
      public.resolve_account_for_phone_number(TEXT),
      public.list_due_automation_executions(INTEGER),
      public.list_timed_out_flow_runs(TIMESTAMPTZ, INTEGER),
      public.claim_next_queued_ai_job(TEXT, INTEGER),
      public.reclaim_expired_ai_queue_leases()
    TO businzcalls_app;
  END IF;
END $$;

-- 3. Enable & force RLS on accounts, users, profiles, ai_request_queue,
--    and ai_provider_quota_windows (zero recursive policies).

ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.accounts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS accounts_select_policy ON public.accounts;
DROP POLICY IF EXISTS accounts_insert_policy ON public.accounts;
DROP POLICY IF EXISTS accounts_update_policy ON public.accounts;
DROP POLICY IF EXISTS accounts_delete_policy ON public.accounts;

CREATE POLICY accounts_select_policy ON public.accounts
  FOR SELECT
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.auth_lookup_fn', true) = '1'
    OR id = public.current_account_id()
    OR (
      public.current_user_id() IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.account_memberships m
        WHERE m.account_id = accounts.id
          AND m.user_id = public.current_user_id()
          AND m.is_active = true
      )
    )
  );

CREATE POLICY accounts_insert_policy ON public.accounts
  FOR INSERT
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.auth_lookup_fn', true) = '1'
  );

CREATE POLICY accounts_update_policy ON public.accounts
  FOR UPDATE
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR id = public.current_account_id()
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR id = public.current_account_id()
  );

CREATE POLICY accounts_delete_policy ON public.accounts
  FOR DELETE
  USING (current_setting('app.platform_admin_context', true) = '1');

CREATE OR REPLACE FUNCTION public.enforce_accounts_protected_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_setting('app.platform_admin_context', true) = '1'
     OR current_setting('app.lifecycle_fn', true) = '1' THEN
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status
     OR NEW.access_type IS DISTINCT FROM OLD.access_type
     OR NEW.trial_days IS DISTINCT FROM OLD.trial_days
     OR NEW.trial_starts_at IS DISTINCT FROM OLD.trial_starts_at
     OR NEW.trial_ends_at IS DISTINCT FROM OLD.trial_ends_at
     OR NEW.trial_start_policy IS DISTINCT FROM OLD.trial_start_policy
     OR NEW.trial_grace_days IS DISTINCT FROM OLD.trial_grace_days
     OR NEW.trial_grace_ends_at IS DISTINCT FROM OLD.trial_grace_ends_at
     OR NEW.expiry_behavior IS DISTINCT FROM OLD.expiry_behavior
     OR NEW.subscription_ends_at IS DISTINCT FROM OLD.subscription_ends_at
     OR NEW.configured_limits IS DISTINCT FROM OLD.configured_limits
     OR NEW.enabled_features IS DISTINCT FROM OLD.enabled_features
     OR NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id THEN
    RAISE EXCEPTION 'Platform administrator privileges required to modify account lifecycle or entitlement fields'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_accounts_protected_columns ON public.accounts;
CREATE TRIGGER trg_accounts_protected_columns
  BEFORE UPDATE ON public.accounts
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_accounts_protected_columns();

-- users (references account_memberships & profiles, neither of which references users)
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS users_select_policy ON public.users;
DROP POLICY IF EXISTS users_insert_policy ON public.users;
DROP POLICY IF EXISTS users_update_policy ON public.users;
DROP POLICY IF EXISTS users_delete_policy ON public.users;

CREATE POLICY users_select_policy ON public.users
  FOR SELECT
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.auth_lookup_fn', true) = '1'
    OR current_setting('app.password_reset_fn', true) = '1'
    OR id = public.current_user_id()
    OR (
      public.current_account_id() IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.account_memberships m
        WHERE m.user_id = users.id AND m.account_id = public.current_account_id()
      )
    )
    OR (
      public.current_account_id() IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.user_id = users.id AND p.account_id = public.current_account_id()
      )
    )
  );

CREATE POLICY users_insert_policy ON public.users
  FOR INSERT
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.auth_lookup_fn', true) = '1'
  );

CREATE POLICY users_update_policy ON public.users
  FOR UPDATE
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.password_reset_fn', true) = '1'
    OR id = public.current_user_id()
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.password_reset_fn', true) = '1'
    OR id = public.current_user_id()
  );

CREATE POLICY users_delete_policy ON public.users
  FOR DELETE
  USING (current_setting('app.platform_admin_context', true) = '1');

-- profiles (no reference to users -> zero recursion)
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS profiles_select_policy ON public.profiles;
DROP POLICY IF EXISTS profiles_insert_policy ON public.profiles;
DROP POLICY IF EXISTS profiles_update_policy ON public.profiles;
DROP POLICY IF EXISTS profiles_delete_policy ON public.profiles;

CREATE POLICY profiles_select_policy ON public.profiles
  FOR SELECT
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.auth_lookup_fn', true) = '1'
    OR user_id = public.current_user_id()
    OR account_id = public.current_account_id()
  );

CREATE POLICY profiles_insert_policy ON public.profiles
  FOR INSERT
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.auth_lookup_fn', true) = '1'
    OR (public.current_account_id() IS NOT NULL AND account_id = public.current_account_id())
  );

CREATE POLICY profiles_update_policy ON public.profiles
  FOR UPDATE
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.auth_lookup_fn', true) = '1'
    OR user_id = public.current_user_id()
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.auth_lookup_fn', true) = '1'
    OR user_id = public.current_user_id()
    OR account_id = public.current_account_id()
  );

CREATE POLICY profiles_delete_policy ON public.profiles
  FOR DELETE
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR account_id = public.current_account_id()
  );

-- ai_request_queue
ALTER TABLE public.ai_request_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_request_queue FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_request_queue_tenant_isolation ON public.ai_request_queue;
CREATE POLICY ai_request_queue_tenant_isolation ON public.ai_request_queue
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.cron_lookup_fn', true) = '1'
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.cron_lookup_fn', true) = '1'
    OR account_id = public.current_account_id()
  );

-- ai_provider_quota_windows (fails closed when tenant context is missing)
ALTER TABLE public.ai_provider_quota_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_provider_quota_windows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_provider_quota_windows_tenant_isolation ON public.ai_provider_quota_windows;
CREATE POLICY ai_provider_quota_windows_tenant_isolation ON public.ai_provider_quota_windows
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR public.current_account_id() IS NOT NULL
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR public.current_account_id() IS NOT NULL
  );

-- 4. Remove current_account_id() IS NULL from all 31 remaining tenant policies.
DO $$
DECLARE
  v_tbl TEXT;
  v_standard_tables TEXT[] := ARRAY[
    'ai_configs',
    'ai_knowledge_documents',
    'ai_usage_log',
    'automation_logs',
    'automations',
    'broadcasts',
    'contact_notes',
    'contacts',
    'conversations',
    'custom_fields',
    'deals',
    'integrations',
    'member_presence',
    'message_templates',
    'notifications',
    'pending_message_statuses',
    'pipelines',
    'quick_replies',
    'stored_files',
    'tags',
    'voice_calls',
    'webhook_endpoints',
    'whatsapp_webhook_logs'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_standard_tables LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_tbl);
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_tbl);
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_tbl || '_tenant_isolation', v_tbl);
      EXECUTE format(
        'CREATE POLICY %I ON public.%I
         USING (
           current_setting(''app.platform_admin_context'', true) = ''1''
           OR account_id = public.current_account_id()
         )
         WITH CHECK (
           current_setting(''app.platform_admin_context'', true) = ''1''
           OR account_id = public.current_account_id()
         )',
        v_tbl || '_tenant_isolation',
        v_tbl
      );
    END IF;
  END LOOP;
END $$;

-- Specialised policies for the remaining 8 tables from the 31-policy audit:

-- api_keys
ALTER TABLE public.api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.api_keys FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS api_keys_tenant_isolation ON public.api_keys;
CREATE POLICY api_keys_tenant_isolation ON public.api_keys
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.auth_lookup_fn', true) = '1'
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR account_id = public.current_account_id()
  );

-- account_invitations
ALTER TABLE public.account_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_invitations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS account_invitations_tenant_isolation ON public.account_invitations;
CREATE POLICY account_invitations_tenant_isolation ON public.account_invitations
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.auth_lookup_fn', true) = '1'
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR account_id = public.current_account_id()
  );

-- user_sessions
ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS user_sessions_tenant_isolation ON public.user_sessions;
CREATE POLICY user_sessions_tenant_isolation ON public.user_sessions
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.auth_lookup_fn', true) = '1'
    OR current_setting('app.password_reset_fn', true) = '1'
    OR account_id = public.current_account_id()
    OR (public.current_user_id() IS NOT NULL AND user_id = public.current_user_id())
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.password_reset_fn', true) = '1'
    OR account_id = public.current_account_id()
    OR (public.current_user_id() IS NOT NULL AND user_id = public.current_user_id())
  );

-- whatsapp_config
ALTER TABLE public.whatsapp_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_config FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS whatsapp_config_tenant_isolation ON public.whatsapp_config;
CREATE POLICY whatsapp_config_tenant_isolation ON public.whatsapp_config
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.webhook_lookup_fn', true) = '1'
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.webhook_lookup_fn', true) = '1'
    OR account_id = public.current_account_id()
  );

-- automation_pending_executions
ALTER TABLE public.automation_pending_executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.automation_pending_executions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS automation_pending_executions_tenant_isolation ON public.automation_pending_executions;
CREATE POLICY automation_pending_executions_tenant_isolation ON public.automation_pending_executions
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.cron_lookup_fn', true) = '1'
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR account_id = public.current_account_id()
  );

-- flows & flow_runs
ALTER TABLE public.flows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.flows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS flows_tenant_isolation ON public.flows;
CREATE POLICY flows_tenant_isolation ON public.flows
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.cron_lookup_fn', true) = '1'
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR account_id = public.current_account_id()
  );

ALTER TABLE public.flow_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.flow_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS flow_runs_tenant_isolation ON public.flow_runs;
CREATE POLICY flow_runs_tenant_isolation ON public.flow_runs
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR current_setting('app.cron_lookup_fn', true) = '1'
    OR account_id = public.current_account_id()
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR account_id = public.current_account_id()
  );

-- messages (scoped via conversations.account_id)
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS messages_tenant_isolation ON public.messages;
CREATE POLICY messages_tenant_isolation ON public.messages
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = messages.conversation_id
        AND c.account_id = public.current_account_id()
    )
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = messages.conversation_id
        AND c.account_id = public.current_account_id()
    )
  );

-- 5. Cross-Tenant Relationship Protection (Phase D)
-- Harden RLS policies on link tables so BOTH sides must belong to current_account_id()

DROP POLICY IF EXISTS contact_tags_tenant_isolation ON public.contact_tags;
CREATE POLICY contact_tags_tenant_isolation ON public.contact_tags
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR (
      EXISTS (
        SELECT 1 FROM public.contacts c
        WHERE c.id = contact_tags.contact_id AND c.account_id = public.current_account_id()
      )
      AND EXISTS (
        SELECT 1 FROM public.tags t
        WHERE t.id = contact_tags.tag_id AND t.account_id = public.current_account_id()
      )
    )
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR (
      EXISTS (
        SELECT 1 FROM public.contacts c
        WHERE c.id = contact_tags.contact_id AND c.account_id = public.current_account_id()
      )
      AND EXISTS (
        SELECT 1 FROM public.tags t
        WHERE t.id = contact_tags.tag_id AND t.account_id = public.current_account_id()
      )
    )
  );

DROP POLICY IF EXISTS contact_custom_values_tenant_isolation ON public.contact_custom_values;
CREATE POLICY contact_custom_values_tenant_isolation ON public.contact_custom_values
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR (
      EXISTS (
        SELECT 1 FROM public.contacts c
        WHERE c.id = contact_custom_values.contact_id AND c.account_id = public.current_account_id()
      )
      AND EXISTS (
        SELECT 1 FROM public.custom_fields cf
        WHERE cf.id = contact_custom_values.custom_field_id AND cf.account_id = public.current_account_id()
      )
    )
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR (
      EXISTS (
        SELECT 1 FROM public.contacts c
        WHERE c.id = contact_custom_values.contact_id AND c.account_id = public.current_account_id()
      )
      AND EXISTS (
        SELECT 1 FROM public.custom_fields cf
        WHERE cf.id = contact_custom_values.custom_field_id AND cf.account_id = public.current_account_id()
      )
    )
  );

DROP POLICY IF EXISTS broadcast_recipients_tenant_isolation ON public.broadcast_recipients;
CREATE POLICY broadcast_recipients_tenant_isolation ON public.broadcast_recipients
  USING (
    current_setting('app.platform_admin_context', true) = '1'
    OR (
      EXISTS (
        SELECT 1 FROM public.broadcasts b
        WHERE b.id = broadcast_recipients.broadcast_id AND b.account_id = public.current_account_id()
      )
      AND (
        broadcast_recipients.contact_id IS NULL
        OR EXISTS (
          SELECT 1 FROM public.contacts c
          WHERE c.id = broadcast_recipients.contact_id AND c.account_id = public.current_account_id()
        )
      )
    )
  )
  WITH CHECK (
    current_setting('app.platform_admin_context', true) = '1'
    OR (
      EXISTS (
        SELECT 1 FROM public.broadcasts b
        WHERE b.id = broadcast_recipients.broadcast_id AND b.account_id = public.current_account_id()
      )
      AND (
        broadcast_recipients.contact_id IS NULL
        OR EXISTS (
          SELECT 1 FROM public.contacts c
          WHERE c.id = broadcast_recipients.contact_id AND c.account_id = public.current_account_id()
        )
      )
    )
  );

-- Composite unique constraints & composite foreign keys where both tables carry account_id
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_knowledge_documents_id_account_uq') THEN
    ALTER TABLE public.ai_knowledge_documents ADD CONSTRAINT ai_knowledge_documents_id_account_uq UNIQUE (id, account_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_knowledge_chunks_doc_account_fk') THEN
    ALTER TABLE public.ai_knowledge_chunks
      ADD CONSTRAINT ai_knowledge_chunks_doc_account_fk
      FOREIGN KEY (document_id, account_id) REFERENCES public.ai_knowledge_documents(id, account_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'integrations_id_account_uq') THEN
    ALTER TABLE public.integrations ADD CONSTRAINT integrations_id_account_uq UNIQUE (id, account_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'integration_sync_logs_int_account_fk') THEN
    ALTER TABLE public.integration_sync_logs
      ADD CONSTRAINT integration_sync_logs_int_account_fk
      FOREIGN KEY (integration_id, account_id) REFERENCES public.integrations(id, account_id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'integration_sync_queue_int_account_fk') THEN
    ALTER TABLE public.integration_sync_queue
      ADD CONSTRAINT integration_sync_queue_int_account_fk
      FOREIGN KEY (integration_id, account_id) REFERENCES public.integrations(id, account_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contacts_id_account_uq') THEN
    ALTER TABLE public.contacts ADD CONSTRAINT contacts_id_account_uq UNIQUE (id, account_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'conversations_contact_account_fk') THEN
    ALTER TABLE public.conversations
      ADD CONSTRAINT conversations_contact_account_fk
      FOREIGN KEY (contact_id, account_id) REFERENCES public.contacts(id, account_id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contact_notes_contact_account_fk') THEN
    ALTER TABLE public.contact_notes
      ADD CONSTRAINT contact_notes_contact_account_fk
      FOREIGN KEY (contact_id, account_id) REFERENCES public.contacts(id, account_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pipelines_id_account_uq') THEN
    ALTER TABLE public.pipelines ADD CONSTRAINT pipelines_id_account_uq UNIQUE (id, account_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deals_pipeline_account_fk') THEN
    ALTER TABLE public.deals
      ADD CONSTRAINT deals_pipeline_account_fk
      FOREIGN KEY (pipeline_id, account_id) REFERENCES public.pipelines(id, account_id) ON DELETE SET NULL;
  END IF;
END $$;

-- Database-level same-tenant triggers for junction/child tables without account_id
CREATE OR REPLACE FUNCTION public.enforce_contact_tags_same_tenant()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_contact_acct UUID;
  v_tag_acct UUID;
BEGIN
  SELECT account_id INTO v_contact_acct FROM public.contacts WHERE id = NEW.contact_id;
  SELECT account_id INTO v_tag_acct FROM public.tags WHERE id = NEW.tag_id;
  IF v_contact_acct IS NULL OR v_tag_acct IS NULL OR v_contact_acct <> v_tag_acct THEN
    RAISE EXCEPTION 'Cross-tenant contact_tags reference is not permitted'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_contact_tags_same_tenant ON public.contact_tags;
CREATE TRIGGER trg_contact_tags_same_tenant
  BEFORE INSERT OR UPDATE ON public.contact_tags
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_contact_tags_same_tenant();

CREATE OR REPLACE FUNCTION public.enforce_contact_custom_values_same_tenant()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_contact_acct UUID;
  v_field_acct UUID;
BEGIN
  SELECT account_id INTO v_contact_acct FROM public.contacts WHERE id = NEW.contact_id;
  SELECT account_id INTO v_field_acct FROM public.custom_fields WHERE id = NEW.custom_field_id;
  IF v_contact_acct IS NULL OR v_field_acct IS NULL OR v_contact_acct <> v_field_acct THEN
    RAISE EXCEPTION 'Cross-tenant contact_custom_values reference is not permitted'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_contact_custom_values_same_tenant ON public.contact_custom_values;
CREATE TRIGGER trg_contact_custom_values_same_tenant
  BEFORE INSERT OR UPDATE ON public.contact_custom_values
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_contact_custom_values_same_tenant();

CREATE OR REPLACE FUNCTION public.enforce_broadcast_recipients_same_tenant()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_bcast_acct UUID;
  v_contact_acct UUID;
BEGIN
  IF NEW.contact_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT account_id INTO v_bcast_acct FROM public.broadcasts WHERE id = NEW.broadcast_id;
  SELECT account_id INTO v_contact_acct FROM public.contacts WHERE id = NEW.contact_id;
  IF v_bcast_acct IS NULL OR v_contact_acct IS NULL OR v_bcast_acct <> v_contact_acct THEN
    RAISE EXCEPTION 'Cross-tenant broadcast_recipients reference is not permitted'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_broadcast_recipients_same_tenant ON public.broadcast_recipients;
CREATE TRIGGER trg_broadcast_recipients_same_tenant
  BEFORE INSERT OR UPDATE ON public.broadcast_recipients
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_broadcast_recipients_same_tenant();

CREATE OR REPLACE FUNCTION public.enforce_message_reactions_same_conversation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_msg_conv UUID;
BEGIN
  SELECT conversation_id INTO v_msg_conv FROM public.messages WHERE id = NEW.message_id;
  IF v_msg_conv IS NULL OR v_msg_conv <> NEW.conversation_id THEN
    RAISE EXCEPTION 'Cross-conversation message_reactions reference is not permitted'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_message_reactions_same_conversation ON public.message_reactions;
CREATE TRIGGER trg_message_reactions_same_conversation
  BEFORE INSERT OR UPDATE ON public.message_reactions
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_message_reactions_same_conversation();

CREATE OR REPLACE FUNCTION public.enforce_automation_steps_same_automation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_parent_auto UUID;
BEGIN
  IF NEW.parent_step_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT automation_id INTO v_parent_auto FROM public.automation_steps WHERE id = NEW.parent_step_id;
  IF v_parent_auto IS NULL OR v_parent_auto <> NEW.automation_id THEN
    RAISE EXCEPTION 'Cross-automation parent_step_id reference is not permitted'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_automation_steps_same_automation ON public.automation_steps;
CREATE TRIGGER trg_automation_steps_same_automation
  BEFORE INSERT OR UPDATE ON public.automation_steps
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_automation_steps_same_automation();

CREATE OR REPLACE FUNCTION public.enforce_messages_same_tenant_wa_config()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_conv_acct UUID;
  v_wc_acct UUID;
BEGIN
  IF NEW.whatsapp_config_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT account_id INTO v_conv_acct FROM public.conversations WHERE id = NEW.conversation_id;
  SELECT account_id INTO v_wc_acct FROM public.whatsapp_config WHERE id = NEW.whatsapp_config_id;
  IF v_conv_acct IS NULL OR v_wc_acct IS NULL OR v_conv_acct <> v_wc_acct THEN
    RAISE EXCEPTION 'Cross-tenant whatsapp_config_id on messages is not permitted'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_messages_same_tenant_wa_config ON public.messages;
CREATE TRIGGER trg_messages_same_tenant_wa_config
  BEFORE INSERT OR UPDATE ON public.messages
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_messages_same_tenant_wa_config();

CREATE OR REPLACE FUNCTION public.enforce_deals_same_tenant_refs()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ref_acct UUID;
  v_stage_pipe UUID;
BEGIN
  IF NEW.contact_id IS NOT NULL THEN
    SELECT account_id INTO v_ref_acct FROM public.contacts WHERE id = NEW.contact_id;
    IF v_ref_acct IS NULL OR v_ref_acct <> NEW.account_id THEN
      RAISE EXCEPTION 'Cross-tenant contact_id on deals is not permitted' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.conversation_id IS NOT NULL THEN
    SELECT account_id INTO v_ref_acct FROM public.conversations WHERE id = NEW.conversation_id;
    IF v_ref_acct IS NULL OR v_ref_acct <> NEW.account_id THEN
      RAISE EXCEPTION 'Cross-tenant conversation_id on deals is not permitted' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.stage_id IS NOT NULL AND NEW.pipeline_id IS NOT NULL THEN
    SELECT pipeline_id INTO v_stage_pipe FROM public.pipeline_stages WHERE id = NEW.stage_id;
    IF v_stage_pipe IS NULL OR v_stage_pipe <> NEW.pipeline_id THEN
      RAISE EXCEPTION 'Cross-pipeline stage_id on deals is not permitted' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_deals_same_tenant_refs ON public.deals;
CREATE TRIGGER trg_deals_same_tenant_refs
  BEFORE INSERT OR UPDATE ON public.deals
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_deals_same_tenant_refs();
