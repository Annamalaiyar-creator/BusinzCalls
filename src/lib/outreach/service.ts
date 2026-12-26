import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import { runServiceQuery, runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { loadAiConfig } from '@/lib/ai/config';
import { generateReply } from '@/lib/ai/generate';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import { getIstDateAndTime } from '@/lib/reports/md-dispatch-service';

export type OutreachEmailProvider = 'smtp' | 'resend';
export type OutreachProspectStatus =
  | 'new'
  | 'researched'
  | 'drafted'
  | 'sent'
  | 'replied'
  | 'opted_out'
  | 'failed';

export interface OutreachSettings {
  accountId: string;
  enabled: boolean; // global Auto-Send / Pause toggle
  dailyWhatsappLimit: number;
  dailyEmailLimit: number;
  fromWhatsappConfigId: string | null;
  whatsappTemplateName: string;
  whatsappTemplateLanguage: string;
  emailProvider: OutreachEmailProvider;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  hasSmtpPass: boolean;
  hasResendKey: boolean;
  fromEmail: string;
  fromName: string;
  icpDescription: string;
  offerPitch: string;
  sentTodayDateIst: string | null;
  whatsappSentToday: number;
  emailSentToday: number;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
}

export interface OutreachProspect {
  id: string;
  accountId: string;
  companyName: string;
  website: string | null;
  contactName: string | null;
  email: string | null;
  phone: string | null;
  industry: string | null;
  location: string | null;
  source: string;
  researchSummary: string | null;
  buyingSignals: string | null;
  draftEmailSubject: string | null;
  draftEmailBody: string | null;
  draftWhatsappText: string | null;
  status: OutreachProspectStatus;
  channelSent: string | null;
  lastError: string | null;
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface SettingsRow {
  account_id: string;
  enabled: boolean;
  daily_whatsapp_limit: number;
  daily_email_limit: number;
  from_whatsapp_config_id: string | null;
  whatsapp_template_name: string | null;
  whatsapp_template_language: string | null;
  email_provider: string | null;
  smtp_host: string | null;
  smtp_port: number | null;
  smtp_user: string | null;
  smtp_pass_enc: string | null;
  resend_api_key_enc: string | null;
  from_email: string | null;
  from_name: string | null;
  icp_description: string | null;
  offer_pitch: string | null;
  sent_today_date_ist: string | null;
  whatsapp_sent_today: number;
  email_sent_today: number;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
}

interface ProspectRow {
  id: string;
  account_id: string;
  company_name: string;
  website: string | null;
  contact_name: string | null;
  email: string | null;
  phone: string | null;
  industry: string | null;
  location: string | null;
  source: string;
  research_summary: string | null;
  buying_signals: string | null;
  draft_email_subject: string | null;
  draft_email_body: string | null;
  draft_whatsapp_text: string | null;
  status: OutreachProspectStatus;
  channel_sent: string | null;
  last_error: string | null;
  sent_at: string | null;
  created_at: string;
  updated_at: string;
}

let schemaEnsured = false;

export async function ensureOutreachSchema(): Promise<void> {
  if (schemaEnsured) return;
  try {
    const check = await runServiceQuery<{ tbl: string | null }>(
      'worker',
      `SELECT to_regclass('public.outreach_prospects')::text AS tbl`
    );
    if (check.rows[0]?.tbl) {
      schemaEnsured = true;
      return;
    }
  } catch {
    // Fall through to CREATE TABLE attempt
  }

  await runServiceQuery(
    'worker',
    `CREATE TABLE IF NOT EXISTS public.outreach_settings (
       account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
       enabled BOOLEAN NOT NULL DEFAULT false,
       daily_whatsapp_limit INTEGER NOT NULL DEFAULT 25,
       daily_email_limit INTEGER NOT NULL DEFAULT 50,
       from_whatsapp_config_id UUID,
       whatsapp_template_name TEXT NOT NULL DEFAULT '',
       whatsapp_template_language TEXT NOT NULL DEFAULT 'en',
       email_provider TEXT NOT NULL DEFAULT 'smtp',
       smtp_host TEXT NOT NULL DEFAULT '',
       smtp_port INTEGER NOT NULL DEFAULT 587,
       smtp_user TEXT NOT NULL DEFAULT '',
       smtp_pass_enc TEXT,
       resend_api_key_enc TEXT,
       from_email TEXT NOT NULL DEFAULT '',
       from_name TEXT NOT NULL DEFAULT '',
       icp_description TEXT NOT NULL DEFAULT '',
       offer_pitch TEXT NOT NULL DEFAULT '',
       sent_today_date_ist TEXT,
       whatsapp_sent_today INTEGER NOT NULL DEFAULT 0,
       email_sent_today INTEGER NOT NULL DEFAULT 0,
       last_run_at TIMESTAMPTZ,
       last_status TEXT,
       last_error TEXT,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     );
     CREATE TABLE IF NOT EXISTS public.outreach_prospects (
       id UUID PRIMARY KEY,
       account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
       company_name TEXT NOT NULL,
       website TEXT,
       contact_name TEXT,
       email TEXT,
       phone TEXT,
       industry TEXT,
       location TEXT,
       source TEXT NOT NULL DEFAULT 'manual',
       research_summary TEXT,
       buying_signals TEXT,
       draft_email_subject TEXT,
       draft_email_body TEXT,
       draft_whatsapp_text TEXT,
       status TEXT NOT NULL DEFAULT 'new',
       channel_sent TEXT,
       last_error TEXT,
       sent_at TIMESTAMPTZ,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     );
     CREATE INDEX IF NOT EXISTS idx_outreach_prospects_account_status
       ON public.outreach_prospects (account_id, status, created_at DESC);
     CREATE TABLE IF NOT EXISTS public.outreach_logs (
       id UUID PRIMARY KEY,
       account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
       prospect_id UUID,
       action TEXT NOT NULL,
       channel TEXT,
       status TEXT NOT NULL,
       detail TEXT,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     );`
  );
  schemaEnsured = true;
}

function mapSettings(accountId: string, row?: SettingsRow): OutreachSettings {
  const { dateIst } = getIstDateAndTime();
  const isToday = row?.sent_today_date_ist === dateIst;
  return {
    accountId,
    enabled: Boolean(row?.enabled ?? false),
    dailyWhatsappLimit: Math.max(1, Math.min(500, Number(row?.daily_whatsapp_limit ?? 25))),
    dailyEmailLimit: Math.max(1, Math.min(1000, Number(row?.daily_email_limit ?? 50))),
    fromWhatsappConfigId: row?.from_whatsapp_config_id ?? null,
    whatsappTemplateName: row?.whatsapp_template_name ?? '',
    whatsappTemplateLanguage: row?.whatsapp_template_language || 'en',
    emailProvider: row?.email_provider === 'resend' ? 'resend' : 'smtp',
    smtpHost: row?.smtp_host ?? '',
    smtpPort: Number(row?.smtp_port ?? 587) || 587,
    smtpUser: row?.smtp_user ?? '',
    hasSmtpPass: Boolean(row?.smtp_pass_enc),
    hasResendKey: Boolean(row?.resend_api_key_enc),
    fromEmail: row?.from_email ?? '',
    fromName: row?.from_name ?? '',
    icpDescription: row?.icp_description ?? '',
    offerPitch: row?.offer_pitch ?? '',
    sentTodayDateIst: row?.sent_today_date_ist ?? null,
    whatsappSentToday: isToday ? Number(row?.whatsapp_sent_today ?? 0) : 0,
    emailSentToday: isToday ? Number(row?.email_sent_today ?? 0) : 0,
    lastRunAt: row?.last_run_at ?? null,
    lastStatus: row?.last_status ?? null,
    lastError: row?.last_error ?? null,
  };
}

function mapProspect(row: ProspectRow): OutreachProspect {
  return {
    id: row.id,
    accountId: row.account_id,
    companyName: row.company_name,
    website: row.website,
    contactName: row.contact_name,
    email: row.email,
    phone: row.phone,
    industry: row.industry,
    location: row.location,
    source: row.source,
    researchSummary: row.research_summary,
    buyingSignals: row.buying_signals,
    draftEmailSubject: row.draft_email_subject,
    draftEmailBody: row.draft_email_body,
    draftWhatsappText: row.draft_whatsapp_text,
    status: row.status,
    channelSent: row.channel_sent,
    lastError: row.last_error,
    sentAt: row.sent_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function getOutreachSettings(accountId: string): Promise<OutreachSettings> {
  await ensureOutreachSchema();
  const { rows } = await runServiceQuery<SettingsRow & Record<string, unknown>>(
    'worker',
    `SELECT * FROM public.outreach_settings WHERE account_id = $1 LIMIT 1`,
    [accountId]
  );
  return mapSettings(accountId, rows[0]);
}

async function getRawSettingsRow(accountId: string): Promise<SettingsRow | null> {
  await ensureOutreachSchema();
  const { rows } = await runServiceQuery<SettingsRow & Record<string, unknown>>(
    'worker',
    `SELECT * FROM public.outreach_settings WHERE account_id = $1 LIMIT 1`,
    [accountId]
  );
  return rows[0] ?? null;
}

export interface UpsertOutreachSettingsInput {
  enabled?: boolean;
  dailyWhatsappLimit?: number;
  dailyEmailLimit?: number;
  fromWhatsappConfigId?: string | null;
  whatsappTemplateName?: string;
  whatsappTemplateLanguage?: string;
  emailProvider?: OutreachEmailProvider;
  smtpHost?: string;
  smtpPort?: number;
  smtpUser?: string;
  smtpPass?: string;
  resendApiKey?: string;
  fromEmail?: string;
  fromName?: string;
  icpDescription?: string;
  offerPitch?: string;
}

export async function saveOutreachSettings(
  accountId: string,
  input: UpsertOutreachSettingsInput
): Promise<OutreachSettings> {
  await ensureOutreachSchema();
  const existing = await getRawSettingsRow(accountId);
  const smtpPassEnc =
    input.smtpPass && input.smtpPass.trim()
      ? encrypt(input.smtpPass.trim())
      : existing?.smtp_pass_enc ?? null;
  const resendKeyEnc =
    input.resendApiKey && input.resendApiKey.trim()
      ? encrypt(input.resendApiKey.trim())
      : existing?.resend_api_key_enc ?? null;

  await runServiceQuery(
    'worker',
    `INSERT INTO public.outreach_settings (
       account_id, enabled, daily_whatsapp_limit, daily_email_limit,
       from_whatsapp_config_id, whatsapp_template_name, whatsapp_template_language,
       email_provider, smtp_host, smtp_port, smtp_user, smtp_pass_enc,
       resend_api_key_enc, from_email, from_name, icp_description, offer_pitch, updated_at
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17, now()
     )
     ON CONFLICT (account_id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       daily_whatsapp_limit = EXCLUDED.daily_whatsapp_limit,
       daily_email_limit = EXCLUDED.daily_email_limit,
       from_whatsapp_config_id = EXCLUDED.from_whatsapp_config_id,
       whatsapp_template_name = EXCLUDED.whatsapp_template_name,
       whatsapp_template_language = EXCLUDED.whatsapp_template_language,
       email_provider = EXCLUDED.email_provider,
       smtp_host = EXCLUDED.smtp_host,
       smtp_port = EXCLUDED.smtp_port,
       smtp_user = EXCLUDED.smtp_user,
       smtp_pass_enc = EXCLUDED.smtp_pass_enc,
       resend_api_key_enc = EXCLUDED.resend_api_key_enc,
       from_email = EXCLUDED.from_email,
       from_name = EXCLUDED.from_name,
       icp_description = EXCLUDED.icp_description,
       offer_pitch = EXCLUDED.offer_pitch,
       updated_at = now()`,
    [
      accountId,
      input.enabled ?? existing?.enabled ?? false,
      Math.max(1, Math.min(500, Math.round(input.dailyWhatsappLimit ?? existing?.daily_whatsapp_limit ?? 25))),
      Math.max(1, Math.min(1000, Math.round(input.dailyEmailLimit ?? existing?.daily_email_limit ?? 50))),
      input.fromWhatsappConfigId !== undefined
        ? input.fromWhatsappConfigId || null
        : existing?.from_whatsapp_config_id ?? null,
      (input.whatsappTemplateName ?? existing?.whatsapp_template_name ?? '').trim(),
      (input.whatsappTemplateLanguage ?? existing?.whatsapp_template_language ?? 'en').trim() || 'en',
      input.emailProvider === 'resend' || (input.emailProvider === undefined && existing?.email_provider === 'resend')
        ? 'resend'
        : 'smtp',
      (input.smtpHost ?? existing?.smtp_host ?? '').trim(),
      Math.max(1, Math.min(65535, Math.round(input.smtpPort ?? existing?.smtp_port ?? 587))),
      (input.smtpUser ?? existing?.smtp_user ?? '').trim(),
      smtpPassEnc,
      resendKeyEnc,
      (input.fromEmail ?? existing?.from_email ?? '').trim(),
      (input.fromName ?? existing?.from_name ?? '').trim(),
      (input.icpDescription ?? existing?.icp_description ?? '').trim(),
      (input.offerPitch ?? existing?.offer_pitch ?? '').trim(),
    ]
  );

  return getOutreachSettings(accountId);
}

export async function listOutreachProspects(
  accountId: string,
  opts?: { status?: string; search?: string; limit?: number }
): Promise<OutreachProspect[]> {
  await ensureOutreachSchema();
  const params: unknown[] = [accountId];
  let where = `WHERE account_id = $1`;
  if (opts?.status && opts.status !== 'all') {
    params.push(opts.status);
    where += ` AND status = $${params.length}`;
  }
  if (opts?.search && opts.search.trim()) {
    params.push(`%${opts.search.trim()}%`);
    where += ` AND (company_name ILIKE $${params.length} OR COALESCE(email,'') ILIKE $${params.length} OR COALESCE(phone,'') ILIKE $${params.length} OR COALESCE(website,'') ILIKE $${params.length})`;
  }
  params.push(Math.min(200, Math.max(1, opts?.limit ?? 100)));
  const { rows } = await runServiceQuery<ProspectRow & Record<string, unknown>>(
    'worker',
    `SELECT * FROM public.outreach_prospects ${where} ORDER BY updated_at DESC LIMIT $${params.length}`,
    params
  );
  return rows.map(mapProspect);
}

export interface CreateProspectInput {
  companyName: string;
  website?: string | null;
  contactName?: string | null;
  email?: string | null;
  phone?: string | null;
  industry?: string | null;
  location?: string | null;
  source?: string;
}

function isBlockedIpv4(ip: string): boolean {
  return (
    ip === '0.0.0.0' ||
    ip.startsWith('127.') ||
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    ip.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  );
}

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.localhost') ||
    isBlockedIpv4(host)
  ) {
    return true;
  }
  // IPv6 unspecified, loopback, unique-local (fc00::/7), link-local (fe80::/10)
  if (
    host === '::' ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:0' ||
    host === '0:0:0:0:0:0:0:1' ||
    /^f[cd][0-9a-f]{0,2}:/.test(host) ||
    /^fe[89ab][0-9a-f]:/.test(host)
  ) {
    return true;
  }
  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or URL-normalized ::ffff:7f00:1)
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length);
    if (isBlockedIpv4(mapped)) return true;
    const hexPair = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexPair) {
      const hi = parseInt(hexPair[1], 16);
      const lo = parseInt(hexPair[2], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      if (isBlockedIpv4(ipv4)) return true;
    }
  }
  return false;
}

