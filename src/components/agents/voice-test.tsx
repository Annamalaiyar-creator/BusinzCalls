'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import {
  Download,
  Hand,
  Loader2,
  Mic,
  PhoneOff,
  RotateCcw,
  Send,
  ThumbsDown,
  ThumbsUp,
  Volume2,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import {
  csvCell,
  summarize,
  verdict,
  type Verdict,
} from '@/lib/voice/voice-test';
import { LOCAL_TEST_MODEL } from '@/lib/voice/local-model';
import {
  NATURAL_VOICES,
  fetchSpeech,
  naturalVoiceId,
  naturalVoiceURI,
} from '@/lib/voice/natural-voices';
import { pickVoice, rankVoices } from '@/lib/voice/voices';
import { CallerListener } from '@/lib/voice/caller-listener';
import { AUTO_LANGUAGE } from '@/lib/voice/language';
import {
  VoiceSession,
  openLiveCall,
  warmUpLocalModel,
  listenSupport,
  type ListenSupport,
  type VoiceState,
  type VoiceTurn,
} from '@/lib/voice/voice-session';

const LANGUAGES = [
  [AUTO_LANGUAGE, 'Auto-detect (any language)'],
  ['en-US', 'English (US)'],
  ['en-IN', 'English (India)'],
  ['hi-IN', 'हिन्दी'],
  ['ta-IN', 'தமிழ்'],
  ['es-ES', 'Español'],
  ['pt-BR', 'Português'],
  ['ko-KR', '한국어'],
] as const;

const SAMPLES = ['1', '2', '3', '4', '5'] as const;

const VERDICT_CLASS: Record<Verdict, string> = {
  good: 'text-status-good',
  ok: 'text-status-warning',
  slow: 'text-status-critical',
};

const LOCAL_STORAGE_KEY = 'callz:voice-test:local';

const FACTS_STORAGE_KEY = 'callz:voice-test:business-info';
const VOICE_STORAGE_KEY = 'callz:voice-test:voice:';

/**
 * Comfortably inside the server's LIVE_SESSION_MS, and inside the 5 minutes
 * after which Ollama unloads an unused model.
 */
const RENEW_CALL_MS = 4 * 60_000;

const noSubscription = () => () => {};
const canRecord = () => CallerListener.supported();

