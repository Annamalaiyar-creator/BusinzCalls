import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { loadOverview, parseOverviewRange } from '@/lib/dashboard/overview';

export async function GET(request: Request) {
  try {
    const { accountId } = await getCurrentAccount();
    const { searchParams } = new URL(request.url);
    const range = parseOverviewRange(searchParams.get('range'));
    const tz = searchParams.get('tz') || 'UTC';
    const data = await loadOverview(accountId, range, tz);
    return NextResponse.json(data);
  } catch (error) {
    return toErrorResponse(error);
  }
}
