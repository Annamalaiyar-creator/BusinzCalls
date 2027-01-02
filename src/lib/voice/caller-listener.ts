/**
 * Hears one caller turn at a time, for automatic language detection. The
 * browser's own speech recognition can only listen in one language, so here
 * the microphone is recorded instead, and the recording is sent for
 * transcription, which reports the language it heard.
 */

const SAMPLE_MS = 20;
/** Quiet this long after speech ends the caller's turn. */
const SILENCE_MS = 1050;
/** Shorter sounds are a cough or a click, not a question. */
const MIN_SPEECH_MS = 280;
/** A caller who talks longer than this is cut off and answered. */
const MAX_TURN_MS = 30_000;
/** No speech this long ends the round as an empty one. */
const NO_SPEECH_MS = 12_000;

export interface CallerTurn {
  blob: Blob;
  /** When the caller stopped talking. */
  stoppedAt: number;
  /** When the caller started talking. */
  startedAt: number;
}

export interface CallerRound {
  onHearing: (heard: boolean) => void;
  onTurn: (turn: CallerTurn) => void;
  onNoSpeech: () => void;
}

/** Microphone problems, named as Voice test reports them. */
export type MicrophoneError = 'mic_blocked' | 'mic_missing' | 'no_audio';

export function microphoneError(err: unknown): MicrophoneError {
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'NotFoundError' || name === 'OverconstrainedError')
    return 'mic_missing';
  return 'mic_blocked';
}

export class CallerListener {
  private stream: MediaStream | null = null;
  private ownsStream = true;
  private context: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private samples: Float32Array<ArrayBuffer> | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private noSpeech: ReturnType<typeof setTimeout> | undefined;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private round: CallerRound | null = null;
  private roundId = 0;
  private floor = 0.005;
  private loud = false;
  private startedAt = 0;
  private lastLoudAt = 0;
  private closed = false;

