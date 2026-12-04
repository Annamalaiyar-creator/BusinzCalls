-- Phase G4: Narrowly-scoped, token-authorized invitation peek and redemption.
-- Hardened SECURITY DEFINER functions with pg_catalog, public, pg_temp search_path,
-- strict transaction tenant/user context validation, authoritative users-table
-- email lookup, FOR UPDATE locking, single-use enforcement, and consistent audit fields.

BEGIN;

CREATE OR REPLACE FUNCTION public.peek_account_invitation(
  p_token_hash TEXT
)
RETURNS TABLE (
  role TEXT,
  expires_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  redeemed_at TIMESTAMPTZ,
  account_name TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    i.role,
    i.expires_at,
    i.accepted_at,
    i.redeemed_at,
    a.name AS account_name
  FROM public.account_invitations i
  INNER JOIN public.accounts a ON a.id = i.account_id
  WHERE i.token_hash = p_token_hash
  LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.redeem_account_invitation(
  p_token_hash TEXT,
  p_user_id UUID,
  p_user_email TEXT DEFAULT NULL
)
RETURNS TABLE (
  status INTEGER,
  error_message TEXT,
  account_id UUID,
  role TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ctx_user_id UUID;
  v_ctx_account_id UUID;
  v_inv RECORD;
  v_user RECORD;
  v_profile RECORD;
  v_member_count INTEGER := 0;
  v_has_data BOOLEAN := false;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_user_id IS NULL THEN
    RETURN QUERY SELECT 400, 'Valid invitation token and authenticated user are required.'::TEXT, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  BEGIN
    v_ctx_user_id := NULLIF(pg_catalog.current_setting('app.user_id', true), '')::UUID;
    v_ctx_account_id := NULLIF(pg_catalog.current_setting('app.account_id', true), '')::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN QUERY SELECT 401, 'Invalid authenticated tenant context'::TEXT, NULL::UUID, NULL::TEXT;
    RETURN;
  END;

  IF v_ctx_user_id IS NULL OR v_ctx_account_id IS NULL THEN
    RETURN QUERY SELECT 401, 'Missing authenticated tenant context'::TEXT, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  IF p_user_id <> v_ctx_user_id THEN
    RETURN QUERY SELECT 403, 'Authenticated user mismatch'::TEXT, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  SELECT u.id, u.email
  INTO v_user
  FROM public.users u
  WHERE u.id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 404, 'Authenticated user not found'::TEXT, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  IF p_user_email IS NOT NULL AND pg_catalog.btrim(p_user_email) <> '' THEN
    IF pg_catalog.lower(pg_catalog.btrim(p_user_email)) <> pg_catalog.lower(pg_catalog.btrim(v_user.email)) THEN
      RETURN QUERY SELECT 403, 'Authenticated email mismatch'::TEXT, NULL::UUID, NULL::TEXT;
      RETURN;
    END IF;
  END IF;

  SELECT p.user_id, p.account_id, p.account_role
  INTO v_profile
  FROM public.profiles p
  WHERE p.user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 404, 'User profile not found'::TEXT, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  IF v_profile.account_id IS DISTINCT FROM v_ctx_account_id THEN
    RETURN QUERY SELECT 403, 'Authenticated workspace mismatch'::TEXT, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  SELECT
    i.id,
    i.account_id,
    i.email,
    i.role,
    i.expires_at,
    i.accepted_at,
    i.redeemed_at
  INTO v_inv
  FROM public.account_invitations i
  WHERE i.token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 404, 'Invitation not found'::TEXT, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  IF v_inv.accepted_at IS NOT NULL OR v_inv.redeemed_at IS NOT NULL THEN
    RETURN QUERY SELECT 409, 'Invitation already used'::TEXT, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  IF v_inv.expires_at <= pg_catalog.now() THEN
    RETURN QUERY SELECT 410, 'Invitation has expired'::TEXT, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  IF v_inv.role NOT IN ('admin', 'agent', 'viewer') THEN
    RETURN QUERY SELECT 403, 'Invitation role is not permitted'::TEXT, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  IF v_inv.email IS NOT NULL AND pg_catalog.btrim(v_inv.email) <> '' THEN
    IF v_user.email IS NULL OR pg_catalog.lower(pg_catalog.btrim(v_user.email)) <> pg_catalog.lower(pg_catalog.btrim(v_inv.email)) THEN
      RETURN QUERY SELECT 403, 'This invitation was issued for a different email address'::TEXT, NULL::UUID, NULL::TEXT;
      RETURN;
    END IF;
  END IF;

  IF v_profile.account_id = v_inv.account_id THEN
    RETURN QUERY SELECT 409, 'You are already a member of this account'::TEXT, NULL::UUID, NULL::TEXT;
    RETURN;
  END IF;

  IF v_profile.account_id IS NOT NULL THEN
    SELECT pg_catalog.count(*)::int INTO v_member_count
    FROM public.profiles p2
    WHERE p2.account_id = v_profile.account_id;

    SELECT (
      v_member_count > 1
      OR EXISTS(SELECT 1 FROM public.contacts c WHERE c.account_id = v_profile.account_id)
      OR EXISTS(SELECT 1 FROM public.conversations cv WHERE cv.account_id = v_profile.account_id)
      OR EXISTS(SELECT 1 FROM public.whatsapp_config wc WHERE wc.account_id = v_profile.account_id)
      OR EXISTS(SELECT 1 FROM public.deals d WHERE d.account_id = v_profile.account_id)
      OR EXISTS(SELECT 1 FROM public.broadcasts b WHERE b.account_id = v_profile.account_id)
      OR EXISTS(SELECT 1 FROM public.automations au WHERE au.account_id = v_profile.account_id)
      OR EXISTS(SELECT 1 FROM public.flows fl WHERE fl.account_id = v_profile.account_id)
      OR EXISTS(SELECT 1 FROM public.api_keys ak WHERE ak.account_id = v_profile.account_id)
    ) INTO v_has_data;

    IF v_has_data THEN
      RETURN QUERY SELECT 409, 'Current account already has data and cannot be merged automatically'::TEXT, NULL::UUID, NULL::TEXT;
      RETURN;
    END IF;
  END IF;

  UPDATE public.profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role,
      updated_at = pg_catalog.now()
  WHERE user_id = p_user_id;

  UPDATE public.user_sessions
  SET account_id = v_inv.account_id
  WHERE user_id = p_user_id
    AND revoked_at IS NULL;

  UPDATE public.account_invitations
  SET accepted_at = pg_catalog.now(),
      redeemed_at = pg_catalog.now(),
      accepted_by_user_id = p_user_id,
      redeemed_by_user_id = p_user_id
  WHERE id = v_inv.id;

  RETURN QUERY SELECT 200, NULL::TEXT, v_inv.account_id, v_inv.role;
END;
$$;

CREATE OR REPLACE FUNCTION public.redeem_invitation_new_user(
  p_token_hash TEXT,
  p_email TEXT,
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
DECLARE
  v_inv RECORD;
  v_target_email TEXT;
  v_existing_user UUID;
  v_new_user_id UUID;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_password_hash IS NULL OR pg_catalog.btrim(p_password_hash) = '' THEN
    RETURN QUERY SELECT 400, 'Valid invitation token and password are required.'::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;

  SELECT
    i.id,
    i.account_id,
    i.email,
    i.role,
    i.expires_at,
    i.accepted_at,
    i.redeemed_at
  INTO v_inv
  FROM public.account_invitations i
  WHERE i.token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 404, 'Invalid or expired invitation.'::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;

  IF v_inv.accepted_at IS NOT NULL OR v_inv.redeemed_at IS NOT NULL THEN
    RETURN QUERY SELECT 409, 'Invitation already used.'::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;

  IF v_inv.expires_at <= pg_catalog.now() THEN
    RETURN QUERY SELECT 410, 'Invitation has expired.'::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;

  IF v_inv.role NOT IN ('admin', 'agent', 'viewer') THEN
    RETURN QUERY SELECT 403, 'Invitation role is not permitted.'::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;

  IF v_inv.email IS NOT NULL AND pg_catalog.btrim(v_inv.email) <> '' THEN
    v_target_email := pg_catalog.lower(pg_catalog.btrim(v_inv.email));
    IF p_email IS NOT NULL AND pg_catalog.btrim(p_email) <> '' AND pg_catalog.lower(pg_catalog.btrim(p_email)) <> v_target_email THEN
      RETURN QUERY SELECT 403, 'This invitation was issued for a different email address.'::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT;
      RETURN;
    END IF;
  ELSE
    IF p_email IS NULL OR pg_catalog.strpos(pg_catalog.btrim(p_email), '@') = 0 THEN
      RETURN QUERY SELECT 400, 'Valid email is required.'::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT;
      RETURN;
    END IF;
    v_target_email := pg_catalog.lower(pg_catalog.btrim(p_email));
  END IF;

  SELECT u.id INTO v_existing_user
  FROM public.users u
  WHERE pg_catalog.lower(u.email) = v_target_email
  LIMIT 1;

  IF v_existing_user IS NOT NULL THEN
    RETURN QUERY SELECT 409, 'User with this email already exists.'::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;

  -- Do not auto-mark arbitrary unverified emails as verified.
  INSERT INTO public.users (email, password_hash, email_verified_at)
  VALUES (v_target_email, p_password_hash, NULL)
  RETURNING id INTO v_new_user_id;

  INSERT INTO public.profiles (user_id, account_id, account_role, email, full_name)
  VALUES (v_new_user_id, v_inv.account_id, v_inv.role, v_target_email, NULLIF(pg_catalog.btrim(COALESCE(p_full_name, '')), ''));

  UPDATE public.account_invitations
  SET accepted_at = pg_catalog.now(),
      redeemed_at = pg_catalog.now(),
      accepted_by_user_id = v_new_user_id,
      redeemed_by_user_id = v_new_user_id
  WHERE id = v_inv.id;

  RETURN QUERY SELECT 201, NULL::TEXT, v_new_user_id, v_inv.account_id, v_inv.role, v_target_email;
END;
$$;

REVOKE ALL ON FUNCTION public.peek_account_invitation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.redeem_account_invitation(TEXT, UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.redeem_invitation_new_user(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT EXECUTE ON FUNCTION public.peek_account_invitation(TEXT) TO businzcalls_app;
    GRANT EXECUTE ON FUNCTION public.redeem_account_invitation(TEXT, UUID, TEXT) TO businzcalls_app;
    GRANT EXECUTE ON FUNCTION public.redeem_invitation_new_user(TEXT, TEXT, TEXT, TEXT) TO businzcalls_app;
  END IF;
END $$;

COMMIT;
