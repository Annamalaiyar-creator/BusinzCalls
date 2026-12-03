import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { loadAiConfig } from '@/lib/ai/config';
import { localAiAllowed } from '@/lib/ai/providers/openai-compatible';
import { createLiveSession } from '@/lib/voice/live-session';
import { localTestConfig } from '@/lib/voice/local-model';

/** POST (agent+): do the sign-in and setup checks once, for a whole call. */
export async function POST() {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    if (!localAiAllowed()) return NextResponse.json({ token: null });
    const [saved, chunks] = await Promise.all([
      loadAiConfig(supabase, accountId, { requireActive: false }).catch(
        () => null
      ),
      supabase
        .from('ai_knowledge_chunks')
        .select('id', { count: 'exact', head: true })
        .eq('account_id', accountId),
    ]);
    const config = localTestConfig(saved);
    // When unsure, look it up for each question.
    const hasKnowledge = !!chunks.error || (chunks.count ?? 0) > 0;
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
  } catch (err) {
    return toErrorResponse(err);
  }
}