  /** Opens the microphone (or attaches to an existing MediaStream, e.g. WebRTC caller audio). */
  async open(externalStream?: MediaStream): Promise<void> {
    if (this.stream) return;
    this.closed = false;
    const stream =
      externalStream ??
      (await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      }));
    if (this.closed) {
      if (!externalStream) stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.ownsStream = !externalStream;
    this.stream = stream;
    this.context = new AudioContext();
    if (this.context.state === 'suspended') {
      await this.context.resume().catch(() => {});
    }
    this.analyser = this.context.createAnalyser();
    this.analyser.fftSize = 1024;
    this.context.createMediaStreamSource(stream).connect(this.analyser);
    this.samples = new Float32Array(this.analyser.fftSize);
    this.timer = setInterval(() => this.tick(), SAMPLE_MS);
  }

  static supported(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof MediaRecorder !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      !!navigator.mediaDevices?.getUserMedia
    );
  }

  /** Begin listening for one caller turn. Replaces any round in progress. */
  listen(round: CallerRound) {
    this.cancel();
    const id = this.roundId;
    this.round = round;
    this.noSpeech = setTimeout(() => {
      if (id !== this.roundId) return;
      this.cancel();
      round.onNoSpeech();
    }, NO_SPEECH_MS);
  }

  private bargeInCb: (() => void) | null = null;
  private bargeInSince = 0;

  /**
   * Watch for caller speech while the AI is talking (barge-in / interruption).
   * Fires `onInterrupt` once the caller speaks clearly for ~260ms.
   */
  watchBargeIn(onInterrupt: () => void) {
    this.bargeInCb = onInterrupt;
    this.bargeInSince = 0;
  }

  stopBargeIn() {
    this.bargeInCb = null;
    this.bargeInSince = 0;
  }

  /** Abandon the round in progress without reporting anything. */
  cancel() {
    this.bargeInCb = null;
    this.bargeInSince = 0;
    this.roundId++;
    clearTimeout(this.noSpeech);
    this.noSpeech = undefined;
    this.round = null;
    this.loud = false;
    if (this.recorder) {
      this.recorder.ondataavailable = null;
      this.recorder.onstop = null;
      if (this.recorder.state !== 'inactive') this.recorder.stop();
      this.recorder = null;
    }
    this.chunks = [];
  }

  /** Release the microphone. */
  close() {
    this.closed = true;
    this.cancel();
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.ownsStream) {
      this.stream?.getTracks().forEach((track) => track.stop());
    }
    this.stream = null;
    this.ownsStream = true;
    void this.context?.close().catch(() => {});
    this.context = null;
    this.analyser = null;
    this.samples = null;
  }

  private tick() {
    const { analyser, samples } = this;
    if (!analyser || !samples) return;
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const s of samples) sum += s * s;
    const level = Math.sqrt(sum / samples.length);
    const now = performance.now();

    // Barge-in check while AI is speaking (no recorder active yet).
    if (this.bargeInCb) {
      const interruptLevel = Math.max(0.022, this.floor * 4.5);
      if (level > interruptLevel) {
        if (!this.bargeInSince) this.bargeInSince = now;
        if (now - this.bargeInSince >= 260) {
          const cb = this.bargeInCb;
          this.stopBargeIn();
          cb();
        }
      } else {
        this.bargeInSince = 0;
      }
      return;
    }

    const { round } = this;
    if (!round) return;
    // Falls to a quieter room at once, rises to a louder one slowly.
    this.floor =
      level < this.floor ? level : this.floor + (level - this.floor) * 0.005;
    const loud = level > Math.max(0.005, this.floor * 2.4);
    if (loud) this.lastLoudAt = now;
    if (loud !== this.loud) {
      this.loud = loud;
      round.onHearing(loud);
    }

    if (!this.recorder) {
      if (!loud) return;
      this.start(now);
      return;
    }
    const quietFor = now - this.lastLoudAt;
    if (quietFor >= SILENCE_MS || now - this.startedAt >= MAX_TURN_MS)
      this.finish(round);
  }

  private start(now: number) {
    if (!this.stream) return;
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm'
        : '';
    const recorder = mimeType
      ? new MediaRecorder(this.stream, { mimeType })
      : new MediaRecorder(this.stream);
    this.chunks = [];
    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) this.chunks.push(ev.data);
    };
    this.recorder = recorder;
    this.startedAt = now;
    this.lastLoudAt = now;
    clearTimeout(this.noSpeech);
    this.noSpeech = undefined;
    recorder.start();
  }

  private finish(round: CallerRound) {
    const recorder = this.recorder;
    if (!recorder) return;
    const id = this.roundId;
    const startedAt = this.startedAt;
    const stoppedAt = this.lastLoudAt;
    this.recorder = null;
    this.round = null;
    this.loud = false;
    recorder.onstop = () => {
      const blob = new Blob(this.chunks, {
        type: recorder.mimeType || 'audio/webm',
      });
      this.chunks = [];
      if (id !== this.roundId) return;
      if (stoppedAt - startedAt < MIN_SPEECH_MS) {
        // A click or cough: listen again rather than answer it.
        round.onNoSpeech();
        return;
      }
      round.onTurn({ blob, stoppedAt, startedAt });
    };
    recorder.stop();
  }
}

/** The text and language a recording was transcribed as. */
export interface Transcript {
  text: string;
  /** Which speech-to-text service heard it: "elevenlabs" or "whisper". */
  provider?: string | null;
  /** Why ElevenLabs was skipped, when it fell back to Whisper. */
  sttWarning?: string | null;
  /** Whisper's language name, such as "tamil"; null if not reported. */
  language: string | null;
}

/** Transcribe one caller turn with the AI key saved in Setup. */
export async function transcribeCallerTurn(
  blob: Blob,
  signal?: AbortSignal
): Promise<Transcript> {
  const form = new FormData();
  form.append('audio', blob, 'caller.webm');
  const res = await fetch('/api/ai/voice-test/transcribe', {
    method: 'POST',
    body: form,
    signal,
  });
  const data = (await res.json().catch(() => ({}))) as {
    text?: string;
    language?: string | null;
    provider?: string | null;
    sttWarning?: string | null;
    error?: string;
  };
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return {
    text: (data.text ?? '').trim(),
    language: data.language ?? null,
    provider: data.provider ?? null,
    sttWarning: data.sttWarning ?? null,
  };
}
