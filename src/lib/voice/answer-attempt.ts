import { fetchLanguageSpeech, fetchSpeech } from './natural-voices';
import { takeClause, takeSentences, type VoiceTestEvent } from './voice-test';

export interface Chunk {
  text: string;
  /** Natural speech for `text`; null without one or if it failed. */
  render: () => Promise<Blob | null>;
}

export type AttemptItem =
  { type: 'event'; event: VoiceTestEvent } | { type: 'chunk'; chunk: Chunk };

export class AttemptError extends Error {
  constructor(
    message: string,
    readonly code: string | null = null,
    readonly localAvailable = false
  ) {
    super(message);
  }
}

export interface AttemptOptions {
  messages: { role: 'user' | 'assistant'; content: string }[];
  local: boolean;
  /** Call token; skips the sign-in checks. */
  token: string | null;
  /** Natural voice id, or null for the system voice. */
  voice: string | null;
  /** BCP-47 tag spoken by the server voice, for languages the on-device ones can't. */
  remoteTag?: string | null;
  /** Named language the caller is speaking, when detected. */
  callerLanguage?: string | null;
  /** Business details typed into Voice test. */
  facts: string;
  /** Speech already rendered for a fixed line, if any. */
  ready?: (text: string) => Promise<Blob | null> | null;
  onExpired?: () => void;
}

/**
 * One answer being prepared. Starts at once and keeps everything it gets, so
 * it can begin before the caller has finished and be picked up, or dropped,
 * once they have.
 */
export class AnswerAttempt {
  private readonly controller = new AbortController();
  private readonly buffer: AttemptItem[] = [];
  private wake: () => void = () => {};
  private finished = false;
  private failure: unknown = null;

  constructor(private readonly options: AttemptOptions) {
    void this.pump()
      .catch((err) => (this.failure = err))
      .finally(() => {
        this.finished = true;
        this.wake();
      });
  }

  abort() {
    this.controller.abort();
  }

  async *items(): AsyncGenerator<AttemptItem> {
    for (;;) {
      const item = this.buffer.shift();
      if (item) yield item;
      else if (this.finished) {
        if (this.failure) throw this.failure;
        return;
      } else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  private push(item: AttemptItem) {
    this.buffer.push(item);
    this.wake();
  }

  private request(token: string | null) {
    const { local, messages, facts, callerLanguage } = this.options;
    return fetch(token ? '/api/ai/voice-test/live' : '/api/ai/voice-test', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token && { 'X-Callz-Live': token }),
      },
      body: JSON.stringify({
        local,
        messages,
        business_info: facts,
        ...(callerLanguage && { caller_language: callerLanguage }),
      }),
      signal: this.controller.signal,
    });
  }

  private async pump() {
    const { voice, remoteTag, ready, onExpired } = this.options;
    let { token } = this.options;
    let res = await this.request(token);
    if (token && res.status === 401) {
      onExpired?.();
      token = null;
      res = await this.request(null);
    }
    if (!res.ok || !res.body) {
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        local_available?: boolean;
      };
      throw new AttemptError(
        data.error ?? `HTTP ${res.status}`,
        data.code,
        data.local_available
      );
    }

    let first = true;
    const addChunk = (text: string) => {
      let audio: Promise<Blob | null> | undefined;
      const render = () =>
        (audio ??=
          ready?.(text) ??
          (voice
            ? fetchSpeech(text, voice, this.controller.signal, token).catch(
                () => null
              )
            : remoteTag
              ? fetchLanguageSpeech(
                  text,
                  remoteTag,
                  this.controller.signal
                ).catch(() => null)
              : Promise.resolve(null)));
      // Only the opening is spoken ahead: the rest waits until the answer
      // is really used, so a dropped one costs little.
      if (first) void render();
      first = false;
      this.push({ type: 'chunk', chunk: { text, render } });
    };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let pending = '';
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done
        ? decoder.decode()
        : decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = done ? '' : (lines.pop() ?? '');
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as VoiceTestEvent;
        this.push({ type: 'event', event });
        if (event.type !== 'text') continue;
        pending += event.text;
        if ((voice || remoteTag) && first) {
          const { clause, rest } = takeClause(pending);
          pending = rest;
          if (clause) addChunk(clause);
        }
        const { sentences, rest } = takeSentences(pending);
        pending = rest;
        sentences.forEach(addChunk);
      }
      if (done) break;
    }
    if (pending.trim()) addChunk(pending.trim());
  }
}
