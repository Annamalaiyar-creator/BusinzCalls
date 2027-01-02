import { query } from '@/lib/db/pool';
import { runServiceQuery } from '@/lib/db/tenant-query';
import { encrypt, decrypt } from '@/lib/whatsapp/encryption';
import { normalizePhone, isValidE164 } from '@/lib/whatsapp/phone-utils';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';

const META_GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || 'v21.0';
const MAX_PERMISSION_REQUESTS_PER_WEEK = 5;

export type CallRoutingMode = 'human' | 'ai' | 'hybrid';
export type NoAgentFallback = 'ai' | 'queue' | 'voicemail' | 'callback';
export type CallPermissionStatus = 'none' | 'requested' | 'granted' | 'denied' | 'expired';

export interface WhatsAppCallingSettings {
  accountId: string;
  routingMode: CallRoutingMode;
  noAgentFallback: NoAgentFallback;
  defaultAiAgentId: string | null;
  consentEnabled: boolean;
  consentText: string;
  consentAudioUrl: string | null;
  autoGrantCallbackPermission: boolean;
  callInstructions: string | null;
  voiceAiProvider: 'openai' | 'anthropic' | 'openai_compatible' | null;
  voiceAiModel: string | null;
  voiceAiBaseUrl: string | null;
  hasVoiceAiApiKey: boolean;
  hasElevenLabsApiKey: boolean;
  elevenLabsVoiceId: string | null;
  elevenLabsModelId: string;
  hasSarvamApiKey: boolean;
  sarvamVoice: string;
  sarvamLanguage: string;
  sarvamModel: string;
  updatedAt: string | null;
}

export interface VoiceCallRecord {
  id: string;
  accountId: string;
  initiatedBy: string | null;
  contactId: string | null;
  conversationId: string | null;
  whatsappConfigId: string | null;
  direction: 'outbound' | 'inbound';
  channel: 'whatsapp' | 'pstn';
  handledBy: CallRoutingMode;
  assignedUserId: string | null;
  fromNumber: string | null;
  toNumber: string;
  message: string;
  provider: string;
  providerCallSid: string | null;
  status: string | null;
  consentPlayed: boolean;
  recordingUrl: string | null;
  transcript: string | null;
  summary: string | null;
  durationSeconds: number | null;
  callbackMeta: Record<string, unknown> | null;
  sdpAnswer?: string | null;
  sdpOffer?: string | null;
  endedAt: string | null;
  createdAt: string;
  contactName?: string | null;
  contactPhone?: string | null;
  isVip?: boolean;
  doNotCall?: boolean;
}

let schemaEnsured = false;

export async function ensureWhatsAppCallingSchema(): Promise<void> {
  if (schemaEnsured) return;
  try {
    const check = await runServiceQuery<{ tbl: string | null }>(
      'worker',
      `SELECT to_regclass('public.whatsapp_calling_settings')::text AS tbl`
    );
    if (check.rows[0]?.tbl) {
      schemaEnsured = true;
      return;
    }
  } catch {
    // Fall through to safe DDL
  }

  await runServiceQuery(
    'worker',
    `CREATE TABLE IF NOT EXISTS public.whatsapp_calling_settings (
       account_id uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
       routing_mode text NOT NULL DEFAULT 'human' CHECK (routing_mode IN ('human', 'ai', 'hybrid')),
       no_agent_fallback text NOT NULL DEFAULT 'ai' CHECK (no_agent_fallback IN ('ai', 'queue', 'voicemail', 'callback')),
       default_ai_agent_id uuid,
       consent_enabled boolean NOT NULL DEFAULT true,
       consent_text text NOT NULL DEFAULT 'This call may be recorded for quality and training purposes.',
       consent_audio_url text,
       auto_grant_callback_permission boolean NOT NULL DEFAULT true,
       updated_at timestamptz NOT NULL DEFAULT now()
     );
     ALTER TABLE public.whatsapp_calling_settings
       ADD COLUMN IF NOT EXISTS call_instructions text,
       ADD COLUMN IF NOT EXISTS voice_ai_provider text,
       ADD COLUMN IF NOT EXISTS voice_ai_model text,
       ADD COLUMN IF NOT EXISTS voice_ai_base_url text,
       ADD COLUMN IF NOT EXISTS voice_ai_api_key text,
       ADD COLUMN IF NOT EXISTS elevenlabs_api_key text,
       ADD COLUMN IF NOT EXISTS elevenlabs_voice_id text,
       ADD COLUMN IF NOT EXISTS elevenlabs_model_id text NOT NULL DEFAULT 'eleven_multilingual_v2',
       ADD COLUMN IF NOT EXISTS sarvam_api_key text,
       ADD COLUMN IF NOT EXISTS sarvam_voice text NOT NULL DEFAULT 'shubh',
       ADD COLUMN IF NOT EXISTS sarvam_language text NOT NULL DEFAULT 'ta-IN',
       ADD COLUMN IF NOT EXISTS sarvam_model text NOT NULL DEFAULT 'bulbul:v3';
     ALTER TABLE public.contacts
       ADD COLUMN IF NOT EXISTS do_not_call boolean NOT NULL DEFAULT false,
       ADD COLUMN IF NOT EXISTS is_vip boolean NOT NULL DEFAULT false,
       ADD COLUMN IF NOT EXISTS call_permission_status text NOT NULL DEFAULT 'none',
       ADD COLUMN IF NOT EXISTS call_permission_permanent boolean NOT NULL DEFAULT false,
       ADD COLUMN IF NOT EXISTS call_permission_expires_at timestamptz,
       ADD COLUMN IF NOT EXISTS call_permission_requests_this_week integer NOT NULL DEFAULT 0,
       ADD COLUMN IF NOT EXISTS call_permission_week_started_at timestamptz;
     ALTER TABLE public.voice_calls
       ADD COLUMN IF NOT EXISTS direction text NOT NULL DEFAULT 'outbound',
       ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'pstn',
       ADD COLUMN IF NOT EXISTS conversation_id uuid,
       ADD COLUMN IF NOT EXISTS whatsapp_config_id uuid,
       ADD COLUMN IF NOT EXISTS handled_by text NOT NULL DEFAULT 'human',
       ADD COLUMN IF NOT EXISTS assigned_user_id uuid,
       ADD COLUMN IF NOT EXISTS from_number text,
       ADD COLUMN IF NOT EXISTS consent_played boolean NOT NULL DEFAULT false,
       ADD COLUMN IF NOT EXISTS recording_url text,
       ADD COLUMN IF NOT EXISTS transcript text,
       ADD COLUMN IF NOT EXISTS summary text,
       ADD COLUMN IF NOT EXISTS duration_seconds integer,
       ADD COLUMN IF NOT EXISTS callback_meta jsonb,
       ADD COLUMN IF NOT EXISTS ended_at timestamptz;`
  ).catch(() => {});
  schemaEnsured = true;
}

