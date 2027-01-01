import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { performWhatsAppCallAction } from '@/lib/voice/whatsapp-calling';

export async function POST(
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
      const action = String(body.action ?? '').toLowerCase();
      if (!['accept', 'reject', 'terminate', 'transfer'].includes(action)) {
        return NextResponse.json(
          { error: 'Invalid action. Use accept, reject, terminate, or transfer.' },
          { status: 400 }
        );
      }
      const call = await performWhatsAppCallAction(
        accountId,
        id,
        action as 'accept' | 'reject' | 'terminate' | 'transfer',
        {
          sdp: typeof body.sdp === 'string' ? body.sdp : undefined,
          assignUserId:
            typeof body.assignUserId === 'string' ? body.assignUserId : null,
          note: typeof body.note === 'string' ? body.note : undefined,
        }
      );
      return NextResponse.json({ call });
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[voice/calls/action] failed:', message);
    if (message === 'Call not found.') {
      return NextResponse.json({ error: message }, { status: 404 });
    }
    return NextResponse.json({ error: message || 'Internal server error' }, { status: 400 });
  }
}
