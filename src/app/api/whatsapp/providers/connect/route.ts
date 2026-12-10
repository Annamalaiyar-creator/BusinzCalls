import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { withTenantTransaction } from '@/lib/db/pool';
import { runServiceQuery } from '@/lib/db/tenant-query';
import { encrypt } from '@/lib/whatsapp/encryption';
import { recordConnectionAudit } from '@/lib/whatsapp/connections';
import {
  commitResourceReservation,
  releaseResourceReservation,
  reserveResourceQuota,
} from '@/lib/entitlements/quotas';
import {
  ProviderCapabilityError,
  resolveAdapterForWorkspaceConnection,
  type ProviderKey,
  type UniversalConnectionMethod,
} from '@/lib/messaging';

const ALLOWED_BSP_PROVIDERS = new Set<ProviderKey>(['bsp_360dialog', 'bsp_twilio']);

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }

    const { accountId, userId } = await requireRole('admin');
    const waResv = await reserveResourceQuota({
      accountId,
      resourceKey: 'whatsapp_accounts',
    });
    const body = (await request.json().catch(() => null)) as {
      provider_key?: unknown;
      display_name?: unknown;
      display_phone_number?: unknown;
      phone_number_id?: unknown;
      account_sid?: unknown;
      access_token?: unknown;
    } | null;

    const providerKey =
      typeof body?.provider_key === 'string'
        ? (body.provider_key.trim() as ProviderKey)
        : ('' as ProviderKey);
    if (!ALLOWED_BSP_PROVIDERS.has(providerKey)) {
      await releaseResourceReservation(waResv.reservationId);
      return NextResponse.json(
        { error: 'Unsupported optional BSP provider.' },
        { status: 400 }
      );
    }

    const displayName =
      typeof body?.display_name === 'string' && body.display_name.trim()
        ? body.display_name.trim()
        : providerKey === 'bsp_360dialog'
          ? '360dialog WhatsApp'
          : 'Twilio WhatsApp';
    const rawPhoneId =
      typeof body?.phone_number_id === 'string' ? body.phone_number_id.trim() : '';
    const displayPhone =
      typeof body?.display_phone_number === 'string' && body.display_phone_number.trim()
        ? body.display_phone_number.trim()
        : rawPhoneId.replace(/^whatsapp:/i, '') || null;
    const accountSid =
      typeof body?.account_sid === 'string' ? body.account_sid.trim() || null : null;
    const rawToken =
      typeof body?.access_token === 'string' ? body.access_token.trim() : '';

    if (!rawPhoneId || !rawToken) {
      await releaseResourceReservation(waResv.reservationId);
      return NextResponse.json(
        { error: 'phone_number_id and access_token are required.' },
        { status: 400 }
      );
    }
    if (providerKey === 'bsp_twilio' && !accountSid) {
      await releaseResourceReservation(waResv.reservationId);
      return NextResponse.json(
        { error: 'Twilio Account SID is required.' },
        { status: 400 }
      );
    }

    const adapter = await resolveAdapterForWorkspaceConnection({
      accountId,
      userId,
      providerKey,
    });

    const normalizedPhoneId =
      providerKey === 'bsp_twilio' && !rawPhoneId.startsWith('whatsapp:')
        ? `whatsapp:${rawPhoneId.startsWith('+') ? rawPhoneId : `+${rawPhoneId}`}`
        : rawPhoneId;

    // Cross-workspace duplicate check BEFORE saving
    const { rows: dupRows } = await runServiceQuery<{ id: string; account_id: string }>(
      'webhook',
      `SELECT id, account_id FROM public.check_whatsapp_phone_owner($1)`,
      [normalizedPhoneId]
    );
    if (dupRows[0]) {
      await releaseResourceReservation(waResv.reservationId);
      return NextResponse.json(
        {
          error:
            dupRows[0].account_id === accountId
              ? 'This WhatsApp number is already connected in your workspace.'
              : 'This WhatsApp number is already connected to another workspace.',
        },
        { status: 409 }
      );
    }

    // Verify live provider credentials before saving
    const health = await adapter.healthCheck({
      accountId,
      whatsappConfigId: '',
      providerKey,
      connectionMethod: providerKey as UniversalConnectionMethod,
      phoneNumberId: normalizedPhoneId,
      wabaId: accountSid,
      accessToken: rawToken,
      displayPhoneNumber: displayPhone,
      displayName,
    });

    if (!health.healthy) {
      await releaseResourceReservation(waResv.reservationId);
      return NextResponse.json(
        { error: health.errorMessage || 'Provider credential verification failed.' },
        { status: 400 }
      );
    }

    const encryptedToken = encrypt(rawToken);

    let savedId: string;
    try {
      savedId = await withTenantTransaction({ accountId, userId }, async (client) => {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (
           account_id, user_id, phone_number_id, waba_id, access_token,
           display_name, display_phone_number, status, is_default, is_active,
           connection_method, connection_state, provider_key, capabilities,
           last_health_check_at, connected_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, 'connected', false, true,
           $8, 'connected', $9, $10::jsonb,
           now(), now()
         )
         RETURNING id`,
        [
          accountId,
          userId,
          normalizedPhoneId,
          accountSid,
          encryptedToken,
          displayName,
          displayPhone,
          providerKey,
          providerKey,
          JSON.stringify(adapter.capabilities),
        ]
      );

      await recordConnectionAudit({
        accountId,
        whatsappConfigId: ins.rows[0].id,
        actorUserId: userId,
        action: 'bsp_connected',
        details: {
          provider_key: providerKey,
          phone_number_id: normalizedPhoneId,
        },
        client,
      });

      return ins.rows[0].id;
      });
      await commitResourceReservation(waResv.reservationId);
    } catch (err) {
      await releaseResourceReservation(waResv.reservationId);
      throw err;
    }

    return NextResponse.json(
      {
        ok: true,
        id: savedId,
        provider_key: providerKey,
        phone_number_id: normalizedPhoneId,
        display_name: displayName,
        connection_state: 'connected',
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
