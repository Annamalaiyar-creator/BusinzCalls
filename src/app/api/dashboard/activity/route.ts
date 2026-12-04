import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { loadActivity } from '@/lib/dashboard/queries';

export async function GET(request: Request) {
  try {
    const { accountId } = await getCurrentAccount();
    const { searchParams } = new URL(request.url);
    const rawLimit = Number(searchParams.get('limit') || '50');
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100)
      : 50;
    const data = await loadActivity(accountId, limit);
    return NextResponse.json(data);
  } catch (error) {
    return toErrorResponse(error);
  }
}
