import { NextResponse } from 'next/server';
import { liveSession } from '@/lib/voice/live-session';
import { speechResponse } from '@/lib/voice/speech-response';

/** POST (call token): one sentence as audio, without sign-in checks. */
export async function POST(request: Request) {
  const session = liveSession(request);
  if (!session)
    return NextResponse.json({ code: 'call_expired' }, { status: 401 });
  return speechResponse(request, session.userId);
}
