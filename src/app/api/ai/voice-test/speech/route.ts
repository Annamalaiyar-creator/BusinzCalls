import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { speechResponse } from '@/lib/voice/speech-response';
import {
  ensureVoiceServer,
  naturalVoiceInstalled,
} from '@/lib/voice/voice-server';

/** GET (agent+): whether natural voices are ready here. Warms them up. */
export async function GET() {
  try {
    await requireRole('agent');
    if (!naturalVoiceInstalled())
      return NextResponse.json({ available: false });
    const available = await ensureVoiceServer().then(
      () => true,
      (err) => {
        console.error('[ai/voice-test/speech] start error:', err);
        return false;
      }
    );
    return NextResponse.json({ available });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/** POST (agent+): one sentence as audio, made on this machine. */
export async function POST(request: Request) {
  try {
    const { userId } = await requireRole('agent');
    return await speechResponse(request, userId);
  } catch (err) {
    return toErrorResponse(err);
  }
}
