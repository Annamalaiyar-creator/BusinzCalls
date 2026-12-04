import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { fetchAccountTemplates } from '@/lib/settings/account-catalog';

export async function GET() {
  try {
    const { accountId } = await getCurrentAccount();
    const templates = await fetchAccountTemplates(accountId);
    return NextResponse.json({ templates });
  } catch (error) {
    return toErrorResponse(error);
  }
}
