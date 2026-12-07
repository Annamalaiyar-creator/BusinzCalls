import { withPlatformAdminContext, recordPlatformAuditLog, type PlatformAdminContext } from './auth';
import { generateInviteToken, inviteUrl } from '@/lib/auth/invitations';

export type CompanyAccessType = 'free_trial' | 'paid' | 'complimentary' | 'internal';
export type CompanyStatus = 'active' | 'trial' | 'suspended' | 'cancelled';

export interface ConfiguredLimits {
  employee_limit?: number | null;
  whatsapp_account_limit?: number | null;
  ai_agent_limit?: number | null;
  ai_request_limit?: number | null;
  crm_integration_limit?: number | null;
  storage_limit_mb?: number | null;
}

export interface CreateCompanyInput {
  name: string;
  legalName?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  country?: string | null;
  timezone?: string | null;
  defaultCurrency?: string | null;
  companyAddress?: string | null;
  taxId?: string | null;
  ownerFullName: string;
  ownerEmail: string;
  ownerPhone?: string | null;
  accessType: CompanyAccessType;
  trialDays?: number | null;
  configuredLimits?: ConfiguredLimits;
  baseUrl: string;
  admin: PlatformAdminContext;
  ipAddress?: string | null;
}

export async function createCompanyWithOwnerInvitation(input: CreateCompanyInput) {
  const companyName = input.name.trim();
  const ownerEmail = input.ownerEmail.trim().toLowerCase();
  const ownerFullName = input.ownerFullName.trim() || ownerEmail;

  if (!companyName) throw new Error('Company name is required');
  if (!ownerEmail || !ownerEmail.includes('@')) {
    throw new Error('Valid owner email is required');
  }

  const isTrial = input.accessType === 'free_trial';
  const trialDays = isTrial
    ? Math.max(1, Math.min(365, Math.floor(input.trialDays ?? 14)))
    : null;
  const status: CompanyStatus = isTrial ? 'trial' : 'active';
  const trialEndsAt =
    isTrial && trialDays
      ? new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000).toISOString()
      : null;

  const { token, hash } = generateInviteToken();
  const inviteExpiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString(); // 72 hours

  const result = await withPlatformAdminContext(async (client) => {
    const acctRes = await client.query<{
      id: string;
      name: string;
      status: string;
      access_type: string;
      trial_days: number | null;
      trial_ends_at: string | null;
      created_at: string;
    }>(
      `INSERT INTO public.accounts (
         name, legal_name, contact_email, contact_phone, country, timezone,
         default_currency, company_address, tax_id, status, access_type,
         trial_days, trial_ends_at, configured_limits
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz, $14::jsonb)
       RETURNING id, name, status, access_type, trial_days, trial_ends_at::text, created_at::text`,
      [
        companyName,
        input.legalName?.trim() || null,
        input.contactEmail?.trim() || ownerEmail,
        input.contactPhone?.trim() || input.ownerPhone?.trim() || null,
        input.country?.trim() || null,
        input.timezone?.trim() || 'Asia/Kolkata',
        input.defaultCurrency?.trim() || 'INR',
        input.companyAddress?.trim() || null,
        input.taxId?.trim() || null,
        status,
        input.accessType,
        trialDays,
        trialEndsAt,
        JSON.stringify(input.configuredLimits ?? {}),
      ]
    );

    const company = acctRes.rows[0];

    const invRes = await client.query<{ id: string; expires_at: string }>(
      `INSERT INTO public.account_invitations (
         account_id, email, role, token_hash, invitee_name,
         invited_by_platform_admin, expires_at
       ) VALUES ($1, $2, 'owner', $3, $4, $5, $6::timestamptz)
       RETURNING id, expires_at::text`,
      [
        company.id,
        ownerEmail,
        hash,
        ownerFullName,
        input.admin.adminId,
        inviteExpiresAt,
      ]
    );

    await recordPlatformAuditLog({
      adminId: input.admin.adminId,
      adminEmail: input.admin.email,
      action: 'admin.company_created',
      targetType: 'account',
      targetId: company.id,
      ipAddress: input.ipAddress ?? null,
      details: {
        name: company.name,
        ownerEmail,
        accessType: input.accessType,
        trialDays,
        invitationId: invRes.rows[0].id,
      },
      client,
    });

    return {
      company,
      invitationId: invRes.rows[0].id,
      expiresAt: invRes.rows[0].expires_at,
    };
  });

  return {
    ...result,
    invitationUrl: inviteUrl(token, input.baseUrl),
  };
}

