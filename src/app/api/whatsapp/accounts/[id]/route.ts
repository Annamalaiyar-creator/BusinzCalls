import { NextResponse } from 'next/server';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { assertCompanyOperationalWrite } from '@/lib/entitlements/service';
import {
  commitResourceReservation,
  releaseResourceReservation,
  reserveResourceQuota,
} from '@/lib/entitlements/quotas';
import { query, withTenantTransaction } from '@/lib/db/pool';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import {
  getSubscribedApps,
  verifyPhoneNumber,
} from '@/lib/whatsapp/meta-api';
import {
  assertUserCanAccessConnection,
  recordConnectionAudit,
} from '@/lib/whatsapp/connections';

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const { accountId, userId } = await requireRole('admin');
    await assertCompanyOperationalWrite(accountId);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
    }

    const { rows: existingRows } = await query<{ id: string; status: string }>(
      `SELECT id, status FROM public.whatsapp_config WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [id, accountId]
    );
    if (existingRows.length === 0) {
      return NextResponse.json({ error: 'WhatsApp account not found.' }, { status: 404 });
    }

    const waResv =
      body.is_active === true && existingRows[0].status !== 'connected'
        ? await reserveResourceQuota({ accountId, resourceKey: 'whatsapp_accounts' })
        : null;

    try {
    await withTenantTransaction({ accountId }, async (client) => {
      if (body.is_default === true) {
        await client.query(
          `UPDATE public.whatsapp_config SET is_default = false WHERE account_id = $1`,
          [accountId]
        );
      }

      const updates: string[] = ['updated_at = now()'];
      const vals: unknown[] = [];
      const push = (col: string, val: unknown) => {
        vals.push(val);
        updates.push(`${col} = $${vals.length}`);
      };

      if (typeof body.display_name === 'string') {
        push('display_name', body.display_name.trim() || null);
      }
      if (typeof body.is_active === 'boolean') {
        push('is_active', body.is_active);
        push('status', body.is_active ? 'connected' : 'disconnected');
      }
      if (typeof body.is_default === 'boolean') {
        push('is_default', body.is_default);
      }
      if (typeof body.access_token === 'string' && body.access_token.trim()) {
        push('access_token', encrypt(body.access_token.trim()));
      }

      vals.push(id, accountId);
      await client.query(
        `UPDATE public.whatsapp_config
         SET ${updates.join(', ')}
         WHERE id = $${vals.length - 1} AND account_id = $${vals.length}`,
        vals
      );

      if (Array.isArray(body.assigned_agent_ids)) {
        await client.query(
          `DELETE FROM public.whatsapp_account_assignments
           WHERE account_id = $1 AND whatsapp_config_id = $2`,
          [accountId, id]
        );
        for (const agentId of body.assigned_agent_ids) {
          if (typeof agentId !== 'string' || !agentId.trim()) continue;
          await client.query(
            `INSERT INTO public.whatsapp_account_assignments (account_id, whatsapp_config_id, user_id)
             SELECT $1, $2, p.user_id FROM public.profiles p
             WHERE p.account_id = $1 AND p.user_id = $3
             ON CONFLICT (whatsapp_config_id, user_id) DO NOTHING`,
            [accountId, id, agentId.trim()]
          );
        }
      }
    });

    await recordConnectionAudit({
      accountId,
      whatsappConfigId: id,
      actorUserId: userId,
      action: 'connection_updated',
      details: {
        is_active: typeof body.is_active === 'boolean' ? body.is_active : undefined,
        is_default: typeof body.is_default === 'boolean' ? body.is_default : undefined,
        assignments_updated: Array.isArray(body.assigned_agent_ids),
      },
    });

    if (waResv) await commitResourceReservation(waResv.reservationId);

    return NextResponse.json({ ok: true });
    } catch (innerErr) {
      if (waResv) await releaseResourceReservation(waResv.reservationId);
      throw innerErr;
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const { accountId, userId, role } = await getCurrentAccount();
    await assertUserCanAccessConnection({
      accountId,
      userId,
      role,
      whatsappConfigId: id,
    });

    const body = await request.json().catch(() => ({}));
    if (body?.action !== 'test') {
      return NextResponse.json({ error: 'Unsupported action.' }, { status: 400 });
    }

    const { rows } = await query<{
      phone_number_id: string;
      waba_id: string | null;
      access_token: string;
      registered_at: string | null;
    }>(
      `SELECT phone_number_id, waba_id, access_token, registered_at::text
       FROM public.whatsapp_config
       WHERE id = $1 AND account_id = $2
       LIMIT 1`,
      [id, accountId]
    );
    const cfg = rows[0];
    if (!cfg) {
      return NextResponse.json({ error: 'WhatsApp account not found.' }, { status: 404 });
    }

    const token = decrypt(cfg.access_token);
    const phoneCheck = await verifyPhoneNumber({
      phoneNumberId: cfg.phone_number_id,
      accessToken: token,
    });
    let subscribed = false;
    if (cfg.waba_id) {
      const subs = await getSubscribedApps({
        wabaId: cfg.waba_id,
        accessToken: token,
      });
      subscribed = subs.length > 0;
    }

    const webhookHealth = subscribed ? 'healthy' : 'unsubscribed';
    await query(
      `UPDATE public.whatsapp_config
       SET display_phone_number = COALESCE($3, display_phone_number),
           webhook_health = $4,
           last_health_check_at = now(),
           last_health_error = NULL,
           connection_state = CASE WHEN COALESCE(is_active, true) THEN 'connected' ELSE 'disconnected' END,
           last_activity_at = now(),
           updated_at = now()
       WHERE id = $1 AND account_id = $2`,
      [id, accountId, phoneCheck.display_phone_number ?? null, webhookHealth]
    );

    return NextResponse.json({
      ok: true,
      display_phone_number: phoneCheck.display_phone_number ?? null,
      verified_name: phoneCheck.verified_name ?? null,
      webhook_health: webhookHealth,
      locally_registered: cfg.registered_at != null,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const { accountId, userId } = await requireRole('admin');
    const force = new URL(request.url).searchParams.get('force') === 'true';

    const { rows: history } = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.conversations
       WHERE account_id = $1 AND whatsapp_config_id = $2`,
      [accountId, id]
    );
    if (Number(history[0]?.cnt ?? 0) > 0 && !force) {
      return NextResponse.json(
        {
          error:
            'This WhatsApp account has existing conversation history. Confirm force delete to remove the connection (chats will be kept unlinked).',
          hasHistory: true,
        },
        { status: 409 }
      );
    }

    await withTenantTransaction({ accountId }, async (client) => {
      await client.query(
        `DELETE FROM public.whatsapp_account_assignments
         WHERE account_id = $1 AND whatsapp_config_id = $2`,
        [accountId, id]
      );
      // Do NOT manually UPDATE conversations.whatsapp_config_id = NULL beforehand:
      // enforce_conversation_update_integrity() forbids clearing it while the
      // whatsapp_config row still exists. Every FK referencing whatsapp_config
      // already uses ON DELETE SET NULL (preserving all chats & messages).
      await client.query(
        `DELETE FROM public.whatsapp_config WHERE id = $1 AND account_id = $2`,
        [id, accountId]
      );
    });
    await recordConnectionAudit({
      accountId,
      whatsappConfigId: null,
      actorUserId: userId,
      action: 'connection_deleted',
      details: { deleted_whatsapp_config_id: id },
    }).catch(() => {});

    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
