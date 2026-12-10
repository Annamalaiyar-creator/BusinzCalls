import { NextResponse } from 'next/server';
import {
  recordPlatformAuditLog,
  requireSuperAdmin,
  toAdminErrorResponse,
  withPlatformAdminContext,
} from '@/lib/admin/auth';
import {
  regenerateOwnerInvitation,
  revokeCompanyInvitation,
  transferCompanyOwnershipByAdmin,
  updateCompanyLifecycle,
  updatePendingCompanyOwner,
} from '@/lib/admin/companies';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';

type Params = { params: Promise<{ companyId: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    await requireSuperAdmin({
      allowedRoles: ['super_admin', 'support_admin', 'billing_admin'],
    });
    const { companyId } = await params;

    const detail = await withPlatformAdminContext(async (client) => {
      const acctRes = await client.query<{
        id: string;
        name: string;
        legal_name: string | null;
        contact_email: string | null;
        contact_phone: string | null;
        country: string | null;
        timezone: string | null;
        default_currency: string;
        company_address: string | null;
        tax_id: string | null;
        status: string;
        access_type: string;
        trial_days: number | null;
        trial_ends_at: string | null;
        suspended_at: string | null;
        suspension_reason: string | null;
        configured_limits: Record<string, unknown>;
        owner_user_id: string | null;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT id, name, legal_name, contact_email, contact_phone, country, timezone,
                default_currency, company_address, tax_id, status, access_type,
                trial_days, trial_ends_at::text, suspended_at::text, suspension_reason,
                configured_limits, owner_user_id::text, created_at::text, updated_at::text
         FROM public.accounts
         WHERE id = $1
         LIMIT 1`,
        [companyId]
      );

      const company = acctRes.rows[0];
      if (!company) return null;

      const [countsRes, ownerRes, invitesRes, membersRes, auditRes] =
        await Promise.all([
          client.query<{
            user_count: number;
            employee_count: number;
            whatsapp_count: number;
            connected_whatsapp_count: number;
            ai_agent_count: number;
            integration_count: number;
          }>(
            `SELECT
               (SELECT COUNT(*)::int FROM public.account_memberships WHERE account_id = $1 AND is_active = true) AS user_count,
               (SELECT COUNT(*)::int FROM public.workspace_employees WHERE account_id = $1) AS employee_count,
               (SELECT COUNT(*)::int FROM public.whatsapp_config WHERE account_id = $1) AS whatsapp_count,
               (SELECT COUNT(*)::int FROM public.whatsapp_config WHERE account_id = $1 AND status = 'connected') AS connected_whatsapp_count,
               (SELECT COUNT(*)::int FROM public.ai_agents WHERE account_id = $1 AND archived_at IS NULL) AS ai_agent_count,
               (SELECT COUNT(*)::int FROM public.integrations WHERE account_id = $1 AND revoked_at IS NULL) AS integration_count`,
            [companyId]
          ),
          company.owner_user_id
            ? client.query<{ user_id: string; full_name: string | null; email: string | null }>(
                `SELECT u.id::text AS user_id, p.full_name, u.email
                 FROM public.users u
                 LEFT JOIN public.profiles p ON p.user_id = u.id
                 WHERE u.id = $1
                 LIMIT 1`,
                [company.owner_user_id]
              )
            : Promise.resolve({ rows: [] }),
          client.query<{
            id: string;
            email: string;
            role: string;
            invitee_name: string | null;
            invitee_phone: string | null;
            expires_at: string;
            accepted_at: string | null;
            redeemed_at: string | null;
            revoked_at: string | null;
            created_at: string;
          }>(
            `SELECT id, email, role, invitee_name, invitee_phone, expires_at::text,
                    accepted_at::text, redeemed_at::text, revoked_at::text, created_at::text
             FROM public.account_invitations
             WHERE account_id = $1
             ORDER BY created_at DESC
             LIMIT 10`,
            [companyId]
          ),
          client.query<{
            user_id: string;
            role: string;
            full_name: string | null;
            email: string | null;
          }>(
            `SELECT m.user_id::text, m.role, p.full_name, u.email
             FROM public.account_memberships m
             JOIN public.users u ON u.id = m.user_id
             LEFT JOIN public.profiles p ON p.user_id = m.user_id
             WHERE m.account_id = $1 AND m.is_active = true
             ORDER BY m.created_at ASC`,
            [companyId]
          ),
          client.query<{
            id: string;
            admin_email: string | null;
            action: string;
            details: Record<string, unknown>;
            created_at: string;
          }>(
            `SELECT id, admin_email, action, details, created_at::text
             FROM public.platform_audit_logs
             WHERE target_id = $1
             ORDER BY created_at DESC
             LIMIT 30`,
            [companyId]
          ),
        ]);

      return {
        company,
        counts: countsRes.rows[0],
        owner: ownerRes.rows[0] ?? null,
        invitations: invitesRes.rows,
        members: membersRes.rows,
        auditLogs: auditRes.rows,
      };
    });

    if (!detail) {
      return NextResponse.json({ error: 'Company not found' }, { status: 404 });
    }

    return NextResponse.json(detail);
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const admin = await requireSuperAdmin({ allowedRoles: ['super_admin'] });
    const { companyId } = await params;
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
    }

    const updated = await withPlatformAdminContext(async (client) => {
      const res = await client.query<{ id: string; name: string }>(
        `UPDATE public.accounts
         SET name = COALESCE(NULLIF(TRIM($2), ''), name),
             legal_name = COALESCE($3, legal_name),
             contact_email = COALESCE($4, contact_email),
             contact_phone = COALESCE($5, contact_phone),
             country = COALESCE($6, country),
             timezone = COALESCE($7, timezone),
             default_currency = COALESCE($8, default_currency),
             company_address = COALESCE($9, company_address),
             tax_id = COALESCE($10, tax_id),
             configured_limits = COALESCE($11::jsonb, configured_limits),
             updated_at = now()
         WHERE id = $1
         RETURNING id, name`,
        [
          companyId,
          typeof body.name === 'string' ? body.name : null,
          body.legalName ?? null,
          body.contactEmail ?? null,
          body.contactPhone ?? null,
          body.country ?? null,
          body.timezone ?? null,
          body.defaultCurrency ?? null,
          body.companyAddress ?? null,
          body.taxId ?? null,
          body.configuredLimits ? JSON.stringify(body.configuredLimits) : null,
        ]
      );
      if (res.rows.length === 0) return null;

      await recordPlatformAuditLog({
        adminId: admin.adminId,
        adminEmail: admin.email,
        action: 'admin.company_updated',
        targetType: 'account',
        targetId: companyId,
        ipAddress:
          request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
        client,
      });

      return res.rows[0];
    });

    if (!updated) {
      return NextResponse.json({ error: 'Company not found' }, { status: 404 });
    }
    return NextResponse.json({ company: updated });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const admin = await requireSuperAdmin({ allowedRoles: ['super_admin'] });
    const { companyId } = await params;
    const body = await request.json().catch(() => null);
    const action = typeof body?.action === 'string' ? body.action : '';
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    const ipAddress =
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null;
    const origin = process.env.NEXT_PUBLIC_APP_URL || new URL(request.url).origin;

    if (action === 'suspend' || action === 'reactivate' || action === 'archive') {
      if (!reason) {
        return NextResponse.json(
          { error: 'Administrative reason is required' },
          { status: 400 }
        );
      }
      const res = await updateCompanyLifecycle({
        companyId,
        action,
        reason,
        admin,
        ipAddress,
      });
      return NextResponse.json(res);
    }

    if (action === 'resend_invitation') {
      const res = await regenerateOwnerInvitation({
        companyId,
        baseUrl: origin,
        admin,
        reason: reason || 'resent_by_admin',
        ipAddress,
      });
      return NextResponse.json(res);
    }

    if (action === 'revoke_invitation') {
      if (!reason) {
        return NextResponse.json(
          { error: 'Administrative reason is required to revoke invitation' },
          { status: 400 }
        );
      }
      const res = await revokeCompanyInvitation({
        companyId,
        invitationId:
          typeof body?.invitationId === 'string' ? body.invitationId : undefined,
        admin,
        reason,
        ipAddress,
      });
      return NextResponse.json(res);
    }

    if (action === 'update_pending_owner') {
      const ownerFullName =
        typeof body?.ownerFullName === 'string' ? body.ownerFullName.trim() : '';
      const ownerEmail =
        typeof body?.ownerEmail === 'string' ? body.ownerEmail.trim() : '';
      const ownerPhone =
        typeof body?.ownerPhone === 'string' ? body.ownerPhone.trim() : null;
      if (!ownerFullName || !ownerEmail || !reason) {
        return NextResponse.json(
          { error: 'ownerFullName, ownerEmail, and administrative reason are required' },
          { status: 400 }
        );
      }
      const res = await updatePendingCompanyOwner({
        companyId,
        ownerFullName,
        ownerEmail,
        ownerPhone,
        reason,
        baseUrl: origin,
        admin,
        ipAddress,
      });
      return NextResponse.json(res);
    }

    if (action === 'transfer_ownership') {
      const newOwnerUserId =
        typeof body?.newOwnerUserId === 'string' ? body.newOwnerUserId : '';
      if (!newOwnerUserId || !reason) {
        return NextResponse.json(
          { error: 'newOwnerUserId and administrative reason are required' },
          { status: 400 }
        );
      }
      const res = await transferCompanyOwnershipByAdmin({
        companyId,
        newOwnerUserId,
        reason,
        admin,
        ipAddress,
      });
      return NextResponse.json(res);
    }

    return NextResponse.json({ error: 'Unsupported action' }, { status: 400 });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
