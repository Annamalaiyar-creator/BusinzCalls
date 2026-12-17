import { NextResponse } from 'next/server';
import {
  ForbiddenError,
  UnauthorizedError,
  toErrorResponse,
  withRole,
} from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import { normalizeStatus } from '@/lib/whatsapp/template-status-normalize';
import type { TemplateButton, TemplateSampleValues } from '@/types';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

/**
 * Sync message templates from Meta → local message_templates table.
 *
 * The local catalog stores Meta's status enum verbatim (APPROVED /
 * PENDING / REJECTED / PAUSED / DISABLED / IN_APPEAL / PENDING_DELETION)
 * so the edit / resubmit / delete flows can distinguish recoverable
 * states (PAUSED) from terminal ones (DISABLED) and so webhook events
 * land 1:1 without a translation table.
 *
 * Locally-created templates (no Meta counterpart) are NOT deleted —
 * they remain visible so the user can notice drift and clean up.
 */

import { getMetaGraphApiBase } from '@/lib/whatsapp/api-version';

interface MetaButton {
  type: string;
  text: string;
  url?: string;
  phone_number?: string;
  example?: string[] | string;
}

interface MetaTemplateComponent {
  type: string;
  text?: string;
  format?: string;
  buttons?: MetaButton[];
  example?: {
    header_text?: string[];
    header_handle?: string[];
    body_text?: string[][];
  };
}

interface MetaTemplate {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  components?: MetaTemplateComponent[];
  quality_score?: { score?: string } | string;
}

function normalizeCategory(
  meta: string
): 'Marketing' | 'Utility' | 'Authentication' {
  const upper = meta.toUpperCase();
  if (upper === 'UTILITY') return 'Utility';
  if (upper === 'AUTHENTICATION') return 'Authentication';
  return 'Marketing';
}

function normalizeQualityScore(
  raw: MetaTemplate['quality_score']
): 'GREEN' | 'YELLOW' | 'RED' | null {
  const score =
    typeof raw === 'string' ? raw : raw?.score ? String(raw.score) : null;
  if (!score) return null;
  const upper = score.toUpperCase();
  return upper === 'GREEN' || upper === 'YELLOW' || upper === 'RED'
    ? (upper as 'GREEN' | 'YELLOW' | 'RED')
    : null;
}

function parseButtons(metaButtons: MetaButton[] | undefined): TemplateButton[] {
  if (!metaButtons?.length) return [];
  const out: TemplateButton[] = [];
  for (const b of metaButtons) {
    switch (b.type?.toUpperCase()) {
      case 'QUICK_REPLY':
        out.push({ type: 'QUICK_REPLY', text: b.text });
        break;
      case 'URL':
        out.push({
          type: 'URL',
          text: b.text,
          url: b.url ?? '',
          example: Array.isArray(b.example) ? b.example[0] : b.example,
        });
        break;
      case 'PHONE_NUMBER':
        out.push({
          type: 'PHONE_NUMBER',
          text: b.text,
          phone_number: b.phone_number ?? '',
        });
        break;
      case 'COPY_CODE':
        out.push({
          type: 'COPY_CODE',
          text: b.text,
          example: Array.isArray(b.example)
            ? (b.example[0] ?? '')
            : (b.example ?? ''),
        });
        break;
      // OTP, FLOW, etc — out of scope for v1; drop silently.
    }
  }
  return out;
}

function extractSampleValues(
  body: MetaTemplateComponent | undefined,
  header: MetaTemplateComponent | undefined
): TemplateSampleValues | null {
  // Meta returns body_text as a 2D array — one row per example set.
  // We take the first row (most templates have exactly one).
  const bodySample = body?.example?.body_text?.[0];
  const headerSample = header?.example?.header_text;
  if (!bodySample?.length && !headerSample?.length) return null;
  const sv: TemplateSampleValues = {};
  if (bodySample?.length) sv.body = bodySample;
  if (headerSample?.length) sv.header = headerSample;
  return sv;
}

