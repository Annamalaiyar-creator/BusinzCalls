import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { updateContactCallPreferences } from '@/lib/voice/whatsapp-calling';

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
      const prefs = await updateContactCallPreferences(accountId, id, {
        doNotCall: typeof body.doNotCall === 'boolean' ? body.doNotCall : undefined,
        isVip: typeof body.isVip === 'boolean' ? body.isVip : undefined,
      });
      return NextResponse.json({ preferences: prefs });
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === 'Contact not found.') {
      return NextResponse.json({ error: message }, { status: 404 });
    }
    return toErrorResponse(err);
  }
}
