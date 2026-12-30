import { MicLevel } from './mic-level';
import { AnswerAttempt, AttemptError } from './answer-attempt';
import {
  COLLEAGUE,
  FILLERS,
  GREETING,
  PHRASES,
  instantReply,
  plainWords,
  wantsPerson,
} from './phrases';
import { fetchSpeech, naturalVoiceId } from './natural-voices';
import {
  CallerListener,
  microphoneError,
  transcribeCallerTurn,
  type CallerTurn,
} from './caller-listener';
import {
  AUTO_LANGUAGE,
  isEnglishTag,
  languageForTag,
  languageFromWhisper,
  speechCode,
} from './language';
import { pickVoice } from './voices';
import {
  endPauseMs,
  stoppedSpeakingAt,
  hasFinished,
  type TurnTimings,
} from './voice-test';

// The Web Speech recognition API isn't in TypeScript's DOM lib.
interface RecognitionResult {
  isFinal: boolean;
  0: { transcript: string };
}
interface Recognition {
  lang: string;
  interimResults: boolean;
  onresult: ((e: { results: ArrayLike<RecognitionResult> }) => void) | null;
  onaudiostart: (() => void) | null;
  onsoundstart: (() => void) | null;
  onspeechstart: (() => void) | null;
  onspeechend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  abort(): void;
}
type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export type ListenSupport = 'yes' | 'no' | 'brave';

/** Brave exposes the API but blocks the speech service it depends on. */
export function listenSupport(): ListenSupport {
  if (recognitionCtor() === null) return 'no';
  return 'brave' in navigator ? 'brave' : 'yes';
}

export type ListenError =
  | 'detect'
  | 'mic_blocked'
  | 'mic_missing'
  | 'service_blocked'
  | 'language'
  | 'no_audio'
  | 'no_sound'
  | 'not_understood'
  | 'speech_service';

export function listenError(code: string): ListenError {
  switch (code) {
    case 'not-allowed':
      return 'mic_blocked';
    case 'audio-capture':
      return 'mic_missing';
    case 'network':
    case 'service-not-allowed':
      return 'service_blocked';
    case 'language-not-supported':
      return 'language';
    default:
      return 'speech_service';
  }
}

export type Phase = 'idle' | 'listening' | 'thinking' | 'speaking';

export interface VoiceTurn extends TurnTimings {
  id: number;
  question: string;
  answer: string;
  model: string | null;
  handoff: boolean;
  thought: boolean;
  interrupted: boolean;
  /** Small talk answered from a ready-made line, without the AI. */
  instant: boolean;
  error: string | null;
  errorCode: string | null;
  done: boolean;
}

export interface VoiceState {
  phase: Phase;
  /** Hands-free: listens again after each answer. */
  live: boolean;
  interim: string;
  /** How far the microphone has got while listening. */
  hearing: 'starting' | 'quiet' | 'sound' | 'speech';
  turns: VoiceTurn[];
  error: ListenError | null;
  /** The server's own words for a failure, shown under `error`. */
  errorDetail: string | null;
}

const INITIAL: VoiceState = {
  phase: 'idle',
  live: false,
  interim: '',
  hearing: 'starting',
  turns: [],
  error: null,
  errorDetail: null,
};

/** Words unchanged this long are worth preparing an answer for. */
const PREPARE_MS = 150;
/** An answer later than this is covered with "one moment". */
const FILLER_MS = 750;
const CHECK_MS = 40;
const LINE_WAIT_MS = 1200;
/** Browser never opened the microphone (often an unanswered prompt). */
const AUDIO_START_MS = 10_000;
/** Empty listening rounds in a row before saying so instead of retrying. */
export const MAX_EMPTY_ROUNDS = 2;

/** A browser that never reports the end of speech must not hang the call. */
function speechDeadlineMs(text: string): number {
  return 8000 + text.length * 120;
}

/** Check sign-in and setup once for the coming call; null if unavailable. */
export async function openLiveCall(): Promise<{
  token: string | null;
  hasFacts: boolean;
} | null> {
  const res = await fetch('/api/ai/voice-test/session', { method: 'POST' });
  if (!res.ok) return null;
  const data = (await res.json()) as {
    token: string | null;
    has_facts?: boolean;
  };
  return { token: data.token, hasFacts: data.has_facts === true };
}

