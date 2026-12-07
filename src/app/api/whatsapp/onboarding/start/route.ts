import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  assertFeatureEnabled,
  commitResourceReservation,
  releaseResourceReservation,
  reserveResourceQuota,
} from '@/lib/entitlements/quotas';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { withTenantTransaction } from '@/lib/db/pool';
import {
  getMetaEmbeddedSignupConfig,
  type OnboardingMode,
} from '@/lib/whatsapp/embedded-signup';

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }

    const { accountId, userId } = await requireRole('admin');
    const body = (await request.json().catch(() => ({}))) as {
      mode?: unknown;
      reconnect_config_id?: unknown;
    };

    const mode: OnboardingMode =
      body.mode === 'coexistence' ? 'coexistence' : 'embedded_signup';
    const reconnectConfigId =
      typeof body.reconnect_config_id === 'string' && body.reconnect_config_id.trim()
        ? body.reconnect_config_id.trim()
        : null;

    if (mode === 'coexistence') {
      await assertFeatureEnabled(accountId, 'whatsapp_coexistence');
    }

    const waResv = reconnectConfigId
      ? null
      : await reserveResourceQuota({
          accountId,
          resourceKey: 'whatsapp_accounts',
          ttlSeconds: 1800,
        });

    const stateNonce = crypto.randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    const sessionRow = await withTenantTransaction({ accountId, userId }, async (client) => {
      if (reconnectConfigId) {
        const { rows: existing } = await client.query<{ id: string }>(
          `SELECT id FROM public.whatsapp_config WHERE id = $1 AND account_id = $2 LIMIT 1`,
          [reconnectConfigId, accountId]
        );
        if (existing.length === 0) {
          throw new Error('RECONNECT_NOT_FOUND');
        }
      }

      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO public.whatsapp_onboarding_sessions (
           account_id, user_id, mode, state_nonce, status, whatsapp_config_id, last_step, expires_at
         ) VALUES ($1, $2, $3, $4, 'initiated', $5, 'sdk_launched', $6)
         RETURNING id`,
        [accountId, userId, mode, stateNonce, reconnectConfigId, expiresAt]
      );
      return rows[0];
    }).catch(async (err) => {
      if (waResv) await releaseResourceReservation(waResv.reservationId);
      if (err instanceof Error && err.message === 'RECONNECT_NOT_FOUND') {
        return null;
      }
      throw err;
    });

    if (!sessionRow) {
      if (waResv) await releaseResourceReservation(waResv.reservationId);
      return NextResponse.json(
        { error: 'WhatsApp connection not found for reconnect.' },
        { status: 404 }
      );
    }

    if (waResv) {
      await commitResourceReservation(waResv.reservationId);
    }

    const { appId, configId } = getMetaEmbeddedSignupConfig();
    return NextResponse.json(
      {
        sessionId: sessionRow.id,
        stateNonce,
        mode,
        appId,
        configId,
        expiresAt,
      },
      { status: 201 }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
