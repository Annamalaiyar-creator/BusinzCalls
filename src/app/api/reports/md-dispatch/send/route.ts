import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { sendMdDispatchReportNow } from '@/lib/reports/md-dispatch-service';

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('admin', async ({ accountId }) => {
      const body = (await request.json().catch(() => null)) as {
        phones?: unknown;
      } | null;

      const overridePhones = Array.isArray(body?.phones)
        ? body.phones.filter((p): p is string => typeof p === 'string')
        : typeof body?.phones === 'string'
          ? body.phones.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;

      const result = await sendMdDispatchReportNow(accountId, {
        overridePhones,
        markDailySent: false,
      });

      return NextResponse.json(result);
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
