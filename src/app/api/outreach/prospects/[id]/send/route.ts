import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { sendProspectOutreach } from '@/lib/outreach/service';

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { id } = await context.params;
    return await withRole('admin', async ({ accountId }) => {
      const body = (await request.json().catch(() => null)) as {
        channel?: 'email' | 'whatsapp' | 'both';
      } | null;
      const channel =
        body?.channel === 'email' || body?.channel === 'whatsapp' || body?.channel === 'both'
          ? body.channel
          : 'both';
      try {
        const result = await sendProspectOutreach(accountId, id, channel);
        return NextResponse.json(result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Send failed';
        return NextResponse.json({ error: msg }, { status: 400 });
      }
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