export function normalizeWebsiteUrl(raw?: string | null): string | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const u = new URL(withProto);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    // Block localhost and private IP ranges (SSRF protection)
    if (isBlockedHost(u.hostname)) {
      return null;
    }
    return u.toString();
  } catch {
    return null;
  }
}

export function normalizePhone(raw?: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return null;
  if (digits.length === 10) return `+91${digits}`;
  return `+${digits}`;
}

export async function createOrSkipProspects(
  accountId: string,
  items: CreateProspectInput[]
): Promise<{ created: OutreachProspect[]; skipped: number }> {
  await ensureOutreachSchema();
  const created: OutreachProspect[] = [];
  let skipped = 0;

  for (const item of items) {
    const companyName = (item.companyName || '').trim();
    if (!companyName) {
      skipped++;
      continue;
    }
    const website = normalizeWebsiteUrl(item.website);
    const email = item.email?.trim().toLowerCase() || null;
    const phone = normalizePhone(item.phone);

    // Deduplicate by website, email, phone, or exact company name in same account
    const dupRes = await runServiceQuery<{ id: string }>(
      'worker',
      `SELECT id FROM public.outreach_prospects
       WHERE account_id = $1 AND (
         LOWER(company_name) = LOWER($2)
         OR ($3::text IS NOT NULL AND LOWER(COALESCE(website,'')) = LOWER($3))
         OR ($4::text IS NOT NULL AND LOWER(COALESCE(email,'')) = LOWER($4))
         OR ($5::text IS NOT NULL AND COALESCE(phone,'') = $5)
       ) LIMIT 1`,
      [accountId, companyName, website, email, phone]
    );
    if (dupRes.rows.length > 0) {
      skipped++;
      continue;
    }

    const id = randomUUID();
    const { rows } = await runServiceQuery<ProspectRow & Record<string, unknown>>(
      'worker',
      `INSERT INTO public.outreach_prospects (
         id, account_id, company_name, website, contact_name, email, phone,
         industry, location, source, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'new')
       RETURNING *`,
      [
        id,
        accountId,
        companyName,
        website,
        item.contactName?.trim() || null,
        email,
        phone,
        item.industry?.trim() || null,
        item.location?.trim() || null,
        item.source || 'manual',
      ]
    );
    if (rows[0]) created.push(mapProspect(rows[0]));
  }

  return { created, skipped };
}