/** Load the local model early so the first answer isn't slow. */
export function warmUpLocalModel(facts = '') {
  void fetch('/api/ai/voice-test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ local: true, warm: true, business_info: facts }),
  }).catch(() => {});
}

/**
 * Drives one simulated call: microphone → AI → speaker, timing each step.
 * `run` is bumped whenever the current step is abandoned, so callbacks from
 * an interrupted step can tell they are stale and do nothing.
 */
export class VoiceSession {
  private state: VoiceState = INITIAL;
  private run = 0;
  private nextId = 1;
  private emptyRounds = 0;
  private listenTimers: ReturnType<typeof setTimeout>[] = [];
  private recognition: Recognition | null = null;
  private attempt: AnswerAttempt | null = null;
  /** Being prepared while the caller may still be talking. */
  private early: { words: string; attempt: AnswerAttempt } | null = null;
  private clips = new Map<string, Promise<Blob | null>>();
  private fillers = 0;
  // Held so Chrome doesn't garbage-collect an utterance mid-speech.
  private utterance: SpeechSynthesisUtterance | null = null;
  private audio: HTMLAudioElement | null = null;
  private mic: MicLevel | null = null;
  /** Records each caller turn when the language is detected per turn. */
  private caller: CallerListener | null = null;
  lang = 'en-US';
  /** Detect each caller's language instead of using `lang`. */
  auto = false;
  /** The style the caller just used, such as "Tanglish". */
  private callerStyle: string | null = null;
  voiceURI: string | null = null;
  speak = true;
  /** Use the model on this machine instead of the saved AI setup. */
  local = false;
  /** Call token; with it, sign-in checks happen once per call. */
  token: string | null = null;
  /** Business details the agent may answer from. */
  facts = '';
  /** Speak first, the way a person answering the phone does. */
  greet = false;

  constructor(
    private readonly onChange: (state: VoiceState) => void,
    /** The account has no AI setup, so the session moved to the local model. */
    private readonly onLocalFallback: () => void = () => {},
    private readonly onExpired: () => void = () => {}
  ) {}

  private closeMic() {
    this.mic?.close();
    this.mic = null;
    this.caller?.close();
    this.caller = null;
  }

  private set(patch: Partial<VoiceState>) {
    this.state = { ...this.state, ...patch };
    if (!this.state.live) this.closeMic();
    this.onChange(this.state);
  }

  /** The language Voice test chose: a fixed one, or AUTO_LANGUAGE. */
  setLanguage(value: string) {
    if (value === AUTO_LANGUAGE) {
      this.auto = true;
      return;
    }
    this.auto = false;
    this.callerStyle = null;
    this.lang = value;
  }

  /** The caller's language, named for the reply, when it isn't English. */
  private callerName(): string | null {
    if (isEnglishTag(this.lang)) return null;
    return this.callerStyle ?? languageForTag(this.lang)?.name ?? null;
  }

  /** The language the server voice speaks, when on-device voices can't. */
  private remoteTag(): string | null {
    if (!this.speak || isEnglishTag(this.lang)) return null;
    return speechCode(this.lang) ? this.lang : null;
  }

  private patchTurn(id: number, patch: Partial<VoiceTurn>) {
    this.set({
      turns: this.state.turns.map((t) =>
        t.id === id ? { ...t, ...patch } : t
      ),
    });
  }

  private cancelStep() {
    this.run++;
    this.listenTimers.forEach(clearTimeout);
    this.listenTimers = [];
    if (this.recognition) {
      this.recognition.onend = null;
      this.recognition.onerror = null;
      this.recognition.onresult = null;
      this.recognition.abort();
      this.recognition = null;
    }
    this.caller?.cancel();
    this.attempt?.abort();
    this.attempt = null;
    this.early?.attempt.abort();
    this.early = null;
    this.utterance = null;
    this.audio?.pause();
    this.audio = null;
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
  }

  startCall() {
    this.emptyRounds = 0;
    this.set({ live: true, error: null, errorDetail: null });
    if (this.greet && this.lang.startsWith('en') && !this.state.turns.length)
      void this.sayLine('', GREETING, performance.now(), null);
    else this.listen();
  }

  endCall() {
    this.cancelStep();
    const last = this.state.turns.at(-1);
    if (last && !last.done)
      this.patchTurn(last.id, { done: true, interrupted: true });
    this.set({ live: false, phase: 'idle', interim: '' });
  }

