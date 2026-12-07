import { NextResponse } from 'next/server';
import { hashPassword } from '@/lib/auth/password';
import {
  recordPlatformAuditLog,
  requireSuperAdmin,
  toAdminErrorResponse,
  withPlatformAdminContext,
} from '@/lib/admin/auth';

export async function GET() {
  try {
    await requireSuperAdmin({ allowedRoles: ['super_admin'] });

    const admins = await withPlatformAdminContext(async (client) => {
      const res = await client.query<{
        id: string;
        email: string;
        full_name: string;
        role: string;
        mfa_enabled: boolean;
        is_active: boolean;
        last_login_at: string | null;
        created_at: string;
      }>(`
        SELECT id, email, full_name, role, mfa_enabled, is_active,
               last_login_at::text, created_at::text
        FROM public.platform_admins
        ORDER BY created_at ASC
      `);
      return res.rows;
    });

    return NextResponse.json({ admins });
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const actor = await requireSuperAdmin({ allowedRoles: ['super_admin'] });
    const body = await request.json().catch(() => null);
    const email =
      typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const fullName =
      typeof body?.fullName === 'string' ? body.fullName.trim() : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    const role =
      body?.role === 'super_admin' ||
      body?.role === 'support_admin' ||
      body?.role === 'billing_admin'
        ? body.role
        : 'support_admin';

    if (!email || !email.includes('@') || !fullName || password.length < 12) {
      return NextResponse.json(
        {
          error:
            'Valid email, fullName, and password (min 12 characters) are required',
        },
        { status: 400 }
      );
    }

    const passwordHash = await hashPassword(password);

    const created = await withPlatformAdminContext(async (client) => {
      const res = await client.query<{
        id: string;
        email: string;
        full_name: string;
        role: string;
        mfa_enabled: boolean;
        is_active: boolean;
        created_at: string;
      }>(
        `INSERT INTO public.platform_admins (
           email, full_name, password_hash, role, is_active, created_by
         ) VALUES ($1, $2, $3, $4, true, $5)
         RETURNING id, email, full_name, role, mfa_enabled, is_active, created_at::text`,
        [email, fullName, passwordHash, role, actor.adminId]
      );

      const row = res.rows[0];
      await recordPlatformAuditLog({
        adminId: actor.adminId,
        adminEmail: actor.email,
        action: 'admin.user_created',
        targetType: 'platform_admin',
        targetId: row.id,
        ipAddress:
          request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
        details: { createdEmail: row.email, role: row.role },
        client,
      });

      return row;
    });

    return NextResponse.json({ admin: created }, { status: 201 });
  } catch (err) {
    if ((err as { code?: string })?.code === '23505') {
      return NextResponse.json(
        { error: 'A platform admin with this email already exists' },
        { status: 409 }
      );
    }
    return toAdminErrorResponse(err);
  }
}
