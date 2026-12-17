import { NextResponse } from 'next/server';
import { toErrorResponse, withRole } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import { loadAiConfig } from '@/lib/ai/config';
import { localAiAllowed } from '@/lib/ai/providers/openai-compatible';
import { createLiveSession } from '@/lib/voice/live-session';
import { localTestConfig } from '@/lib/voice/local-model';

export async function POST() {
  try {
    return await withRole('agent', async ({ accountId, userId }) => {
      if (!localAiAllowed()) return NextResponse.json({ token: null });
      const [saved, chunkCount] = await Promise.all([
        loadAiConfig(accountId, { requireActive: false }).catch(() => null),
        query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM public.ai_knowledge_chunks WHERE account_id = $1`,
          [accountId]
        )
          .then((r) => Number(r.rows[0]?.cnt ?? 0))
          .catch(() => 1),
      ]);
      const config = localTestConfig(saved);
      const hasKnowledge = chunkCount > 0;
      const token = createLiveSession({
        userId,
        accountId,
        config,
        hasKnowledge,
      });
      return NextResponse.json(
        { token, has_facts: !!config.systemPrompt?.trim() || hasKnowledge },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
