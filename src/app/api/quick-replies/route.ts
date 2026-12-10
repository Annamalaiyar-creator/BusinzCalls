import { NextResponse } from 'next/server';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { validateInteractivePayload } from '@/lib/whatsapp/interactive';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function GET() {
  try {
    const { accountId } = await getCurrentAccount();
    return await runWithTenantScopeSafe({ accountId }, async () => {
      const { rows } = await query(
        `SELECT * FROM public.quick_replies
         WHERE account_id = $1
         ORDER BY created_at DESC`,
        [accountId]
      );
      return NextResponse.json({ quick_replies: rows });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  let ctx;
  try {
    ctx = await requireRole('agent');
  } catch (err) {
    return toErrorResponse(err);
  }

  const body = await request.json().catch(() => null);
  if (!body)
    return NextResponse.json(
      { error: t('common.invalidJson') },
      { status: 400 }
    );

  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const kind = body.kind === 'interactive' ? 'interactive' : 'text';
  if (!title) {
    return NextResponse.json(
      { error: t('quickReplies.titleRequired') },
      { status: 400 }
    );
  }

  let content_text: string | null = null;
  let interactive_payload: unknown = null;

  if (kind === 'interactive') {
    const result = validateInteractivePayload(body.interactive_payload);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    interactive_payload = body.interactive_payload;
  } else {
    const text = typeof body.content_text === 'string' ? body.content_text : '';
    if (!text.trim()) {
      return NextResponse.json(
        { error: t('quickReplies.contentTextRequired') },
        { status: 400 }
      );
    }
    content_text = text;
  }

  try {
    const { rows } = await query(
      `INSERT INTO public.quick_replies (
         account_id, user_id, title, kind, content_text, interactive_payload
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       RETURNING *`,
      [
        ctx.accountId,
        ctx.userId,
        title,
        kind,
        content_text,
        interactive_payload ? JSON.stringify(interactive_payload) : null,
      ]
    );
    return NextResponse.json({ quick_reply: rows[0] }, { status: 201 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}
