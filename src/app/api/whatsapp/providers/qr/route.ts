import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { withTenantTransaction } from '@/lib/db/pool';
import { encrypt } from '@/lib/whatsapp/encryption';
import { recordConnectionAudit } from '@/lib/whatsapp/connections';
import {
  assertProviderCapability,
  ensureProvidersRegistered,
  isMockQrAllowedByEnvironment,
  ProviderCapabilityError,
  resolveAdapterForWorkspaceConnection,
  type ProviderKey,
} from '@/lib/messaging';

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }

    const { accountId, userId } = await requireRole('admin');
    const body = (await request.json().catch(() => ({}))) as {
      provider_key?: unknown;
      reconnect_config_id?: unknown;
    };

    const providerKey = (
      typeof body.provider_key === 'string' && body.provider_key.trim()
        ? body.provider_key.trim()
        : 'mock_qr'
    ) as ProviderKey;

    if (providerKey === 'mock_qr' && !isMockQrAllowedByEnvironment()) {
      return NextResponse.json(
        { error: 'Mock QR provider is disabled outside development/test.' },
        { status: 403 }
      );
    }

    ensureProvidersRegistered();
    const adapter = await resolveAdapterForWorkspaceConnection({
      accountId,
      userId,
      providerKey,
    });
    assertProviderCapability(adapter, 'supportsQrPairing');

    const reconnectConfigId =
      typeof body.reconnect_config_id === 'string' && body.reconnect_config_id.trim()
        ? body.reconnect_config_id.trim()
        : null;

    const sessionId = crypto.randomUUID();
    const qr = await adapter.generateQrCode!({ accountId, userId, sessionId });

    const created = await withTenantTransaction({ accountId, userId }, async (client) => {
      if (reconnectConfigId) {
        const { rows } = await client.query<{ id: string }>(
          `SELECT id FROM public.whatsapp_config WHERE id = $1 AND account_id = $2 LIMIT 1`,
          [reconnectConfigId, accountId]
        );
        if (rows.length === 0) {
          throw new ProviderCapabilityError(
            'connection_not_found',
            'Selected connection not found for reconnect.',
            404
          );
        }
      }

      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO public.messaging_qr_sessions (
           id, account_id, user_id, whatsapp_config_id, provider_key,
           status, qr_payload, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [
          sessionId,
          accountId,
          userId,
          reconnectConfigId,
          providerKey,
          qr.status,
          qr.qrPayload,
          qr.expiresAtIso,
        ]
      );
      return rows[0];
    });

    return NextResponse.json(
      {
        sessionId: created.id,
        providerKey,
        status: qr.status,
        qrPayload: qr.qrPayload,
        expiresAt: qr.expiresAtIso,
      },
      { status: 201 }
    );
  } catch (err) {
    if (err instanceof ProviderCapabilityError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return toErrorResponse(err);
  }
}

/**
 * PATCH /api/whatsapp/providers/qr
 * Completes a dev/test Mock QR pairing session (strictly blocked in production).
 */
