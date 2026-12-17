// ============================================================
// /api/account/api-keys
//
//   GET  — list this account's API keys (safe columns only).
//   POST — mint a new key.
//
// These are the *dashboard* endpoints for managing keys, so they
// authenticate the normal way (cookie session) and go through the
// RLS client. Listing is open to any member (viewer+) — the roster
// is not secret; the secret (the key itself) is never in it. Minting
// is admin+ (a key hands out capabilities), enforced by both
// `requireRole('admin')` here and the `api_keys_insert` RLS policy.
//
// IMPORTANT: the plaintext key is returned exactly ONCE, in the POST
// response. We persist only its SHA-256 hash, so neither GET nor any
// future endpoint can resurface it — same one-time-reveal contract
// as invite links. If the admin loses it, they revoke and re-issue.
// ============================================================

import { NextResponse } from 'next/server';

import {
  toErrorResponse,
  withPermission,
  withRole,
} from '@/lib/auth/account';
import {
  assertFeatureEnabled,
  commitResourceReservation,
  releaseResourceReservation,
  reserveResourceQuota,
} from '@/lib/entitlements/quotas';
import { query } from '@/lib/db/pool';
import { generateApiKey } from '@/lib/api-keys/keys';
import { normalizeScopes } from '@/lib/api-keys/scopes';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

const MAX_NAME_LEN = 80;
// Hard ceiling on caller-supplied expiry (1 year), mirroring the
// invite-link clamp. NULL/absent = never expires.
const MAX_EXPIRY_DAYS = 365;

// Columns safe to expose. `key_hash` is deliberately excluded — it
// never leaves the server.
const SAFE_COLUMNS =
  'id, name, key_prefix, scopes, last_used_at, expires_at, revoked_at, created_at';

export async function GET() {
  try {
    return await withPermission('credentials.view', async (ctx) => {
      let data: unknown[];
      try {
        const res = await query(
          `SELECT ${SAFE_COLUMNS}
           FROM public.api_keys
           WHERE account_id = $1
           ORDER BY created_at DESC`,
          [ctx.accountId]
        );
        data = res.rows;
      } catch (error) {
        console.error('[GET /api/account/api-keys] fetch error:', error);
        return NextResponse.json(
          { error: t('account.apiKeys.loadFailed') },
          { status: 500 }
        );
      }

      return NextResponse.json({ keys: data });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    return await withRole('admin', async (ctx) => {
      const limit = checkRateLimit(
        `admin:apiKeyCreate:${ctx.userId}`,
        RATE_LIMITS.adminAction
      );
      if (!limit.success) return rateLimitResponse(limit);

      const body = (await request.json().catch(() => null)) as {
        name?: unknown;
        scopes?: unknown;
        expiresInDays?: unknown;
      } | null;

      const rawName = typeof body?.name === 'string' ? body.name.trim() : '';
      if (!rawName) {
        return NextResponse.json(
          { error: t('account.apiKeys.nameRequired') },
          { status: 400 }
        );
      }
      if (rawName.length > MAX_NAME_LEN) {
        return NextResponse.json(
          { error: t('account.apiKeys.nameTooLong', { max: MAX_NAME_LEN }) },
          { status: 400 }
        );
      }

      // Scopes default to none if omitted — that yields a key that can
      // only call the scope-free endpoints (e.g. GET /api/v1/me).
      const scopes = normalizeScopes(body?.scopes ?? []);
      if (scopes === null) {
        return NextResponse.json(
          { error: t('account.apiKeys.scopesInvalid') },
          { status: 400 }
        );
      }

      let expiresAt: string | null = null;
      const rawExpiry = body?.expiresInDays;
      if (
        typeof rawExpiry === 'number' &&
        Number.isFinite(rawExpiry) &&
        rawExpiry > 0
      ) {
        const days = Math.min(Math.floor(rawExpiry), MAX_EXPIRY_DAYS);
        expiresAt = new Date(
          Date.now() + days * 24 * 60 * 60 * 1000
        ).toISOString();
      }

      await assertFeatureEnabled(ctx.accountId, 'public_api');
      const keyResv = await reserveResourceQuota({
        accountId: ctx.accountId,
        resourceKey: 'api_keys',
      });

      const { plaintext, hash, prefix } = generateApiKey();

      let data: unknown;
      try {
        const res = await query(
          `INSERT INTO public.api_keys (
             account_id, created_by, name, key_prefix, key_hash, scopes, expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6::text[], $7)
           RETURNING ${SAFE_COLUMNS}`,
          [ctx.accountId, ctx.userId, rawName, prefix, hash, scopes, expiresAt]
        );
        data = res.rows[0];
        await commitResourceReservation(keyResv.reservationId);
      } catch (error) {
        await releaseResourceReservation(keyResv.reservationId);
        console.error('[POST /api/account/api-keys] insert error:', error);
        return NextResponse.json(
          { error: t('account.apiKeys.createFailed') },
          { status: 500 }
        );
      }

      if (!data) {
        return NextResponse.json(
          { error: t('account.apiKeys.createFailed') },
          { status: 500 }
        );
      }

      return NextResponse.json(
        {
          key: data,
          // Plaintext — shown to the admin exactly once.
          plaintext,
        },
        { status: 201 }
      );
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
