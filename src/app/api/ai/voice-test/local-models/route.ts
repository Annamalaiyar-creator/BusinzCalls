import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { localAiAllowed } from '@/lib/ai/providers/openai-compatible';

/**
 * GET /api/ai/voice-test/local-models  (agent+)
 *
 * Returns the real models installed in local Ollama when local AI is allowed
 * on this server. On hosted production servers without local Ollama, returns
 * `{ available: false, models: [] }` so the UI hides the local-model toggle.
 */
export async function GET() {
  try {
    await requireRole('agent');
    if (!localAiAllowed()) {
      return NextResponse.json({ available: false, models: [] });
    }

    const res = await fetch('http://127.0.0.1:11434/api/tags', {
      signal: AbortSignal.timeout(2500),
      cache: 'no-store',
    }).catch(() => null);

    if (!res?.ok) {
      return NextResponse.json({ available: false, models: [] });
    }

    const json = (await res.json().catch(() => ({}))) as {
      models?: { name?: string }[];
    };
    const models = (json.models ?? [])
      .map((m) => (m.name ?? '').trim())
      .filter(Boolean);

    return NextResponse.json({
      available: models.length > 0,
      models,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
