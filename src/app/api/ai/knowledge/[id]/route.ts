import { NextResponse } from 'next/server';
import {
  toErrorResponse,
  withAccountContext,
  withRole,
} from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { loadEmbeddingsKey } from '@/lib/ai/config';
import { ingestDocument, type IngestResult } from '@/lib/ai/knowledge';
import { AiError } from '@/lib/ai/types';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    return await withAccountContext(async ({ accountId }) => {
    const { id } = await params;
    let data: Record<string, unknown> | undefined;
    try {
      const res = await query<Record<string, unknown>>(
        `SELECT id, title, content, updated_at
         FROM public.ai_knowledge_documents
         WHERE account_id = $1 AND id = $2
         LIMIT 1`,
        [accountId, id]
      );
      data = res.rows[0];
    } catch (error) {
      console.error('[ai/knowledge/[id] GET] error:', error);
      return NextResponse.json(
        { error: t('ai.knowledge.loadDocFailed') },
        { status: 500 }
      );
    }
    if (!data)
      return NextResponse.json(
        { error: t('common.notFound') },
        { status: 404 }
      );
    return NextResponse.json(data);
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    return await withRole('admin', async ({ accountId, userId }) => {
    const limit = checkRateLimit(`ai-kb:${userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;
    const body = await request.json().catch(() => null);
    const title =
      typeof body?.title === 'string' ? body.title.trim() : undefined;
    const content =
      typeof body?.content === 'string' ? body.content.trim() : undefined;
    if (title === undefined && content === undefined) {
      return NextResponse.json(
        { error: t('ai.knowledge.nothingToUpdate') },
        { status: 400 }
      );
    }
    if (title !== undefined && !title) {
      return NextResponse.json(
        { error: t('common.titleEmpty') },
        { status: 400 }
      );
    }
    if (content !== undefined && !content) {
      return NextResponse.json(
        { error: t('ai.knowledge.contentEmpty') },
        { status: 400 }
      );
    }

    const setClauses = ['updated_at = now()'];
    const values: unknown[] = [];
    if (title !== undefined) {
      values.push(title);
      setClauses.push(`title = $${values.length}`);
    }
    if (content !== undefined) {
      values.push(content);
      setClauses.push(`content = $${values.length}`);
    }
    values.push(accountId, id);

    let updated: { id: string } | undefined;
    try {
      const res = await query<{ id: string }>(
        `UPDATE public.ai_knowledge_documents
         SET ${setClauses.join(', ')}
         WHERE account_id = $${values.length - 1} AND id = $${values.length}
         RETURNING id`,
        values
      );
      updated = res.rows[0];
    } catch (error) {
      console.error('[ai/knowledge/[id] PATCH] error:', error);
      return NextResponse.json(
        { error: t('ai.knowledge.updateDocFailed') },
        { status: 500 }
      );
    }
    if (!updated)
      return NextResponse.json(
        { error: t('common.notFound') },
        { status: 404 }
      );

    if (content !== undefined) {
      const { key: embeddingsApiKey, corrupt } = await loadEmbeddingsKey(
        accountId
      );
      let ingest: IngestResult;
      try {
        ingest = await ingestDocument(
          accountId,
          { embeddingsApiKey },
          id,
          content
        );
      } catch (err) {
        const message =
          err instanceof AiError
            ? err.message
            : t('ai.knowledge.indexingFailed');
        console.error('[ai/knowledge/[id] PATCH] ingest error:', err);
        return NextResponse.json(
          {
            success: true,
            warning: t('ai.knowledge.updatedNotIndexed', { message }),
          },
          { status: 200 }
        );
      }
      if (ingest.keywordOnly) {
        const message =
          ingest.embedError instanceof AiError
            ? ingest.embedError.message
            : t('ai.knowledge.indexingFailed');
        console.error(
          '[ai/knowledge/[id] PATCH] embedding error:',
          ingest.embedError
        );
        return NextResponse.json({
          success: true,
          keyword_only: true,
          warning: t('ai.knowledge.updatedIndexFailed', { message }),
        });
      }
      if (corrupt) {
        return NextResponse.json({
          success: true,
          warning: t('ai.knowledge.updatedKeywordOnly'),
        });
      }
    }

    return NextResponse.json({ success: true });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    return await withRole('admin', async ({ accountId }) => {
    const { id } = await params;
    try {
      await query(
        `DELETE FROM public.ai_knowledge_documents WHERE account_id = $1 AND id = $2`,
        [accountId, id]
      );
      return NextResponse.json({ success: true });
    } catch (error) {
      console.error('[ai/knowledge/[id] DELETE] error:', error);
      return NextResponse.json(
        { error: t('ai.knowledge.deleteDocFailed') },
        { status: 500 }
      );
    }
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
