-- ============================================================================
-- Migration 0035: BusinzCalls M9.2.3 Durable AI Accounting Recovery Outbox
--
-- Adds a strictly worker-scoped persistent outbox (`public.ai_accounting_outbox`)
-- to track every managed AI request across crash/restart boundaries:
--   reserved -> in_progress -> succeeded / uncertain / failed_before_charge
--   accounting_status: reserved -> accounting_pending -> reconciled | released | terminal_failure
--
-- Least privilege:
--   - RLS enabled and FORCED.
--   - Accessible ONLY to `businzcalls_worker` and `businzcalls_migrator`.
--   - Zero privileges granted to `PUBLIC`, `app`, `auth`, `webhook`, or `admin`.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.ai_accounting_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key TEXT NOT NULL UNIQUE,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  org_quota_key TEXT NOT NULL,
  org_reservation_id UUID NOT NULL,
  ws_reservation_id UUID NOT NULL,
  window_minute TIMESTAMPTZ NOT NULL,
  estimated_tokens INTEGER NOT NULL CHECK (estimated_tokens >= 0),
  actual_tokens INTEGER CHECK (actual_tokens IS NULL OR actual_tokens >= 0),
  usage_source TEXT NOT NULL DEFAULT 'pending'
    CHECK (usage_source IN ('pending', 'actual', 'estimated_missing_usage', 'estimated_uncertain', 'none')),
  provider_outcome TEXT NOT NULL DEFAULT 'reserved'
    CHECK (provider_outcome IN ('reserved', 'in_progress', 'succeeded', 'failed_before_charge', 'uncertain')),
  accounting_status TEXT NOT NULL DEFAULT 'reserved'
    CHECK (accounting_status IN ('reserved', 'accounting_pending', 'reconciled', 'released', 'terminal_failure')),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  max_retries INTEGER NOT NULL DEFAULT 5 CHECK (max_retries >= 1),
  next_retry_at TIMESTAMPTZ,
  worker_id TEXT,
  claim_token UUID,
  version BIGINT NOT NULL DEFAULT 1,
  lease_expires_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ai_accounting_outbox_pending
  ON public.ai_accounting_outbox (accounting_status, next_retry_at, lease_expires_at)
  WHERE accounting_status IN ('reserved', 'accounting_pending');

CREATE INDEX IF NOT EXISTS idx_ai_accounting_outbox_account
  ON public.ai_accounting_outbox (account_id, created_at DESC);

ALTER TABLE public.ai_accounting_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_accounting_outbox FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_accounting_outbox_worker_only ON public.ai_accounting_outbox;
CREATE POLICY ai_accounting_outbox_worker_only ON public.ai_accounting_outbox
  FOR ALL
  USING (current_user IN ('businzcalls_worker', 'businzcalls_migrator'))
  WITH CHECK (current_user IN ('businzcalls_worker', 'businzcalls_migrator'));

DO $$
BEGIN
  REVOKE ALL ON TABLE public.ai_accounting_outbox FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    REVOKE ALL ON TABLE public.ai_accounting_outbox FROM businzcalls_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_auth') THEN
    REVOKE ALL ON TABLE public.ai_accounting_outbox FROM businzcalls_auth;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_webhook') THEN
    REVOKE ALL ON TABLE public.ai_accounting_outbox FROM businzcalls_webhook;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_admin') THEN
    REVOKE ALL ON TABLE public.ai_accounting_outbox FROM businzcalls_admin;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_worker') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.ai_accounting_outbox TO businzcalls_worker;
  END IF;
END;
$$;

