import { createSpeechFilter } from '@/lib/ai/speech-filter';
import { streamReply } from '@/lib/ai/stream';
import { AiError, type AiConfig, type ChatMessage } from '@/lib/ai/types';
import { getT } from '@/lib/i18n/translate';
import { isLocalTestModel } from './local-model';
import { phonePrompt } from './phone-prompt';
import type { VoiceTestEvent } from './voice-test';

const t = getT('Api');

const MAX_TURNS = 20;
const MAX_CHARS = 2000;

const MAX_FACTS_CHARS = 6000;
/** Enough for natural wording; more makes a small model invent things. */
const LOCAL_TEMPERATURE = 0.1;

/** Business details typed into Voice test, from a request body. */
export function readFacts(body: unknown): string {
  const raw = (body as { business_info?: unknown } | null)?.business_info;
  return typeof raw === 'string' ? raw.trim().slice(0, MAX_FACTS_CHARS) : '';
}

/** The caller's language, named for the prompt, if the browser detected one. */
export function readCallerLanguage(body: unknown): string | null {
  const raw = (body as { caller_language?: unknown } | null)?.caller_language;
  if (typeof raw !== 'string') return null;
  const name = raw.trim().slice(0, 40);
  return /^[\p{L} ]+$/u.test(name) ? name : null;
}

/** The usable messages in a request body, or null without a question. */
export function readMessages(body: unknown): ChatMessage[] | null {
  const raw = (body as { messages?: unknown } | null)?.messages;
  const messages = (Array.isArray(raw) ? (raw as unknown[]) : [])
    .filter(
      (m): m is ChatMessage =>
        !!m &&
        typeof m === 'object' &&
        ((m as ChatMessage).role === 'user' ||
          (m as ChatMessage).role === 'assistant') &&
        typeof (m as ChatMessage).content === 'string' &&
        (m as ChatMessage).content.trim().length > 0
    )
    .slice(-MAX_TURNS)
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_CHARS) }));
  return messages.at(-1)?.role === 'user' ? messages : null;
}

/** The spoken reply as newline-delimited JSON, as it is generated. */
export function answerStream(args: {
  config: AiConfig;
  /** Business details typed into Voice test. */
  facts: string;
  /** Named language the caller is speaking, when known. */
  callerLanguage?: string | null;
  knowledge: string[];
  messages: ChatMessage[];
  started: number;
  request: Request;
}): Response {
  const { config, facts, knowledge, messages, started, request } = args;
  const callerLanguage = args.callerLanguage ?? null;
  const elapsed = () => Math.round(performance.now() - started);
  const preparedMs = elapsed();
  const systemPrompt = phonePrompt(
    [config.systemPrompt ?? '', facts, ...knowledge].filter(Boolean),
    undefined,
    callerLanguage
  );

  const abort = new AbortController();
  request.signal.addEventListener('abort', () => abort.abort());
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: VoiceTestEvent) =>
        controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      const filter = createSpeechFilter();
      let thought = false;
      let spoke = false;
      const say = (text: string) => {
        if (!text) return;
        spoke ||= text.trim().length > 0;
        send({ type: 'text', text });
      };
      try {
        send({ type: 'start', model: config.model, preparedMs });
        for await (const chunk of streamReply({
          config,
          systemPrompt,
          temperature: isLocalTestModel(config) ? LOCAL_TEMPERATURE : undefined,
          messages,
          signal: abort.signal,
        })) {
          if (chunk.type === 'thinking') thought = true;
          else say(filter.push(chunk.text));
        }
        say(filter.flush());
        if (!spoke && !filter.state.handoff) {
          send({ type: 'error', error: t('ai.emptyReply') });
        } else {
          send({
            type: 'done',
            handoff: filter.state.handoff,
            thought: thought || filter.state.thought,
            totalMs: elapsed(),
          });
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          if (!(err instanceof AiError))
            console.error('[ai/voice-test] stream error:', err);
          send({
            type: 'error',
            error: err instanceof AiError ? err.message : t('ai.emptyReply'),
          });
        }
      }
      try {
        controller.close();
      } catch {
        // Already closed: the listener hung up or interrupted.
      }
    },
    cancel() {
      abort.abort();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}
