import { NextResponse } from 'next/server';
import { getCurrentEmployeeContext, toErrorResponse } from '@/lib/auth/account';
import { hasPermission } from '@/lib/auth/permissions';
import { withTenantTransaction } from '@/lib/db/pool';
import { assertUserCanAccessConnection, isAdminRole } from '@/lib/whatsapp/connections';

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await getCurrentEmployeeContext();
    const canToggle =
      isAdminRole(ctx.role) ||
      hasPermission(ctx.permissions, 'ai.manage_global') ||
      hasPermission(ctx.permissions, 'ai.control_assigned_number');

    if (!canToggle) {
      return NextResponse.json(
        { error: 'Missing permission to control AI on this WhatsApp number' },
        { status: 403 }
      );
    }

    const { id } = await params;
    const body = await request.json().catch(() => null);
    const mode = body?.ai_control_mode;
    if (mode !== 'ai_active' && mode !== 'draft_only' && mode !== 'ai_disabled') {
      return NextResponse.json(
        { error: 'ai_control_mode must be ai_active, draft_only, or ai_disabled' },
        { status: 400 }
      );
    }

    const updated = await withTenantTransaction(
      { accountId: ctx.accountId, userId: ctx.userId },
      async (client) => {
        if (!isAdminRole(ctx.role)) {
          await assertUserCanAccessConnection({
            accountId: ctx.accountId,
            userId: ctx.userId,
            role: ctx.role,
            whatsappConfigId: id,
            client,
          });
        }

        const res = await client.query<{ id: string; ai_control_mode: string }>(
          `UPDATE public.whatsapp_config
           SET ai_control_mode = $3,
               ai_disabled_by = CASE WHEN $3 = 'ai_disabled' THEN $4 ELSE NULL END,
               ai_disabled_at = CASE WHEN $3 = 'ai_disabled' THEN now() ELSE NULL END,
               updated_at = now()
           WHERE id = $1 AND account_id = $2
           RETURNING id, ai_control_mode`,
          [id, ctx.accountId, mode, ctx.userId]
        );
        return res.rows[0] ?? null;
      }
    );

    if (!updated) {
      return NextResponse.json({ error: 'WhatsApp account not found' }, { status: 404 });
    }

    return NextResponse.json({ success: true, whatsapp_config: updated });
  } catch (err) {
    return toErrorResponse(err);
  }
}