export async function getCallingSettings(
  accountId: string
): Promise<WhatsAppCallingSettings> {
  await ensureWhatsAppCallingSchema();
  const { rows } = await query<{
    account_id: string;
    routing_mode: CallRoutingMode;
    no_agent_fallback: NoAgentFallback;
    default_ai_agent_id: string | null;
    consent_enabled: boolean;
    consent_text: string;
    consent_audio_url: string | null;
    auto_grant_callback_permission: boolean;
    call_instructions: string | null;
    voice_ai_provider: 'openai' | 'anthropic' | 'openai_compatible' | null;
    voice_ai_model: string | null;
    voice_ai_base_url: string | null;
    voice_ai_api_key: string | null;
    elevenlabs_api_key: string | null;
    elevenlabs_voice_id: string | null;
    elevenlabs_model_id: string | null;
    sarvam_api_key: string | null;
    sarvam_voice: string | null;
    sarvam_language: string | null;
    sarvam_model: string | null;
    updated_at: string;
  }>(
    `SELECT account_id, routing_mode, no_agent_fallback, default_ai_agent_id,
            consent_enabled, consent_text, consent_audio_url,
            auto_grant_callback_permission,
            call_instructions, voice_ai_provider, voice_ai_model,
            voice_ai_base_url, voice_ai_api_key,
            elevenlabs_api_key, elevenlabs_voice_id, elevenlabs_model_id,
            sarvam_api_key, sarvam_voice, sarvam_language, sarvam_model,
            updated_at::text
     FROM public.whatsapp_calling_settings
     WHERE account_id = $1
     LIMIT 1`,
    [accountId]
  );

  const row = rows[0];
  if (!row) {
    return {
      accountId,
      routingMode: 'human',
      noAgentFallback: 'ai',
      defaultAiAgentId: null,
      consentEnabled: true,
      consentText: 'This call may be recorded for quality and training purposes.',
      consentAudioUrl: null,
      autoGrantCallbackPermission: true,
      callInstructions: null,
      voiceAiProvider: null,
      voiceAiModel: null,
      voiceAiBaseUrl: null,
      hasVoiceAiApiKey: false,
      hasElevenLabsApiKey: false,
      elevenLabsVoiceId: null,
      elevenLabsModelId: 'eleven_multilingual_v2',
      hasSarvamApiKey: false,
      sarvamVoice: 'shubh',
      sarvamLanguage: 'ta-IN',
      sarvamModel: 'bulbul:v3',
      updatedAt: null,
    };
  }

  return {
    accountId: row.account_id,
    routingMode: row.routing_mode,
    noAgentFallback: row.no_agent_fallback,
    defaultAiAgentId: row.default_ai_agent_id,
    consentEnabled: row.consent_enabled,
    consentText: row.consent_text,
    consentAudioUrl: row.consent_audio_url,
    autoGrantCallbackPermission: row.auto_grant_callback_permission,
    callInstructions: row.call_instructions ?? null,
    voiceAiProvider: row.voice_ai_provider ?? null,
    voiceAiModel: row.voice_ai_model ?? null,
    voiceAiBaseUrl: row.voice_ai_base_url ?? null,
    hasVoiceAiApiKey: Boolean(row.voice_ai_api_key),
    hasElevenLabsApiKey: Boolean(row.elevenlabs_api_key),
    elevenLabsVoiceId: row.elevenlabs_voice_id ?? null,
    elevenLabsModelId: row.elevenlabs_model_id || 'eleven_multilingual_v2',
    hasSarvamApiKey: Boolean(row.sarvam_api_key),
    sarvamVoice: row.sarvam_voice || 'shubh',
    sarvamLanguage: row.sarvam_language || 'ta-IN',
    sarvamModel: row.sarvam_model || 'bulbul:v3',
    updatedAt: row.updated_at,
  };
}

export async function getDecryptedSarvamConfig(accountId: string): Promise<{
  apiKey: string;
  voice: string;
  language: string;
  model: string;
} | null> {
  await ensureWhatsAppCallingSchema();
  const { rows } = await query<{
    sarvam_api_key: string | null;
    sarvam_voice: string | null;
    sarvam_language: string | null;
    sarvam_model: string | null;
  }>(
    `SELECT sarvam_api_key, sarvam_voice, sarvam_language, sarvam_model
     FROM public.whatsapp_calling_settings
     WHERE account_id = $1
     LIMIT 1`,
    [accountId]
  ).catch(() => ({ rows: [] }));
  const r = rows[0];
  if (!r?.sarvam_api_key) return null;
  try {
    return {
      apiKey: decrypt(r.sarvam_api_key),
      voice: r.sarvam_voice || 'shubh',
      language: r.sarvam_language || 'ta-IN',
      model: r.sarvam_model || 'bulbul:v3',
    };
  } catch {
    return null;
  }
}

