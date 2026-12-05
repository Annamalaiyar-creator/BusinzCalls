import type { PoolClient } from 'pg';
import { withTenantTransaction } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import { verifyPhoneNumber } from '@/lib/whatsapp/meta-api';
import {
  deriveConnectionState,
  isConnectionEligibleForMessaging,
  type ConnectionState,
} from '@/lib/whatsapp/embedded-signup';
import type { AccountRole } from '@/lib/auth/roles';

async function runWithTenant<T>(
  ctx: { accountId: string; userId?: string | null },
  client: PoolClient | undefined,
  fn: (c: PoolClient) => Promise<T>
): Promise<T> {
  if (client) return fn(client);
  return withTenantTransaction(ctx, fn);
}

export interface SafeWhatsAppConnection {
  id: string;
  account_id: string;
  waba_ref_id: string | null;
  display_name: string | null;
  display_phone_number: string | null;
  phone_number_id: string;
  waba_id: string | null;
  business_portfolio_id: string | null;
  meta_app_id: string | null;
  status: 'connected' | 'disconnected';
  quality_rating: string;
  registration_status: string;
  webhook_health: string;
  is_default: boolean;
  is_active: boolean;
  mirror_inbound_media: boolean;
  messaging_automation_enabled: boolean;
  voice_calling_enabled: boolean;
  dry_run_mode: boolean;
  last_activity_at: string | null;
  connected_at: string | null;
  registered_at: string | null;
  subscribed_apps_at: string | null;
  last_registration_error: string | null;
  created_at: string;
  updated_at: string;
  connection_method?: 'manual' | 'embedded_signup' | 'coexistence';
  connection_state?: ConnectionState;
  is_coexistence?: boolean;
  token_expires_at?: string | null;
  token_type?: string | null;
  last_health_check_at?: string | null;
  last_health_error?: string | null;
  history_sync_consent?: boolean;
  assigned_agent_ids?: string[];
  ai_reply_mode?: 'disabled' | 'test' | 'live' | null;
}

export interface ResolvedSendConnection {
  id: string;
  accountId: string;
  phoneNumberId: string;
  wabaId: string | null;
  accessToken: string;
  displayName: string | null;
  displayPhoneNumber: string | null;
  isActive: boolean;
}

