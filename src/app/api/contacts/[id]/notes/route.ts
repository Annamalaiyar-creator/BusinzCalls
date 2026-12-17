import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    return await withRole('agent', async ({ accountId, userId }) => {
      const { id } = await context.params;
      const body = await request.json().catch(() => null);
      const noteText =
        typeof body?.note_text === 'string' ? body.note_text.trim() : '';

      if (!noteText) {
        return NextResponse.json({ error: 'Note text is required' }, { status: 400 });
      }

      const { rows } = await query(
        `INSERT INTO public.contact_notes (account_id, contact_id, user_id, note_text)
         VALUES ($1, $2, $3, $4)
         RETURNING *`,
        [accountId, id, userId, noteText]
      );

      return NextResponse.json({ note: rows[0] }, { status: 201 });
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    return await withRole('agent', async ({ accountId }) => {
      const { id } = await context.params;
      const noteId = new URL(request.url).searchParams.get('noteId');
      if (!noteId) {
        return NextResponse.json({ error: 'noteId is required' }, { status: 400 });
      }

      await query(
        `DELETE FROM public.contact_notes
         WHERE id = $1 AND contact_id = $2 AND account_id = $3`,
        [noteId, id, accountId]
      );
      return NextResponse.json({ success: true });
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