export async function getDecryptedVoiceAiConfig(accountId: string): Promise<{
  provider: 'openai' | 'anthropic' | 'openai_compatible';
  model: string;
  baseUrl: string | null;
  apiKey: string;
  callInstructions: string | null;
} | null> {
  await ensureWhatsAppCallingSchema();
  const { rows } = await query<{
    voice_ai_provider: 'openai' | 'anthropic' | 'openai_compatible' | null;
    voice_ai_model: string | null;
    voice_ai_base_url: string | null;
    voice_ai_api_key: string | null;
    call_instructions: string | null;
  }>(
    `SELECT voice_ai_provider, voice_ai_model, voice_ai_base_url, voice_ai_api_key, call_instructions
     FROM public.whatsapp_calling_settings
     WHERE account_id = $1
     LIMIT 1`,
    [accountId]
  ).catch(() => ({ rows: [] }));
  const r = rows[0];
  if (!r?.voice_ai_provider || !r.voice_ai_model || !r.voice_ai_api_key) return null;
  try {
    return {
      provider: r.voice_ai_provider,
      model: r.voice_ai_model,
      baseUrl: r.voice_ai_base_url,
      apiKey: decrypt(r.voice_ai_api_key),
      callInstructions: r.call_instructions,
    };
  } catch {
    return null;
  }
}

export async function getCallInstructions(accountId: string): Promise<string | null> {
  await ensureWhatsAppCallingSchema();
  const { rows } = await query<{ call_instructions: string | null }>(
    `SELECT call_instructions FROM public.whatsapp_calling_settings WHERE account_id = $1 LIMIT 1`,
    [accountId]
  ).catch(() => ({ rows: [] }));
  const v = rows[0]?.call_instructions?.trim();
  return v || null;
}

export async function getDecryptedElevenLabsConfig(accountId: string): Promise<{
  apiKey: string;
  voiceId: string | null;
  modelId: string;
} | null> {
  await ensureWhatsAppCallingSchema();
  const { rows } = await query<{
    elevenlabs_api_key: string | null;
    elevenlabs_voice_id: string | null;
    elevenlabs_model_id: string | null;
  }>(
    `SELECT elevenlabs_api_key, elevenlabs_voice_id, elevenlabs_model_id
     FROM public.whatsapp_calling_settings
     WHERE account_id = $1
     LIMIT 1`,
    [accountId]
  ).catch(() => ({ rows: [] }));
  const r = rows[0];
  if (!r?.elevenlabs_api_key) return null;
  try {
    return {
      apiKey: decrypt(r.elevenlabs_api_key),
      voiceId: r.elevenlabs_voice_id,
      modelId: r.elevenlabs_model_id || 'eleven_multilingual_v2',
    };
  } catch {
    return null;
  }
}