export async function updateOutreachProspect(
  accountId: string,
  prospectId: string,
  patch: Partial<{
    companyName: string;
    contactName: string | null;
    email: string | null;
    phone: string | null;
    website: string | null;
    draftEmailSubject: string | null;
    draftEmailBody: string | null;
    draftWhatsappText: string | null;
    status: OutreachProspectStatus;
  }>
): Promise<OutreachProspect | null> {
  await ensureOutreachSchema();
  const existingRes = await runServiceQuery<ProspectRow & Record<string, unknown>>(
    'worker',
    `SELECT * FROM public.outreach_prospects WHERE account_id = $1 AND id = $2 LIMIT 1`,
    [accountId, prospectId]
  );
  const ex = existingRes.rows[0];
  if (!ex) return null;

  const { rows } = await runServiceQuery<ProspectRow & Record<string, unknown>>(
    'worker',
    `UPDATE public.outreach_prospects SET
       company_name = $3,
       contact_name = $4,
       email = $5,
       phone = $6,
       website = $7,
       draft_email_subject = $8,
       draft_email_body = $9,
       draft_whatsapp_text = $10,
       status = $11,
       updated_at = now()
     WHERE account_id = $1 AND id = $2
     RETURNING *`,
    [
      accountId,
      prospectId,
      (patch.companyName ?? ex.company_name).trim(),
      patch.contactName !== undefined ? patch.contactName?.trim() || null : ex.contact_name,
      patch.email !== undefined ? patch.email?.trim().toLowerCase() || null : ex.email,
      patch.phone !== undefined ? normalizePhone(patch.phone) : ex.phone,
      patch.website !== undefined ? normalizeWebsiteUrl(patch.website) : ex.website,
      patch.draftEmailSubject !== undefined ? patch.draftEmailSubject : ex.draft_email_subject,
      patch.draftEmailBody !== undefined ? patch.draftEmailBody : ex.draft_email_body,
      patch.draftWhatsappText !== undefined ? patch.draftWhatsappText : ex.draft_whatsapp_text,
      patch.status ?? ex.status,
    ]
  );
  return rows[0] ? mapProspect(rows[0]) : null;
}

