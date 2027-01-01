import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { sendWhatsAppCallPermissionRequest } from '@/lib/voice/whatsapp-calling';

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('agent', async ({ accountId, userId }) => {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const contactId = typeof body.contactId === 'string' ? body.contactId.trim() : '';
      if (!contactId) {
        return NextResponse.json({ error: 'contactId is required.' }, { status: 400 });
      }
      const result = await sendWhatsAppCallPermissionRequest(accountId, contactId, {
        initiatedBy: userId,
        whatsappConfigId:
          typeof body.whatsappConfigId === 'string' ? body.whatsappConfigId : undefined,
        bodyText: typeof body.bodyText === 'string' ? body.bodyText : undefined,
      });
      return NextResponse.json(result);
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[voice/permission] failed:', message);
    if (
      message.includes('Do not call') ||
      message.includes('Weekly limit') ||
      message.includes('valid international') ||
      message.includes('Contact not found') ||
      message.includes('Meta call permission') ||
      message.includes('No connected WhatsApp') ||
      message.includes('call_permission')
    ) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    return NextResponse.json({ error: message || 'Internal server error' }, { status: 500 });
  }
}