export async function updateCallingSettings(
  accountId: string,
  patch: Partial<{
    routingMode: CallRoutingMode;
    noAgentFallback: NoAgentFallback;
    defaultAiAgentId: string | null;
    consentEnabled: boolean;
    consentText: string;
    consentAudioUrl: string | null;
    autoGrantCallbackPermission: boolean;
    callInstructions: string | null;
    voiceAiProvider: 'openai' | 'anthropic' | 'openai_compatible' | null;
    voiceAiModel: string | null;
    voiceAiBaseUrl: string | null;
    voiceAiApiKey: string | null;
    elevenLabsApiKey: string | null;
    elevenLabsVoiceId: string | null;
    elevenLabsModelId: string;
    sarvamApiKey: string | null;
    sarvamVoice: string;
    sarvamLanguage: string;
    sarvamModel: string;
  }>
): Promise<WhatsAppCallingSettings> {
  await ensureWhatsAppCallingSchema();
  const current = await getCallingSettings(accountId);
  const existingKeys = await query<{
    voice_ai_api_key: string | null;
    elevenlabs_api_key: string | null;
    sarvam_api_key: string | null;
  }>(
    `SELECT voice_ai_api_key, elevenlabs_api_key, sarvam_api_key FROM public.whatsapp_calling_settings WHERE account_id = $1 LIMIT 1`,
    [accountId]
  ).catch(() => ({ rows: [] }));

  const next = {
    routingMode: patch.routingMode ?? current.routingMode,
    noAgentFallback: patch.noAgentFallback ?? current.noAgentFallback,
    defaultAiAgentId:
      patch.defaultAiAgentId !== undefined ? patch.defaultAiAgentId : current.defaultAiAgentId,
    consentEnabled: patch.consentEnabled ?? current.consentEnabled,
    consentText: (patch.consentText ?? current.consentText).trim().slice(0, 500),
    consentAudioUrl:
      patch.consentAudioUrl !== undefined ? patch.consentAudioUrl : current.consentAudioUrl,
    autoGrantCallbackPermission:
      patch.autoGrantCallbackPermission ?? current.autoGrantCallbackPermission,
    callInstructions:
      patch.callInstructions !== undefined ? patch.callInstructions : current.callInstructions,
    voiceAiProvider:
      patch.voiceAiProvider !== undefined ? patch.voiceAiProvider : current.voiceAiProvider,
    voiceAiModel:
      patch.voiceAiModel !== undefined ? patch.voiceAiModel : current.voiceAiModel,
    voiceAiBaseUrl:
      patch.voiceAiBaseUrl !== undefined ? patch.voiceAiBaseUrl : current.voiceAiBaseUrl,
    voiceAiApiKey:
      patch.voiceAiApiKey === null
        ? null
        : typeof patch.voiceAiApiKey === 'string' && patch.voiceAiApiKey.trim()
          ? encrypt(patch.voiceAiApiKey.trim())
          : (existingKeys.rows[0]?.voice_ai_api_key ?? null),
    elevenLabsApiKey:
      patch.elevenLabsApiKey === null
        ? null
        : typeof patch.elevenLabsApiKey === 'string' && patch.elevenLabsApiKey.trim()
          ? encrypt(patch.elevenLabsApiKey.trim())
          : (existingKeys.rows[0]?.elevenlabs_api_key ?? null),
    elevenLabsVoiceId:
      patch.elevenLabsVoiceId !== undefined ? patch.elevenLabsVoiceId : current.elevenLabsVoiceId,
    elevenLabsModelId:
      patch.elevenLabsModelId?.trim() || current.elevenLabsModelId || 'eleven_multilingual_v2',
    sarvamApiKey:
      patch.sarvamApiKey === null
        ? null
        : typeof patch.sarvamApiKey === 'string' && patch.sarvamApiKey.trim()
          ? encrypt(patch.sarvamApiKey.trim())
          : (existingKeys.rows[0]?.sarvam_api_key ?? null),
    sarvamVoice: patch.sarvamVoice?.trim() || current.sarvamVoice || 'shubh',
    sarvamLanguage: patch.sarvamLanguage?.trim() || current.sarvamLanguage || 'ta-IN',
    sarvamModel: patch.sarvamModel?.trim() || current.sarvamModel || 'bulbul:v3',
  };

  await query(
    `INSERT INTO public.whatsapp_calling_settings (
       account_id, routing_mode, no_agent_fallback, default_ai_agent_id,
       consent_enabled, consent_text, consent_audio_url,
       auto_grant_callback_permission,
       call_instructions, voice_ai_provider, voice_ai_model,
       voice_ai_base_url, voice_ai_api_key,
       elevenlabs_api_key, elevenlabs_voice_id, elevenlabs_model_id,
       sarvam_api_key, sarvam_voice, sarvam_language, sarvam_model,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, now())
     ON CONFLICT (account_id) DO UPDATE SET
       routing_mode = EXCLUDED.routing_mode,
       no_agent_fallback = EXCLUDED.no_agent_fallback,
       default_ai_agent_id = EXCLUDED.default_ai_agent_id,
       consent_enabled = EXCLUDED.consent_enabled,
       consent_text = EXCLUDED.consent_text,
       consent_audio_url = EXCLUDED.consent_audio_url,
       auto_grant_callback_permission = EXCLUDED.auto_grant_callback_permission,
       call_instructions = EXCLUDED.call_instructions,
       voice_ai_provider = EXCLUDED.voice_ai_provider,
       voice_ai_model = EXCLUDED.voice_ai_model,
       voice_ai_base_url = EXCLUDED.voice_ai_base_url,
       voice_ai_api_key = EXCLUDED.voice_ai_api_key,
       elevenlabs_api_key = EXCLUDED.elevenlabs_api_key,
       elevenlabs_voice_id = EXCLUDED.elevenlabs_voice_id,
       elevenlabs_model_id = EXCLUDED.elevenlabs_model_id,
       sarvam_api_key = EXCLUDED.sarvam_api_key,
       sarvam_voice = EXCLUDED.sarvam_voice,
       sarvam_language = EXCLUDED.sarvam_language,
       sarvam_model = EXCLUDED.sarvam_model,
       updated_at = now()`,
    [
      accountId,
      next.routingMode,
      next.noAgentFallback,
      next.defaultAiAgentId,
      next.consentEnabled,
      next.consentText,
      next.consentAudioUrl,
      next.autoGrantCallbackPermission,
      next.callInstructions,
      next.voiceAiProvider,
      next.voiceAiModel,
      next.voiceAiBaseUrl,
      next.voiceAiApiKey,
      next.elevenLabsApiKey,
      next.elevenLabsVoiceId,
      next.elevenLabsModelId,
      next.sarvamApiKey,
      next.sarvamVoice,
      next.sarvamLanguage,
      next.sarvamModel,
    ]
  );

  return getCallingSettings(accountId);
}

interface ResolvedWaCreds {
  whatsappConfigId: string;
  phoneNumberId: string;
  accessToken: string;
  displayPhoneNumber: string | null;
}

async function resolveWhatsAppCreds(
  accountId: string,
  whatsappConfigId?: string | null
): Promise<ResolvedWaCreds | null> {
  const params: unknown[] = [accountId];
  let filter = '';
  if (whatsappConfigId) {
    params.push(whatsappConfigId);
    filter = `AND id = $2`;
  }
  const { rows } = await query<{
    id: string;
    phone_number_id: string | null;
    access_token: string | null;
    display_phone_number: string | null;
  }>(
    `SELECT id, phone_number_id, access_token, display_phone_number
     FROM public.whatsapp_config
     WHERE account_id = $1
       AND phone_number_id IS NOT NULL
       AND access_token IS NOT NULL
       ${filter}
     ORDER BY is_default DESC, updated_at DESC
     LIMIT 1`,
    params
  );
  const row = rows[0];
  if (!row?.phone_number_id || !row.access_token) return null;
  return {
    whatsappConfigId: row.id,
    phoneNumberId: row.phone_number_id,
    accessToken: decrypt(row.access_token),
    displayPhoneNumber: row.display_phone_number,
  };
}