export function VoiceTest() {
  const t = useTranslations('Agents.voiceTest');
  // Unknown on the server; assume yes so the first render matches.
  const support = useSyncExternalStore<ListenSupport>(
    noSubscription,
    listenSupport,
    () => 'yes'
  );
  const sessionRef = useRef<VoiceSession | null>(null);
  const [state, setState] = useState<VoiceState | null>(null);
  // Auto-detect is the default: each caller's own language is used.
  const [language, setLanguage] = useState<string>(AUTO_LANGUAGE);
  // The language voices and samples use. Auto-detect starts in English.
  const lang = language === AUTO_LANGUAGE ? 'en-US' : language;
  // Automatic detection records the microphone, so it needs no browser
  // speech recognition, and works where that is blocked.
  const recordable = useSyncExternalStore<boolean>(
    noSubscription,
    canRecord,
    () => true
  );
  const canListen = language === AUTO_LANGUAGE ? recordable : support === 'yes';
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [voiceURI, setVoiceURI] = useState<string | null>(null);
  const [natural, setNatural] = useState<'checking' | 'yes' | 'no'>('checking');
  const sampleRef = useRef<HTMLAudioElement | null>(null);
  const [speak, setSpeak] = useState(true);
  const [local, setLocal] = useState(false);
  const [localAvailable, setLocalAvailable] = useState<boolean>(false);
  const [localModels, setLocalModels] = useState<string[]>([]);
  const [selectedLocalModel, setSelectedLocalModel] = useState<string>(LOCAL_TEST_MODEL);
  const [facts, setFacts] = useState('');
  // Whether Setup or the knowledge base already describes the business.
  const [savedFacts, setSavedFacts] = useState(true);
  const factsRef = useRef('');
  const tokenRef = useRef<string | null>(null);
  // Bumped to ask for a new call token after one expired.
  const [callNumber, setCallNumber] = useState(0);
  const [text, setText] = useState('');
  const [ratings, setRatings] = useState<Record<number, 'right' | 'wrong'>>({});
  const logRef = useRef<HTMLDivElement>(null);

  const choices = rankVoices(voices, lang);
  const voice = pickVoice(voices, lang, voiceURI);
  const hasNatural = natural === 'yes' && lang.startsWith('en');
  const naturalId = hasNatural
    ? (naturalVoiceId(voiceURI, lang) ??
      (lang === 'en-US' && !voiceURI ? NATURAL_VOICES[0].id : null))
    : null;
  const selectedURI = naturalId
    ? naturalVoiceURI(naturalId)
    : (voice?.voiceURI ?? null);

  // Created on first use, so the microphone and voices stay untouched until
  // the person asks for them.
  const rememberLocal = (next: boolean) => {
    setLocal(next);
    try {
      localStorage.setItem(LOCAL_STORAGE_KEY, String(next));
    } catch {
      // Persistence is best-effort.
    }
  };

  const session = () => {
    // A sample must not talk over the call.
    sampleRef.current?.pause();
    sampleRef.current = null;
    sessionRef.current ??= new VoiceSession(
      setState,
      () => rememberLocal(true),
      () => setCallNumber((n) => n + 1)
    );
    sessionRef.current.token = tokenRef.current;
    sessionRef.current.greet = local;
    sessionRef.current.facts = facts;
    sessionRef.current.setLanguage(language);
    sessionRef.current.voiceURI = selectedURI;
    sessionRef.current.speak = speak;
    sessionRef.current.local = local;
    return sessionRef.current;
  };

  // Restored after mount so the server and first client render match.
  // Only enable local mode when this server actually exposes local Ollama models.
  useEffect(() => {
    let known = '';
    let wantedLocal = false;
    try {
      known = localStorage.getItem(FACTS_STORAGE_KEY) ?? '';
      setFacts(known);
      factsRef.current = known;
      wantedLocal = localStorage.getItem(LOCAL_STORAGE_KEY) === 'true';
    } catch {
      return;
    }

    const abort = new AbortController();
    fetch('/api/ai/voice-test/local-models', { signal: abort.signal, cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : { available: false, models: [] }))
      .then((data: { available?: boolean; models?: string[] }) => {
        if (abort.signal.aborted) return;
        const models = Array.isArray(data.models) ? data.models : [];
        const ok = Boolean(data.available) && models.length > 0;
        setLocalAvailable(ok);
        setLocalModels(models);
        if (ok) {
          setSelectedLocalModel(models[0]);
          if (wantedLocal) {
            setLocal(true);
            warmUpLocalModel(known);
          }
        } else {
          setLocal(false);
          try {
            localStorage.setItem(LOCAL_STORAGE_KEY, 'false');
          } catch {
            // Best-effort
          }
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) {
          setLocalAvailable(false);
          setLocal(false);
        }
      });

    return () => abort.abort();
  }, []);

  // Browsers load voices lazily; ask early so the first answer can already
  // use an on-device one.
  useEffect(() => {
    if (!('speechSynthesis' in window)) return;
    const load = () => setVoices(window.speechSynthesis.getVoices());
    load();
    window.speechSynthesis.addEventListener('voiceschanged', load);
    return () =>
      window.speechSynthesis.removeEventListener('voiceschanged', load);
  }, []);

  // Also starts the voice on this machine, so the first answer isn't slow.
  useEffect(() => {
    const abort = new AbortController();
    fetch('/api/ai/voice-test/speech', { signal: abort.signal })
      .then((res) => res.json())
      .then((data) => setNatural(data.available ? 'yes' : 'no'))
      .catch(() => {
        if (!abort.signal.aborted) setNatural('no');
      });
    return () => abort.abort();
  }, []);

  // One sign-in check for the whole call, renewed before it runs out.
  useEffect(() => {
    if (!local) return;
    let ended = false;
    const open = async () => {
      const call = await openLiveCall().catch(() => null);
      if (ended) return;
      const token = call?.token ?? null;
      if (call) setSavedFacts(call.hasFacts);
      tokenRef.current = token;
      if (sessionRef.current) sessionRef.current.token = token;
    };
    void open();
    const timer = setInterval(() => {
      void open();
      warmUpLocalModel(factsRef.current);
    }, RENEW_CALL_MS);
    return () => {
      ended = true;
      clearInterval(timer);
      tokenRef.current = null;
      if (sessionRef.current) sessionRef.current.token = null;
    };
  }, [local, callNumber]);

  // Render the greeting and other fixed lines before the call starts.
  useEffect(() => {
    if (naturalId) void session().prepareLines();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `session` only carries current settings
  }, [naturalId, lang]);

  // A running call follows the selected voice, whatever changed it.
  useEffect(() => {
    if (sessionRef.current) sessionRef.current.voiceURI = selectedURI;
  }, [selectedURI]);

  // Each language remembers its own voice.
  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(VOICE_STORAGE_KEY + lang);
    } catch {
      // Persistence is best-effort.
    }
    setVoiceURI(saved);
  }, [lang]);

  useEffect(
    () => () => {
      sampleRef.current?.pause();
      sessionRef.current?.dispose();
      sessionRef.current = null;
    },
    []
  );

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [state]);

  const phase = state?.phase ?? 'idle';
  const live = state?.live ?? false;
  const turns = state?.turns ?? [];
  const busy = phase === 'thinking' || phase === 'speaking';
  const summary = summarize(
    // Ready-made lines are always quick and would flatter the result.
    turns.filter((turn) => !turn.instant).map((turn) => turn.gapMs)
  );
  const wrong = Object.values(ratings).filter((r) => r === 'wrong').length;
  const seconds = (ms: number) =>
    t('seconds', { value: (ms / 1000).toFixed(1) });

  const chooseLocal = (next: boolean) => {
    rememberLocal(next);
    if (sessionRef.current) sessionRef.current.local = next;
  };

  const preview = async (uri: string | null) => {
    const words = t(`voiceSample.${lang.split('-')[0]}`);
    window.speechSynthesis.cancel();
    sampleRef.current?.pause();
    const audio = new Audio();
    sampleRef.current = audio;
    const id = naturalVoiceId(uri, lang);
    if (id) {
      const blob = await fetchSpeech(
        words,
        id,
        undefined,
        tokenRef.current
      ).catch(() => null);
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      audio.onended = () => URL.revokeObjectURL(url);
      // Another sample, or a call, started while this one was rendering.
      if (sampleRef.current !== audio) return URL.revokeObjectURL(url);
      audio.src = url;
      await audio.play().catch(() => {});
      return;
    }
    const next = choices.find((v) => v.voiceURI === uri);
    if (!next) return;
    const sample = new SpeechSynthesisUtterance(words);
    sample.voice = next;
    sample.lang = next.lang;
    window.speechSynthesis.speak(sample);
  };

  const chooseVoice = (uri: string) => {
    setVoiceURI(uri);
    try {
      localStorage.setItem(VOICE_STORAGE_KEY + lang, uri);
    } catch {
      // Persistence is best-effort.
    }
    if (!live && !busy) void preview(uri);
  };

  const submit = () => {
    if (!text.trim()) return;
    session().ask(text);
    setText('');
  };

  const download = () => {
    const header =
      'question,answer,model,input,response_ms,listen_ms,prepare_ms,think_ms,speak_ms,first_sound_ms,instant,thinking_model,handoff,interrupted,rating,error';
    const rows = turns.map((turn) =>
      [
        turn.question,
        turn.answer,
        turn.model,
        turn.listenMs === null ? 'typed' : 'spoken',
        turn.gapMs,
        turn.listenMs,
        turn.prepareMs,
        turn.thinkMs,
        turn.speakMs,
        turn.ackMs ?? turn.gapMs,
        String(turn.instant),
        String(turn.thought),
        String(turn.handoff),
        String(turn.interrupted),
        ratings[turn.id] ?? '',
        turn.error,
      ]
        .map(csvCell)
        .join(',')
    );
    const url = URL.createObjectURL(
      new Blob([`﻿${[header, ...rows].join('\n')}`], { type: 'text/csv' })
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = 'voice-test.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_320px] xl:items-start">
      <div className="bg-card ring-foreground/8 flex h-[calc(100dvh-21rem)] min-h-[480px] flex-col overflow-hidden rounded-xl shadow-xs ring-1">
        {/* Call controls */}
        <div className="border-border flex flex-wrap items-center gap-3 border-b px-5 py-4">
          {live ? (
            <Button
              variant="destructive"
              onClick={() => sessionRef.current?.endCall()}
            >
              <PhoneOff />
              {t('end')}
            </Button>
          ) : (
            <Button onClick={() => session().startCall()} disabled={!canListen}>
              <Mic />
              {t('start')}
            </Button>
          )}
          <AutoDetectMicButton
            onTranscript={(transcript) => {
              if (transcript.trim()) session().ask(transcript.trim());
            }}
          />
          {busy && (
            <Button
              variant="outline"
              onClick={() => sessionRef.current?.interrupt()}
            >
              <Hand />
              {t('interrupt')}
            </Button>
          )}
          <span
            className={cn(
              'shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium',
              local
                ? 'bg-blue-500/10 text-blue-700 dark:text-blue-300'
                : 'bg-muted text-muted-foreground'
            )}
          >
            {local && localAvailable ? `Local · ${selectedLocalModel}` : 'Cloud AI'}
          </span>
          <p
            role="status"
            className="text-muted-foreground flex min-w-0 flex-1 items-center gap-2 text-sm"
          >
            {phase === 'listening' && (
              <span className="bg-status-critical size-2 shrink-0 animate-pulse rounded-full" />
            )}
            {phase === 'thinking' && (
              <Loader2 className="size-4 animate-spin" />
            )}
            {phase === 'speaking' && (
              <Volume2 className="text-primary size-4" />
            )}
            <span className="truncate">
              {state?.interim ||
                (phase === 'listening' && state
                  ? t(`hearing.${state.hearing}`)
                  : t(`phase.${phase}`))}
            </span>
          </p>
        </div>

        {(!canListen || state?.error) && (
          <p
            role="alert"
            className="text-status-critical border-border border-b px-5 py-3 text-sm"
          >
            {!canListen
              ? t(
                  support === 'brave' && language !== AUTO_LANGUAGE
                    ? 'brave'
                    : 'unsupported'
                )
              : t(`errors.${state!.error!}`)}
            {!canListen || !state?.errorDetail ? null : ` ${state.errorDetail}`}
          </p>
        )}

        {/* Conversation */}
        <div ref={logRef} className="flex-1 space-y-6 overflow-y-auto p-5">
          {turns.length === 0 && (
            <div className="mx-auto max-w-lg py-4">
              <h2 className="text-foreground text-base font-semibold">
                {t('emptyTitle')}
              </h2>
              <p className="text-muted-foreground mt-1 text-sm">
                {t('emptyDesc')}
              </p>
              <p className="text-foreground mt-5 mb-2 text-sm font-medium">
                {t('samplesTitle')}
              </p>
              <div className="flex flex-col items-start gap-2">
                {SAMPLES.map((key) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => session().ask(t(`samples.${key}`))}
                    className="border-border hover:bg-muted focus-visible:ring-ring rounded-lg border px-3 py-2 text-left text-sm outline-none focus-visible:ring-2"
                  >
                    {t(`samples.${key}`)}
                  </button>
                ))}
              </div>
            </div>
          )}
          {turns.map((turn) => (
            <TurnView
              key={turn.id}
              turn={turn}
              seconds={seconds}
              onUseLocal={() => {
                chooseLocal(true);
                session().local = true;
                sessionRef.current?.ask(turn.question);
              }}
              rating={ratings[turn.id]}
              onRate={(rating) =>
                setRatings((all) => ({ ...all, [turn.id]: rating }))
              }
            />
          ))}
        </div>

        <form
          className="border-border flex gap-2 border-t p-3"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <Input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={t('typePlaceholder')}
            aria-label={t('typePlaceholder')}
            maxLength={2000}
          />
          <Button
            type="submit"
            size="icon-lg"
            aria-label={t('send')}
            disabled={!text.trim()}
          >
            <Send />
          </Button>
        </form>
      </div>

      <aside className="space-y-5">
        <section className="bg-card ring-foreground/8 rounded-xl p-5 shadow-xs ring-1">
          <label
            htmlFor="voice-test-facts"
            className="text-foreground text-sm font-semibold"
          >
            {t('facts')}
          </label>
          {!facts.trim() && !savedFacts && (
            <p className="text-status-warning mt-2 text-sm">{t('noFacts')}</p>
          )}
          <Textarea
            id="voice-test-facts"
            className="mt-3 max-h-64 min-h-36"
            maxLength={6000}
            value={facts}
            placeholder={t('factsPlaceholder')}
            onChange={(e) => {
              setFacts(e.target.value);
              factsRef.current = e.target.value;
              if (sessionRef.current) sessionRef.current.facts = e.target.value;
              try {
                localStorage.setItem(FACTS_STORAGE_KEY, e.target.value);
              } catch {
                // Persistence is best-effort.
              }
            }}
            // Read ahead once, so the next answer isn't slowed by it.
            onBlur={() => local && warmUpLocalModel(facts)}
          />
          <p className="text-muted-foreground mt-2 text-xs leading-relaxed">
            {t('factsHint')}
          </p>
        </section>

        <section className="bg-card ring-foreground/8 rounded-xl p-5 shadow-xs ring-1">
          <h2 className="text-foreground text-sm font-semibold">
            {t('results')}
          </h2>
          {summary ? (
            <>
              <p
                className={cn(
                  'mt-3 text-3xl font-bold tabular-nums',
                  VERDICT_CLASS[verdict(summary.medianMs)]
                )}
              >
                {seconds(summary.medianMs)}
              </p>
              <p className="text-muted-foreground text-sm">
                {t(`verdict.${verdict(summary.medianMs)}`)}
              </p>
              <dl className="mt-4 space-y-2 text-sm">
                <Stat label={t('answers')} value={String(summary.count)} />
                <Stat label={t('slowest')} value={seconds(summary.worstMs)} />
                <Stat
                  label={t('withinTwo')}
                  value={`${Math.round(summary.withinMax * 100)}%`}
                />
                <Stat label={t('wrongAnswers')} value={String(wrong)} />
              </dl>
              {summary.count < 20 && (
                <p className="text-muted-foreground mt-3 text-xs">
                  {t('moreTurns')}
                </p>
              )}
            </>
          ) : (
            <p className="text-muted-foreground mt-2 text-sm">
              {t('noResults')}
            </p>
          )}
          {turns.length > 0 && (
            <div className="mt-4 flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={download}>
                <Download />
                {t('download')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  sessionRef.current?.reset();
                  setRatings({});
                }}
              >
                <RotateCcw />
                {t('reset')}
              </Button>
            </div>
          )}
        </section>

        <section className="bg-card ring-foreground/8 space-y-4 rounded-xl p-5 shadow-xs ring-1">
          <label className="block space-y-2 text-sm font-medium">
            <span>{t('language')}</span>
            <select
              value={language}
              onChange={(e) => {
                setLanguage(e.target.value);
                sessionRef.current?.setLanguage(e.target.value);
              }}
              className="border-input bg-card h-9 w-full rounded-lg border px-3 text-sm"
            >
              {LANGUAGES.map(([code, label]) => (
                <option key={code} value={code}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <div className="space-y-2 text-sm font-medium">
            <label htmlFor="voice-test-voice">{t('voice')}</label>
            <div className="flex gap-2">
              <select
                id="voice-test-voice"
                value={selectedURI ?? ''}
                onChange={(e) => chooseVoice(e.target.value)}
                disabled={!selectedURI}
                className="border-input bg-card h-9 w-full min-w-0 rounded-lg border px-3 text-sm"
              >
                {!selectedURI && <option value="">{t('noVoice')}</option>}
                {hasNatural &&
                  NATURAL_VOICES.map((v) => (
                    <option key={v.id} value={naturalVoiceURI(v.id)}>
                      {t('naturalVoice', { name: v.name, lang: v.lang })}
                    </option>
                  ))}
                {choices.map((v, idx) => (
                  <option
                    key={`${v.voiceURI}-${v.lang}-${idx}`}
                    value={v.voiceURI}
                  >
                    {v.localService
                      ? `${v.name} · ${v.lang}`
                      : t('onlineVoice', { name: v.name })}
                  </option>
                ))}
              </select>
              <Button
                variant="outline"
                size="icon-lg"
                aria-label={t('hearVoice')}
                disabled={!selectedURI || live || busy}
                onClick={() => void preview(selectedURI)}
              >
                <Volume2 />
              </Button>
            </div>
          </div>
          {localAvailable && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-4 text-sm font-medium">
                <span id="voice-test-local">
                  {t('local', { model: selectedLocalModel })}
                </span>
                <Switch
                  aria-labelledby="voice-test-local"
                  checked={local}
                  onCheckedChange={(next) => {
                    chooseLocal(next);
                    if (next) {
                      warmUpLocalModel(facts);
                    }
                  }}
                />
              </div>
              {local && localModels.length > 1 && (
                <select
                  value={selectedLocalModel}
                  onChange={(e) => setSelectedLocalModel(e.target.value)}
                  className="border-input bg-card h-9 w-full rounded-lg border px-3 text-sm"
                >
                  {localModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}
          <div className="flex items-center justify-between gap-4 text-sm font-medium">
            <span id="voice-test-aloud">{t('aloud')}</span>
            <Switch
              aria-labelledby="voice-test-aloud"
              checked={speak}
              onCheckedChange={(next) => {
                setSpeak(next);
                if (sessionRef.current) sessionRef.current.speak = next;
              }}
            />
          </div>
          <p className="text-muted-foreground text-xs leading-relaxed">
            {t('privacy')}
          </p>
        </section>
      </aside>
    </div>
  );
}

function AutoDetectMicButton({
  onTranscript,
}: {
  onTranscript: (text: string) => void;
}) {
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [detected, setDetected] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);

  const stopRecording = () => {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
    setRecording(false);
  };

  const startRecording = async () => {
    setErr(null);
    setDetected(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : '';
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((tr) => tr.stop());
        const blob = new Blob(chunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        if (blob.size < 200) return;
        setTranscribing(true);
        try {
          const fd = new FormData();
          fd.append('audio', blob, 'speech.webm');
          const res = await fetch('/api/ai/voice-test/transcribe', {
            method: 'POST',
            body: fd,
          });
          const data = (await res.json().catch(() => ({}))) as {
            text?: string;
            language?: string | null;
            error?: string;
          };
          if (!res.ok) {
            setErr(data.error || 'Could not transcribe audio.');
            return;
          }
          if (data.language) setDetected(data.language);
          if (data.text) onTranscript(data.text);
          else setErr('Could not hear speech — try speaking a little closer.');
        } catch {
          setErr('Network error while transcribing.');
        } finally {
          setTranscribing(false);
        }
      };
      recorderRef.current = recorder;
      recorder.start();
      setRecording(true);
    } catch {
      setErr('Microphone permission denied.');
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant={recording ? 'destructive' : 'outline'}
        disabled={transcribing}
        onClick={recording ? stopRecording : startRecording}
      >
        {transcribing ? (
          <Loader2 className="animate-spin" />
        ) : recording ? (
          <PhoneOff />
        ) : (
          <Mic />
        )}
        {transcribing
          ? 'Detecting language...'
          : recording
            ? 'Stop & Send'
            : 'Auto-detect Mic'}
      </Button>
      {detected && (
        <span className="bg-muted text-muted-foreground rounded-md px-2 py-0.5 text-xs font-medium capitalize">
          {detected}
        </span>
      )}
      {err && <span className="text-status-critical text-xs">{err}</span>}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-foreground font-medium tabular-nums">{value}</dd>
    </div>
  );
}

function TurnView({
  turn,
  seconds,
  onUseLocal,
  rating,
  onRate,
}: {
  turn: VoiceTurn;
  seconds: (ms: number) => string;
  onUseLocal: () => void;
  rating?: 'right' | 'wrong';
  onRate: (rating: 'right' | 'wrong') => void;
}) {
  const t = useTranslations('Agents.voiceTest');
  const steps = (
    [
      ['listen', turn.listenMs],
      ['prepare', turn.prepareMs],
      ['think', turn.thinkMs],
      ['speak', turn.speakMs],
    ] as const
  ).filter((step): step is [(typeof step)[0], number] => step[1] !== null);

  return (
    <div className="space-y-2">
      {turn.question && (
        <p className="bg-primary text-primary-foreground ml-auto w-fit max-w-[80%] rounded-2xl rounded-br-sm px-4 py-2.5 text-sm">
          {turn.question}
        </p>
      )}
      {turn.answer && (
        <p className="bg-muted text-foreground w-fit max-w-[80%] rounded-2xl rounded-bl-sm px-4 py-2.5 text-sm whitespace-pre-wrap">
          {turn.answer}
        </p>
      )}
      {turn.error && (
        <p className="text-status-critical text-sm">{turn.error}</p>
      )}
      {turn.errorCode === 'ai_not_configured' && (
        <Button variant="outline" size="sm" onClick={onUseLocal}>
          {t('useLocal', { model: LOCAL_TEST_MODEL })}
        </Button>
      )}
      {turn.handoff && (
        <p className="text-status-warning text-sm font-medium">
          {t('handoff')}
        </p>
      )}
      <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {turn.gapMs !== null && (
          <span
            className={cn(
              'text-sm font-semibold tabular-nums',
              VERDICT_CLASS[verdict(turn.gapMs)]
            )}
          >
            {t('responded', { time: seconds(turn.gapMs) })}
          </span>
        )}
        {turn.ackMs !== null && (
          <span className="tabular-nums">
            {t('step.ack')} {seconds(turn.ackMs)}
          </span>
        )}
        {turn.instant && <span>{t('instant')}</span>}
        {steps.map(([key, ms]) => (
          <span key={key} className="tabular-nums">
            {t(`step.${key}`)} {seconds(ms)}
          </span>
        ))}
        {turn.interrupted && <span>{t('interrupted')}</span>}
        {turn.done && turn.answer && !turn.instant && (
          <span className="flex gap-1">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t('rateRight')}
              aria-pressed={rating === 'right'}
              onClick={() => onRate('right')}
            >
              <ThumbsUp
                className={cn(rating === 'right' && 'text-status-good')}
              />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t('rateWrong')}
              aria-pressed={rating === 'wrong'}
              onClick={() => onRate('wrong')}
            >
              <ThumbsDown
                className={cn(rating === 'wrong' && 'text-status-critical')}
              />
            </Button>
          </span>
        )}
      </div>
      {turn.thought && (
        <p className="text-muted-foreground text-xs">
          {t('thought', { model: turn.model ?? '' })}
        </p>
      )}
    </div>
  );
}
