import { NextResponse } from 'next/server';
import { retrieveKnowledge } from '@/lib/ai/knowledge';
import { latestUserMessage } from '@/lib/ai/query';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import {
  answerStream,
  readFacts,
  readMessages,
} from '@/lib/voice/answer-stream';
import { liveSession } from '@/lib/voice/live-session';

const t = getT('Api');

/** Answers are started early and sometimes dropped, so above the usual. */
const LIMIT = { limit: 120, windowMs: 60_000 };

/** POST (call token): answer with the local model, without sign-in checks. */
export async function POST(request: Request) {
  const started = performance.now();
  const session = liveSession(request);
  if (!session)
    return NextResponse.json({ code: 'call_expired' }, { status: 401 });
  const limit = checkRateLimit(`ai-voice-live:${session.userId}`, LIMIT);
  if (!limit.success) return rateLimitResponse(limit);

  const body = await request.json().catch(() => null);
  const messages = readMessages(body);
  if (!messages) {
    return NextResponse.json(
      { error: t('ai.sendMessageToTest') },
      { status: 400 }
    );
  }
  // Runs as the signed-in person, so row security still applies.
  const knowledge = session.hasKnowledge
    ? await retrieveKnowledge(
        await createClient(),
        session.accountId,
        session.config,
        latestUserMessage(messages)
      )
    : [];
  return answerStream({
    config: session.config,
    facts: readFacts(body),
    knowledge,
    messages,
    started,
    request,
  });
}
