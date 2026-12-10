import { NextResponse } from 'next/server';
import {
  recordPlatformAuditLog,
  requireSuperAdmin,
  toAdminErrorResponse,
  withPlatformAdminContext,
} from '@/lib/admin/auth';
import { createCompanyWithOwnerInvitation } from '@/lib/admin/companies';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';

export async function GET(request: Request) {
  try {
    const admin = await requireSuperAdmin({
      allowedRoles: ['super_admin', 'support_admin', 'billing_admin'],
    });

    const { searchParams } = new URL(request.url);
    const filter = searchParams.get('status')?.trim() || 'all';
    const q = searchParams.get('q')?.trim().toLowerCase() || '';

    const companies = await withPlatformAdminContext(async (client) => {
      const res = await client.query<{
        id: string;
        name: string;
        legal_name: string | null;
        default_currency: string;
        status: string;
        access_type: string;
        trial_days: number | null;
        trial_ends_at: string | null;
        created_at: string;
        owner_name: string | null;
        owner_email: string | null;
        owner_invitation_status: string;
        employee_count: number;
        connected_whatsapp_count: number;
      }>(`
        SELECT
          a.id,
          a.name,
          a.legal_name,
          a.default_currency,
          a.status,
          COALESCE(a.access_type, 'unconfigured') AS access_type,
          a.trial_days,
          a.trial_ends_at::text,
          a.created_at::text,
          COALESCE(op.full_name, oi.invitee_name) AS owner_name,
          COALESCE(op.email, oi.email, a.contact_email) AS owner_email,
          CASE
            WHEN a.owner_user_id IS NOT NULL THEN 'accepted'
            WHEN oi.id IS NULL THEN 'none'
            WHEN oi.revoked_at IS NOT NULL THEN 'revoked'
            WHEN oi.accepted_at IS NOT NULL OR oi.redeemed_at IS NOT NULL THEN 'accepted'
            WHEN oi.expires_at <= now() THEN 'expired'
            ELSE 'pending'
          END AS owner_invitation_status,
          (SELECT COUNT(*)::int FROM public.workspace_employees we WHERE we.account_id = a.id) AS employee_count,
          (SELECT COUNT(*)::int FROM public.whatsapp_config wc WHERE wc.account_id = a.id AND wc.status = 'connected') AS connected_whatsapp_count
        FROM public.accounts a
        LEFT JOIN public.profiles op
          ON op.user_id = a.owner_user_id AND op.account_id = a.id
        LEFT JOIN LATERAL (
          SELECT id, email, invitee_name, expires_at, accepted_at, redeemed_at, revoked_at
          FROM public.account_invitations i
          WHERE i.account_id = a.id AND i.role = 'owner'
          ORDER BY i.created_at DESC
          LIMIT 1
        ) oi ON true
        ORDER BY a.created_at DESC
        LIMIT 200
      `);

      await recordPlatformAuditLog({
        adminId: admin.adminId,
        adminEmail: admin.email,
        action: 'admin.companies_viewed',
        targetType: 'platform',
        details: { count: res.rows.length, filter },
        client,
      });

      return res.rows;
    });

    const nowMs = Date.now();
    const filtered = companies.filter((c) => {
      if (q) {
        const matches =
          c.name.toLowerCase().includes(q) ||
          c.id.toLowerCase().includes(q) ||
          (c.owner_email ?? '').toLowerCase().includes(q) ||
          (c.owner_name ?? '').toLowerCase().includes(q);
        if (!matches) return false;
      }

      switch (filter) {
        case 'active':
          return c.status === 'active';
        case 'trial':
          return (
            c.status === 'trial' &&
            (!c.trial_ends_at || new Date(c.trial_ends_at).getTime() > nowMs)
          );
        case 'expired_trials':
          return (
            c.status === 'trial' &&
            Boolean(c.trial_ends_at) &&
            new Date(c.trial_ends_at!).getTime() <= nowMs
          );
        case 'suspended':
          return c.status === 'suspended';
        case 'cancelled':
          return c.status === 'cancelled';
        case 'pending_invites':
          return c.owner_invitation_status === 'pending';
        default:
          return true;
      }
    });

    return NextResponse.json({ companies: filtered });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const admin = await requireSuperAdmin({ allowedRoles: ['super_admin'] });
    const body = await request.json().catch(() => null);
    if (!body || typeof body.name !== 'string' || typeof body.ownerEmail !== 'string') {
      return NextResponse.json(
        { error: 'Company name and ownerEmail are required' },
        { status: 400 }
      );
    }

    const accessType =
      body.accessType === 'free_trial' ||
      body.accessType === 'paid' ||
      body.accessType === 'complimentary' ||
      body.accessType === 'internal'
        ? body.accessType
        : 'free_trial';

    const origin =
      process.env.NEXT_PUBLIC_APP_URL ||
      new URL(request.url).origin;

    const created = await createCompanyWithOwnerInvitation({
      name: body.name,
      legalName: body.legalName ?? null,
      contactEmail: body.contactEmail ?? null,
      contactPhone: body.contactPhone ?? null,
      country: body.country ?? null,
      timezone: body.timezone ?? null,
      defaultCurrency: body.defaultCurrency ?? null,
      companyAddress: body.companyAddress ?? null,
      taxId: body.taxId ?? null,
      ownerFullName: body.ownerFullName ?? body.ownerEmail,
      ownerEmail: body.ownerEmail,
      ownerPhone: body.ownerPhone ?? null,
      accessType,
      trialDays: typeof body.trialDays === 'number' ? body.trialDays : 14,
      trialStartPolicy:
        body.trialStartPolicy === 'on_creation' || body.trialStartPolicy === 'manual'
          ? body.trialStartPolicy
          : 'on_owner_accept',
      trialGraceDays:
        typeof body.trialGraceDays === 'number' ? body.trialGraceDays : 0,
      expiryBehavior:
        body.expiryBehavior === 'blocked' ? 'blocked' : 'read_only',
      trialStartsAt:
        typeof body.trialStartsAt === 'string' ? body.trialStartsAt : null,
      trialEndsAt:
        typeof body.trialEndsAt === 'string' ? body.trialEndsAt : null,
      enabledFeatures:
        body.enabledFeatures && typeof body.enabledFeatures === 'object'
          ? body.enabledFeatures
          : undefined,
      configuredLimits:
        body.configuredLimits && typeof body.configuredLimits === 'object'
          ? body.configuredLimits
          : {},
      baseUrl: origin,
      admin,
      ipAddress:
        request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
    });

    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
