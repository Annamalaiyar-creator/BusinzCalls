import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import { isUuid } from '@/lib/api/v1/pagination';
import {
  resolveQuickReplyPatch,
  type StoredQuickReply,
} from '@/lib/quick-replies/patch';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

function notFound() {
  return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    return await withRole('agent', async (ctx) => {
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return NextResponse.json(
          { error: t('common.invalidJson') },
          { status: 400 }
        );
      }
      if (!isUuid(id)) return notFound();

      let stored: StoredQuickReply | undefined;
      try {
        const res = await query<StoredQuickReply>(
          `SELECT kind, content_text, interactive_payload
           FROM public.quick_replies
           WHERE id = $1 AND account_id = $2
           LIMIT 1`,
          [id, ctx.accountId]
        );
        stored = res.rows[0];
      } catch (loadError) {
        return NextResponse.json(
          {
            error:
              loadError instanceof Error ? loadError.message : String(loadError),
          },
          { status: 500 }
        );
      }
      if (!stored) return notFound();

      const patch = resolveQuickReplyPatch(body, stored);
      if (!patch.ok)
        return NextResponse.json({ error: patch.error }, { status: 400 });

      const entries = Object.entries(patch.update);
      if (entries.length === 0) {
        return NextResponse.json({ ok: true });
      }

      const setClauses = ['updated_at = now()'];
      const values: unknown[] = [];
      for (const [k, v] of entries) {
        if (k === 'interactive_payload') {
          values.push(v ? JSON.stringify(v) : null);
          setClauses.push(`${k} = $${values.length}::jsonb`);
        } else {
          values.push(v);
          setClauses.push(`${k} = $${values.length}`);
        }
      }
      values.push(id, ctx.accountId);

      try {
        await query(
          `UPDATE public.quick_replies
           SET ${setClauses.join(', ')}
           WHERE id = $${values.length - 1} AND account_id = $${values.length}`,
          values
        );
        return NextResponse.json({ ok: true });
      } catch (error) {
        return NextResponse.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 }
        );
      }
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    return await withRole('agent', async (ctx) => {
      if (!isUuid(id)) return notFound();

      try {
        const res = await query<{ id: string }>(
          `DELETE FROM public.quick_replies
           WHERE id = $1 AND account_id = $2
           RETURNING id`,
          [id, ctx.accountId]
        );
        if (res.rows.length === 0) return notFound();
        return NextResponse.json({ ok: true });
      } catch (error) {
        return NextResponse.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 }
        );
      }
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
