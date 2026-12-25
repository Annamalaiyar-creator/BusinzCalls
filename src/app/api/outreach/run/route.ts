import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { runOutreachCycle } from '@/lib/outreach/service';

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('admin', async ({ accountId }) => {
      const body = (await request.json().catch(() => null)) as {
        maxBatch?: number;
      } | null;
      const result = await runOutreachCycle(accountId, {
        maxBatch: typeof body?.maxBatch === 'number' ? body.maxBatch : 5,
        ignorePause: true,
      });
      return NextResponse.json(result);
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