export async function POST() {
  try {
    // Syncing rewrites the account-wide template catalog, which is
    // settings-class data: `canEditSettings` and the message_templates
    // insert/update RLS policies (migration 017) both require 'admin'.
    // Resolving account_id off the profile only proved membership.
    return await withRole('admin', async ({ accountId, userId }) => {
    const limit = checkRateLimit(
      `whatsapp-admin:${userId}`,
      RATE_LIMITS.whatsappAdmin
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { rows: configs } = await query<{
      waba_id: string | null;
      access_token: string;
    }>(
      `SELECT waba_id, access_token
       FROM public.whatsapp_config
       WHERE account_id = $1
       ORDER BY is_default DESC, created_at ASC
       LIMIT 1`,
      [accountId]
    );
    const config = configs[0];

    if (!config) {
      return NextResponse.json(
        {
          error: t('common.whatsappNotConfiguredConnect'),
        },
        { status: 400 }
      );
    }

    if (!config.waba_id) {
      return NextResponse.json(
        {
          error: t('common.wabaIdMissing'),
        },
        { status: 400 }
      );
    }

    const accessToken = decrypt(config.access_token);

    const metaTemplates: MetaTemplate[] = [];
    let nextUrl: string | null =
      `${getMetaGraphApiBase()}/${config.waba_id}/message_templates?limit=100&fields=id,name,language,status,category,components,quality_score`;
    const PAGE_CAP = 20;
    let pageCount = 0;

    while (nextUrl && pageCount < PAGE_CAP) {
      pageCount++;
      const metaRes: Response = await fetch(nextUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (!metaRes.ok) {
        let metaErr = t('templates.metaApiStatus', { status: metaRes.status });
        try {
          const body = await metaRes.json();
          if (body?.error?.message) metaErr = body.error.message;
        } catch {
          // response wasn't JSON — keep the fallback
        }
        return NextResponse.json({ error: metaErr }, { status: 502 });
      }

      const metaBody: {
        data?: MetaTemplate[];
        paging?: { next?: string };
      } = await metaRes.json();
      if (metaBody.data) metaTemplates.push(...metaBody.data);
      nextUrl = metaBody.paging?.next ?? null;
    }

    let inserted = 0;
    let updated = 0;
    const errors: { name: string; language: string; message: string }[] = [];

    for (const t of metaTemplates) {
      const body = (t.components ?? []).find((c) => c.type === 'BODY');
      const header = (t.components ?? []).find((c) => c.type === 'HEADER');
      const footer = (t.components ?? []).find((c) => c.type === 'FOOTER');
      const buttons = (t.components ?? []).find((c) => c.type === 'BUTTONS');

      const parsedButtons = parseButtons(buttons?.buttons);
      const sampleValues = extractSampleValues(body, header);

      const headerFormat = header?.format?.toUpperCase();
      const headerType =
        headerFormat === 'TEXT' ||
        headerFormat === 'IMAGE' ||
        headerFormat === 'VIDEO' ||
        headerFormat === 'DOCUMENT'
          ? headerFormat.toLowerCase()
          : null;

      const nowIso = new Date().toISOString();
      const category = normalizeCategory(t.category);
      const headerContent = header?.text ?? null;
      const headerHandle = header?.example?.header_handle?.[0] ?? null;
      const bodyText = body?.text ?? '';
      const footerText = footer?.text ?? null;
      const buttonsJson = parsedButtons.length
        ? JSON.stringify(parsedButtons)
        : null;
      const sampleValuesJson = sampleValues
        ? JSON.stringify(sampleValues)
        : null;
      const status = normalizeStatus(t.status);
      const qualityScore = normalizeQualityScore(t.quality_score);

      let existingId: string | undefined;
      try {
        const { rows: matches } = await query<{ id: string }>(
          `SELECT id
           FROM public.message_templates
           WHERE account_id = $1 AND name = $2 AND language = $3
           ORDER BY updated_at DESC, id
           LIMIT 1`,
          [accountId, t.name, t.language]
        );
        existingId = matches[0]?.id;
      } catch (lookupErr) {
        errors.push({
          name: t.name,
          language: t.language,
          message:
            lookupErr instanceof Error
              ? lookupErr.message
              : String(lookupErr),
        });
        continue;
      }

      if (existingId) {
        try {
          await query(
            `UPDATE public.message_templates
             SET category = $1,
                 header_type = $2,
                 header_content = $3,
                 header_handle = $4,
                 body_text = $5,
                 footer_text = $6,
                 buttons = $7::jsonb,
                 sample_values = $8::jsonb,
                 status = $9,
                 meta_template_id = $10,
                 quality_score = $11,
                 updated_at = $12
             WHERE id = $13 AND account_id = $14`,
            [
              category,
              headerType,
              headerContent,
              headerHandle,
              bodyText,
              footerText,
              buttonsJson,
              sampleValuesJson,
              status,
              t.id,
              qualityScore,
              nowIso,
              existingId,
              accountId,
            ]
          );
          updated++;
        } catch (updErr) {
          errors.push({
            name: t.name,
            language: t.language,
            message:
              updErr instanceof Error ? updErr.message : String(updErr),
          });
        }
      } else {
        try {
          await query(
            `INSERT INTO public.message_templates
               (account_id, user_id, name, category, language, header_type, header_content, header_handle, body_text, footer_text, buttons, sample_values, status, meta_template_id, quality_score, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13, $14, $15, $16)`,
            [
              accountId,
              userId,
              t.name,
              category,
              t.language,
              headerType,
              headerContent,
              headerHandle,
              bodyText,
              footerText,
              buttonsJson,
              sampleValuesJson,
              status,
              t.id,
              qualityScore,
              nowIso,
            ]
          );
          inserted++;
        } catch (insErr) {
          errors.push({
            name: t.name,
            language: t.language,
            message:
              insErr instanceof Error ? insErr.message : String(insErr),
          });
        }
      }
    }

    return NextResponse.json({
      success: errors.length === 0,
      total: metaTemplates.length,
      inserted,
      updated,
      errors,
      truncated: pageCount >= PAGE_CAP && nextUrl !== null,
    });
    });
  } catch (error) {
    // Auth failures map to 401/403 rather than being folded into the
    // generic 500 below, which surfaces `error.message` as a sync failure.
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error);
    }
    console.error('Error syncing WhatsApp templates:', error);
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : t('templates.syncFailed'),
      },
      { status: 500 }
    );
  }
}