  /** Cut the agent off, the way a caller talks over it. */
  interrupt() {
    if (this.state.phase !== 'thinking' && this.state.phase !== 'speaking')
      return;
    this.cancelStep();
    const last = this.state.turns.at(-1);
    if (last) this.patchTurn(last.id, { done: true, interrupted: true });
    this.afterTurn();
  }

  reset() {
    this.cancelStep();
    this.set(INITIAL);
  }

  dispose() {
    this.cancelStep();
    this.closeMic();
  }

  private stopWith(error: ListenError, detail: string | null = null) {
    console.warn('[voice-test] stopped listening:', error, detail ?? '');
    this.cancelStep();
    this.set({
      live: false,
      phase: 'idle',
      interim: '',
      error,
      errorDetail: detail,
    });
  }

  ask(text: string) {
    const question = text.trim();
    if (!question) return;
    this.cancelStep();
    const last = this.state.turns.at(-1);
    if (last && !last.done)
      this.patchTurn(last.id, { done: true, interrupted: true });
    this.respond(question, performance.now(), null);
  }

  private afterTurn() {
    if (this.state.live) this.listen();
    else this.set({ phase: 'idle' });
  }

  private listen() {
    if (this.auto) {
      void this.listenAuto();
      return;
    }
    const Ctor = recognitionCtor();
    if (!Ctor) {
      this.set({ live: false, phase: 'idle' });
      return;
    }
    this.cancelStep();
    const run = this.run;
    const rec = new Ctor();
    this.recognition = rec;
    rec.lang = this.lang;
    rec.interimResults = true;

    let lastHeard = 0;
    let heard = '';
    let sound = false;
    let prepare: ReturnType<typeof setTimeout> | undefined;
    let pause: ReturnType<typeof setTimeout> | undefined;
    const stale = () => run !== this.run;
    const stop = (error: ListenError) => {
      console.warn('[voice-test] stopped listening:', error);
      this.cancelStep();
      this.set({
        live: false,
        phase: 'idle',
        interim: '',
        error,
        errorDetail: null,
      });
    };
    const finish = () => {
      const question = heard.trim();
      if (stale() || !question) return;
      const now = performance.now();
      this.emptyRounds = 0;
      const early = this.early;
      this.early = null;
      this.cancelStep();
      // Keep what was prepared only if these are still the words.
      if (early && early.words === plainWords(question))
        this.attempt = early.attempt;
      else early?.attempt.abort();
      this.respond(
        question,
        stoppedSpeakingAt(lastHeard || now, this.mic?.lastLoudAt ?? 0),
        now
      );
    };

    const onPause = () => {
      if (stale()) return;
      const loudAt = this.mic?.lastLoudAt ?? 0;
      const pauseMs = endPauseMs(heard, this.lang);
      if (hasFinished(performance.now(), lastHeard, loudAt, pauseMs)) finish();
      else {
        pause = setTimeout(onPause, CHECK_MS);
        this.listenTimers.push(pause);
      }
    };

    const audioTimer = setTimeout(() => {
      if (!stale()) stop('no_audio');
    }, AUDIO_START_MS);
    this.listenTimers.push(audioTimer);

    rec.onaudiostart = () => {
      clearTimeout(audioTimer);
      if (stale()) return;
      this.set({ hearing: 'quiet' });
      // After recognition has the microphone, so there's one prompt.
      if (!this.mic) {
        this.mic = new MicLevel();
        void this.mic.open();
      }
    };
    rec.onsoundstart = () => {
      sound = true;
      if (!stale()) this.set({ hearing: 'sound' });
    };
    rec.onspeechstart = () => {
      sound = true;
      if (!stale()) this.set({ hearing: 'speech' });
    };
    rec.onresult = (e) => {
      if (stale()) return;
      clearTimeout(audioTimer);
      sound = true;
      const results = Array.from(e.results);
      const text = results.map((r) => r[0].transcript).join('');
      const final = results.every((r) => r.isFinal);
      // A final result repeats the last words; only new words move the
      // moment the caller stopped talking.
      if (text.trim() !== heard.trim() && !(final && lastHeard)) {
        lastHeard = performance.now();
      }
      heard = text;
      if (final) {
        finish();
        return;
      }
      this.set({ interim: text, hearing: 'speech' });
      clearTimeout(prepare);
      prepare = setTimeout(() => this.prepare(text, stale), PREPARE_MS);
      this.listenTimers.push(prepare);
      // Browsers can take seconds to finalise, or never do.
      clearTimeout(pause);
      pause = setTimeout(
        onPause,
        this.mic?.lastLoudAt ? CHECK_MS : endPauseMs(text, this.lang)
      );
      this.listenTimers.push(pause);
    };
    rec.onerror = (e) => {
      if (stale()) return;
      console.warn('[voice-test] speech recognition error:', e.error);
      // Silence and aborts end the round; `onend` decides what to do next.
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      stop(listenError(e.error));
    };
    rec.onend = () => {
      if (stale()) return;
      if (heard.trim()) {
        finish();
        return;
      }
      clearTimeout(audioTimer);
      if (++this.emptyRounds >= MAX_EMPTY_ROUNDS) {
        stop(sound ? 'not_understood' : 'no_sound');
        return;
      }
      this.listenTimers.push(
        setTimeout(() => {
          if (!stale() && this.state.live) this.listen();
        }, 250)
      );
    };
    this.set({ phase: 'listening', interim: '', hearing: 'starting' });
    try {
      rec.start();
    } catch {
      stop('speech_service');
    }
  }

