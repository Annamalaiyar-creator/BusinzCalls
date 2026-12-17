import { NextResponse } from 'next/server';
import {
  ForbiddenError,
  UnauthorizedError,
  toErrorResponse,
  withRole,
} from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  deleteMessageTemplate,
  editMessageTemplate,
} from '@/lib/whatsapp/meta-api';
import {
  validateTemplatePayload,
  type TemplatePayload,
} from '@/lib/whatsapp/template-validators';
import { buildMetaTemplatePayload } from '@/lib/whatsapp/template-components';
import { ensureMediaHeaderHandle } from '@/lib/whatsapp/template-header-handle';
import { canEditTemplateCategory } from '@/lib/whatsapp/template-category-edit';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

/**
 * Per-template lifecycle endpoint.
 *
 * PATCH  — edit an existing Meta-side template (and re-submit). Used
 *          by the "Edit" action on APPROVED rows and the "Resubmit"
 *          action on REJECTED / PAUSED rows. Meta replaces components
 *          wholesale on edit and bumps status back to PENDING.
 *
 * DELETE — remove the template on Meta (when meta_template_id is set,
 *          scoped to a single language variant via hsm_id) AND drop
 *          the local row. Local-only rows skip the Meta call.
 *
 * Initial submission (DRAFT → PENDING) lives at the sibling
 * /submit endpoint — keep this route narrowly about lifecycle of
 * already-submitted templates.
 *
 * Both handlers require 'admin' (GHSA-m4fx-g6pr-hrw8): message
 * templates are settings-class data, and the Meta call happens before
 * the local mutation, so the admin-only message_templates_update /
 * _delete RLS policies were no backstop at all — a viewer or agent got
 * the remote edit or delete through and only the local write bounced.
 */

const EDITABLE_STATUSES = new Set(['APPROVED', 'REJECTED', 'PAUSED']);