export async function regenerateOwnerInvitation(params: {
  companyId: string;
  baseUrl: string;
  admin: PlatformAdminContext;
  reason?: string | null;
  ipAddress?: string | null;
}) {
  const { token, hash } = generateInviteToken();
  const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();

  const res = await withPlatformAdminContext(async (client) => {
    const prev = await client.query<{ email: string; invitee_name: string | null }>(
      `SELECT email, invitee_name FROM public.account_invitations
       WHERE account_id = $1 AND role = 'owner'
       ORDER BY created_at DESC LIMIT 1`,
      [params.companyId]
    );

    const acct = await client.query<{ contact_email: string | null; name: string }>(
      `SELECT contact_email, name FROM public.accounts WHERE id = $1 LIMIT 1`,
      [params.companyId]
    );
    if (acct.rows.length === 0) throw new Error('Company not found');

    const targetEmail = prev.rows[0]?.email ?? acct.rows[0].contact_email;
    if (!targetEmail) throw new Error('No owner email found for company');

    await client.query(
      `UPDATE public.account_invitations
       SET revoked_at = now()
       WHERE account_id = $1 AND role = 'owner'
         AND accepted_at IS NULL AND redeemed_at IS NULL AND revoked_at IS NULL`,
      [params.companyId]
    );

    const ins = await client.query<{ id: string; expires_at: string }>(
      `INSERT INTO public.account_invitations (
         account_id, email, role, token_hash, invitee_name,
         invited_by_platform_admin, expires_at
       ) VALUES ($1, $2, 'owner', $3, $4, $5, $6::timestamptz)
       RETURNING id, expires_at::text`,
      [
        params.companyId,
        targetEmail,
        hash,
        prev.rows[0]?.invitee_name ?? acct.rows[0].name,
        params.admin.adminId,
        expiresAt,
      ]
    );

    await recordPlatformAuditLog({
      adminId: params.admin.adminId,
      adminEmail: params.admin.email,
      action: 'admin.owner_invitation_regenerated',
      targetType: 'account',
      targetId: params.companyId,
      ipAddress: params.ipAddress ?? null,
      details: {
        invitationId: ins.rows[0].id,
        email: targetEmail,
        reason: params.reason ?? 'resent_by_admin',
      },
      client,
    });

    return {
      invitationId: ins.rows[0].id,
      email: targetEmail,
      expiresAt: ins.rows[0].expires_at,
    };
  });

  return {
    ...res,
    invitationUrl: inviteUrl(token, params.baseUrl),
  };
}

export async function revokeCompanyInvitation(params: {
  companyId: string;
  invitationId?: string;
  admin: PlatformAdminContext;
  reason: string;
  ipAddress?: string | null;
}) {
  return withPlatformAdminContext(async (client) => {
    const res = params.invitationId
      ? await client.query<{ id: string }>(
          `UPDATE public.account_invitations
           SET revoked_at = now()
           WHERE id = $1 AND account_id = $2
             AND accepted_at IS NULL AND redeemed_at IS NULL AND revoked_at IS NULL
           RETURNING id`,
          [params.invitationId, params.companyId]
        )
      : await client.query<{ id: string }>(
          `UPDATE public.account_invitations
           SET revoked_at = now()
           WHERE account_id = $1 AND role = 'owner'
             AND accepted_at IS NULL AND redeemed_at IS NULL AND revoked_at IS NULL
           RETURNING id`,
          [params.companyId]
        );

    await recordPlatformAuditLog({
      adminId: params.admin.adminId,
      adminEmail: params.admin.email,
      action: 'admin.owner_invitation_revoked',
      targetType: 'account',
      targetId: params.companyId,
      ipAddress: params.ipAddress ?? null,
      details: { revokedCount: res.rowCount ?? 0, reason: params.reason },
      client,
    });

    return { revokedCount: res.rowCount ?? 0 };
  });
}

