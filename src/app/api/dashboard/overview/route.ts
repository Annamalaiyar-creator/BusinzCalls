import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { loadOverview, parseOverviewRange } from '@/lib/dashboard/overview';
import {
  assertUserCanAccessConnection,
  isAdminRole,
} from '@/lib/whatsapp/connections';

export async function GET(request: Request) {
  try {
    const { accountId, userId, role } = await getCurrentAccount();
    const { searchParams } = new URL(request.url);
    const range = parseOverviewRange(searchParams.get('range'));
    const tz = searchParams.get('tz') || 'UTC';
    const whatsappConfigId =
      searchParams.get('whatsapp_config_id')?.trim() || null;

    if (whatsappConfigId && !isAdminRole(role)) {
      await assertUserCanAccessConnection({
        accountId,
        userId,
        role,
        whatsappConfigId,
      });
    }

    const data = await loadOverview(accountId, range, tz, whatsappConfigId);
    return NextResponse.json(data);
  } catch (error) {
    return toErrorResponse(error);
  }
}
