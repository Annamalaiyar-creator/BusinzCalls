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

export async function GET() {
  try {
    return await withAccountContext(async ({ accountId }) => {
    try {
      const { rows } = await query(
        `SELECT id, title, updated_at
         FROM public.ai_knowledge_documents
         WHERE account_id = $1
         ORDER BY updated_at DESC`,
        [accountId]
      );
      return NextResponse.json({ documents: rows });
    } catch (error) {
      console.error('[ai/knowledge GET] error:', error);
      return NextResponse.json(
        { error: t('ai.knowledge.loadKbFailed') },
        { status: 500 }
      );
    }
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    return await withRole('admin', async ({ accountId, userId }) => {
    const limit = checkRateLimit(`ai-kb:${userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => null);
    const title = typeof body?.title === 'string' ? body.title.trim() : '';
    const content =
      typeof body?.content === 'string' ? body.content.trim() : '';
    if (!title || !content) {
      return NextResponse.json(
        { error: t('ai.knowledge.titleContentRequired') },
        { status: 400 }
      );
    }

    let doc: { id: string } | undefined;
    try {
      const res = await query<{ id: string }>(
        `INSERT INTO public.ai_knowledge_documents (account_id, created_by, title, content)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [accountId, userId, title, content]
      );
      doc = res.rows[0];
    } catch (error) {
      console.error('[ai/knowledge POST] insert error:', error);
      return NextResponse.json(
        { error: t('ai.knowledge.saveDocFailed') },
        { status: 500 }
      );
    }
    if (!doc) {
      return NextResponse.json(
        { error: t('ai.knowledge.saveDocFailed') },
        { status: 500 }
      );
    }

    const { key: embeddingsApiKey, corrupt } = await loadEmbeddingsKey(
      accountId
    );
    let ingest: IngestResult;
    try {
      ingest = await ingestDocument(
        accountId,
        { embeddingsApiKey },
        doc.id,
        content
      );
    } catch (err) {
      const message =
        err instanceof AiError ? err.message : t('ai.knowledge.indexingFailed');
      console.error('[ai/knowledge POST] ingest error:', err);
      return NextResponse.json(
        {
          success: true,
          id: doc.id,
          warning: t('ai.knowledge.savedNotIndexed', { message }),
        },
        { status: 201 }
      );
    }

    const warning = corrupt
      ? t('ai.knowledge.savedKeyCorrupt')
      : ingest.keywordOnly
        ? t('ai.knowledge.savedEmbeddingFailed')
        : undefined;

    return NextResponse.json(
      { success: true, id: doc.id, ...(warning ? { warning } : {}) },
      { status: 201 }
    );
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
