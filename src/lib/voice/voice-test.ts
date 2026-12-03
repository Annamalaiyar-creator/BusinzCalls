import { instantReply } from './phrases';

/** Wire events from POST /api/ai/voice-test (one JSON object per line). */
export type VoiceTestEvent =
  | { type: 'start'; model: string; preparedMs: number }
  | { type: 'text'; text: string }
  | { type: 'done'; handoff: boolean; thought: boolean; totalMs: number }
  | { type: 'error'; error: string };

export interface TurnTimings {
  /** Customer stops talking → transcript ready. Null when typed. */
  listenMs: number | null;
  /** Sign-in, setup and knowledge lookups before the AI is asked. */
  prepareMs: number | null;
  /** AI asked → first speakable sentence. */
  thinkMs: number | null;
  /** First sentence ready → voice actually starts. */
  speakMs: number | null;
  /** Caller stops → the answer starts. */
  gapMs: number | null;
  /** Caller stops → "one moment", when one covered a late answer. */
  ackMs: number | null;
}

export const GOOD_GAP_MS = 1000;
export const MAX_GAP_MS = 2000;

export type Verdict = 'good' | 'ok' | 'slow';

export function verdict(ms: number): Verdict {
  return ms <= GOOD_GAP_MS ? 'good' : ms <= MAX_GAP_MS ? 'ok' : 'slow';
}

export function summarize(gaps: (number | null)[]) {
  const sorted = gaps
    .filter((g): g is number => g !== null)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = sorted.length >> 1;
  return {
    count: sorted.length,
    medianMs:
      sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    worstMs: sorted[sorted.length - 1],
    withinMax: sorted.filter((g) => g <= MAX_GAP_MS).length / sorted.length,
  };
}

/**
 * Split off the complete sentences at the start of `text`. A sentence needs
 * whitespace after its punctuation, so "3.5" and "example.com" stay whole;
 * CJK and Devanagari stops end a sentence on their own.
 */
export function takeSentences(text: string): {
  sentences: string[];
  rest: string;
} {
  const sentences: string[] = [];
  const re = /[.!?]+["'”’)]*\s+|[。！？।]+\s*|\n+/g;
  let start = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const sentence = text.slice(start, m.index + m[0].length).trim();
    if (/(?:^|\s)(?:Mr|Mrs|Ms|Dr|St|No)\.$/.test(sentence)) continue;
    if (sentence) sentences.push(sentence);
    start = m.index + m[0].length;
  }
  return { sentences, rest: text.slice(start) };
}

/** One CSV cell, quoted, with spreadsheet formulas neutralised. */
export function csvCell(value: string | number | null): string {
  if (typeof value === 'number') return String(value);
  const text = value ?? '';
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** Longest pause before the caller counts as finished. */
export const PAUSE_MS = 1200;
/** Enough when the words so far sound complete. */
export const SHORT_PAUSE_MS = 700;
/** Small talk such as "hi", where little is likely to follow. */
export const SMALL_TALK_PAUSE_MS = 500;
/** Recognised words lag speech; don't decide on a silence sooner. */
export const WORDS_SETTLE_MS = 300;

const UNFINISHED =
  /\b(a|an|the|and|or|but|so|because|if|to|for|of|in|on|at|with|from|my|your|is|are|do|does|can|could|would|i|um|uh|like|about)$/i;

/** How long to wait after the last words before answering. */
export function endPauseMs(text: string, lang: string): number {
  if (instantReply(text, lang)) return SMALL_TALK_PAUSE_MS;
  return lang.startsWith('en') && !UNFINISHED.test(text.trim())
    ? SHORT_PAUSE_MS
    : PAUSE_MS;
}

/**
 * When the caller stopped, from when the last words arrived and when the
 * microphone last had sound. The earlier of the two, so the wait is never
 * made to look shorter; sound too old to be these words is ignored.
 */
export function stoppedSpeakingAt(heardAt: number, loudAt: number): number {
  return loudAt > 0 && loudAt > heardAt - 1500
    ? Math.min(heardAt, loudAt)
    : heardAt;
}

/**
 * The opening clause of `text` once a comma, dash or linking word follows, so
 * slow-to-render
 * speech can start before the sentence is finished.
 */
export function takeClause(text: string): { clause: string; rest: string } {
  const m =
    /^[^.!?\n]{10,}?(?:(?:[,;:]|\s[-–—])\s+|\s(?=(?:and|but|so|because|when|if)\s))/i.exec(
      text
    );
  return m
    ? { clause: m[0].trim(), rest: text.slice(m[0].length) }
    : { clause: '', rest: text };
}

/**
 * Whether the caller has finished: the microphone has been quiet for long
 * enough, or, when it can't be trusted, no new words have come for that long.
 */
export function hasFinished(
  now: number,
  heardAt: number,
  loudAt: number,
  pauseMs: number
): boolean {
  const words = now - heardAt;
  // Steady background noise must not hold the question back for long.
  if (words >= PAUSE_MS) return true;
  const micHeardThem = loudAt > 0 && loudAt > heardAt - 1500;
  if (!micHeardThem) return words >= pauseMs;
  return words >= WORDS_SETTLE_MS && now - loudAt >= pauseMs;
}
