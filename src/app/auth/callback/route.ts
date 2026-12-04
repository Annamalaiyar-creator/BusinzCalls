import { NextResponse } from 'next/server';
import { getActiveNativeSession } from '@/lib/auth/session';

export async function GET(request: Request) {
  const url = new URL(request.url);
  const next = url.searchParams.get('next');
  const safeNext = next && next.startsWith('/') && !next.startsWith('//') ? next : '/dashboard';

  const session = await getActiveNativeSession();
  if (session) {
    return NextResponse.redirect(new URL(safeNext, url.origin));
  }
  return NextResponse.redirect(new URL('/login', url.origin));
}
