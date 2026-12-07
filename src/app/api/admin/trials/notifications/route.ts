import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { requireSuperAdmin, toAdminErrorResponse } from '@/lib/admin/auth';
import { processTrialExpiryNotifications } from '@/lib/admin/trials';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';

function hasValidCronSecret(request: Request): boolean {
  const expected = process.env.AUTOMATION_CRON_SECRET;
  const supplied = request.headers.get('x-cron-secret') ?? '';
  if (!expected || !supplied) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: Request) {
  try {
    if (!hasValidCronSecret(request)) {
      if (!verifyCsrfOrigin(request)) {
        return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
      }
      await requireSuperAdmin();
    }
    const result = await processTrialExpiryNotifications();
    return NextResponse.json(result);
  } catch (err) {
    return toAdminErrorResponse(err);
  }
}
