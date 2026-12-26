import { randomBytes, randomUUID } from 'node:crypto';
import { query } from '@/lib/db/pool';
import { runServiceQuery, runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { loadAiConfig } from '@/lib/ai/config';
import { generateReply } from '@/lib/ai/generate';

export type MetaChannelType = 'instagram' | 'facebook';

export interface SafeMetaChannelConnection {
  id: string;
  accountId: string;
  channel: MetaChannelType;
  pageId: string;
  igBusinessId: string | null;
  displayName: string;
  verifyToken: string;
  hasAccessToken: boolean;
  autoReplyEnabled: boolean;
  commentDmEnabled: boolean;
  commentDmKeyword: string;
  commentDmReply: string;
  leadAdsEnabled: boolean;
  defaultPipelineId: string | null;
  defaultStageId: string | null;
  isActive: boolean;
  lastEventAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MetaLeadEvent {
  id: string;
  accountId: string;
  connectionId: string | null;
  leadgenId: string;
  formId: string | null;
  fullName: string | null;
  email: string | null;
  phone: string | null;
  dealId: string | null;
  status: string;
  error: string | null;
  createdAt: string;
}

interface ConnectionRow {
  id: string;
  account_id: string;
  channel: MetaChannelType;
  page_id: string;
  ig_business_id: string | null;
  display_name: string;
  access_token_enc: string;
  verify_token: string;
  auto_reply_enabled: boolean;
  comment_dm_enabled: boolean;
  comment_dm_keyword: string | null;
  comment_dm_reply: string | null;
  lead_ads_enabled: boolean;
  default_pipeline_id: string | null;
  default_stage_id: string | null;
  is_active: boolean;
  last_event_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

interface LeadEventRow {
  id: string;
  account_id: string;
  connection_id: string | null;
  leadgen_id: string;
  form_id: string | null;
  full_name: string | null;
  email: string | null;
  phone: string | null;
  deal_id: string | null;
  status: string;
  error: string | null;
  created_at: string;
}

let schemaEnsured = false;

const MAX_PROCESSED_COMMENT_IDS = 5000;
const processedCommentIds = new Set<string>();

function rememberCommentId(key: string): void {
  if (processedCommentIds.size >= MAX_PROCESSED_COMMENT_IDS) {
    const oldest = processedCommentIds.values().next().value;
    if (oldest !== undefined) processedCommentIds.delete(oldest);
  }
  processedCommentIds.add(key);
}

export async function ensureMetaChannelsSchema(): Promise<void> {
  if (schemaEnsured) return;
  try {
    const check = await runServiceQuery<{ tbl: string | null }>(
      'worker',
      `SELECT to_regclass('public.meta_channel_connections')::text AS tbl`
    );
    if (check.rows[0]?.tbl) {
      schemaEnsured = true;
      return;
    }
  } catch {
    // Fall through to CREATE TABLE
  }

  await runServiceQuery(
    'worker',
    `CREATE TABLE IF NOT EXISTS public.meta_channel_connections (
       id UUID PRIMARY KEY,
       account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
       channel TEXT NOT NULL,
       page_id TEXT NOT NULL,
       ig_business_id TEXT,
       display_name TEXT NOT NULL,
       access_token_enc TEXT NOT NULL,
       verify_token TEXT NOT NULL,
       auto_reply_enabled BOOLEAN NOT NULL DEFAULT true,
       comment_dm_enabled BOOLEAN NOT NULL DEFAULT false,
       comment_dm_keyword TEXT NOT NULL DEFAULT '',
       comment_dm_reply TEXT NOT NULL DEFAULT '',
       lead_ads_enabled BOOLEAN NOT NULL DEFAULT true,
       default_pipeline_id UUID,
       default_stage_id UUID,
       is_active BOOLEAN NOT NULL DEFAULT true,
       last_event_at TIMESTAMPTZ,
       last_error TEXT,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     );
     CREATE INDEX IF NOT EXISTS idx_meta_channel_connections_page
       ON public.meta_channel_connections (page_id, is_active);
     CREATE INDEX IF NOT EXISTS idx_meta_channel_connections_ig
       ON public.meta_channel_connections (ig_business_id, is_active);
     CREATE TABLE IF NOT EXISTS public.meta_lead_events (
       id UUID PRIMARY KEY,
       account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
       connection_id UUID REFERENCES public.meta_channel_connections(id) ON DELETE SET NULL,
       leadgen_id TEXT UNIQUE NOT NULL,
       form_id TEXT,
       full_name TEXT,
       email TEXT,
       phone TEXT,
       raw_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
       deal_id UUID,
       status TEXT NOT NULL DEFAULT 'received',
       error TEXT,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     );
     CREATE INDEX IF NOT EXISTS idx_meta_lead_events_account
       ON public.meta_lead_events (account_id, created_at DESC);`
  );
  schemaEnsured = true;
}

function toSafe(row: ConnectionRow): SafeMetaChannelConnection {
  return {
    id: row.id,
    accountId: row.account_id,
    channel: row.channel,
    pageId: row.page_id,
    igBusinessId: row.ig_business_id,
    displayName: row.display_name,
    verifyToken: row.verify_token,
    hasAccessToken: Boolean(row.access_token_enc),
    autoReplyEnabled: Boolean(row.auto_reply_enabled),
    commentDmEnabled: Boolean(row.comment_dm_enabled),
    commentDmKeyword: row.comment_dm_keyword ?? '',
    commentDmReply: row.comment_dm_reply ?? '',
    leadAdsEnabled: Boolean(row.lead_ads_enabled),
    defaultPipelineId: row.default_pipeline_id,
    defaultStageId: row.default_stage_id,
    isActive: Boolean(row.is_active),
    lastEventAt: row.last_event_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toLeadEvent(row: LeadEventRow): MetaLeadEvent {
  return {
    id: row.id,
    accountId: row.account_id,
    connectionId: row.connection_id,
    leadgenId: row.leadgen_id,
    formId: row.form_id,
    fullName: row.full_name,
    email: row.email,
    phone: row.phone,
    dealId: row.deal_id,
    status: row.status,
    error: row.error,
    createdAt: row.created_at,
  };
}

export async function listMetaChannelConnections(
  accountId: string
): Promise<SafeMetaChannelConnection[]> {
  try {
    await ensureMetaChannelsSchema();
    const { rows } = await runServiceQuery<ConnectionRow & Record<string, unknown>>(
      'worker',
      `SELECT * FROM public.meta_channel_connections
       WHERE account_id = $1
       ORDER BY created_at DESC`,
      [accountId]
    );
    return rows.map(toSafe);
  } catch {
    return [];
  }
}

export async function listMetaLeadEvents(accountId: string): Promise<MetaLeadEvent[]> {
  try {
    await ensureMetaChannelsSchema();
    const { rows } = await runServiceQuery<LeadEventRow & Record<string, unknown>>(
      'worker',
      `SELECT id, account_id, connection_id, leadgen_id, form_id, full_name, email, phone, deal_id, status, error, created_at
       FROM public.meta_lead_events
       WHERE account_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [accountId]
    );
    return rows.map(toLeadEvent);
  } catch {
    return [];
  }
}

export async function createMetaChannelConnection(
  accountId: string,
  input: {
    channel: MetaChannelType;
    pageId: string;
    igBusinessId?: string | null;
    displayName: string;
    accessToken: string;
    autoReplyEnabled?: boolean;
    commentDmEnabled?: boolean;
    commentDmKeyword?: string;
    commentDmReply?: string;
    leadAdsEnabled?: boolean;
    defaultPipelineId?: string | null;
    defaultStageId?: string | null;
  }
): Promise<SafeMetaChannelConnection> {
  await ensureMetaChannelsSchema();
  const id = randomUUID();
  const verifyToken = `bc_meta_${randomBytes(12).toString('hex')}`;

  const { rows } = await runServiceQuery<ConnectionRow & Record<string, unknown>>(
    'worker',
    `INSERT INTO public.meta_channel_connections (
       id, account_id, channel, page_id, ig_business_id, display_name,
       access_token_enc, verify_token, auto_reply_enabled, comment_dm_enabled,
       comment_dm_keyword, comment_dm_reply, lead_ads_enabled,
       default_pipeline_id, default_stage_id, is_active
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,true)
     RETURNING *`,
    [
      id,
      accountId,
      input.channel === 'instagram' ? 'instagram' : 'facebook',
      input.pageId.trim(),
      input.igBusinessId?.trim() || null,
      input.displayName.trim() || `${input.channel === 'instagram' ? 'Instagram' : 'Facebook'} Page`,
      encrypt(input.accessToken.trim()),
      verifyToken,
      input.autoReplyEnabled ?? true,
      input.commentDmEnabled ?? false,
      (input.commentDmKeyword ?? '').trim(),
      (input.commentDmReply ?? '').trim(),
      input.leadAdsEnabled ?? true,
      input.defaultPipelineId || null,
      input.defaultStageId || null,
    ]
  );
  return toSafe(rows[0]);
}

export async function updateMetaChannelConnection(
  accountId: string,
  id: string,
  patch: Partial<{
    displayName: string;
    igBusinessId: string | null;
    accessToken: string;
    autoReplyEnabled: boolean;
    commentDmEnabled: boolean;
    commentDmKeyword: string;
    commentDmReply: string;
    leadAdsEnabled: boolean;
    defaultPipelineId: string | null;
    defaultStageId: string | null;
    isActive: boolean;
  }>
): Promise<SafeMetaChannelConnection | null> {
  await ensureMetaChannelsSchema();
  const { rows: existing } = await runServiceQuery<ConnectionRow & Record<string, unknown>>(
    'worker',
    `SELECT * FROM public.meta_channel_connections WHERE account_id = $1 AND id = $2 LIMIT 1`,
    [accountId, id]
  );
  const ex = existing[0];
  if (!ex) return null;

  const { rows } = await runServiceQuery<ConnectionRow & Record<string, unknown>>(
    'worker',
    `UPDATE public.meta_channel_connections SET
       display_name = $3,
       ig_business_id = $4,
       access_token_enc = $5,
       auto_reply_enabled = $6,
       comment_dm_enabled = $7,
       comment_dm_keyword = $8,
       comment_dm_reply = $9,
       lead_ads_enabled = $10,
       default_pipeline_id = $11,
       default_stage_id = $12,
       is_active = $13,
       updated_at = now()
     WHERE account_id = $1 AND id = $2
     RETURNING *`,
    [
      accountId,
      id,
      patch.displayName !== undefined ? patch.displayName.trim() || ex.display_name : ex.display_name,
      patch.igBusinessId !== undefined ? patch.igBusinessId?.trim() || null : ex.ig_business_id,
      patch.accessToken && patch.accessToken.trim() ? encrypt(patch.accessToken.trim()) : ex.access_token_enc,
      patch.autoReplyEnabled ?? ex.auto_reply_enabled,
      patch.commentDmEnabled ?? ex.comment_dm_enabled,
      patch.commentDmKeyword !== undefined ? patch.commentDmKeyword.trim() : ex.comment_dm_keyword ?? '',
      patch.commentDmReply !== undefined ? patch.commentDmReply.trim() : ex.comment_dm_reply ?? '',
      patch.leadAdsEnabled ?? ex.lead_ads_enabled,
      patch.defaultPipelineId !== undefined ? patch.defaultPipelineId || null : ex.default_pipeline_id,
      patch.defaultStageId !== undefined ? patch.defaultStageId || null : ex.default_stage_id,
      patch.isActive ?? ex.is_active,
    ]
  );
  return rows[0] ? toSafe(rows[0]) : null;
}

export async function deleteMetaChannelConnection(
  accountId: string,
  id: string
): Promise<boolean> {
  await ensureMetaChannelsSchema();
  const res = await runServiceQuery(
    'worker',
    `DELETE FROM public.meta_channel_connections WHERE account_id = $1 AND id = $2`,
    [accountId, id]
  );
  return (res.rowCount ?? 0) > 0;
}

export async function verifyMetaWebhookToken(token: string): Promise<boolean> {
  if (!token) return false;
  if (process.env.META_CHANNELS_VERIFY_TOKEN && token === process.env.META_CHANNELS_VERIFY_TOKEN) {
    return true;
  }
  await ensureMetaChannelsSchema();
  const { rows } = await runServiceQuery<{ id: string }>(
    'worker',
    `SELECT id FROM public.meta_channel_connections WHERE verify_token = $1 LIMIT 1`,
    [token]
  );
  return rows.length > 0;
}

async function findConnectionForPageOrIg(targetId: string, channel?: MetaChannelType): Promise<ConnectionRow | null> {
  await ensureMetaChannelsSchema();
  const { rows } = await runServiceQuery<ConnectionRow & Record<string, unknown>>(
    'worker',
    `SELECT * FROM public.meta_channel_connections
     WHERE is_active = true
       AND (page_id = $1 OR ig_business_id = $1)
       ${channel ? 'AND channel = $2' : ''}
     ORDER BY created_at DESC
     LIMIT 1`,
    channel ? [targetId, channel] : [targetId]
  );
  return rows[0] ?? null;
}

async function sendMetaGraphMessage(
  accessToken: string,
  recipient: { id?: string; comment_id?: string },
  text: string
): Promise<string | null> {
  const res = await fetch('https://graph.facebook.com/v20.0/me/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recipient,
      messaging_type: recipient.comment_id ? 'RESPONSE' : 'RESPONSE',
      message: { text: text.slice(0, 1000) },
      access_token: accessToken,
    }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    message_id?: string;
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(json.error?.message || `Meta Graph HTTP ${res.status}`);
  }
  return json.message_id ?? null;
}

async function findOwnerUserId(accountId: string): Promise<string | null> {
  const res = await query<{ user_id: string }>(
    `SELECT user_id FROM public.profiles WHERE account_id = $1 ORDER BY created_at ASC LIMIT 1`,
    [accountId]
  ).catch(() => null);
  return res?.rows[0]?.user_id ?? null;
}

async function upsertMetaInboxConversation(params: {
  accountId: string;
  channel: MetaChannelType;
  senderId: string;
  senderName: string;
  text: string;
  externalMsgId?: string | null;
}): Promise<{ conversationId: string; contactId: string }> {
  const ownerId = await findOwnerUserId(params.accountId);
  const tagPhone = `${params.channel}:${params.senderId}`;
  const labelPrefix = params.channel === 'instagram' ? '[IG]' : '[FB]';

  let contactRes = await query<{ id: string }>(
    `SELECT id FROM public.contacts WHERE account_id = $1 AND phone = $2 LIMIT 1`,
    [params.accountId, tagPhone]
  );
  let contactId = contactRes.rows[0]?.id;
  if (!contactId) {
    const ins = await query<{ id: string }>(
      `INSERT INTO public.contacts (account_id, user_id, name, phone)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [params.accountId, ownerId, `${labelPrefix} ${params.senderName}`, tagPhone]
    );
    contactId = ins.rows[0].id;
  }

  let convRes = await query<{ id: string }>(
    `SELECT id FROM public.conversations WHERE account_id = $1 AND contact_id = $2 ORDER BY created_at DESC LIMIT 1`,
    [params.accountId, contactId]
  );
  let conversationId = convRes.rows[0]?.id;
  if (!conversationId) {
    const ins = await query<{ id: string }>(
      `INSERT INTO public.conversations (account_id, user_id, contact_id, status, last_inbound_at)
       VALUES ($1, $2, $3, 'open', now())
       RETURNING id`,
      [params.accountId, ownerId, contactId]
    );
    conversationId = ins.rows[0].id;
  } else {
    await query(
      `UPDATE public.conversations SET last_inbound_at = now(), updated_at = now(), status = 'open' WHERE id = $1 AND account_id = $2`,
      [conversationId, params.accountId]
    );
  }

  await query(
    `INSERT INTO public.messages (conversation_id, message_id, sender_type, content_type, content_text, status)
     VALUES ($1, $2, 'customer', 'text', $3, 'delivered')`,
    [conversationId, params.externalMsgId || `${params.channel}_${Date.now()}`, `${labelPrefix} ${params.text}`]
  );

  return { conversationId, contactId };
}

async function handleMetaLeadGen(
  conn: ConnectionRow,
  leadgenId: string,
  formId: string | null
): Promise<void> {
  if (!conn.lead_ads_enabled) return;
  const accountId = conn.account_id;
  const eventId = randomUUID();

  // Deduplicate leadgen_id
  const dup = await runServiceQuery<{ id: string }>(
    'worker',
    `SELECT id FROM public.meta_lead_events WHERE leadgen_id = $1 LIMIT 1`,
    [leadgenId]
  );
  if (dup.rows.length > 0) return;

  try {
    const token = decrypt(conn.access_token_enc);
    const res = await fetch(
      `https://graph.facebook.com/v20.0/${encodeURIComponent(leadgenId)}?fields=field_data,created_time,form_id&access_token=${encodeURIComponent(token)}`
    );
    const data = (await res.json().catch(() => ({}))) as {
      field_data?: Array<{ name?: string; values?: string[] }>;
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(data.error?.message || `Graph leadgen HTTP ${res.status}`);
    }

    const fields: Record<string, string> = {};
    for (const f of data.field_data ?? []) {
      if (f.name && f.values?.[0]) fields[f.name.toLowerCase()] = String(f.values[0]).trim();
    }
    const fullName =
      fields.full_name ||
      [fields.first_name, fields.last_name].filter(Boolean).join(' ') ||
      'Meta Ad Lead';
    const email = fields.email || null;
    const phone = fields.phone_number || fields.phone || null;
    const contactPhone = phone || `lead:${leadgenId}`;

    let dealId: string | null = null;
    await runWithTenantScopeSafe({ accountId }, async () => {
      const ownerId = await findOwnerUserId(accountId);
      // Upsert contact
      let contactId: string | null = null;
      const existing = await query<{ id: string }>(
        `SELECT id FROM public.contacts WHERE account_id = $1 AND phone = $2 LIMIT 1`,
        [accountId, contactPhone]
      );
      contactId = existing.rows[0]?.id ?? null;
      if (!contactId) {
        const cIns = await query<{ id: string }>(
          `INSERT INTO public.contacts (account_id, user_id, name, phone, email)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id`,
          [accountId, ownerId, fullName, contactPhone, email]
        );
        contactId = cIns.rows[0].id;
      }

      // Create Deal inside selected pipeline/stage (or workspace default first pipeline)
      let pipelineId = conn.default_pipeline_id;
      let stageId = conn.default_stage_id;
      if (!pipelineId || !stageId) {
        const pRes = await query<{ id: string }>(
          `SELECT id FROM public.pipelines WHERE account_id = $1 ORDER BY created_at ASC LIMIT 1`,
          [accountId]
        );
        pipelineId = pRes.rows[0]?.id ?? null;
        if (pipelineId) {
          const sRes = await query<{ id: string }>(
            `SELECT id FROM public.pipeline_stages WHERE pipeline_id = $1 ORDER BY position ASC LIMIT 1`,
            [pipelineId]
          );
          stageId = sRes.rows[0]?.id ?? null;
        }
      }
      if (pipelineId && stageId) {
        const dIns = await query<{ id: string }>(
          `INSERT INTO public.deals (account_id, user_id, contact_id, pipeline_id, stage_id, title)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id`,
          [accountId, ownerId, contactId, pipelineId, stageId, `Meta Ad: ${fullName}`]
        );
        dealId = dIns.rows[0]?.id ?? null;
      }

      // Note: notifications_type_check does not allow 'lead' (only
      // conversation_assigned, trial_expiry_warning, trial_expired,
      // grace_period_warning, subscription_activated, quota_alert), so skip
      // inserting a lead notification row rather than failing silently.
    });

    await runServiceQuery(
      'worker',
      `INSERT INTO public.meta_lead_events (
         id, account_id, connection_id, leadgen_id, form_id, full_name, email, phone, raw_fields, deal_id, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,'created')`,
      [eventId, accountId, conn.id, leadgenId, formId, fullName, email, phone, JSON.stringify(fields), dealId]
    );
    await runServiceQuery(
      'worker',
      `UPDATE public.meta_channel_connections SET last_event_at = now(), last_error = NULL WHERE id = $1`,
      [conn.id]
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await runServiceQuery(
      'worker',
      `INSERT INTO public.meta_lead_events (id, account_id, connection_id, leadgen_id, form_id, status, error)
       VALUES ($1,$2,$3,$4,$5,'failed',$6)
       ON CONFLICT (leadgen_id) DO NOTHING`,
      [eventId, accountId, conn.id, leadgenId, formId, msg.slice(0, 400)]
    );
    await runServiceQuery(
      'worker',
      `UPDATE public.meta_channel_connections SET last_error = $2, updated_at = now() WHERE id = $1`,
      [conn.id, msg.slice(0, 300)]
    );
  }
}

export async function processMetaChannelsWebhook(payload: Record<string, unknown>): Promise<{
  processed: number;
  errors: string[];
}> {
  const objectType = String(payload.object ?? '');
  const channel: MetaChannelType | undefined =
    objectType === 'instagram' ? 'instagram' : objectType === 'page' ? 'facebook' : undefined;
  const entries = Array.isArray(payload.entry)
    ? (payload.entry as Array<Record<string, unknown>>)
    : [];

  let processed = 0;
  const errors: string[] = [];

  for (const entry of entries) {
    const entryId = String(entry.id ?? '');
    if (!entryId) continue;

    const conn = await findConnectionForPageOrIg(entryId, channel);
    if (!conn) continue;

    const token = (() => {
      try {
        return decrypt(conn.access_token_enc);
      } catch {
        return null;
      }
    })();

    // 1. Direct Messages (Instagram DM & Facebook Messenger)
    const messagingEvents = Array.isArray(entry.messaging)
      ? (entry.messaging as Array<Record<string, unknown>>)
      : [];
    for (const ev of messagingEvents) {
      const msg = ev.message as Record<string, unknown> | undefined;
      if (!msg || msg.is_echo) continue;
      const text = typeof msg.text === 'string' ? msg.text.trim() : '';
      const senderId = String((ev.sender as Record<string, unknown> | undefined)?.id ?? '');
      if (!text || !senderId) continue;

      try {
        const { conversationId } = await runWithTenantScopeSafe({ accountId: conn.account_id }, () =>
          upsertMetaInboxConversation({
            accountId: conn.account_id,
            channel: conn.channel,
            senderId,
            senderName: `User ${senderId.slice(-4)}`,
            text,
            externalMsgId: typeof msg.mid === 'string' ? msg.mid : null,
          })
        );
        processed++;

        if (conn.auto_reply_enabled && token) {
          const aiConfig = await runWithTenantScopeSafe({ accountId: conn.account_id }, () =>
            loadAiConfig(conn.account_id, { requireActive: true })
          );
          if (aiConfig && aiConfig.replyMode !== 'disabled') {
            const aiRes = await generateReply({
              config: aiConfig,
              accountId: conn.account_id,
              task: 'replies',
              systemPrompt:
                aiConfig.systemPrompt ||
                `You are a helpful ${conn.channel} assistant for ${conn.display_name}. Reply concisely.`,
              messages: [{ role: 'user', content: text }],
              toolChoice: 'none',
            });
            if (aiRes.text?.trim()) {
              const outId = await sendMetaGraphMessage(token, { id: senderId }, aiRes.text.trim());
              await runWithTenantScopeSafe({ accountId: conn.account_id }, () =>
                query(
                  `INSERT INTO public.messages (conversation_id, message_id, sender_type, content_type, content_text, status)
                   VALUES ($1, $2, 'agent', 'text', $3, 'sent')`,
                  [conversationId, outId || `ai_${Date.now()}`, aiRes.text.trim()]
                )
              );
            }
          }
        }
        await runServiceQuery(
          'worker',
          `UPDATE public.meta_channel_connections SET last_event_at = now(), last_error = NULL WHERE id = $1`,
          [conn.id]
        );
      } catch (err) {
        const m = err instanceof Error ? err.message : String(err);
        errors.push(`DM ${senderId}: ${m}`);
        await runServiceQuery(
          'worker',
          `UPDATE public.meta_channel_connections SET last_error = $2, updated_at = now() WHERE id = $1`,
          [conn.id, m.slice(0, 300)]
        );
      }
    }

    // 2. Changes (Comments → 1 Private Reply DM, and Meta Lead Ads → Pipeline)
    const changes = Array.isArray(entry.changes)
      ? (entry.changes as Array<Record<string, unknown>>)
      : [];
    for (const ch of changes) {
      const field = String(ch.field ?? '');
      const value = (ch.value ?? {}) as Record<string, unknown>;

      if (field === 'leadgen' && value.leadgen_id) {
        await handleMetaLeadGen(
          conn,
          String(value.leadgen_id),
          value.form_id ? String(value.form_id) : null
        );
        processed++;
        continue;
      }

      if ((field === 'comments' || field === 'feed') && conn.comment_dm_enabled && token && conn.comment_dm_reply) {
        const commentId = String(value.id ?? value.comment_id ?? '');
        const commentText = String(value.text ?? value.message ?? '').toLowerCase();
        const isComment = field === 'comments' || value.item === 'comment';
        if (!commentId || !isComment) continue;

        const keyword = (conn.comment_dm_keyword ?? '').trim().toLowerCase();
        if (keyword && !keyword.split(',').some((k) => k.trim() && commentText.includes(k.trim()))) {
          continue;
        }
        const commentDedupeKey = `${conn.id}:${commentId}`;
        if (processedCommentIds.has(commentDedupeKey)) {
          continue;
        }
        rememberCommentId(commentDedupeKey);
        try {
          await sendMetaGraphMessage(token, { comment_id: commentId }, conn.comment_dm_reply);
          processed++;
          await runServiceQuery(
            'worker',
            `UPDATE public.meta_channel_connections SET last_event_at = now(), last_error = NULL WHERE id = $1`,
            [conn.id]
          );
        } catch (err) {
          processedCommentIds.delete(commentDedupeKey);
          const m = err instanceof Error ? err.message : String(err);
          errors.push(`Comment ${commentId}: ${m}`);
          await runServiceQuery(
            'worker',
            `UPDATE public.meta_channel_connections SET last_error = $2, updated_at = now() WHERE id = $1`,
            [conn.id, m.slice(0, 300)]
          );
        }
      }
    }
  }

  return { processed, errors };
}
