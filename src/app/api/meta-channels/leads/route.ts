import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { listMetaLeadEvents } from '@/lib/meta-channels/service';

export async function GET() {
  try {
    return await withRole('admin', async ({ accountId }) => {
      const leads = await listMetaLeadEvents(accountId);
      return NextResponse.json({ leads });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