-- ============================================================================
-- Narrowly scoped owner-verified ownership transfer RPC for
-- POST /api/account/transfer-ownership so `businzcalls_app` can transfer
-- `accounts.owner_user_id` without weakening `enforce_accounts_protected_columns()`.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.transfer_account_ownership(
  p_account_id UUID,
  p_current_owner_id UUID,
  p_new_owner_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_raw_account_id TEXT;
  v_raw_user_id TEXT;
  v_ctx_account_id UUID;
  v_ctx_user_id UUID;
  v_prev_lifecycle TEXT;
  v_cur_role TEXT;
  v_new_active BOOLEAN;
BEGIN
  IF p_account_id IS NULL OR p_current_owner_id IS NULL OR p_new_owner_id IS NULL THEN
    RAISE EXCEPTION 'Account and user IDs are required' USING ERRCODE = '22023';
  END IF;
  IF p_current_owner_id = p_new_owner_id THEN
    RAISE EXCEPTION 'New owner must be different from current owner' USING ERRCODE = '22023';
  END IF;

  -- S01: Both tenant and caller contexts are MANDATORY and must be valid UUIDs.
  v_raw_account_id := NULLIF(btrim(COALESCE(current_setting('app.account_id', true), '')), '');
  v_raw_user_id := NULLIF(btrim(COALESCE(current_setting('app.user_id', true), '')), '');
  IF v_raw_account_id IS NULL OR v_raw_user_id IS NULL THEN
    RAISE EXCEPTION 'Mandatory tenant and caller context missing' USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_ctx_account_id := v_raw_account_id::uuid;
    v_ctx_user_id := v_raw_user_id::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'Malformed tenant or caller context UUID' USING ERRCODE = '42501';
  END;

  IF v_ctx_account_id IS DISTINCT FROM p_account_id THEN
    RAISE EXCEPTION 'Tenant context mismatch' USING ERRCODE = '42501';
  END IF;
  IF v_ctx_user_id IS DISTINCT FROM p_current_owner_id THEN
    RAISE EXCEPTION 'Caller identity mismatch' USING ERRCODE = '42501';
  END IF;

  -- Lock account row to serialize concurrent ownership transfers
  PERFORM 1 FROM public.accounts WHERE id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Multi-owner semantics: any active 'owner' in account_memberships for this
  -- account may transfer ownership to another active member. The transferring
  -- owner is demoted to 'admin' and accounts.owner_user_id is set to the target.
  SELECT role INTO v_cur_role
  FROM public.account_memberships
  WHERE account_id = p_account_id AND user_id = p_current_owner_id AND is_active = true
  FOR UPDATE;

  IF v_cur_role IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'Only an active company owner can transfer ownership' USING ERRCODE = '42501';
  END IF;

  SELECT is_active INTO v_new_active
  FROM public.account_memberships
  WHERE account_id = p_account_id AND user_id = p_new_owner_id
  FOR UPDATE;

  IF NOT FOUND OR v_new_active IS DISTINCT FROM true THEN
    RETURN false;
  END IF;

  v_prev_lifecycle := COALESCE(current_setting('app.lifecycle_fn', true), '0');
  BEGIN
    PERFORM set_config('app.lifecycle_fn', '1', true);

    -- Promote new owner before demoting transferring owner
    UPDATE public.account_memberships
    SET role = 'owner', updated_at = now()
    WHERE account_id = p_account_id AND user_id = p_new_owner_id;

    UPDATE public.profiles
    SET account_role = 'owner', updated_at = now()
    WHERE account_id = p_account_id AND user_id = p_new_owner_id;

    UPDATE public.profiles
    SET account_role = 'admin', updated_at = now()
    WHERE account_id = p_account_id AND user_id = p_current_owner_id;

    UPDATE public.workspace_employees
    SET role = 'owner', updated_at = now()
    WHERE account_id = p_account_id AND user_id = p_new_owner_id;

    UPDATE public.workspace_employees
    SET role = 'admin', updated_at = now()
    WHERE account_id = p_account_id AND user_id = p_current_owner_id;

    UPDATE public.accounts
    SET owner_user_id = p_new_owner_id, updated_at = now()
    WHERE id = p_account_id;

    UPDATE public.account_memberships
    SET role = 'admin', updated_at = now()
    WHERE account_id = p_account_id AND user_id = p_current_owner_id;

    PERFORM set_config('app.lifecycle_fn', v_prev_lifecycle, true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('app.lifecycle_fn', v_prev_lifecycle, true);
    RAISE;
  END;

  RETURN true;
END;
$$;

DO $$
BEGIN
  REVOKE ALL ON FUNCTION public.transfer_account_ownership(UUID, UUID, UUID) FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_admin') THEN
    REVOKE EXECUTE ON FUNCTION public.transfer_account_ownership(UUID, UUID, UUID) FROM businzcalls_admin;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_auth') THEN
    REVOKE EXECUTE ON FUNCTION public.transfer_account_ownership(UUID, UUID, UUID) FROM businzcalls_auth;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_worker') THEN
    REVOKE EXECUTE ON FUNCTION public.transfer_account_ownership(UUID, UUID, UUID) FROM businzcalls_worker;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_webhook') THEN
    REVOKE EXECUTE ON FUNCTION public.transfer_account_ownership(UUID, UUID, UUID) FROM businzcalls_webhook;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    GRANT EXECUTE ON FUNCTION public.transfer_account_ownership(UUID, UUID, UUID) TO businzcalls_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_migrator') THEN
    GRANT EXECUTE ON FUNCTION public.transfer_account_ownership(UUID, UUID, UUID) TO businzcalls_migrator;
  END IF;
END;
$$;