export async function updateCompanyLifecycle(params: {
  companyId: string;
  action: 'suspend' | 'reactivate' | 'archive';
  reason: string;
  admin: PlatformAdminContext;
  ipAddress?: string | null;
}) {
  if (!params.reason.trim()) {
    throw new Error('Administrative reason is required');
  }

  return withPlatformAdminContext(async (client) => {
    const existing = await client.query<{
      id: string;
      status: string;
      access_type: string;
    }>(
      `SELECT id, status, access_type FROM public.accounts WHERE id = $1 LIMIT 1 FOR UPDATE`,
      [params.companyId]
    );
    if (existing.rows.length === 0) throw new Error('Company not found');

    const row = existing.rows[0];
    if (params.action === 'suspend') {
      await client.query(
        `UPDATE public.accounts
         SET status = 'suspended',
             suspended_at = now(),
             suspension_reason = $2,
             updated_at = now()
         WHERE id = $1`,
        [params.companyId, params.reason.trim()]
      );
      // Immediately revoke active workspace sessions for the suspended company
      await client.query(
        `UPDATE public.user_sessions
         SET revoked_at = now()
         WHERE account_id = $1 AND revoked_at IS NULL`,
        [params.companyId]
      );
    } else if (params.action === 'reactivate') {
      const nextStatus = row.access_type === 'free_trial' ? 'trial' : 'active';
      await client.query(
        `UPDATE public.accounts
         SET status = $2,
             suspended_at = NULL,
             suspension_reason = NULL,
             archived_at = NULL,
             updated_at = now()
         WHERE id = $1`,
        [params.companyId, nextStatus]
      );
    } else {
      await client.query(
        `UPDATE public.accounts
         SET status = 'cancelled',
             archived_at = now(),
             suspension_reason = $2,
             updated_at = now()
         WHERE id = $1`,
        [params.companyId, params.reason.trim()]
      );
      await client.query(
        `UPDATE public.user_sessions
         SET revoked_at = now()
         WHERE account_id = $1 AND revoked_at IS NULL`,
        [params.companyId]
      );
    }

    const auditAction =
      params.action === 'suspend'
        ? 'admin.company_suspended'
        : params.action === 'reactivate'
          ? 'admin.company_reactivated'
          : 'admin.company_archived';

    await recordPlatformAuditLog({
      adminId: params.admin.adminId,
      adminEmail: params.admin.email,
      action: auditAction,
      targetType: 'account',
      targetId: params.companyId,
      ipAddress: params.ipAddress ?? null,
      details: { previousStatus: row.status, reason: params.reason.trim() },
      client,
    });

    return { ok: true };
  });
}

export async function transferCompanyOwnershipByAdmin(params: {
  companyId: string;
  newOwnerUserId: string;
  reason: string;
  admin: PlatformAdminContext;
  ipAddress?: string | null;
}) {
  if (!params.reason.trim()) {
    throw new Error('Administrative reason is required');
  }

  return withPlatformAdminContext(async (client) => {
    const member = await client.query<{ user_id: string; role: string }>(
      `SELECT user_id, role FROM public.account_memberships
       WHERE account_id = $1 AND user_id = $2 AND is_active = true
       LIMIT 1`,
      [params.companyId, params.newOwnerUserId]
    );
    if (member.rows.length === 0) {
      throw new Error('Target user is not an active member of this company');
    }

    await client.query(
      `UPDATE public.account_memberships
       SET role = 'admin', updated_at = now()
       WHERE account_id = $1 AND role = 'owner' AND user_id <> $2`,
      [params.companyId, params.newOwnerUserId]
    );
    await client.query(
      `UPDATE public.account_memberships
       SET role = 'owner', updated_at = now()
       WHERE account_id = $1 AND user_id = $2`,
      [params.companyId, params.newOwnerUserId]
    );
    await client.query(
      `UPDATE public.profiles
       SET account_role = 'admin', updated_at = now()
       WHERE account_id = $1 AND account_role = 'owner' AND user_id <> $2`,
      [params.companyId, params.newOwnerUserId]
    );
    await client.query(
      `UPDATE public.profiles
       SET account_role = 'owner', updated_at = now()
       WHERE account_id = $1 AND user_id = $2`,
      [params.companyId, params.newOwnerUserId]
    );
    await client.query(
      `UPDATE public.accounts
       SET owner_user_id = $2, updated_at = now()
       WHERE id = $1`,
      [params.companyId, params.newOwnerUserId]
    );

    await recordPlatformAuditLog({
      adminId: params.admin.adminId,
      adminEmail: params.admin.email,
      action: 'admin.company_ownership_transferred',
      targetType: 'account',
      targetId: params.companyId,
      ipAddress: params.ipAddress ?? null,
      details: {
        newOwnerUserId: params.newOwnerUserId,
        reason: params.reason.trim(),
      },
      client,
    });

    return { ok: true };
  });
}