export function isPermissionCurrentlyValid(contact: {
  call_permission_status?: string | null;
  call_permission_permanent?: boolean | null;
  call_permission_expires_at?: string | null;
}): boolean {
  if (contact.call_permission_status !== 'granted') return false;
  if (contact.call_permission_permanent) return true;
  if (!contact.call_permission_expires_at) return true;
  return new Date(contact.call_permission_expires_at).getTime() > Date.now();
}

export async function updateContactCallPreferences(
  accountId: string,
  contactId: string,
  patch: { doNotCall?: boolean; isVip?: boolean }
): Promise<{ id: string; doNotCall: boolean; isVip: boolean }> {
  await ensureWhatsAppCallingSchema();
  const { rows } = await query<{
    id: string;
    do_not_call: boolean;
    is_vip: boolean;
  }>(
    `UPDATE public.contacts
     SET do_not_call = COALESCE($3, do_not_call),
         is_vip = COALESCE($4, is_vip)
     WHERE id = $1 AND account_id = $2
     RETURNING id, do_not_call, is_vip`,
    [
      contactId,
      accountId,
      typeof patch.doNotCall === 'boolean' ? patch.doNotCall : null,
      typeof patch.isVip === 'boolean' ? patch.isVip : null,
    ]
  );
  if (!rows[0]) {
    throw new Error('Contact not found.');
  }
  return {
    id: rows[0].id,
    doNotCall: rows[0].do_not_call,
    isVip: rows[0].is_vip,
  };
}

export async function sendWhatsAppCallPermissionRequest(
  accountId: string,
  contactId: string,
  options?: { initiatedBy?: string | null; whatsappConfigId?: string | null; bodyText?: string }
): Promise<{
  success: boolean;
  status: CallPermissionStatus;
  requestsThisWeek: number;
  maxPerWeek: number;
  metaMessageId: string | null;
}> {
  await ensureWhatsAppCallingSchema();
  const { rows } = await query<{
    id: string;
    phone: string;
    do_not_call: boolean;
    call_permission_status: CallPermissionStatus;
    call_permission_requests_this_week: number;
    call_permission_week_started_at: string | null;
  }>(
    `SELECT id, phone, do_not_call, call_permission_status,
            call_permission_requests_this_week, call_permission_week_started_at::text
     FROM public.contacts
     WHERE id = $1 AND account_id = $2
     LIMIT 1`,
    [contactId, accountId]
  );
  const contact = rows[0];
  if (!contact) throw new Error('Contact not found.');
  if (contact.do_not_call) {
    throw new Error('This contact is marked "Do not call". Disable it before requesting permission.');
  }

  const digits = normalizePhone(contact.phone);
  if (!isValidE164(digits)) {
    throw new Error('The contact has no valid international phone number.');
  }

  const weekMs = 7 * 24 * 60 * 60 * 1000;
  const startedAt = contact.call_permission_week_started_at
    ? new Date(contact.call_permission_week_started_at).getTime()
    : 0;
  const isNewWeek = !startedAt || Date.now() - startedAt > weekMs;
  const currentCount = isNewWeek ? 0 : Number(contact.call_permission_requests_this_week || 0);

  if (currentCount >= MAX_PERMISSION_REQUESTS_PER_WEEK) {
    throw new Error(
      `Weekly limit reached (${MAX_PERMISSION_REQUESTS_PER_WEEK} of ${MAX_PERMISSION_REQUESTS_PER_WEEK} call permission requests used this week).`
    );
  }

  const creds = await resolveWhatsAppCreds(accountId, options?.whatsappConfigId);
  if (!creds) {
    throw new Error('No connected WhatsApp Cloud API number found.');
  }

  const bodyText =
    options?.bodyText?.trim() ||
    'We would like permission to call you on WhatsApp to assist with your request.';

  const res = await fetch(
    `https://graph.facebook.com/${META_GRAPH_VERSION}/${creds.phoneNumberId}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: digits,
        type: 'interactive',
        interactive: {
          type: 'call_permission_request',
          action: { name: 'call_permission_request' },
          body: { text: bodyText },
        },
      }),
    }
  );

  const json = (await res.json().catch(() => ({}))) as {
    messages?: { id?: string }[];
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(json.error?.message || `Meta call permission request failed (${res.status}).`);
  }

  const metaMessageId = json.messages?.[0]?.id ?? null;
  const nextCount = currentCount + 1;

  await query(
    `UPDATE public.contacts
     SET call_permission_status = 'requested',
         call_permission_requests_this_week = $3,
         call_permission_week_started_at = CASE WHEN $4 THEN now() ELSE COALESCE(call_permission_week_started_at, now()) END
     WHERE id = $1 AND account_id = $2`,
    [contact.id, accountId, nextCount, isNewWeek]
  );

  // Best-effort log into the conversation thread.
  try {
    const resolved = await resolveConversationByPhone(accountId, `+${digits}`, null, {
      whatsappConfigId: creds.whatsappConfigId,
    });
    await query(
      `INSERT INTO public.messages (
         account_id, conversation_id, sender_type, sender_id,
         content_type, content_text, whatsapp_message_id, status
       ) VALUES ($1, $2, 'agent', $3, 'text', $4, $5, 'sent')`,
      [
        accountId,
        resolved.conversationId,
        options?.initiatedBy ?? null,
        `Call permission requested (#callpermission): ${bodyText}`,
        metaMessageId,
      ]
    );
  } catch {
    // Non-fatal
  }

  return {
    success: true,
    status: 'requested',
    requestsThisWeek: nextCount,
    maxPerWeek: MAX_PERMISSION_REQUESTS_PER_WEEK,
    metaMessageId,
  };
}