export async function deleteOutreachProspect(accountId: string, prospectId: string): Promise<boolean> {
  await ensureOutreachSchema();
  const res = await runServiceQuery(
    'worker',
    `DELETE FROM public.outreach_prospects WHERE account_id = $1 AND id = $2`,
    [accountId, prospectId]
  );
  return (res.rowCount ?? 0) > 0;
}

async function logOutreachAction(
  accountId: string,
  prospectId: string | null,
  action: string,
  status: string,
  detail: string,
  channel?: string
) {
  try {
    await runServiceQuery(
      'worker',
      `INSERT INTO public.outreach_logs (id, account_id, prospect_id, action, channel, status, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), accountId, prospectId, action, channel ?? null, status, detail.slice(0, 1000)]
    );
  } catch {
    // Non-fatal logging failure
  }
}

export interface ScrapedSignals {
  title: string;
  description: string;
  snippet: string;
  emails: string[];
  phones: string[];
}

export async function scrapeWebsiteSignals(rawUrl: string): Promise<ScrapedSignals | null> {
  const safeUrl = normalizeWebsiteUrl(rawUrl);
  if (!safeUrl) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    let currentUrl = safeUrl;
    let res: Response | null = null;
    const maxRedirects = 3;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      res = await fetch(currentUrl, {
        signal: controller.signal,
        redirect: 'manual',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; BusinzCallsBot/1.0)',
          Accept: 'text/html,application/xhtml+xml',
        },
      });
      if (res.status >= 300 && res.status < 400) {
        if (hop === maxRedirects) return null;
        const location = res.headers.get('location');
        if (!location) return null;
        const nextUrl = normalizeWebsiteUrl(new URL(location, currentUrl).toString());
        if (!nextUrl) return null;
        currentUrl = nextUrl;
        continue;
      }
      break;
    }
    if (!res || !res.ok) return null;
    const html = (await res.text()).slice(0, 180_000);

    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = (titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim();

    const metaMatch = html.match(
      /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i
    );
    const description = (metaMatch?.[1] ?? '').replace(/\s+/g, ' ').trim();

    const bodyText = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/\s+/g, ' ')
      .trim();

    const emailMatches = Array.from(
      new Set(
        (html.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? []).filter(
          (e) =>
            !/example\.|sentry\.|wixpress\.|schema\.org|\.png|\.jpg|\.svg|\.webp/i.test(e)
        )
      )
    ).slice(0, 5);

    const telMatches = Array.from(
      new Set(
        [
          ...(html.match(/tel:([+\d][\d\s-]{8,16})/gi) ?? []).map((m) =>
            m.replace(/^tel:/i, '')
          ),
          ...(bodyText.match(/(?:\+91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}/g) ?? []),
        ]
          .map((p) => normalizePhone(p))
          .filter((p): p is string => Boolean(p))
      )
    ).slice(0, 5);

    return {
      title,
      description,
      snippet: bodyText.slice(0, 1800),
      emails: emailMatches,
      phones: telMatches,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const IGNORED_DOMAINS = [
  'justdial.com',
  'indiamart.com',
  'tradeindia.com',
  'sulekha.com',
  'facebook.com',
  'instagram.com',
  'linkedin.com',
  'twitter.com',
  'x.com',
  'youtube.com',
  'wikipedia.org',
  'glassdoor.',
  'ambitionbox.com',
  'naukri.com',
  'indeed.',
  'yelp.com',
  'amazon.',
  'flipkart.com',
  'duckduckgo.com',
];

export async function discoverBusinesses(
  accountId: string,
  params: { query: string; location: string; maxResults?: number }
): Promise<{ found: number; added: OutreachProspect[]; skipped: number; source: string }> {
  const maxResults = Math.min(20, Math.max(1, params.maxResults ?? 10));
  const searchQuery = `${params.query.trim()} ${params.location.trim()}`.trim();
  const candidates: Array<{
    companyName: string;
    website: string | null;
    email: string | null;
    phone: string | null;
    location: string | null;
  }> = [];
  let discoverySource = 'openstreetmap';

  const serperKey = process.env.SERPER_API_KEY?.trim();
  if (serperKey) {
    // High-accuracy Google search via Serper.dev (optional SERPER_API_KEY)
    discoverySource = 'google_serper';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'X-API-KEY': serperKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ q: `${searchQuery} contact`, num: Math.min(20, maxResults + 5) }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          organic?: Array<{ title?: string; link?: string }>;
        };
        const seenHosts = new Set<string>();
        for (const item of json.organic ?? []) {
          if (candidates.length >= maxResults) break;
          const safeUrl = normalizeWebsiteUrl(item.link);
          if (!safeUrl) continue;
          const host = new URL(safeUrl).hostname.toLowerCase().replace(/^www\./, '');
          if (seenHosts.has(host) || IGNORED_DOMAINS.some((d) => host.includes(d))) continue;
          seenHosts.add(host);
          const title = (item.title ?? host).split(/[|\-–:]/)[0]?.trim() || host;
          candidates.push({
            companyName: title.slice(0, 120),
            website: safeUrl,
            email: null,
            phone: null,
            location: params.location.trim() || null,
          });
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } else {
    // Free official public API: OpenStreetMap Nominatim (zero bot-blocks, zero key needed)
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const url = new URL('https://nominatim.openstreetmap.org/search');
      url.searchParams.set('format', 'jsonv2');
      url.searchParams.set('addressdetails', '1');
      url.searchParams.set('extratags', '1');
      url.searchParams.set('limit', String(maxResults));
      url.searchParams.set('q', searchQuery);
      const res = await fetch(url.toString(), {
        signal: controller.signal,
        headers: { 'User-Agent': 'BusinzCalls-Outreach/1.0 (https://calls.businz.com)' },
      });
      if (res.ok) {
        const rows = (await res.json()) as Array<{
          name?: string;
          display_name?: string;
          address?: { city?: string; town?: string; state_district?: string; state?: string };
          extratags?: Record<string, string | undefined>;
        }>;
        const seenNames = new Set<string>();
        for (const row of rows) {
          const name = (row.name || row.display_name?.split(',')[0] || '').trim();
          if (!name) continue;
          const key = name.toLowerCase();
          if (seenNames.has(key)) continue;
          seenNames.add(key);
          const tags = row.extratags ?? {};
          const website = normalizeWebsiteUrl(tags.website || tags['contact:website'] || null);
          const email = (tags.email || tags['contact:email'] || '').trim().toLowerCase() || null;
          const phone = normalizePhone(tags.phone || tags['contact:phone'] || null);
          const city =
            row.address?.city ||
            row.address?.town ||
            row.address?.state_district ||
            params.location.trim() ||
            null;
          candidates.push({
            companyName: name.slice(0, 120),
            website,
            email,
            phone,
            location: city,
          });
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const enriched: CreateProspectInput[] = [];
  for (const c of candidates) {
    let email = c.email;
    let phone = c.phone;
    if (c.website && (!email || !phone)) {
      const signals = await scrapeWebsiteSignals(c.website);
      email = email || signals?.emails[0] || null;
      phone = phone || signals?.phones[0] || null;
    }
    enriched.push({
      companyName: c.companyName,
      website: c.website,
      email,
      phone,
      industry: params.query.trim(),
      location: c.location || params.location.trim() || null,
      source: discoverySource,
    });
  }

  const { created, skipped } = await createOrSkipProspects(accountId, enriched);
  await logOutreachAction(
    accountId,
    null,
    'discover',
    'ok',
    `[${discoverySource}] "${searchQuery}": found ${candidates.length}, added ${created.length}, skipped ${skipped}`
  );
  return { found: candidates.length, added: created, skipped, source: discoverySource };
}

function parseAiJsonDraft(raw: string): {
  summary: string;
  buyingSignals: string;
  emailSubject: string;
  emailBody: string;
  whatsappText: string;
} {
  const cleaned = raw
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  const parsed = JSON.parse(cleaned) as Record<string, unknown>;
  return {
    summary: String(parsed.summary ?? '').trim(),
    buyingSignals: String(parsed.buying_signals ?? parsed.buyingSignals ?? '').trim(),
    emailSubject: String(parsed.email_subject ?? parsed.emailSubject ?? '').trim(),
    emailBody: String(parsed.email_body ?? parsed.emailBody ?? '').trim(),
    whatsappText: String(parsed.whatsapp_text ?? parsed.whatsappText ?? '').trim(),
  };
}

export async function researchAndDraftProspect(
  accountId: string,
  prospectId: string
): Promise<OutreachProspect> {
  await ensureOutreachSchema();
  const settings = await getOutreachSettings(accountId);
  const { rows } = await runServiceQuery<ProspectRow & Record<string, unknown>>(
    'worker',
    `SELECT * FROM public.outreach_prospects WHERE account_id = $1 AND id = $2 LIMIT 1`,
    [accountId, prospectId]
  );
  const row = rows[0];
  if (!row) throw new Error('Prospect not found');

  let signals: ScrapedSignals | null = null;
  if (row.website) {
    signals = await scrapeWebsiteSignals(row.website);
  }

  const foundEmail = row.email || signals?.emails[0] || null;
  const foundPhone = row.phone || signals?.phones[0] || null;

  const aiConfig = await loadAiConfig(accountId, { requireActive: false });
  if (!aiConfig) {
    throw new Error('Configure an AI provider in AI Agents → Setup first.');
  }

  const siteContext = signals
    ? `Website Title: ${signals.title}\nMeta Description: ${signals.description}\nPage Excerpt: ${signals.snippet}`
    : 'No website content scraped; personalize based on company name, industry, and location.';

  const systemPrompt = `You are a sharp, concise B2B sales researcher and copywriter.
Return ONLY valid JSON with these exact keys:
{
  "summary": "1-2 sentences summarizing what this company does",
  "buying_signals": "1-2 concrete reasons they could benefit from our offer",
  "email_subject": "short natural subject line (max 8 words, no spam words)",
  "email_body": "short personalized cold email (60-90 words, friendly, 1 clear CTA to reply)",
  "whatsapp_text": "short WhatsApp intro message (30-55 words, conversational, 1 clear question)"
}`;

  const userPrompt = `OUR IDEAL CUSTOMER (ICP):
${settings.icpDescription || 'B2B solar, EPC, and industrial buyers looking for reliable supply and fast dispatch.'}

OUR OFFER / PITCH:
${settings.offerPitch || 'Direct manufacturer supply with competitive pricing, stock availability, and fast dispatch.'}

SENDER NAME: ${settings.fromName || 'Sales Team'}

PROSPECT:
Company: ${row.company_name}
Contact: ${row.contact_name || 'Team'}
Industry: ${row.industry || 'Unknown'}
Location: ${row.location || 'India'}
Website: ${row.website || 'None'}

WEBSITE RESEARCH:
${siteContext}`;

  const aiRes = await generateReply({
    config: aiConfig,
    accountId,
    task: 'outreach',
    systemPrompt,
    messages: [{ role: 'user', content: userPrompt }],
    toolChoice: 'none',
  });

  let draft: ReturnType<typeof parseAiJsonDraft>;
  try {
    draft = parseAiJsonDraft(aiRes.text);
  } catch {
    draft = {
      summary: signals?.description || `${row.company_name} (${row.industry || 'B2B prospect'})`,
      buyingSignals: `Located in ${row.location || 'target region'}.`,
      emailSubject: `Quick question for ${row.company_name}`,
      emailBody: aiRes.text.trim().slice(0, 600),
      whatsappText: `Hi ${row.contact_name || row.company_name} team — reaching out regarding ${settings.offerPitch || 'a quick partnership'}. Are you open to a short chat this week?`,
    };
  }

  const nextStatus: OutreachProspectStatus =
    row.status === 'sent' || row.status === 'replied' || row.status === 'opted_out'
      ? row.status
      : 'drafted';

  const { rows: updatedRows } = await runServiceQuery<ProspectRow & Record<string, unknown>>(
    'worker',
    `UPDATE public.outreach_prospects SET
       email = COALESCE($3, email),
       phone = COALESCE($4, phone),
       research_summary = $5,
       buying_signals = $6,
       draft_email_subject = $7,
       draft_email_body = $8,
       draft_whatsapp_text = $9,
       status = $10,
       last_error = NULL,
       updated_at = now()
     WHERE account_id = $1 AND id = $2
     RETURNING *`,
    [
      accountId,
      prospectId,
      foundEmail,
      foundPhone,
      draft.summary,
      draft.buyingSignals,
      draft.emailSubject,
      draft.emailBody,
      draft.whatsappText,
      nextStatus,
    ]
  );

  await logOutreachAction(accountId, prospectId, 'research', 'ok', `Drafted email & WhatsApp for ${row.company_name}`);
  return mapProspect(updatedRows[0]);
}

async function tryClaimDailySlot(accountId: string, channel: 'whatsapp' | 'email'): Promise<boolean> {
  const { dateIst } = getIstDateAndTime();
  const res =
    channel === 'whatsapp'
      ? await runServiceQuery<{ account_id: string }>(
          'worker',
          `UPDATE public.outreach_settings SET
             whatsapp_sent_today = CASE WHEN sent_today_date_ist = $2 THEN whatsapp_sent_today + 1 ELSE 1 END,
             email_sent_today = CASE WHEN sent_today_date_ist = $2 THEN email_sent_today ELSE 0 END,
             sent_today_date_ist = $2,
             updated_at = now()
           WHERE account_id = $1
             AND (
               (sent_today_date_ist IS DISTINCT FROM $2 AND daily_whatsapp_limit > 0)
               OR (sent_today_date_ist = $2 AND whatsapp_sent_today < daily_whatsapp_limit)
             )
           RETURNING account_id`,
          [accountId, dateIst]
        )
      : await runServiceQuery<{ account_id: string }>(
          'worker',
          `UPDATE public.outreach_settings SET
             email_sent_today = CASE WHEN sent_today_date_ist = $2 THEN email_sent_today + 1 ELSE 1 END,
             whatsapp_sent_today = CASE WHEN sent_today_date_ist = $2 THEN whatsapp_sent_today ELSE 0 END,
             sent_today_date_ist = $2,
             updated_at = now()
           WHERE account_id = $1
             AND (
               (sent_today_date_ist IS DISTINCT FROM $2 AND daily_email_limit > 0)
               OR (sent_today_date_ist = $2 AND email_sent_today < daily_email_limit)
             )
           RETURNING account_id`,
          [accountId, dateIst]
        );
  return res.rows.length > 0;
}

async function releaseDailySlot(accountId: string, channel: 'whatsapp' | 'email'): Promise<void> {
  const { dateIst } = getIstDateAndTime();
  const col = channel === 'whatsapp' ? 'whatsapp_sent_today' : 'email_sent_today';
  await runServiceQuery(
    'worker',
    `UPDATE public.outreach_settings SET
       ${col} = GREATEST(0, ${col} - 1),
       updated_at = now()
     WHERE account_id = $1 AND sent_today_date_ist = $2`,
    [accountId, dateIst]
  );
}

export async function sendProspectEmail(
  accountId: string,
  prospect: ProspectRow,
  rawSettings: SettingsRow
): Promise<void> {
  if (!prospect.email) throw new Error('Prospect has no email address.');
  const subject = prospect.draft_email_subject?.trim() || `Quick question for ${prospect.company_name}`;
  const bodyText = prospect.draft_email_body?.trim();
  if (!bodyText) throw new Error('No email draft generated yet. Run Research first.');
  if (!rawSettings.from_email) throw new Error('Set From Email in Outreach → Setup & Limits.');

  const fromHeader = rawSettings.from_name
    ? `${rawSettings.from_name} <${rawSettings.from_email}>`
    : rawSettings.from_email;

  if (rawSettings.email_provider === 'resend') {
    if (!rawSettings.resend_api_key_enc) throw new Error('Resend API key is not configured.');
    const apiKey = decrypt(rawSettings.resend_api_key_enc);
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromHeader,
        to: [prospect.email],
        subject,
        text: bodyText,
      }),
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`Resend HTTP ${res.status}: ${errTxt.slice(0, 200)}`);
    }
    return;
  }

  // Default: SMTP via nodemailer
  if (!rawSettings.smtp_host || !rawSettings.smtp_user || !rawSettings.smtp_pass_enc) {
    throw new Error('SMTP host, user, and password are required in Outreach → Setup & Limits.');
  }
  const pass = decrypt(rawSettings.smtp_pass_enc);
  const transporter = nodemailer.createTransport({
    host: rawSettings.smtp_host,
    port: Number(rawSettings.smtp_port || 587),
    secure: Number(rawSettings.smtp_port) === 465,
    auth: { user: rawSettings.smtp_user, pass },
  });
  await transporter.sendMail({
    from: fromHeader,
    to: prospect.email,
    subject,
    text: bodyText,
  });
}

export async function sendProspectWhatsApp(
  accountId: string,
  prospect: ProspectRow,
  rawSettings: SettingsRow
): Promise<void> {
  if (!prospect.phone) throw new Error('Prospect has no phone number.');
  const resolved = await resolveConversationByPhone(
    accountId,
    prospect.phone,
    prospect.contact_name || prospect.company_name,
    { whatsappConfigId: rawSettings.from_whatsapp_config_id ?? undefined }
  );

  if (rawSettings.whatsapp_template_name?.trim()) {
    await sendMessageToConversation(accountId, {
      conversationId: resolved.conversationId,
      messageType: 'template',
      templateName: rawSettings.whatsapp_template_name.trim(),
      templateLanguage: rawSettings.whatsapp_template_language?.trim() || 'en',
      templateParams: [prospect.contact_name || prospect.company_name],
      whatsappConfigId: resolved.whatsappConfigId,
    });
    return;
  }

  const text = prospect.draft_whatsapp_text?.trim();
  if (!text) throw new Error('No WhatsApp draft generated yet. Run Research first.');
  await sendMessageToConversation(accountId, {
    conversationId: resolved.conversationId,
    messageType: 'text',
    contentText: text,
    whatsappConfigId: resolved.whatsappConfigId,
  });
}

export async function sendProspectOutreach(
  accountId: string,
  prospectId: string,
  channel: 'email' | 'whatsapp' | 'both'
): Promise<{ sentChannels: string[]; errors: string[]; prospect: OutreachProspect }> {
  await ensureOutreachSchema();
  const rawSettings = await getRawSettingsRow(accountId);
  if (!rawSettings) throw new Error('Save Outreach settings first.');
  const settings = mapSettings(accountId, rawSettings);

  const { rows } = await runServiceQuery<ProspectRow & Record<string, unknown>>(
    'worker',
    `SELECT * FROM public.outreach_prospects WHERE account_id = $1 AND id = $2 LIMIT 1`,
    [accountId, prospectId]
  );
  const prospect = rows[0];
  if (!prospect) throw new Error('Prospect not found.');
  if (prospect.status === 'opted_out') throw new Error('Prospect has opted out.');

  const sentChannels: string[] = [];
  const errors: string[] = [];

  if ((channel === 'email' || channel === 'both') && prospect.email) {
    const claimed = await tryClaimDailySlot(accountId, 'email');
    if (!claimed) {
      errors.push(`Daily email limit (${settings.dailyEmailLimit}) reached.`);
    } else {
      try {
        await sendProspectEmail(accountId, prospect, rawSettings);
        sentChannels.push('email');
        await logOutreachAction(accountId, prospectId, 'send', 'ok', `Sent email to ${prospect.email}`, 'email');
      } catch (err) {
        await releaseDailySlot(accountId, 'email');
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Email: ${msg}`);
        await logOutreachAction(accountId, prospectId, 'send', 'failed', msg, 'email');
      }
    }
  }

  if ((channel === 'whatsapp' || channel === 'both') && prospect.phone) {
    const claimed = await tryClaimDailySlot(accountId, 'whatsapp');
    if (!claimed) {
      errors.push(`Daily WhatsApp limit (${settings.dailyWhatsappLimit}) reached.`);
    } else {
      try {
        await runWithTenantScopeSafe({ accountId }, () =>
          sendProspectWhatsApp(accountId, prospect, rawSettings)
        );
        sentChannels.push('whatsapp');
        await logOutreachAction(accountId, prospectId, 'send', 'ok', `Sent WhatsApp to ${prospect.phone}`, 'whatsapp');
      } catch (err) {
        await releaseDailySlot(accountId, 'whatsapp');
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`WhatsApp: ${msg}`);
        await logOutreachAction(accountId, prospectId, 'send', 'failed', msg, 'whatsapp');
      }
    }
  }

  if (sentChannels.length === 0 && errors.length === 0) {
    if (!prospect.email && !prospect.phone) {
      errors.push('Prospect has no email or phone number.');
    } else if (channel === 'email' && !prospect.email) {
      errors.push('Prospect has no email address.');
    } else if (channel === 'whatsapp' && !prospect.phone) {
      errors.push('Prospect has no phone number.');
    }
  }

  const nextStatus: OutreachProspectStatus = sentChannels.length > 0 ? 'sent' : 'failed';
  const channelLabel = sentChannels.join(', ') || prospect.channel_sent;
  const { rows: updatedRows } = await runServiceQuery<ProspectRow & Record<string, unknown>>(
    'worker',
    `UPDATE public.outreach_prospects SET
       status = $3,
       channel_sent = $4,
       last_error = $5,
       sent_at = CASE WHEN $6 THEN now() ELSE sent_at END,
       updated_at = now()
     WHERE account_id = $1 AND id = $2
     RETURNING *`,
    [
      accountId,
      prospectId,
      nextStatus,
      channelLabel,
      errors.length > 0 ? errors.join(' | ').slice(0, 500) : null,
      sentChannels.length > 0,
    ]
  );

  return { sentChannels, errors, prospect: mapProspect(updatedRows[0]) };
}

