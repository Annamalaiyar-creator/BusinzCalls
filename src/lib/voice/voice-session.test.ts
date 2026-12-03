import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_EMPTY_ROUNDS,
  VoiceSession,
  listenError,
  listenSupport,
  type VoiceState,
} from './voice-session';
import { PAUSE_MS, SHORT_PAUSE_MS } from './voice-test';

afterEach(() => vi.unstubAllGlobals());

it('detects browsers that cannot really listen', () => {
  vi.stubGlobal('window', {});
  vi.stubGlobal('navigator', {});
  expect(listenSupport()).toBe('no');
  vi.stubGlobal('window', { webkitSpeechRecognition: class {} });
  expect(listenSupport()).toBe('yes');
  vi.stubGlobal('navigator', { brave: {} });
  expect(listenSupport()).toBe('brave');
});

it('maps recognition errors to something actionable', () => {
  expect(
    [
      'not-allowed',
      'audio-capture',
      'network',
      'language-not-supported',
      'x',
    ].map(listenError)
  ).toEqual([
    'mic_blocked',
    'mic_missing',
    'service_blocked',
    'language',
    'speech_service',
  ]);
});

describe('listening', () => {
  class FakeRecognition {
    static all: FakeRecognition[] = [];
    onaudiostart?: () => void;
    onsoundstart?: () => void;
    onresult?: (e: unknown) => void;
    onerror?: (e: { error: string }) => void;
    onend?: (() => void) | null;
    start() {
      FakeRecognition.all.push(this);
    }
    abort() {}
  }
  const last = () => FakeRecognition.all.at(-1)!;
  const hear = (transcript: string, isFinal: boolean) =>
    last().onresult!({ results: [{ isFinal, 0: { transcript } }] });
  let state: VoiceState;
  let session: VoiceSession;
  const fetchMock = vi.fn();
  const asked = () =>
    fetchMock.mock.calls.map(
      (c) => JSON.parse(c[1].body).messages.at(-1).content
    );

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    FakeRecognition.all = [];
    fetchMock.mockReset().mockReturnValue(new Promise(() => {}));
    vi.stubGlobal('window', { SpeechRecognition: FakeRecognition });
    vi.stubGlobal('fetch', fetchMock);
    session = new VoiceSession((s) => (state = s));
    session.startCall();
  });
  afterEach(() => {
    session.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('asks after a pause even if the browser never finalises', () => {
    last().onaudiostart!();
    hear('Can I', false);
    vi.advanceTimersByTime(PAUSE_MS - 1);
    hear('Can I cancel', false);
    vi.advanceTimersByTime(SHORT_PAUSE_MS - 1);
    expect(asked()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(asked()).toEqual(['Can I cancel']);
    expect(state.turns[0].listenMs).toBe(SHORT_PAUSE_MS);
  });

  it('keeps the words when recognition ends early', () => {
    hear('My order is late', false);
    last().onend!();
    expect(asked()).toEqual(['My order is late']);
    vi.advanceTimersByTime(60_000);
    expect(asked()).toHaveLength(1);
  });

  it('asks once on a final result', () => {
    hear('Where is it', false);
    hear('Where is it?', true);
    vi.advanceTimersByTime(60_000);
    expect(asked()).toEqual(['Where is it?']);
  });

  it.each([
    [false, 'no_sound'],
    [true, 'not_understood'],
  ])('reports repeated empty rounds (sound: %s)', (sound, error) => {
    for (let i = 0; i < MAX_EMPTY_ROUNDS; i++) {
      last().onaudiostart!();
      if (sound) last().onsoundstart!();
      last().onerror!({ error: 'no-speech' });
      last().onend!();
      vi.advanceTimersByTime(300);
    }
    expect(state).toMatchObject({ live: false, phase: 'idle', error });
    expect(FakeRecognition.all).toHaveLength(MAX_EMPTY_ROUNDS);
  });

  it('reports a microphone that never opens', () => {
    vi.advanceTimersByTime(10_000);
    expect(state.error).toBe('no_audio');
  });

  it('stops for good when the test ends', () => {
    const rec = last();
    const end = rec.onend!;
    session.endCall();
    end();
    vi.advanceTimersByTime(60_000);
    expect(FakeRecognition.all).toHaveLength(1);
    expect(state.phase).toBe('idle');
  });

  const unconfigured = (local_available: boolean) =>
    Response.json(
      { error: 'No agent', code: 'ai_not_configured', local_available },
      { status: 400 }
    );

  it('moves to the local model by itself and repeats the question', async () => {
    fetchMock.mockResolvedValueOnce(unconfigured(true));
    hear('Where is it', true);
    await vi.advanceTimersByTimeAsync(0);
    const bodies = fetchMock.mock.calls.map((c) => JSON.parse(c[1].body));
    expect(bodies.map((b) => b.local)).toEqual([false, true]);
    expect(asked()).toEqual(['Where is it', 'Where is it']);
    expect(state).toMatchObject({ live: true, phase: 'thinking' });
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0].error).toBeNull();
  });

  it('shows the error where no local model is allowed', async () => {
    fetchMock.mockResolvedValueOnce(unconfigured(false));
    hear('Where is it', true);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(state.turns[0].error).toBe('No agent');
  });

  describe('preparing early', () => {
    const live = () =>
      fetchMock.mock.calls.filter((c) => c[0] === '/api/ai/voice-test/live');
    beforeEach(() => {
      session.local = true;
      session.token = 'tok';
    });

    it('starts before the caller is done and asks only once', () => {
      hear('Can I cancel', false);
      vi.advanceTimersByTime(200);
      expect(live()).toHaveLength(1);
      expect(live()[0][1].headers['X-Callz-Live']).toBe('tok');
      expect(state.turns).toHaveLength(0);
      hear('Can I cancel?', true);
      expect(state.turns[0].question).toBe('Can I cancel?');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(live()[0][1].signal.aborted).toBe(false);
    });

    it('drops what it prepared when more words come', () => {
      hear('Can I cancel', false);
      vi.advanceTimersByTime(200);
      hear('Can I cancel my second order', true);
      expect(live()[0][1].signal.aborted).toBe(true);
      expect(asked().at(-1)).toBe('Can I cancel my second order');
    });

    it('drops it when the test ends', () => {
      hear('Can I cancel', false);
      vi.advanceTimersByTime(200);
      session.endCall();
      expect(live()[0][1].signal.aborted).toBe(true);
    });

    it('never prepares with a paid provider', () => {
      session.local = false;
      hear('Can I cancel', false);
      vi.advanceTimersByTime(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('answers small talk without the AI', () => {
      hear('Hi.', true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(state.turns[0]).toMatchObject({ question: 'Hi.', instant: true });
    });

    it('falls back to the ordinary path when the call token expired', async () => {
      const expired = vi.fn();
      session.dispose();
      session = new VoiceSession(
        (s) => (state = s),
        () => {},
        expired
      );
      session.local = true;
      session.token = 'old';
      fetchMock
        .mockResolvedValueOnce(new Response('{}', { status: 401 }))
        .mockResolvedValueOnce(
          new Response(
            '{"type":"start","model":"m","preparedMs":5}\n{"type":"text","text":"Yes."}\n'
          )
        );
      session.ask('Can I cancel');
      await vi.advanceTimersByTimeAsync(10);
      expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
        '/api/ai/voice-test/live',
        '/api/ai/voice-test',
      ]);
      expect(expired).toHaveBeenCalled();
      expect(state.turns[0]).toMatchObject({ answer: 'Yes.', done: true });
    });
  });
});
