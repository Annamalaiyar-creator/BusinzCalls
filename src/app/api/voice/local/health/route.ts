import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';

// GET /api/voice/local/health
// Reports whether the self-hosted Piper TTS + faster-whisper service is online.
export async function GET() {
  try {
    return await withRole('agent', async () => {
      const baseUrl = (process.env.LOCAL_VOICE_URL || '').trim().replace(/\/+$/, '');
      if (!baseUrl) {
        return NextResponse.json({ ok: false, configured: false });
      }
      try {
        const res = await fetch(`${baseUrl}/health`, {
          cache: 'no-store',
          signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) {
          return NextResponse.json({ ok: false, configured: true, status: res.status });
        }
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        return NextResponse.json({ ...data, ok: true, configured: true });
      } catch {
        return NextResponse.json({ ok: false, configured: true, error: 'Unreachable' });
      }
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
