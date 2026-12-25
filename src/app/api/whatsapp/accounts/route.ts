import { NextResponse } from 'next/server';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';
import { encrypt, decrypt } from '@/lib/whatsapp/encryption';
import {
  listWabaPhoneNumbers,
  verifyPhoneNumber,
} from '@/lib/whatsapp/meta-api';
import {
  listAuthorizedConnections,
  recordConnectionAudit,
} from '@/lib/whatsapp/connections';
import {
  commitResourceReservation,
  releaseResourceReservation,
  reserveResourceQuota,
} from '@/lib/entitlements/quotas';

export async function GET() {
  try {
    const { accountId, userId, role } = await getCurrentAccount();
    const accounts = await listAuthorizedConnections({
      accountId,
      userId,
      role,
    });
    return NextResponse.json({ accounts });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const waResv = await reserveResourceQuota({
      accountId,
      resourceKey: 'whatsapp_accounts',
    });
    try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
    }

    const displayName =
      typeof body.display_name === 'string' ? body.display_name.trim() : '';
    const phoneNumberId =
      typeof body.phone_number_id === 'string'
        ? body.phone_number_id.trim()
        : '';
    const wabaId =
      typeof body.waba_id === 'string' && body.waba_id.trim()
        ? body.waba_id.trim()
        : null;
    const rawToken =
      typeof body.access_token === 'string' ? body.access_token.trim() : '';
    const wabaRefId =
      typeof body.waba_ref_id === 'string' && body.waba_ref_id.trim()
        ? body.waba_ref_id.trim()
        : null;
    const businessPortfolioId =
      typeof body.business_portfolio_id === 'string' &&
      body.business_portfolio_id.trim()
        ? body.business_portfolio_id.trim()
        : null;
    const metaAppId =
      typeof body.meta_app_id === 'string' && body.meta_app_id.trim()
        ? body.meta_app_id.trim()
        : null;

    if (!phoneNumberId) {
      return NextResponse.json(
        { error: 'phone_number_id is required.' },
        { status: 400 }
      );
    }

    // Allow reconnecting the same Phone Number ID in this workspace (e.g. after disconnect)
    // and only block if another workspace currently has it actively connected.
    const { rows: dupRows } = await query<{
      id: string;
      account_id: string;
      status: string;
      is_active: boolean | null;
    }>(
      `SELECT id, account_id, status, is_active
       FROM public.whatsapp_config
       WHERE phone_number_id = $1
       LIMIT 1`,
      [phoneNumberId]
    );
    const existingForSameAccount = dupRows.find((r) => r.account_id === accountId) ?? null;
    const activeInOtherAccount = dupRows.find(
      (r) => r.account_id !== accountId && r.status === 'connected' && (r.is_active ?? true)
    );
    if (activeInOtherAccount) {
      return NextResponse.json(
        { error: 'This Meta Phone Number ID is already connected to another workspace.' },
        { status: 409 }
      );
    }
    const staleOtherAccountId =
      dupRows.find((r) => r.account_id !== accountId)?.id ?? null;

    let effectiveToken = rawToken;
    if (!effectiveToken && wabaRefId) {
      const { rows: wabaRows } = await withTenantTransaction({ accountId, userId }, (client) =>
        client.query<{ encrypted_access_token: string | null }>(
          `SELECT encrypted_access_token FROM public.whatsapp_wabas
           WHERE id = $1 AND account_id = $2 LIMIT 1`,
          [wabaRefId, accountId]
        )
      );
      if (wabaRows[0]?.encrypted_access_token) {
        effectiveToken = decrypt(wabaRows[0].encrypted_access_token);
      }
    }

    if (!effectiveToken) {
      return NextResponse.json(
        { error: 'Access token (or WABA credential reference) is required.' },
        { status: 400 }
      );
    }

    // Validate credentials and WABA ownership against Meta Cloud API without auto-registering.
    let verifiedDisplayNumber: string | null = null;
    let verifiedName: string | null = displayName || null;
    let qualityRating = 'UNKNOWN';
    try {
      const phoneMeta = await verifyPhoneNumber({
        phoneNumberId,
        accessToken: effectiveToken,
      });
      verifiedDisplayNumber = phoneMeta.display_phone_number ?? null;
      if (!verifiedName && phoneMeta.verified_name) {
        verifiedName = phoneMeta.verified_name;
      }
      if (wabaId) {
        const wabaNumbers = await listWabaPhoneNumbers({
          wabaId,
          accessToken: effectiveToken,
        });
        const match = wabaNumbers.find((n) => n.id === phoneNumberId);
        if (!match) {
          return NextResponse.json(
            {
              error:
                'The supplied Phone Number ID does not belong to the specified WABA ID.',
            },
            { status: 400 }
          );
        }
        const matchQuality = (match as { quality_rating?: string })
          .quality_rating;
        if (matchQuality) qualityRating = matchQuality;
      }
    } catch (err) {
      return NextResponse.json(
        {
          error:
            err instanceof Error
              ? err.message
              : 'Failed to validate WhatsApp credentials with Meta.',
        },
        { status: 400 }
      );
    }

    const encryptedToken = encrypt(effectiveToken);
    const created = await withTenantTransaction({ accountId }, async (client) => {
      let resolvedWabaRefId = wabaRefId;
      if (wabaId && !resolvedWabaRefId) {
        const wabaUpsert = await client.query<{ id: string }>(
          `INSERT INTO public.whatsapp_wabas (
             account_id, waba_id, name, business_portfolio_id, meta_app_id, encrypted_access_token
           ) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (account_id, waba_id) DO UPDATE SET
             updated_at = now()
           RETURNING id`,
          [
            accountId,
            wabaId,
            verifiedName || wabaId,
            businessPortfolioId,
            metaAppId,
            encryptedToken,
          ]
        );
        resolvedWabaRefId = wabaUpsert.rows[0].id;
      }

      if (staleOtherAccountId) {
        await client.query(
          `DELETE FROM public.whatsapp_config WHERE id = $1 AND status <> 'connected'`,
          [staleOtherAccountId]
        );
      }

      if (existingForSameAccount) {
        const upd = await client.query<{ id: string }>(
          `UPDATE public.whatsapp_config
           SET waba_ref_id = COALESCE($3, waba_ref_id),
               waba_id = $4,
               access_token = $5,
               display_name = COALESCE($6, display_name),
               display_phone_number = COALESCE($7, display_phone_number),
               business_portfolio_id = COALESCE($8, business_portfolio_id),
               meta_app_id = COALESCE($9, meta_app_id),
               quality_rating = $10,
               status = 'connected',
               is_active = true,
               connection_state = 'connected',
               connected_at = now(),
               updated_at = now()
           WHERE id = $1 AND account_id = $2
           RETURNING id`,
          [
            existingForSameAccount.id,
            accountId,
            resolvedWabaRefId,
            wabaId,
            encryptedToken,
            verifiedName,
            verifiedDisplayNumber,
            businessPortfolioId,
            metaAppId,
            qualityRating,
          ]
        );
        return upd.rows[0].id;
      }

      const { rows: existingCount } = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public.whatsapp_config WHERE account_id = $1`,
        [accountId]
      );
      const isFirst = Number(existingCount[0]?.cnt ?? 0) === 0;

      const ins = await client.query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (
           account_id, user_id, waba_ref_id, phone_number_id, waba_id,
           access_token, display_name, display_phone_number,
           business_portfolio_id, meta_app_id, quality_rating,
           status, is_default, is_active, connected_at,
           messaging_automation_enabled, voice_calling_enabled, dry_run_mode
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8,
           $9, $10, $11,
           'connected', $12, true, now(),
           false, false, false
         )
         RETURNING id`,
        [
          accountId,
          userId,
          resolvedWabaRefId,
          phoneNumberId,
          wabaId,
          encryptedToken,
          verifiedName,
          verifiedDisplayNumber,
          businessPortfolioId,
          metaAppId,
          qualityRating,
          isFirst,
        ]
      );
      return ins.rows[0].id;
    });

    await recordConnectionAudit({
      accountId,
      whatsappConfigId: created,
      actorUserId: userId,
      action: 'connection_added',
      details: { phone_number_id: phoneNumberId, waba_id: wabaId },
    });

    await commitResourceReservation(waResv.reservationId);

    return NextResponse.json({ id: created, ok: true }, { status: 201 });
    } catch (innerErr) {
      await releaseResourceReservation(waResv.reservationId);
      throw innerErr;
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}