export class ConnectionAccessError extends Error {
  status: number;
  code: string;
  constructor(code: string, message: string, status = 403) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function isAdminRole(role: AccountRole | string | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export async function listAuthorizedConnections(params: {
  accountId: string;
  userId: string;
  role: AccountRole | string;
  client?: PoolClient;
}): Promise<SafeWhatsAppConnection[]> {
  const { accountId, userId, role, client } = params;
  const admin = isAdminRole(role);

  const sql = admin
    ? `SELECT wc.id, wc.account_id, wc.waba_ref_id, wc.display_name,
              wc.display_phone_number, wc.phone_number_id, wc.waba_id,
              wc.business_portfolio_id, wc.meta_app_id, wc.status,
              COALESCE(wc.quality_rating, 'UNKNOWN') AS quality_rating,
              COALESCE(wc.registration_status, 'pending') AS registration_status,
              COALESCE(wc.webhook_health, 'unknown') AS webhook_health,
              wc.is_default, COALESCE(wc.is_active, true) AS is_active,
              wc.mirror_inbound_media, wc.messaging_automation_enabled,
              wc.voice_calling_enabled, wc.dry_run_mode,
              wc.last_activity_at::text, wc.connected_at::text,
              wc.registered_at::text, wc.subscribed_apps_at::text,
              wc.last_registration_error, wc.created_at::text, wc.updated_at::text,
              wc.connection_method, wc.connection_state, wc.is_coexistence,
              wc.token_expires_at::text, wc.token_type,
              wc.last_health_check_at::text, wc.last_health_error,
              wc.history_sync_consent,
              COALESCE(
                (SELECT array_agg(waa.user_id::text ORDER BY waa.created_at)
                 FROM public.whatsapp_account_assignments waa
                 WHERE waa.whatsapp_config_id = wc.id),
                ARRAY[]::TEXT[]
              ) AS assigned_agent_ids,
              (SELECT ac.reply_mode FROM public.ai_configs ac
               WHERE ac.whatsapp_config_id = wc.id LIMIT 1) AS ai_reply_mode
       FROM public.whatsapp_config wc
       WHERE wc.account_id = $1
       ORDER BY wc.is_default DESC, wc.created_at ASC`
    : `SELECT wc.id, wc.account_id, wc.waba_ref_id, wc.display_name,
              wc.display_phone_number, wc.phone_number_id, wc.waba_id,
              wc.business_portfolio_id, wc.meta_app_id, wc.status,
              COALESCE(wc.quality_rating, 'UNKNOWN') AS quality_rating,
              COALESCE(wc.registration_status, 'pending') AS registration_status,
              COALESCE(wc.webhook_health, 'unknown') AS webhook_health,
              wc.is_default, COALESCE(wc.is_active, true) AS is_active,
              wc.mirror_inbound_media, wc.messaging_automation_enabled,
              wc.voice_calling_enabled, wc.dry_run_mode,
              wc.last_activity_at::text, wc.connected_at::text,
              wc.registered_at::text, wc.subscribed_apps_at::text,
              wc.last_registration_error, wc.created_at::text, wc.updated_at::text,
              wc.connection_method, wc.connection_state, wc.is_coexistence,
              wc.token_expires_at::text, wc.token_type,
              wc.last_health_check_at::text, wc.last_health_error,
              wc.history_sync_consent,
              ARRAY[$2::text] AS assigned_agent_ids,
              (SELECT ac.reply_mode FROM public.ai_configs ac
               WHERE ac.whatsapp_config_id = wc.id LIMIT 1) AS ai_reply_mode
       FROM public.whatsapp_config wc
       JOIN public.whatsapp_account_assignments waa
         ON waa.whatsapp_config_id = wc.id AND waa.account_id = wc.account_id
       WHERE wc.account_id = $1 AND waa.user_id = $2::uuid
       ORDER BY wc.is_default DESC, wc.created_at ASC`;

  const { rows } = await runWithTenant({ accountId, userId }, client, (c) =>
    c.query<SafeWhatsAppConnection>(sql, admin ? [accountId] : [accountId, userId])
  );

  // Lazily sync verified display_phone_number from Meta when missing.
  if (!process.env.VITEST) {
    const missing = rows.filter(
      (r) => !r.display_phone_number && r.status === 'connected'
    );
    if (missing.length > 0) {
      await Promise.all(
        missing.map(async (conn) => {
          try {
            const tokRes = await runWithTenant({ accountId, userId }, client, (c) =>
              c.query<{ access_token: string }>(
                `SELECT access_token FROM public.whatsapp_config WHERE id = $1 AND account_id = $2 LIMIT 1`,
                [conn.id, accountId]
              )
            );
            const enc = tokRes.rows[0]?.access_token;
            if (!enc) return;
            const accessToken = decrypt(enc);
            const meta = await verifyPhoneNumber({
              phoneNumberId: conn.phone_number_id,
              accessToken,
            });
            const verifiedPhone = meta.display_phone_number?.trim() || null;
            const verifiedName =
              !conn.display_name && meta.verified_name?.trim()
                ? meta.verified_name.trim()
                : null;
            if (verifiedPhone || verifiedName) {
              await runWithTenant({ accountId, userId }, client, (c) =>
                c.query(
                  `UPDATE public.whatsapp_config
                   SET display_phone_number = COALESCE(display_phone_number, $2),
                       display_name = COALESCE(display_name, $3),
                       updated_at = now()
                   WHERE id = $1 AND account_id = $4`,
                  [conn.id, verifiedPhone, verifiedName, accountId]
                )
              );
              if (verifiedPhone) conn.display_phone_number = verifiedPhone;
              if (verifiedName) conn.display_name = verifiedName;
            }
          } catch {
            // Keep existing metadata gracefully if Meta is unreachable
          }
        })
      );
    }
  }

  for (const r of rows) {
    r.connection_state = deriveConnectionState({
      status: r.status,
      isActive: r.is_active,
      tokenExpiresAt: r.token_expires_at,
      lastError: r.last_health_error ?? r.last_registration_error,
      explicitState: r.connection_state,
    });
  }

  return rows;
}

export async function assertUserCanAccessConnection(params: {
  accountId: string;
  userId: string;
  role: AccountRole | string;
  whatsappConfigId: string;
  client?: PoolClient;
}): Promise<void> {
  const { accountId, userId, role, whatsappConfigId, client } = params;
  await runWithTenant({ accountId, userId }, client, async (c) => {
    const { rows: existsRows } = await c.query<{ id: string }>(
      `SELECT id FROM public.whatsapp_config WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [whatsappConfigId, accountId]
    );
    if (existsRows.length === 0) {
      throw new ConnectionAccessError(
        'connection_not_found',
        'WhatsApp connection not found for this workspace.',
        404
      );
    }
    if (isAdminRole(role)) return;

    const { rows: assignRows } = await c.query<{ id: string }>(
      `SELECT id FROM public.whatsapp_account_assignments
       WHERE account_id = $1 AND whatsapp_config_id = $2 AND user_id = $3
       LIMIT 1`,
      [accountId, whatsappConfigId, userId]
    );
    if (assignRows.length === 0) {
      throw new ConnectionAccessError(
        'connection_forbidden',
        'You do not have permission to access this WhatsApp account.',
        403
      );
    }
  });
}

/**
 * Resolves the exact WhatsApp connection to use for an outbound send.
 * Never silently falls back to a different number when `requestedConfigId`
 * or a conversation's `whatsapp_config_id` is disabled or unauthorized.
 */
export async function resolveConnectionForSend(params: {
  accountId: string;
  requestedConfigId?: string | null;
  conversationId?: string | null;
  userId?: string | null;
  role?: AccountRole | string | null;
  client?: PoolClient;
}): Promise<ResolvedSendConnection> {
  const { accountId, requestedConfigId, conversationId, userId, role, client } = params;

  return runWithTenant({ accountId, userId }, client, async (c) => {
    let targetConfigId = requestedConfigId ?? null;
    if (!targetConfigId && conversationId) {
      const { rows: convRows } = await c.query<{ whatsapp_config_id: string | null }>(
        `SELECT whatsapp_config_id FROM public.conversations
         WHERE id = $1 AND account_id = $2
         LIMIT 1`,
        [conversationId, accountId]
      );
      targetConfigId = convRows[0]?.whatsapp_config_id ?? null;
    }

    let row: {
      id: string;
      account_id: string;
      phone_number_id: string;
      waba_id: string | null;
      access_token: string;
      display_name: string | null;
      display_phone_number: string | null;
      is_active: boolean;
      connection_state?: string | null;
      token_expires_at?: string | null;
    } | undefined;

    if (targetConfigId) {
      const { rows } = await c.query<typeof row & object>(
        `SELECT id, account_id, phone_number_id, waba_id, access_token,
                display_name, display_phone_number, COALESCE(is_active, true) AS is_active,
                COALESCE(connection_state, 'connected') AS connection_state,
                token_expires_at::text
         FROM public.whatsapp_config
         WHERE id = $1 AND account_id = $2
         LIMIT 1`,
        [targetConfigId, accountId]
      );
      row = rows[0];
      if (!row) {
        throw new ConnectionAccessError(
          'connection_not_found',
          'WhatsApp connection not found for this conversation or request.',
          404
        );
      }
      const eligibility = isConnectionEligibleForMessaging(row);
      if (!eligibility.eligible) {
        throw new ConnectionAccessError(
          eligibility.reason === 'token_expired'
            ? 'token_expired'
            : eligibility.reason === 'connection_disabled'
              ? 'connection_disabled'
              : 'connection_not_ready',
          eligibility.reason === 'token_expired'
            ? 'WhatsApp access token has expired. Please reconnect this number.'
            : eligibility.reason === 'connection_disabled'
              ? 'This WhatsApp connection is currently disabled.'
              : `This WhatsApp connection is not ready for messaging (state: ${eligibility.reason}).`,
          403
        );
      }
    } else {
      const { rows } = await c.query<typeof row & object>(
        `SELECT id, account_id, phone_number_id, waba_id, access_token,
                display_name, display_phone_number, COALESCE(is_active, true) AS is_active,
                COALESCE(connection_state, 'connected') AS connection_state,
                token_expires_at::text
         FROM public.whatsapp_config
         WHERE account_id = $1
           AND COALESCE(is_active, true) = true
           AND COALESCE(connection_state, 'connected') IN ('connected', 'token_expiring')
           AND (token_expires_at IS NULL OR token_expires_at > now())
         ORDER BY is_default DESC, created_at ASC
         LIMIT 1`,
        [accountId]
      );
      row = rows[0];
      if (!row) {
        throw new ConnectionAccessError(
          'whatsapp_not_configured',
          'No active WhatsApp connection is configured for this workspace.',
          400
        );
      }
    }

    if (userId && role && !isAdminRole(role)) {
      await assertUserCanAccessConnection({
        accountId,
        userId,
        role,
        whatsappConfigId: row.id,
        client: c,
      });
    }

    return {
      id: row.id,
      accountId: row.account_id,
      phoneNumberId: row.phone_number_id,
      wabaId: row.waba_id,
      accessToken: decrypt(row.access_token),
      displayName: row.display_name,
      displayPhoneNumber: row.display_phone_number,
      isActive: row.is_active,
    };
  });
}

export async function recordConnectionAudit(params: {
  accountId: string;
  whatsappConfigId?: string | null;
  actorUserId?: string | null;
  action: string;
  details?: Record<string, unknown>;
  client?: PoolClient;
}): Promise<void> {
  try {
    await runWithTenant(
      { accountId: params.accountId, userId: params.actorUserId ?? null },
      params.client,
      (c) =>
        c.query(
          `INSERT INTO public.whatsapp_config_audit_logs (
             account_id, whatsapp_config_id, actor_user_id, action, details
           ) VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [
            params.accountId,
            params.whatsappConfigId ?? null,
            params.actorUserId ?? null,
            params.action,
            JSON.stringify(params.details ?? {}),
          ]
        )
    );
  } catch (err) {
    console.warn('[wa-audit] failed:', err instanceof Error ? err.message : err);
  }
}
