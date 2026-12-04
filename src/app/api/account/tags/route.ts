import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { fetchAccountTags } from '@/lib/settings/account-catalog';

export async function GET() {
  try {
    const { accountId } = await getCurrentAccount();
    const tags = await fetchAccountTags(accountId);
    return NextResponse.json({ tags });
  } catch (error) {
    return toErrorResponse(error);
  }
}
