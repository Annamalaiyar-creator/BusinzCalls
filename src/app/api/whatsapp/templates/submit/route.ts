import { NextResponse } from 'next/server';
import {
  ForbiddenError,
  UnauthorizedError,
  toErrorResponse,
  withRole,
} from '@/lib/auth/account';
import { assertCompanyOutboundAllowed } from '@/lib/entitlements/service';
import { query } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import { submitMessageTemplate } from '@/lib/whatsapp/meta-api';
import {
  validateTemplatePayload,
  type TemplatePayload,
} from '@/lib/whatsapp/template-validators';
import { buildMetaTemplatePayload } from '@/lib/whatsapp/template-components';
import { ensureMediaHeaderHandle } from '@/lib/whatsapp/template-header-handle';
import { normalizeStatus } from '@/lib/whatsapp/template-status-normalize';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

function buildTemplateRow(
  accountId: string,
  payload: TemplatePayload,
  extras: {
    status: 'DRAFT' | string;
    metaTemplateId: string | null;
    submissionError: string | null;
  }
) {
  return {
    account_id: accountId,
    name: payload.name,
    category: payload.category,
    language: payload.language,
    header_type: payload.header_type ?? null,
    header_content: payload.header_content ?? null,
    header_media_url: payload.header_media_url ?? null,
    header_handle: payload.header_handle ?? null,
    body_text: payload.body_text,
    footer_text: payload.footer_text ?? null,
    buttons: payload.buttons ?? null,
    sample_values: payload.sample_values ?? null,
    status: extras.status,
    meta_template_id: extras.metaTemplateId,
    submission_error: extras.submissionError,
    rejection_reason: null,
    last_submitted_at: new Date().toISOString(),
  };
}

type ExistingTemplate = {
  id: string;
  status: string | null;
  meta_template_id: string | null;
};

function isUnsubmittedDraft(existing: ExistingTemplate) {
  return (
    existing.meta_template_id === null &&
    (existing.status ?? 'DRAFT') === 'DRAFT'
  );
}

async function saveTemplateRow(
  existingDraftId: string | null,
  userId: string,
  row: ReturnType<typeof buildTemplateRow>
): Promise<{ data: Record<string, unknown> | null; error: { message: string } | null }> {
  try {
    if (existingDraftId) {
      const { rows } = await query<Record<string, unknown>>(
        `UPDATE public.message_templates
         SET name = $1, category = $2, language = $3,
             header_type = $4, header_content = $5, header_media_url = $6, header_handle = $7,
             body_text = $8, footer_text = $9, buttons = $10::jsonb, sample_values = $11::jsonb,
             status = $12, meta_template_id = $13, submission_error = $14,
             rejection_reason = $15, last_submitted_at = $16, updated_at = now()
         WHERE id = $17 AND account_id = $18 AND meta_template_id IS NULL
         RETURNING *`,
        [
          row.name,
          row.category,
          row.language,
          row.header_type,
          row.header_content,
          row.header_media_url,
          row.header_handle,
          row.body_text,
          row.footer_text,
          row.buttons ? JSON.stringify(row.buttons) : null,
          row.sample_values ? JSON.stringify(row.sample_values) : null,
          row.status,
          row.meta_template_id,
          row.submission_error,
          row.rejection_reason,
          row.last_submitted_at,
          existingDraftId,
          row.account_id,
        ]
      );
      return { data: rows[0] ?? null, error: null };
    }

    const { rows } = await query<Record<string, unknown>>(
      `INSERT INTO public.message_templates (
         account_id, user_id, name, category, language,
         header_type, header_content, header_media_url, header_handle,
         body_text, footer_text, buttons, sample_values,
         status, meta_template_id, submission_error, rejection_reason, last_submitted_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, $11, $12::jsonb, $13::jsonb,
         $14, $15, $16, $17, $18
       )
       RETURNING *`,
      [
        row.account_id,
        userId,
        row.name,
        row.category,
        row.language,
        row.header_type,
        row.header_content,
        row.header_media_url,
        row.header_handle,
        row.body_text,
        row.footer_text,
        row.buttons ? JSON.stringify(row.buttons) : null,
        row.sample_values ? JSON.stringify(row.sample_values) : null,
        row.status,
        row.meta_template_id,
        row.submission_error,
        row.rejection_reason,
        row.last_submitted_at,
      ]
    );
    return { data: rows[0] ?? null, error: null };
  } catch (err) {
    return {
      data: null,
      error: { message: err instanceof Error ? err.message : String(err) },
    };
  }
}