function mapCallRow(row: Record<string, unknown>): VoiceCallRecord {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    initiatedBy: row.initiated_by ? String(row.initiated_by) : null,
    contactId: row.contact_id ? String(row.contact_id) : null,
    conversationId: row.conversation_id ? String(row.conversation_id) : null,
    whatsappConfigId: row.whatsapp_config_id ? String(row.whatsapp_config_id) : null,
    direction: row.direction === 'inbound' ? 'inbound' : 'outbound',
    channel: row.channel === 'whatsapp' ? 'whatsapp' : 'pstn',
    handledBy:
      row.handled_by === 'ai' || row.handled_by === 'hybrid' ? row.handled_by : 'human',
    assignedUserId: row.assigned_user_id ? String(row.assigned_user_id) : null,
    fromNumber: row.from_number ? String(row.from_number) : null,
    toNumber: String(row.to_number ?? ''),
    message: String(row.message ?? ''),
    provider: String(row.provider ?? 'meta_whatsapp'),
    providerCallSid: row.provider_call_sid ? String(row.provider_call_sid) : null,
    status: row.status ? String(row.status) : null,
    consentPlayed: Boolean(row.consent_played),
    recordingUrl: row.recording_url ? String(row.recording_url) : null,
    transcript: row.transcript ? String(row.transcript) : null,
    summary: row.summary ? String(row.summary) : null,
    durationSeconds:
      row.duration_seconds !== null && row.duration_seconds !== undefined
        ? Number(row.duration_seconds)
        : null,
    callbackMeta:
      row.callback_meta && typeof row.callback_meta === 'object'
        ? (row.callback_meta as Record<string, unknown>)
        : null,
    sdpAnswer:
      row.callback_meta &&
      typeof row.callback_meta === 'object' &&
      typeof (row.callback_meta as Record<string, unknown>).sdpAnswer === 'string'
        ? String((row.callback_meta as Record<string, unknown>).sdpAnswer)
        : null,
    sdpOffer:
      row.callback_meta &&
      typeof row.callback_meta === 'object' &&
      typeof (row.callback_meta as Record<string, unknown>).sdpOffer === 'string'
        ? String((row.callback_meta as Record<string, unknown>).sdpOffer)
        : null,
    endedAt: row.ended_at ? String(row.ended_at) : null,
    createdAt: String(row.created_at),
    contactName: row.contact_name ? String(row.contact_name) : null,
    contactPhone: row.contact_phone ? String(row.contact_phone) : null,
    isVip: Boolean(row.is_vip),
    doNotCall: Boolean(row.do_not_call),
  };
}

export async function listVoiceCalls(
  accountId: string,
  filters?: { conversationId?: string; contactId?: string; limit?: number }
): Promise<VoiceCallRecord[]> {
  await ensureWhatsAppCallingSchema();
  const params: unknown[] = [accountId];
  const where: string[] = ['vc.account_id = $1'];
  if (filters?.conversationId) {
    params.push(filters.conversationId);
    where.push(`vc.conversation_id = $${params.length}`);
  }
  if (filters?.contactId) {
    params.push(filters.contactId);
    where.push(`vc.contact_id = $${params.length}`);
  }
  const limit = Math.min(200, Math.max(1, Number(filters?.limit ?? 50)));
  params.push(limit);

  const { rows } = await query<Record<string, unknown>>(
    `SELECT vc.*,
            c.name AS contact_name,
            c.phone AS contact_phone,
            COALESCE(c.is_vip, false) AS is_vip,
            COALESCE(c.do_not_call, false) AS do_not_call
     FROM public.voice_calls vc
     LEFT JOIN public.contacts c ON c.id = vc.contact_id
     WHERE ${where.join(' AND ')}
     ORDER BY vc.created_at DESC
     LIMIT $${params.length}`,
    params
  );
  return rows.map(mapCallRow);
}

export async function getVoiceCallById(
  accountId: string,
  callId: string
): Promise<VoiceCallRecord | null> {
  await ensureWhatsAppCallingSchema();
  const { rows } = await query<Record<string, unknown>>(
    `SELECT vc.*,
            c.name AS contact_name,
            c.phone AS contact_phone,
            COALESCE(c.is_vip, false) AS is_vip,
            COALESCE(c.do_not_call, false) AS do_not_call
     FROM public.voice_calls vc
     LEFT JOIN public.contacts c ON c.id = vc.contact_id
     WHERE vc.id = $1 AND vc.account_id = $2
     LIMIT 1`,
    [callId, accountId]
  );
  return rows[0] ? mapCallRow(rows[0]) : null;
}

