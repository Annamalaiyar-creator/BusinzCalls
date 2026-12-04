import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { findExistingContact } from '@/lib/contacts/dedupe';

export async function GET(request: Request) {
  try {
    const { accountId } = await getCurrentAccount();
    const { searchParams } = new URL(request.url);
    const phone = searchParams.get('phone') ?? '';
    const contact = phone.trim()
      ? await findExistingContact(accountId, phone)
      : null;
    return NextResponse.json({ contact });
  } catch (error) {
    return toErrorResponse(error);
  }
}