export async function POST(request: Request) {
  try {
    return await withRole('admin', async ({ accountId, userId }) => {
    await assertCompanyOutboundAllowed(accountId);

    const limit = checkRateLimit(
      `whatsapp-admin:${userId}`,
      RATE_LIMITS.whatsappAdmin
    );
    if (!limit.success) return rateLimitResponse(limit);

    let payload: TemplatePayload;
    try {
      payload = (await request.json()) as TemplatePayload;
    } catch {
      return NextResponse.json(
        { error: t('templates.invalidJsonBody') },
        { status: 400 }
      );
    }

    if (payload.category === 'Authentication') {
      return NextResponse.json(
        { error: t('templates.authNotSupported') },
        { status: 400 }
      );
    }

    try {
      validateTemplatePayload(payload);
    } catch (e) {
      return NextResponse.json(
        {
          error:
            e instanceof Error ? e.message : t('templates.validationFailed'),
        },
        { status: 400 }
      );
    }

    let existing: ExistingTemplate | undefined;
    try {
      const res = await query<ExistingTemplate>(
        `SELECT id, status, meta_template_id
         FROM public.message_templates
         WHERE account_id = $1 AND name = $2 AND language = $3
         LIMIT 1`,
        [accountId, payload.name, payload.language]
      );
      existing = res.rows[0];
    } catch {
      return NextResponse.json(
        { error: t('templates.submitFailed') },
        { status: 500 }
      );
    }

    if (existing && !isUnsubmittedDraft(existing)) {
      return NextResponse.json(
        {
          error: t('templates.alreadyExists', {
            name: payload.name,
            language: payload.language,
          }),
        },
        { status: 409 }
      );
    }
    const existingDraftId = existing?.id ?? null;

    const dryRun =
      process.env.WHATSAPP_TEMPLATES_DRY_RUN === 'true' ||
      process.env.WHATSAPP_TEMPLATES_DRY_RUN === '1';

    let metaTemplateId: string;
    let metaStatus: string;

    if (dryRun) {
      metaTemplateId = `dry-run-${crypto.randomUUID()}`;
      metaStatus = 'PENDING';
    } else {
      const { rows: configRows } = await query<{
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
      const config = configRows[0];
      if (!config) {
        return NextResponse.json(
          { error: t('common.whatsappNotConfiguredConnect') },
          { status: 400 }
        );
      }
      if (!config.waba_id) {
        return NextResponse.json(
          { error: t('common.wabaIdMissing') },
          { status: 400 }
        );
      }

      const accessToken = decrypt(config.access_token);

      try {
        await ensureMediaHeaderHandle(payload, accessToken);
      } catch (e) {
        return NextResponse.json(
          {
            error:
              e instanceof Error
                ? e.message
                : t('templates.headerUploadFailed'),
          },
          { status: 400 }
        );
      }

      const metaPayload = buildMetaTemplatePayload(payload);
      try {
        const meta = await submitMessageTemplate({
          wabaId: config.waba_id,
          accessToken,
          payload: metaPayload,
        });
        metaTemplateId = meta.id;
        metaStatus = meta.status;
      } catch (e) {
        const message =
          e instanceof Error ? e.message : t('templates.metaSubmitFailed');
        await saveTemplateRow(
          existingDraftId,
          userId,
          buildTemplateRow(accountId, payload, {
            status: 'DRAFT',
            metaTemplateId: null,
            submissionError: message,
          })
        );
        const isRateLimit = /\b429\b/.test(message);
        return NextResponse.json(
          { error: isRateLimit ? t('templates.rateLimit') : message },
          { status: isRateLimit ? 429 : 502 }
        );
      }
    }

    const { data: row, error: saveErr } = await saveTemplateRow(
      existingDraftId,
      userId,
      buildTemplateRow(accountId, payload, {
        status: normalizeStatus(metaStatus),
        metaTemplateId,
        submissionError: null,
      })
    );

    if (saveErr) {
      return NextResponse.json(
        {
          error: t('templates.submittedSaveFailed', {
            message: saveErr.message,
          }),
          meta_template_id: metaTemplateId,
        },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      template: row,
      dry_run: dryRun,
    });
    });
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error);
    }
    console.error('Error submitting template:', error);
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : t('templates.submitFailed'),
      },
      { status: 500 }
    );
  }
}
