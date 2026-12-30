import { NextResponse } from 'next/server';
import { retrieveKnowledge } from '@/lib/ai/knowledge';
import { latestUserMessage } from '@/lib/ai/query';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import {
  answerStream,
  readCallerLanguage,
  readFacts,
  readMessages,
} from '@/lib/voice/answer-stream';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { liveSession } from '@/lib/voice/live-session';

const t = getT('Api');
const LIMIT = { limit: 120, windowMs: 60_000 };

export async function POST(request: Request) {
  const started = performance.now();
  const session = liveSession(request);
  if (!session)
    return NextResponse.json({ code: 'call_expired' }, { status: 401 });
  // Knowledge lookups read the account's rows, so they need its tenant scope.
  return runWithTenantScopeSafe(
    { accountId: session.accountId, userId: session.userId },
    () => reply(request, started, session)
  );
}

async function reply(
  request: Request,
  started: number,
  session: NonNullable<ReturnType<typeof liveSession>>
): Promise<Response> {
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

  const knowledge = session.hasKnowledge
    ? await retrieveKnowledge(
        session.accountId,
        session.config,
        latestUserMessage(messages)
      )
    : [];
  return answerStream({
    config: session.config,
    facts: readFacts(body),
    callerLanguage: readCallerLanguage(body),
    knowledge,
    messages,
    started,
    request,
  });
}