export async function runOutreachCycle(
  accountId: string,
  opts?: { maxBatch?: number; ignorePause?: boolean }
): Promise<{ researched: number; sent: number; errors: string[] }> {
  await ensureOutreachSchema();
  const settings = await getOutreachSettings(accountId);
  if (!settings.enabled && !opts?.ignorePause) {
    return { researched: 0, sent: 0, errors: ['Auto-send is paused.'] };
  }

  const maxBatch = Math.min(20, Math.max(1, opts?.maxBatch ?? 5));
  let researched = 0;
  let sent = 0;
  const errors: string[] = [];

  // 1. Research up to maxBatch 'new' prospects
  const { rows: newRows } = await runServiceQuery<ProspectRow & Record<string, unknown>>(
    'worker',
    `SELECT * FROM public.outreach_prospects
     WHERE account_id = $1 AND status = 'new'
     ORDER BY created_at ASC LIMIT $2`,
    [accountId, maxBatch]
  );
  for (const r of newRows) {
    try {
      await runWithTenantScopeSafe({ accountId }, () => researchAndDraftProspect(accountId, r.id));
      researched++;
    } catch (err) {
      errors.push(`${r.company_name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. Auto-send up to maxBatch 'drafted' prospects within daily limits
  const { rows: draftedRows } = await runServiceQuery<ProspectRow & Record<string, unknown>>(
    'worker',
    `SELECT * FROM public.outreach_prospects
     WHERE account_id = $1 AND status = 'drafted'
     ORDER BY created_at ASC LIMIT $2`,
    [accountId, maxBatch]
  );
  for (const r of draftedRows) {
    const hasEmail = Boolean(r.email);
    const hasPhone = Boolean(r.phone);
    if (!hasEmail && !hasPhone) continue;
    const ch: 'email' | 'whatsapp' | 'both' = hasEmail && hasPhone ? 'both' : hasEmail ? 'email' : 'whatsapp';
    try {
      const res = await sendProspectOutreach(accountId, r.id, ch);
      if (res.sentChannels.length > 0) sent++;
      if (res.errors.length > 0) errors.push(`${r.company_name}: ${res.errors.join('; ')}`);
    } catch (err) {
      errors.push(`${r.company_name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  await runServiceQuery(
    'worker',
    `UPDATE public.outreach_settings SET
       last_run_at = now(),
       last_status = $2,
       last_error = $3,
       updated_at = now()
     WHERE account_id = $1`,
    [
      accountId,
      errors.length > 0 ? (sent > 0 || researched > 0 ? 'PARTIAL' : 'FAILED') : 'OK',
      errors.length > 0 ? errors.slice(0, 3).join(' | ').slice(0, 500) : null,
    ]
  );

  return { researched, sent, errors };
}

export async function runDueOutreachCycles(): Promise<{
  checked: number;
  researched: number;
  sent: number;
  errors: string[];
}> {
  await ensureOutreachSchema();
  const { rows } = await runServiceQuery<{ account_id: string }>(
    'worker',
    `SELECT account_id FROM public.outreach_settings WHERE enabled = true`
  );
  let researched = 0;
  let sent = 0;
  const errors: string[] = [];

  for (const row of rows) {
    try {
      const res = await runWithTenantScopeSafe({ accountId: row.account_id }, () =>
        runOutreachCycle(row.account_id, { maxBatch: 5 })
      );
      researched += res.researched;
      sent += res.sent;
      if (res.errors.length > 0) errors.push(...res.errors);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  return { checked: rows.length, researched, sent, errors };
}