export async function performWhatsAppCallAction(
  accountId: string,
  callId: string,
  action: 'accept' | 'reject' | 'terminate' | 'transfer',
  options?: { sdp?: string; assignUserId?: string | null; note?: string }
): Promise<VoiceCallRecord> {
  const call = await getVoiceCallById(accountId, callId);
  if (!call) throw new Error('Call not found.');

  if (action === 'transfer') {
    await query(
      `UPDATE public.voice_calls
       SET assigned_user_id = $3,
           handled_by = 'hybrid',
           status = COALESCE(NULLIF($4, ''), 'transferred')
       WHERE id = $1 AND account_id = $2`,
      [call.id, accountId, options?.assignUserId ?? null, options?.note ? 'transferred' : '']
    );
    const updated = await getVoiceCallById(accountId, call.id);
    if (!updated) throw new Error('Call not found after transfer.');
    return updated;
  }

  if (call.channel === 'whatsapp' && call.providerCallSid) {
    const creds = await resolveWhatsAppCreds(accountId, call.whatsappConfigId);
    if (creds) {
      const payload: Record<string, unknown> = {
        messaging_product: 'whatsapp',
        call_id: call.providerCallSid,
        action,
      };
      if (action === 'accept' && options?.sdp) {
        payload.session = { sdp_type: 'answer', sdp: options.sdp };
      }
      const res = await fetch(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/${creds.phoneNumberId}/calls`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${creds.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        }
      );
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new Error(errJson.error?.message || `Meta call ${action} failed (${res.status}).`);
      }
    }
  }

  const nextStatus =
    action === 'accept'
      ? 'in-progress'
      : action === 'reject'
        ? 'rejected'
        : 'completed';

  await query(
    `UPDATE public.voice_calls
     SET status = $3,
         ended_at = CASE WHEN $3 IN ('rejected', 'completed') THEN now() ELSE ended_at END
     WHERE id = $1 AND account_id = $2`,
    [call.id, accountId, nextStatus]
  );

  const updated = await getVoiceCallById(accountId, call.id);
  if (!updated) throw new Error('Call not found after action.');
  return updated;
}

export async function placeMetaWhatsAppCall(
  accountId: string,
  params: {
    toNumber: string;
    message?: string;
    initiatedBy?: string | null;
    whatsappConfigId?: string | null;
    handledBy?: CallRoutingMode;
    sdpOffer?: string;
    callbackMeta?: Record<string, unknown> | null;
  }
): Promise<VoiceCallRecord & { sdpAnswer?: string | null }> {
  await ensureWhatsAppCallingSchema();
  const digits = normalizePhone(params.toNumber);
  if (!isValidE164(digits)) {
    throw new Error('Valid international phone number is required.');
  }

  const settings = await getCallingSettings(accountId);
  const creds = await resolveWhatsAppCreds(accountId, params.whatsappConfigId);
  if (!creds) {
    throw new Error('No connected WhatsApp Cloud API number found.');
  }

  const resolved = await resolveConversationByPhone(accountId, `+${digits}`, null, {
    whatsappConfigId: creds.whatsappConfigId,
  });

  const { rows: contactRows } = await query<{
    id: string;
    do_not_call: boolean;
    call_permission_status: string | null;
    call_permission_permanent: boolean | null;
    call_permission_expires_at: string | null;
  }>(
    `SELECT id, do_not_call, call_permission_status,
            call_permission_permanent, call_permission_expires_at::text
     FROM public.contacts
     WHERE id = $1 AND account_id = $2
     LIMIT 1`,
    [resolved.contactId, accountId]
  );
  const contact = contactRows[0];
  if (contact?.do_not_call) {
    throw new Error('Outbound call blocked: contact is marked "Do not call".');
  }

  let providerCallSid: string | null = null;
  let sdpAnswer: string | null = null;
  let status = 'queued';

  if (params.sdpOffer) {
    const res = await fetch(
      `https://graph.facebook.com/${META_GRAPH_VERSION}/${creds.phoneNumberId}/calls`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: digits,
          action: 'connect',
          session: { sdp_type: 'offer', sdp: params.sdpOffer },
        }),
      }
    );
    const json = (await res.json().catch(() => ({}))) as {
      calls?: { id?: string; session?: { sdp?: string } }[];
      session?: { sdp?: string };
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(json.error?.message || `Meta outbound call failed (${res.status}).`);
    }
    providerCallSid = json.calls?.[0]?.id ?? null;
    sdpAnswer = json.calls?.[0]?.session?.sdp ?? json.session?.sdp ?? null;
    status = 'ringing';
  } else if (!contact || !isPermissionCurrentlyValid(contact)) {
    status = 'awaiting_permission';
  }

  const { rows } = await query<Record<string, unknown>>(
    `INSERT INTO public.voice_calls (
       account_id, initiated_by, contact_id, conversation_id, whatsapp_config_id,
       direction, channel, handled_by, from_number, to_number, message,
       provider, provider_call_sid, status, consent_played, callback_meta
     ) VALUES ($1, $2, $3, $4, $5, 'outbound', 'whatsapp', $6, $7, $8, $9, 'meta_whatsapp', $10, $11, $12, $13)
     RETURNING *`,
    [
      accountId,
      params.initiatedBy ?? null,
      resolved.contactId,
      resolved.conversationId,
      creds.whatsappConfigId,
      params.handledBy ?? settings.routingMode,
      creds.displayPhoneNumber,
      `+${digits}`,
      params.message || 'WhatsApp voice call',
      providerCallSid,
      status,
      settings.consentEnabled,
      params.callbackMeta ? JSON.stringify(params.callbackMeta) : null,
    ]
  );

  // Log call card into the conversation thread.
  await query(
    `INSERT INTO public.messages (
       account_id, conversation_id, sender_type, sender_id,
       content_type, content_text, status
     ) VALUES ($1, $2, 'agent', $3, 'text', $4, 'sent')`,
    [
      accountId,
      resolved.conversationId,
      params.initiatedBy ?? null,
      `Outgoing WhatsApp call (${status}): ${params.message || 'Voice call'}`,
    ]
  ).catch(() => {});

  return { ...mapCallRow(rows[0]), sdpAnswer };
}

