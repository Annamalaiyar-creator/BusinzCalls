import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { getVoiceCallById } from '@/lib/voice/whatsapp-calling';
import { query } from '@/lib/db/pool';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    return await withRole('agent', async ({ accountId }) => {
      const call = await getVoiceCallById(accountId, id);
      if (!call) {
        return NextResponse.json({ error: 'Call not found.' }, { status: 404 });
      }
      return NextResponse.json({ call });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { id } = await context.params;
    return await withRole('agent', async ({ accountId }) => {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      await query(
        `UPDATE public.voice_calls
         SET transcript = COALESCE($3, transcript),
             summary = COALESCE($4, summary),
             recording_url = COALESCE($5, recording_url)
         WHERE id = $1 AND account_id = $2`,
        [
          id,
          accountId,
          typeof body.transcript === 'string' ? body.transcript : null,
          typeof body.summary === 'string' ? body.summary : null,
          typeof body.recordingUrl === 'string' ? body.recordingUrl : null,
        ]
      );
      const call = await getVoiceCallById(accountId, id);
      if (!call) {
        return NextResponse.json({ error: 'Call not found.' }, { status: 404 });
      }
      return NextResponse.json({ call });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