// uuid v4 plus the looser shape Postgres gen_random_uuid emits.
// We don't need exhaustive RFC parsing — just enough to reject
// "../etc/passwd"-style payloads before they hit Supabase.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isDryRun(): boolean {
  return (
    process.env.WHATSAPP_TEMPLATES_DRY_RUN === 'true' ||
    process.env.WHATSAPP_TEMPLATES_DRY_RUN === '1'
  );
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json(
        { error: t('templates.invalidId') },
        { status: 400 }
      );
    }
    // Editing a template pushes a component replacement to Meta before
    // anything is written locally, so the role has to be checked here.
    return await withRole('admin', async ({ accountId, userId }) => {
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

    // RLS handles ownership, but we need the existing row to read
    // meta_template_id and status — fetch explicitly.
    const { rows: existingRows } = await query<{
      id: string;
      name: string;
      status: string;
      category: string;
      meta_template_id: string | null;
      language: string;
    }>(
      `SELECT id, name, status, category, meta_template_id, language
       FROM public.message_templates
       WHERE id = $1 AND account_id = $2
       LIMIT 1`,
      [id, accountId]
    );
    const existing = existingRows[0];
    if (!existing) {
      return NextResponse.json(
        { error: t('templates.notFound') },
        { status: 404 }
      );
    }

    if (!existing.meta_template_id) {
      return NextResponse.json(
        {
          error: t('templates.neverSubmitted'),
        },
        { status: 400 }
      );
    }

    if (!EDITABLE_STATUSES.has(existing.status)) {
      return NextResponse.json(
        {
          error: t('templates.statusNotEditable', {
            status: String(existing.status),
          }),
        },
        { status: 400 }
      );
    }

    if (payload.category === 'Authentication') {
      return NextResponse.json(
        {
          error: t('templates.authNotEditable'),
        },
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

    const categoryChanged = payload.category !== existing.category;
    if (categoryChanged && !canEditTemplateCategory(existing.status)) {
      return NextResponse.json(
        { error: t('templates.categoryLockedApproved') },
        { status: 400 }
      );
    }

    if (!isDryRun()) {
      const { rows: configs } = await query<{ access_token: string }>(
        `SELECT access_token
         FROM public.whatsapp_config
         WHERE account_id = $1
         ORDER BY is_default DESC, created_at ASC
         LIMIT 1`,
        [accountId]
      );
      const config = configs[0];
      if (!config) {
        return NextResponse.json(
          { error: t('common.whatsappNotConfiguredDot') },
          { status: 400 }
        );
      }
      const accessToken = decrypt(config.access_token);

      // Media headers (image/video/document) need a fresh Resumable-Upload
      // handle on every edit (Meta replaces components wholesale). Derive
      // from header_media_url.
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
        await editMessageTemplate({
          metaTemplateId: existing.meta_template_id,
          accessToken,
          components: metaPayload.components,
          category: categoryChanged ? metaPayload.category : undefined,
        });
      } catch (e) {
        const message =
          e instanceof Error ? e.message : t('templates.metaEditFailed');
        await query(
          `UPDATE public.message_templates
           SET submission_error = $1, last_submitted_at = $2
           WHERE id = $3 AND account_id = $4`,
          [message, new Date().toISOString(), id, accountId]
        );
        return NextResponse.json({ error: message }, { status: 502 });
      }
    }

    // Meta accepted the edit — status flips back to PENDING for review.
    let row: Record<string, unknown> | undefined;
    try {
      const { rows: updatedRows } = await query<Record<string, unknown>>(
        `UPDATE public.message_templates
         SET category = $1,
             header_type = $2,
             header_content = $3,
             header_media_url = $4,
             header_handle = $5,
             body_text = $6,
             footer_text = $7,
             buttons = $8::jsonb,
             sample_values = $9::jsonb,
             status = 'PENDING',
             submission_error = NULL,
             rejection_reason = NULL,
             last_submitted_at = $10,
             updated_at = NOW()
         WHERE id = $11 AND account_id = $12
         RETURNING *`,
        [
          payload.category,
          payload.header_type ?? null,
          payload.header_content ?? null,
          payload.header_media_url ?? null,
          payload.header_handle ?? null,
          payload.body_text,
          payload.footer_text ?? null,
          payload.buttons ? JSON.stringify(payload.buttons) : null,
          payload.sample_values ? JSON.stringify(payload.sample_values) : null,
          new Date().toISOString(),
          id,
          accountId,
        ]
      );
      row = updatedRows[0];
    } catch (updErr) {
      return NextResponse.json(
        {
          error: t('templates.editedSaveFailed', {
            message: updErr instanceof Error ? updErr.message : String(updErr),
          }),
        },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      template: row,
      dry_run: isDryRun(),
    });
    });
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error);
    }
    console.error('Error editing template:', error);
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : t('templates.editFailed'),
      },
      { status: 500 }
    );
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json(
        { error: t('templates.invalidId') },
        { status: 400 }
      );
    }
    // Deleting removes the template on Meta first; same reasoning as
    // the PATCH handler above.
    return await withRole('admin', async ({ accountId, userId }) => {
    const limit = checkRateLimit(
      `whatsapp-admin:${userId}`,
      RATE_LIMITS.whatsappAdmin
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { rows: existingRows } = await query<{
      id: string;
      name: string;
      meta_template_id: string | null;
    }>(
      `SELECT id, name, meta_template_id
       FROM public.message_templates
       WHERE id = $1 AND account_id = $2
       LIMIT 1`,
      [id, accountId]
    );
    const existing = existingRows[0];
    if (!existing) {
      return NextResponse.json(
        { error: t('templates.notFound') },
        { status: 404 }
      );
    }

    if (existing.meta_template_id && !isDryRun()) {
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
      if (!config || !config.waba_id) {
        return NextResponse.json(
          { error: t('templates.notConfiguredDelete') },
          { status: 400 }
        );
      }
      const accessToken = decrypt(config.access_token);
      try {
        await deleteMessageTemplate({
          wabaId: config.waba_id,
          accessToken,
          name: existing.name,
          metaTemplateId: existing.meta_template_id,
        });
      } catch (e) {
        const message =
          e instanceof Error ? e.message : t('templates.metaDeleteFailed');
        return NextResponse.json({ error: message }, { status: 502 });
      }
    }

    try {
      await query(
        `DELETE FROM public.message_templates WHERE id = $1 AND account_id = $2`,
        [id, accountId]
      );
    } catch (delErr) {
      return NextResponse.json(
        {
          error: t('templates.deletedLocalFailed', {
            message: delErr instanceof Error ? delErr.message : String(delErr),
          }),
        },
        { status: 500 }
      );
    }

    return NextResponse.json({ success: true, dry_run: isDryRun() });
    });
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error);
    }
    console.error('Error deleting template:', error);
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : t('templates.deleteFailed'),
      },
      { status: 500 }
    );
  }
}