export async function PATCH(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }

    const { accountId, userId } = await requireRole('admin');
    const body = (await request.json().catch(() => null)) as {
      sessionId?: unknown;
      action?: unknown;
      phoneNumber?: unknown;
      displayName?: unknown;
    } | null;

    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
    const action = typeof body?.action === 'string' ? body.action.trim() : '';
    if (!sessionId || !action) {
      return NextResponse.json(
        { error: 'sessionId and action are required.' },
        { status: 400 }
      );
    }

    if (action !== 'simulate_scan' && action !== 'cancel') {
      return NextResponse.json({ error: 'Unsupported QR action.' }, { status: 400 });
    }

    if (action === 'simulate_scan' && !isMockQrAllowedByEnvironment()) {
      return NextResponse.json(
        { error: 'Simulated QR pairing is disabled in production.' },
        { status: 403 }
      );
    }

    const result = await withTenantTransaction({ accountId, userId }, async (client) => {
      const { rows } = await client.query<{
        id: string;
        provider_key: string;
        status: string;
        expires_at: string;
        whatsapp_config_id: string | null;
      }>(
        `SELECT id, provider_key, status, expires_at::text, whatsapp_config_id
         FROM public.messaging_qr_sessions
         WHERE id = $1 AND account_id = $2 AND user_id = $3
         FOR UPDATE`,
        [sessionId, accountId, userId]
      );

      const session = rows[0];
      if (!session) {
        return { status: 404 as const, error: 'QR session not found.' };
      }

      if (action === 'cancel') {
        await client.query(
          `UPDATE public.messaging_qr_sessions
           SET status = 'cancelled', updated_at = now()
           WHERE id = $1 AND account_id = $2`,
          [sessionId, accountId]
        );
        return { status: 200 as const, cancelled: true };
      }

      if (session.provider_key !== 'mock_qr') {
        return {
          status: 403 as const,
          error: 'Simulated scan is only valid for mock_qr.',
        };
      }
      if (['completed', 'connected', 'cancelled', 'failed'].includes(session.status)) {
        return {
          status: 409 as const,
          error: `QR session is already ${session.status}.`,
        };
      }
      if (new Date(session.expires_at).getTime() <= Date.now()) {
        await client.query(
          `UPDATE public.messaging_qr_sessions SET status = 'expired', updated_at = now() WHERE id = $1`,
          [sessionId]
        );
        return { status: 410 as const, error: 'QR code expired. Please refresh QR.' };
      }

      const displayPhone =
        typeof body?.phoneNumber === 'string' && body.phoneNumber.trim()
          ? body.phoneNumber.trim()
          : `+91 99999 ${String(Math.floor(10000 + Math.random() * 89999))}`;
      const displayName =
        typeof body?.displayName === 'string' && body.displayName.trim()
          ? body.displayName.trim()
          : 'Mock QR Business';
      const externalPhoneId = `mockqr_pn_${crypto.randomBytes(6).toString('hex')}`;
      const encryptedToken = encrypt(`mockqr_tok_${crypto.randomBytes(12).toString('hex')}`);

      let configId = session.whatsapp_config_id;
      if (configId) {
        await client.query(
          `UPDATE public.whatsapp_config
           SET access_token = $3,
               status = 'connected',
               is_active = true,
               connection_state = 'connected',
               last_sync_at = now(),
               last_health_check_at = now(),
               last_health_error = NULL,
               updated_at = now()
           WHERE id = $1 AND account_id = $2`,
          [configId, accountId, encryptedToken]
        );
      } else {
        const ins = await client.query<{ id: string }>(
          `INSERT INTO public.whatsapp_config (
             account_id, user_id, phone_number_id, access_token,
             display_name, display_phone_number, status, is_default, is_active,
             connection_method, connection_state, provider_key, last_sync_at,
             last_health_check_at, connected_at
           ) VALUES (
             $1, $2, $3, $4,
             $5, $6, 'connected', false, true,
             'mock_qr', 'connected', 'mock_qr', now(),
             now(), now()
           )
           RETURNING id`,
          [accountId, userId, externalPhoneId, encryptedToken, displayName, displayPhone]
        );
        configId = ins.rows[0].id;
      }

      await client.query(
        `UPDATE public.messaging_qr_sessions
         SET status = 'connected',
             whatsapp_config_id = $3,
             phone_number = $4,
             updated_at = now()
         WHERE id = $1 AND account_id = $2`,
        [sessionId, accountId, configId, displayPhone]
      );

      await recordConnectionAudit({
        accountId,
        whatsappConfigId: configId,
        actorUserId: userId,
        action: 'mock_qr_connected',
        details: { provider_key: 'mock_qr', phone_number: displayPhone },
        client,
      });

      return {
        status: 200 as const,
        id: configId,
        phoneNumber: displayPhone,
        displayName,
      };
    });

    if (result.status !== 200) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    return NextResponse.json(result);
  } catch (err) {
    return toErrorResponse(err);
  }
}