  /**
   * Automatic language: record the caller's next turn, then transcribe it.
   * The transcript says which language was spoken, and the reply follows it.
   */
  private async listenAuto() {
    this.cancelStep();
    const run = this.run;
    const stale = () => run !== this.run;
    this.set({
      phase: 'listening',
      interim: '',
      hearing: 'starting',
      error: null,
      errorDetail: null,
    });
    const caller = (this.caller ??= new CallerListener());
    try {
      await caller.open();
    } catch (err) {
      if (!stale()) this.stopWith(microphoneError(err));
      return;
    }
    if (stale()) return;
    caller.listen({
      onHearing: (heard) => {
        if (!stale()) this.set({ hearing: heard ? 'speech' : 'quiet' });
      },
      onNoSpeech: () => {
        if (stale()) return;
        if (++this.emptyRounds >= MAX_EMPTY_ROUNDS) this.stopWith('no_sound');
        else void this.listenAuto();
      },
      onTurn: (turn) => {
        if (!stale()) void this.transcribeTurn(turn, run);
      },
    });
  }

  private async transcribeTurn(turn: CallerTurn, run: number) {
    const stale = () => run !== this.run;
    let heard: Awaited<ReturnType<typeof transcribeCallerTurn>>;
    try {
      heard = await transcribeCallerTurn(turn.blob);
    } catch (err) {
      if (!stale())
        this.stopWith('detect', err instanceof Error ? err.message : null);
      return;
    }
    if (stale()) return;
    if (!heard.text) {
      if (++this.emptyRounds >= MAX_EMPTY_ROUNDS)
        this.stopWith('not_understood');
      else void this.listenAuto();
      return;
    }
    this.emptyRounds = 0;
    // A language Whisper names but we don't support keeps the last one.
    const detected = languageFromWhisper(heard.language);
    if (detected) {
      this.lang = detected.tag;
      this.callerStyle = detected.name;
    }
    this.respond(heard.text, turn.stoppedAt, performance.now());
  }