export async function handleMetaCallsWebhookEvent(
  accountId: string,
  whatsappConfigId: string | null,
  value: Record<string, unknown>
): Promise<{ processed: number }> {
  await ensureWhatsAppCallingSchema();
  const settings = await getCallingSettings(accountId);
  const calls = Array.isArray(value.calls) ? (value.calls as Record<string, unknown>[]) : [];
  let processed = 0;

  for (const call of calls) {
    const callId = String(call.id ?? '').trim();
    const event = String(call.event ?? '').toLowerCase();
    const fromRaw = String(call.from ?? '').trim();
    const toRaw = String(call.to ?? '').trim();
    const direction = String(call.direction ?? '').toUpperCase() === 'BUSINESS_INITIATED'
      ? 'outbound'
      : 'inbound';

    console.log('[calls-webhook]', {
      callId: callId ? `${callId.slice(0, 16)}...` : null,
      event,
      direction: call.direction ?? null,
      hasSession: Boolean(call.session),
      sdpType:
        call.session && typeof call.session === 'object'
          ? (call.session as Record<string, unknown>).sdp_type ?? null
          : null,
      keys: Object.keys(call),
    });

    if (event === 'connect') {
      const sessionObj =
        call.session && typeof call.session === 'object'
          ? (call.session as Record<string, unknown>)
          : null;
      const incomingSdpType = String(sessionObj?.sdp_type ?? '').toLowerCase();
      const incomingSdp =
        typeof sessionObj?.sdp === 'string' ? sessionObj.sdp : null;

      // Save Meta's SDP answer for any matching call_id (regardless of direction label casing).
      if (callId && incomingSdp && (incomingSdpType === 'answer' || direction === 'outbound')) {
        await runServiceQuery(
          'worker',
          `UPDATE public.voice_calls
           SET status = 'in-progress',
               callback_meta = COALESCE(callback_meta, '{}'::jsonb) || jsonb_build_object('sdpAnswer', $2::text)
           WHERE provider_call_sid = $1 AND account_id = $3`,
          [callId, incomingSdp, accountId]
        ).catch(() => {});
        processed++;
        continue;
      }

      if (!fromRaw) continue;
      const digits = normalizePhone(direction === 'inbound' ? fromRaw : toRaw || fromRaw);
      if (isValidE164(digits)) {
        const resolved = await resolveConversationByPhone(accountId, `+${digits}`, null, {
          whatsappConfigId,
        });
        if (direction === 'inbound' && settings.autoGrantCallbackPermission) {
          await runServiceQuery(
            'worker',
            `UPDATE public.contacts
             SET call_permission_status = CASE WHEN call_permission_permanent THEN 'granted' ELSE 'granted' END,
                 call_permission_expires_at = CASE
                   WHEN call_permission_permanent THEN NULL
                   ELSE now() + interval '7 days'
                 END
             WHERE id = $1 AND account_id = $2`,
            [resolved.contactId, accountId]
          ).catch(() => {});
        }
        await runServiceQuery(
          'worker',
          `INSERT INTO public.voice_calls (
             account_id, contact_id, conversation_id, whatsapp_config_id,
             direction, channel, handled_by, from_number, to_number, message,
             provider, provider_call_sid, status, consent_played, callback_meta
           ) VALUES ($1, $2, $3, $4, $5, 'whatsapp', $6, $7, $8, $9, 'meta_whatsapp', $10, 'ringing', $11, $12::jsonb)`,
          [
            accountId,
            resolved.contactId,
            resolved.conversationId,
            whatsappConfigId,
            direction,
            settings.routingMode,
            fromRaw,
            toRaw || `+${digits}`,
            direction === 'inbound' ? 'Incoming WhatsApp call' : 'Outgoing WhatsApp call',
            callId || null,
            settings.consentEnabled,
            JSON.stringify(
              incomingSdp && incomingSdpType === 'offer'
                ? { sdpOffer: incomingSdp }
                : {}
            ),
          ]
        ).catch(() => {});
        await runServiceQuery(
          'worker',
          `INSERT INTO public.messages (
             account_id, conversation_id, sender_type, content_type, content_text, status
           ) VALUES ($1, $2, $3, 'text', $4, 'delivered')`,
          [
            accountId,
            resolved.conversationId,
            direction === 'inbound' ? 'contact' : 'agent',
            `${direction === 'inbound' ? 'Incoming' : 'Outgoing'} WhatsApp call`,
          ]
        ).catch(() => {});
      }
      processed++;
    } else if (event === 'terminate' && callId) {
      const duration = Number(call.duration ?? 0) || null;
      await runServiceQuery(
        'worker',
        `UPDATE public.voice_calls
         SET status = 'completed',
             duration_seconds = COALESCE($2, duration_seconds),
             ended_at = now()
         WHERE provider_call_sid = $1 AND account_id = $3`,
        [callId, duration, accountId]
      ).catch(() => {});
      processed++;
    } else if (event === 'permission_reply' || call.permission_reply) {
      const replyObj = (call.permission_reply ?? call) as Record<string, unknown>;
      const response = String(replyObj.response ?? '').toLowerCase();
      const isPermanent = Boolean(replyObj.is_permanent);
      const expTs = Number(replyObj.expiration_timestamp ?? 0);
      const digits = normalizePhone(fromRaw || toRaw);
      if (isValidE164(digits)) {
        const nextPermStatus: CallPermissionStatus =
          response === 'accept' || response === 'granted' ? 'granted' : 'denied';
        const expiresIso =
          nextPermStatus === 'granted' && !isPermanent
            ? expTs > 0
              ? new Date(expTs * 1000).toISOString()
              : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
            : null;
        await runServiceQuery(
          'worker',
          `UPDATE public.contacts
           SET call_permission_status = $3,
               call_permission_permanent = $4,
               call_permission_expires_at = $5
           WHERE account_id = $1 AND regexp_replace(phone, '\\D', '', 'g') = $2`,
          [accountId, digits, nextPermStatus, isPermanent, expiresIso]
        ).catch(() => {});
      }
      processed++;
    }
  }

  return { processed };
}