  /** Play rendered speech. False if it couldn't play at all. */
  private play(blob: Blob, run: number, onStart: () => void): Promise<boolean> {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      this.audio = audio;
      let started = false;
      let limit: ReturnType<typeof setTimeout> | undefined;
      const finish = (played: boolean) => {
        clearTimeout(limit);
        URL.revokeObjectURL(url);
        resolve(played);
      };
      audio.onplaying = () => {
        started = true;
        limit = setTimeout(() => finish(true), audio.duration * 1000 + 3000);
        if (run === this.run) onStart();
      };
      audio.onended = () => finish(true);
      // Interrupted: cancelStep paused it.
      audio.onpause = () => {
        if (run !== this.run) finish(true);
      };
      audio.onerror = () => finish(started);
      audio.play().catch(() => finish(started));
    });
  }

  /** Speak one sentence; resolves when it ends, or at once if it can't. */
  private say(text: string, run: number, onStart: () => void): Promise<void> {
    if (!this.speak || typeof speechSynthesis === 'undefined') {
      onStart();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(text);
      this.utterance = u;
      u.lang = this.lang;
      const voice = pickVoice(
        speechSynthesis.getVoices(),
        this.lang,
        this.voiceURI
      );
      if (voice) {
        u.voice = voice;
        u.lang = voice.lang;
      }
      const finish = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, speechDeadlineMs(text));
      u.onstart = () => {
        if (run === this.run) onStart();
      };
      u.onend = finish;
      u.onerror = finish;
      speechSynthesis.speak(u);
    });
  }

  private naturalVoice() {
    return this.speak ? naturalVoiceId(this.voiceURI, this.lang) : null;
  }

  private clip(text: string): Promise<Blob | null> {
    const voice = this.naturalVoice();
    if (!voice) return Promise.resolve(null);
    const key = `${voice}:${text}`;
    let clip = this.clips.get(key);
    if (!clip) {
      clip = fetchSpeech(text, voice, undefined, this.token).catch(() => {
        this.clips.delete(key);
        return null;
      });
      this.clips.set(key, clip);
    }
    return clip;
  }

  /** Render the fixed lines before they're needed, one at a time. */
  async prepareLines() {
    const voice = this.naturalVoice();
    for (const line of PHRASES) {
      if (!voice || this.naturalVoice() !== voice) return;
      await this.clip(line);
    }
  }

  private history() {
    return this.state.turns
      .filter((t) => t.question && t.answer && !t.error)
      .flatMap((t) => [
        { role: 'user' as const, content: t.question },
        { role: 'assistant' as const, content: t.answer },
      ]);
  }

  private newAttempt(question: string) {
    const voice = this.naturalVoice();
    return new AnswerAttempt({
      messages: [...this.history(), { role: 'user', content: question }],
      local: this.local,
      token: this.local ? this.token : null,
      voice,
      remoteTag: voice ? null : this.remoteTag(),
      callerLanguage: this.callerName(),
      facts: this.facts,
      ready: (text) =>
        voice && PHRASES.includes(text) ? this.clip(text) : null,
      onExpired: () => {
        this.token = null;
        this.onExpired();
      },
    });
  }

  /**
   * Start on the answer while waiting to be sure the caller has finished.
   * Local model only: elsewhere a dropped answer still costs money.
   */
  private prepare(text: string, stale: () => boolean) {
    const words = plainWords(text);
    if (stale() || !words || !this.local || !this.token) return;
    if (this.early?.words === words || instantReply(text, this.lang)) return;
    if (wantsPerson(text, this.lang)) return;
    this.early?.attempt.abort();
    this.early = { words, attempt: this.newAttempt(text.trim()) };
  }

  private addTurn(question: string, stoppedAt: number, heardAt: number | null) {
    const turn: VoiceTurn = {
      id: this.nextId++,
      question,
      answer: '',
      model: null,
      handoff: false,
      thought: false,
      interrupted: false,
      instant: false,
      error: null,
      errorCode: null,
      done: false,
      listenMs: heardAt === null ? null : Math.round(heardAt - stoppedAt),
      prepareMs: null,
      thinkMs: null,
      speakMs: null,
      gapMs: null,
      ackMs: null,
    };
    this.set({
      phase: 'thinking',
      interim: '',
      error: null,
      turns: [...this.state.turns, turn],
    });
    return turn.id;
  }

  private respond(question: string, stoppedAt: number, heardAt: number | null) {
    if (wantsPerson(question, this.lang)) {
      void this.sayLine(question, COLLEAGUE, stoppedAt, heardAt, true);
      return;
    }
    const line = instantReply(question, this.lang);
    if (line) void this.sayLine(question, line, stoppedAt, heardAt);
    else void this.answer(question, stoppedAt, heardAt);
  }

  /** Speak a ready-made line as a whole turn. */
  private async sayLine(
    question: string,
    line: string,
    stoppedAt: number,
    heardAt: number | null,
    handoff = false
  ) {
    const run = ++this.run;
    const id = this.addTurn(question, stoppedAt, heardAt);
    this.patchTurn(id, { answer: line, instant: true, handoff });
    const onStart = () =>
      this.patchTurn(id, {
        gapMs: question ? Math.round(performance.now() - stoppedAt) : null,
      });
    // Not rendered yet: the system voice now beats the natural one late.
    const clip = await Promise.race([
      this.clip(line),
      new Promise<null>((resolve) =>
        setTimeout(() => resolve(null), LINE_WAIT_MS)
      ),
    ]);
    if (run !== this.run) return;
    this.set({ phase: 'speaking' });
    if (!clip || !(await this.play(clip, run, onStart))) {
      if (run === this.run) await this.say(line, run, onStart);
    }
    if (run !== this.run) return;
    this.patchTurn(id, { done: true });
    // A real call would be transferred here.
    if (handoff) this.set({ live: false, phase: 'idle' });
    else this.afterTurn();
  }

  private async answer(
    question: string,
    stoppedAt: number,
    heardAt: number | null
  ) {
    const run = ++this.run;
    const current = () => run === this.run;
    const id = this.addTurn(question, stoppedAt, heardAt);

    const sentAt = performance.now();
    const startedEarly = this.attempt !== null;
    const attempt = (this.attempt ??= this.newAttempt(question));
    let answer = '';
    let firstReady = 0;
    let prepareMs = 0;
    let soundReady = false;
    let voice: Promise<void> = Promise.resolve();

    // Only a ready clip may fill in: waiting for one would add to the wait.
    const line = FILLERS[this.fillers % FILLERS.length];
    let fillerClip: Blob | null = null;
    if (this.state.live)
      void this.clip(line).then((clip) => (fillerClip = clip));
    const filler = setTimeout(
      () => {
        if (!current() || soundReady || !fillerClip) return;
        this.fillers++;
        const clip = fillerClip;
        voice = this.play(clip, run, () =>
          this.patchTurn(id, {
            ackMs: Math.round(performance.now() - stoppedAt),
          })
        ).then(() => {});
      },
      Math.max(0, FILLER_MS - (performance.now() - stoppedAt))
    );
    this.listenTimers.push(filler);

    let queue: Promise<void> = Promise.resolve();
    const enqueue = (text: string, render: () => Promise<Blob | null>) => {
      if (!firstReady) {
        firstReady = performance.now();
        this.patchTurn(id, {
          thinkMs: Math.max(0, Math.round(firstReady - sentAt) - prepareMs),
        });
      }
      // Rendered ahead, while the sentence before it is still playing.
      const rendered = render();
      queue = queue.then(async () => {
        const audio = await rendered;
        soundReady = true;
        await voice;
        if (!current()) return;
        this.set({ phase: 'speaking' });
        const onStart = () => {
          const t = this.state.turns.find((x) => x.id === id);
          if (!t || t.gapMs !== null) return;
          const now = performance.now();
          this.patchTurn(id, {
            speakMs: Math.round(now - firstReady),
            gapMs: Math.round(now - stoppedAt),
          });
        };
        if (audio && (await this.play(audio, run, onStart))) return;
        // The system voice stands in if the natural one failed.
        if (current()) await this.say(text, run, onStart);
      });
    };

    try {
      for await (const item of attempt.items()) {
        if (!current()) return;
        if (item.type === 'chunk') {
          enqueue(item.chunk.text, item.chunk.render);
          continue;
        }
        const { event } = item;
        if (event.type === 'start') {
          // Checks done while the caller was still talking cost no time.
          prepareMs = startedEarly ? 0 : event.preparedMs;
          this.patchTurn(id, { model: event.model, prepareMs });
        } else if (event.type === 'text') {
          answer += event.text;
          this.patchTurn(id, { answer: answer.trim() });
        } else if (event.type === 'done') {
          this.patchTurn(id, {
            handoff: event.handoff,
            thought: event.thought,
          });
        } else this.patchTurn(id, { error: event.error });
      }
      await queue;
    } catch (err) {
      if (!current()) return;
      clearTimeout(filler);
      if (
        err instanceof AttemptError &&
        err.code === 'ai_not_configured' &&
        err.localAvailable &&
        !this.local
      ) {
        this.local = true;
        this.onLocalFallback();
        this.attempt = null;
        this.set({ turns: this.state.turns.filter((t) => t.id !== id) });
        // Ask again, leaving the failed attempt out of the timings.
        const lost = performance.now() - sentAt;
        void this.answer(
          question,
          stoppedAt + lost,
          heardAt === null ? null : heardAt + lost
        );
        return;
      }
      this.patchTurn(id, {
        error: err instanceof Error ? err.message : String(err),
        errorCode: err instanceof AttemptError ? err.code : null,
      });
      // Let anything already queued finish before the next turn.
      await queue;
    }
    if (!current()) return;
    clearTimeout(filler);
    this.attempt = null;
    this.patchTurn(id, { done: true });
    const finished = this.state.turns.find((t) => t.id === id);
    // Stop after a failure or handoff: a real call would end or transfer.
    if (finished?.error || finished?.handoff) {
      this.set({ live: false, phase: 'idle' });
    } else this.afterTurn();
  }
}
