'use client';

import { useEffect, useRef, useState } from 'react';
import {
  Phone,
  PhoneIncoming,
  PhoneOutgoing,
  PhoneOff,
  Bot,
  Users,
  ShieldCheck,
  Code2,
  Loader2,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Volume2,
  FileText,
  Sparkles,
  Copy,
  Save,
  Mic,
  MicOff,
  ChevronDown,
} from 'lucide-react';
import { toast } from 'sonner';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import {
  CallerListener,
  transcribeCallerTurn,
} from '@/lib/voice/caller-listener';

type RoutingMode = 'human' | 'ai' | 'hybrid';
type FallbackMode = 'ai' | 'queue' | 'voicemail' | 'callback';
type Tab = 'history' | 'voice' | 'settings' | 'api';

interface CallingSettings {
  routingMode: RoutingMode;
  noAgentFallback: FallbackMode;
  consentEnabled: boolean;
  consentText: string;
  consentAudioUrl: string | null;
  autoGrantCallbackPermission: boolean;
  callInstructions: string | null;
  voiceAiProvider: 'openai' | 'anthropic' | 'openai_compatible' | null;
  voiceAiModel: string | null;
  voiceAiBaseUrl: string | null;
  hasVoiceAiApiKey?: boolean;
  hasElevenLabsApiKey?: boolean;
  elevenLabsVoiceId: string | null;
  elevenLabsModelId: string;
  hasSarvamApiKey?: boolean;
  sarvamVoice: string;
  sarvamLanguage: string;
  sarvamModel: string;
}

interface ElevenVoice {
  id: string;
  name: string;
  category: string;
  previewUrl: string | null;
}

interface CallRow {
  id: string;
  direction: 'inbound' | 'outbound';
  channel: 'whatsapp' | 'pstn';
  handledBy: RoutingMode;
  toNumber: string;
  fromNumber: string | null;
  message: string;
  status: string | null;
  durationSeconds: number | null;
  recordingUrl: string | null;
  transcript: string | null;
  summary: string | null;
  contactName: string | null;
  isVip?: boolean;
  doNotCall?: boolean;
  sdpOffer?: string | null;
  createdAt: string;
}

const DEFAULT_SETTINGS: CallingSettings = {
  routingMode: 'human',
  noAgentFallback: 'ai',
  consentEnabled: true,
  consentText: 'This call may be recorded for quality and training purposes.',
  consentAudioUrl: null,
  autoGrantCallbackPermission: true,
  callInstructions: '',
  voiceAiProvider: null,
  voiceAiModel: '',
  voiceAiBaseUrl: '',
  hasVoiceAiApiKey: false,
  hasElevenLabsApiKey: false,
  elevenLabsVoiceId: null,
  elevenLabsModelId: 'eleven_multilingual_v2',
  hasSarvamApiKey: false,
  sarvamVoice: 'shubh',
  sarvamLanguage: 'ta-IN',
  sarvamModel: 'bulbul:v3',
};

const VOICE_AI_PRESETS = [
  {
    id: 'groq',
    label: 'Groq (Free & Fast)',
    provider: 'openai_compatible' as const,
    baseUrl: 'https://api.groq.com/openai/v1',
    models: [
      'openai/gpt-oss-20b',
      'openai/gpt-oss-120b',
      'llama-3.1-8b-instant',
      'meta-llama/llama-4-scout-17b-16e-instruct',
      'qwen/qwen3-32b',
    ],
  },
  {
    id: 'gemini',
    label: 'Google Gemini (Free Tier)',
    provider: 'openai_compatible' as const,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    models: ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-2.5-flash-lite'],
  },
  {
    id: 'openai',
    label: 'OpenAI (GPT)',
    provider: 'openai' as const,
    baseUrl: '',
    models: ['gpt-5.4-mini', 'gpt-4o-mini', 'gpt-4o'],
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    provider: 'anthropic' as const,
    baseUrl: '',
    models: [
      'claude-haiku-4-5-20251001',
      'claude-sonnet-4-5-20250929',
      'claude-opus-4-5-20251101',
    ],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    provider: 'openai_compatible' as const,
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'mistral',
    label: 'Mistral',
    provider: 'openai_compatible' as const,
    baseUrl: 'https://api.mistral.ai/v1',
    models: ['mistral-small-latest', 'mistral-large-latest'],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    provider: 'openai_compatible' as const,
    baseUrl: 'https://openrouter.ai/api/v1',
    models: [],
  },
  {
    id: 'custom',
    label: 'Custom OpenAI-Compatible API',
    provider: 'openai_compatible' as const,
    baseUrl: '',
    models: [],
  },
] as const;

function matchVoicePreset(settings: CallingSettings): string {
  if (!settings.voiceAiProvider) return '';
  if (settings.voiceAiProvider === 'openai') return 'openai';
  if (settings.voiceAiProvider === 'anthropic') return 'anthropic';
  const url = (settings.voiceAiBaseUrl ?? '').replace(/\/+$/, '').toLowerCase();
  const found = VOICE_AI_PRESETS.find(
    (p) => p.baseUrl && p.baseUrl.replace(/\/+$/, '').toLowerCase() === url
  );
  return found?.id ?? 'custom';
}

const SELECT_CLS =
  'border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-9 w-full appearance-none rounded-md border pl-3 pr-9 text-sm outline-none focus-visible:ring-2';

function SelectField({
  id,
  value,
  onChange,
  className,
  children,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn('relative w-full', className)}>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={SELECT_CLS}
      >
        {children}
      </select>
      <ChevronDown className="text-muted-foreground pointer-events-none absolute top-1/2 right-3 h-4 w-4 -translate-y-1/2" />
    </div>
  );
}

export default function CallsPage() {
  const [tab, setTab] = useState<Tab>('voice');
  const [calls, setCalls] = useState<CallRow[]>([]);
  const [settings, setSettings] = useState<CallingSettings>(DEFAULT_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [calling, setCalling] = useState(false);
  const [selectedCall, setSelectedCall] = useState<CallRow | null>(null);
  const [dialNumber, setDialNumber] = useState('');
  const [dialNote, setDialNote] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [voiceAiKeyInput, setVoiceAiKeyInput] = useState('');
  const [elevenKeyInput, setElevenKeyInput] = useState('');
  const [sarvamKeyInput, setSarvamKeyInput] = useState('');
  const [sarvamPreviewing, setSarvamPreviewing] = useState(false);
  const [elevenVoices, setElevenVoices] = useState<ElevenVoice[]>([]);
  const [loadingVoices, setLoadingVoices] = useState(false);
  const [cloneName, setCloneName] = useState('');
  const [cloneFile, setCloneFile] = useState<File | null>(null);
  const [cloning, setCloning] = useState(false);
  const [previewText, setPreviewText] = useState(
    'Hello! Vanakkam, epdi irukinga? How can I help you today?'
  );
  const [previewing, setPreviewing] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [recordedPreviewUrl, setRecordedPreviewUrl] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordStreamRef = useRef<MediaStream | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);
  const [liveCallId, setLiveCallId] = useState<string | null>(null);
  const [liveCallStatus, setLiveCallStatus] = useState<string>('');
  const [liveMuted, setLiveMuted] = useState(false);
  const [liveAiMode, setLiveAiMode] = useState(false);
  const [liveAiSpeaking, setLiveAiSpeaking] = useState(false);
  const [liveDetectedLang, setLiveDetectedLang] = useState<string>('');
  const [liveSttProvider, setLiveSttProvider] = useState<string>('');
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const autoAnsweredIdsRef = useRef<Set<string>>(new Set());
  const sttWarnedRef = useRef(false);
  const [selfTesting, setSelfTesting] = useState(false);
  const [selfTest, setSelfTest] = useState<
    Array<{ step: string; ok: boolean; detail: string; ms: number }> | null
  >(null);

  async function runSelfTest() {
    setSelfTesting(true);
    setSelfTest(null);
    try {
      const res = await fetch('/api/voice/self-test', { method: 'POST' });
      const json = (await res.json().catch(() => ({}))) as {
        checks?: Array<{ step: string; ok: boolean; detail: string; ms: number }>;
        error?: string;
      };
      if (!res.ok || !json.checks) throw new Error(json.error || `Self-test failed (${res.status})`);
      setSelfTest(json.checks);
      if (json.checks.filter((c) => !c.step.includes('(backup)')).every((c) => c.ok)) toast.success('All AI call checks passed.');
      else toast.error('Some AI call checks failed — see the results above the tabs.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Self-test failed.');
    } finally {
      setSelfTesting(false);
    }
  }
  const [liveTranscript, setLiveTranscript] = useState<
    Array<{ role: 'ai' | 'caller' | 'agent'; text: string; at: string }>
  >([]);
  const livePcRef = useRef<RTCPeerConnection | null>(null);
  const liveCallIdRef = useRef<string | null>(null);
  const liveStatusPollRef = useRef<number | null>(null);
  const aiAbortRef = useRef<AbortController | null>(null);
  const liveStreamRef = useRef<MediaStream | null>(null);
  const liveAudioRef = useRef<HTMLAudioElement | null>(null);
  const liveCallStartedAtRef = useRef<number | null>(null);
  const liveTranscriptRef = useRef<
    Array<{ role: 'ai' | 'caller' | 'agent'; text: string; at: string }>
  >([]);
  const aiAudioCtxRef = useRef<AudioContext | null>(null);
  const aiDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const aiListenerRef = useRef<CallerListener | null>(null);
  const aiMessagesRef = useRef<Array<{ role: 'user' | 'assistant'; content: string }>>([]);
  const aiActiveRef = useRef(false);
  const aiStartedLoopRef = useRef(false);
  const aiRemoteStreamRef = useRef<MediaStream | null>(null);
  const aiPurposeRef = useRef('');
  const aiSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const aiCallerLangRef = useRef<string | null>(null);
  const aiSenderRef = useRef<RTCRtpSender | null>(null);
  const aiBusyRef = useRef(false);

  function appendLiveTurn(role: 'ai' | 'caller' | 'agent', text: string) {
    const clean = text.trim();
    if (!clean) return;
    const entry = { role, text: clean, at: new Date().toLocaleTimeString() };
    liveTranscriptRef.current = [...liveTranscriptRef.current, entry];
    setLiveTranscript(liveTranscriptRef.current);
    window.setTimeout(() => {
      transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }, 30);
  }

  function cleanupLiveCall() {
    aiActiveRef.current = false;
    aiStartedLoopRef.current = false;
    aiBusyRef.current = false;
    if (liveStatusPollRef.current) {
      window.clearInterval(liveStatusPollRef.current);
      liveStatusPollRef.current = null;
    }
    try {
      aiAbortRef.current?.abort();
    } catch {
      // ignore
    }
    aiAbortRef.current = null;
    try {
      aiSourceRef.current?.stop();
    } catch {
      // Already stopped
    }
    aiSourceRef.current = null;
    aiListenerRef.current?.close();
    aiListenerRef.current = null;
    aiSenderRef.current = null;
    aiRemoteStreamRef.current = null;
    void aiAudioCtxRef.current?.close().catch(() => {});
    aiAudioCtxRef.current = null;
    aiDestRef.current = null;
    livePcRef.current?.close();
    livePcRef.current = null;
    liveCallIdRef.current = null;
    liveStreamRef.current?.getTracks().forEach((t) => t.stop());
    liveStreamRef.current = null;
    if (liveAudioRef.current) liveAudioRef.current.srcObject = null;
    liveCallStartedAtRef.current = null;
    aiMessagesRef.current = [];
    aiCallerLangRef.current = null;
    setLiveCallId(null);
    setLiveCallStatus('');
    setLiveMuted(false);
    setLiveAiMode(false);
    setLiveAiSpeaking(false);
    setLiveDetectedLang('');
    setLiveSttProvider('');
    sttWarnedRef.current = false;
  }

  async function synthesizeTtsBytes(text: string): Promise<ArrayBuffer | null> {
    const errors: string[] = [];
    // 0. Self-Hosted Piper TTS (100% free, unlimited, zero API credits) when running on VPS.
    {
      const res = await fetch('/api/voice/local/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, language: aiCallerLangRef.current || 'English' }),
      });
      if (res.ok) return res.arrayBuffer();
      // Ignore 503 ("not configured") silently; report real Piper errors.
      if (res.status !== 503) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        errors.push(`Local Piper: ${errJson.error || res.status}`);
      }
    }
    // 1. Gemini voice (free tier on your Gemini key). Tanglish is spoken in a native Tamil accent.
    {
      const res = await fetch('/api/voice/gemini/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, language: aiCallerLangRef.current || 'English' }),
      });
      if (res.ok) return res.arrayBuffer();
      const errJson = (await res.json().catch(() => ({}))) as { error?: string };
      errors.push(`Gemini: ${errJson.error || res.status}`);
    }
    // 2. Sarvam AI, then 3. ElevenLabs, when they have credits.
    if (settings.hasSarvamApiKey) {
      const res = await fetch('/api/voice/sarvam/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          speaker: settings.sarvamVoice || 'shubh',
          language: settings.sarvamLanguage || 'ta-IN',
          model: settings.sarvamModel || 'bulbul:v3',
        }),
      });
      if (res.ok) return res.arrayBuffer();
      const errJson = (await res.json().catch(() => ({}))) as { error?: string };
      errors.push(`Sarvam: ${errJson.error || res.status}`);
    }
    if (settings.hasElevenLabsApiKey && settings.elevenLabsVoiceId) {
      const res = await fetch('/api/voice/elevenlabs/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          voiceId: settings.elevenLabsVoiceId,
          modelId: settings.elevenLabsModelId || 'eleven_multilingual_v2',
        }),
      });
      if (res.ok) return res.arrayBuffer();
      const errJson = (await res.json().catch(() => ({}))) as { error?: string };
      errors.push(`ElevenLabs: ${errJson.error || res.status}`);
    }
    if (errors.length > 0) {
      toast.error(`AI voice TTS failed — ${errors.join(' | ')}`);
    } else {
      toast.error(
        'No AI voice key configured. Save a Sarvam AI or ElevenLabs API key in Calls → Voice & AI Cloning.'
      );
    }
    return null;
  }

  async function speakThroughBridge(text: string): Promise<void> {
    const clean = text.trim();
    if (!clean || !aiActiveRef.current) return;
    const ctx = aiAudioCtxRef.current;
    const dest = aiDestRef.current;
    if (!ctx || !dest) return;
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    setLiveAiSpeaking(true);
    setLiveCallStatus('AI Speaking · Monitor (Muted)');
    try {
      const bytes = await synthesizeTtsBytes(clean);
      if (!bytes || !aiActiveRef.current) return;
      const audioBuf = await ctx.decodeAudioData(bytes.slice(0));
      if (!aiActiveRef.current) return;
      await new Promise<void>((resolve) => {
        const src = ctx.createBufferSource();
        src.buffer = audioBuf;
        // Send to WhatsApp caller AND play locally so supervisor can listen silently.
        src.connect(dest);
        src.connect(ctx.destination);
        aiSourceRef.current = src;
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          aiListenerRef.current?.stopBargeIn();
          if (aiSourceRef.current === src) aiSourceRef.current = null;
          resolve();
        };
        src.onended = done;
        // Barge-in: if caller speaks while AI is talking, stop immediately and listen!
        aiListenerRef.current?.watchBargeIn(() => {
          try {
            src.stop();
          } catch {
            // Already stopped
          }
          setLiveCallStatus('Caller interrupted · Listening...');
          done();
        });
        src.start(0);
      });
    } catch (err) {
      toast.error(
        `Could not play AI audio: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setLiveAiSpeaking(false);
    }
  }

  async function fetchAiReply(
    userText: string,
    callerLanguage: string | null
  ): Promise<string> {
    const nextMessages: Array<{ role: 'user' | 'assistant'; content: string }> = [
      ...aiMessagesRef.current,
      { role: 'user', content: userText },
    ];
    aiMessagesRef.current = nextMessages.slice(-20);
    const controller = new AbortController();
    aiAbortRef.current = controller;
    const timeoutId = window.setTimeout(() => controller.abort(), 25000);
    let res: Response;
    try {
      res = await fetch('/api/ai/voice-test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          messages: aiMessagesRef.current,
          business_info: aiPurposeRef.current || undefined,
          caller_language: callerLanguage || undefined,
        }),
      });
    } catch (err) {
      window.clearTimeout(timeoutId);
      if (aiActiveRef.current && err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('AI took too long to reply (25s). Check AI Agents → Setup key.');
      }
      throw err;
    }
    if (!res.ok || !res.body) {
      window.clearTimeout(timeoutId);
      const errJson = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(`AI reply failed (${res.status})${errJson.error ? `: ${errJson.error}` : ''}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let full = '';
    let streamError: string | null = null;
    let handoff = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line) as {
            type?: string;
            text?: string;
            error?: string;
            handoff?: boolean;
          };
          if (ev.type === 'text' && ev.text) full += ev.text;
          else if (ev.type === 'error') streamError = ev.error || 'AI could not reply.';
          else if (ev.type === 'done' && ev.handoff) handoff = true;
        } catch {
          // Ignore malformed chunk
        }
      }
    }
    window.clearTimeout(timeoutId);
    let reply = full.trim();
    // The AI chose to hand off to a human but said nothing: speak a short handoff line.
    if (!reply && handoff) {
      reply =
        callerLanguage === 'Tanglish'
          ? 'Seri, namma team ungala seekiram call pannuvaanga.'
          : "Sure, our team will call you back shortly.";
    }
    if (!reply && streamError) {
      throw new Error(`AI reply failed: ${streamError}`);
    }
    if (!reply) {
      throw new Error('AI returned an empty reply. Check AI Agents → Setup or the Dedicated Voice AI Key.');
    }
    if (reply) {
      aiMessagesRef.current = [
        ...aiMessagesRef.current,
        { role: 'assistant' as const, content: reply },
      ].slice(-20);
    }
    return reply;
  }

  function scheduleNextCallerTurn() {
    if (!aiActiveRef.current) return;
    const listener = aiListenerRef.current;
    if (!listener) return;
    setLiveCallStatus('Listening to caller · Monitor (Muted)');
    listener.listen({
      onHearing: (heard) => {
        if (!aiActiveRef.current || aiBusyRef.current) return;
        if (heard) setLiveCallStatus('Caller speaking... · Monitor (Muted)');
      },
      onNoSpeech: () => {
        if (!aiActiveRef.current) return;
        scheduleNextCallerTurn();
      },
      onTurn: (turn) => {
        if (!aiActiveRef.current || aiBusyRef.current) return;
        aiBusyRef.current = true;
        void (async () => {
          try {
            setLiveCallStatus('Thinking... · Monitor (Muted)');
            const controller = new AbortController();
            aiAbortRef.current = controller;
            const tr = await transcribeCallerTurn(turn.blob, controller.signal);
            if (!aiActiveRef.current) return;
            if (tr.provider) setLiveSttProvider(tr.provider);
            if (tr.sttWarning && !sttWarnedRef.current) {
              sttWarnedRef.current = true;
              toast.warning(tr.sttWarning, { duration: 12000 });
            }
            if (!tr.text) {
              aiBusyRef.current = false;
              scheduleNextCallerTurn();
              return;
            }
            if (tr.language) {
              const normLang = tr.language.toLowerCase();
              if (normLang === 'tamil' || normLang === 'tanglish') {
                aiCallerLangRef.current = 'Tanglish';
                setLiveDetectedLang('Tanglish');
              } else if (normLang === 'english') {
                // Keep Tanglish sticky during a Tanglish call unless caller speaks a clear English sentence.
                const wordCount = tr.text.trim().split(/\s+/).length;
                if (!aiCallerLangRef.current || wordCount >= 4) {
                  aiCallerLangRef.current = 'English';
                  setLiveDetectedLang('English');
                }
              }
            }
            appendLiveTurn('caller', tr.text);
            const reply = await fetchAiReply(tr.text, aiCallerLangRef.current);
            if (!aiActiveRef.current) return;
            if (reply) {
              appendLiveTurn('ai', reply);
              await speakThroughBridge(reply);
            }
          } catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') return;
            if (!aiActiveRef.current) return;
            toast.error(err instanceof Error ? err.message : 'AI turn error');
          } finally {
            aiAbortRef.current = null;
            aiBusyRef.current = false;
            if (aiActiveRef.current) scheduleNextCallerTurn();
          }
        })();
      },
    });
  }

  async function triggerAiGreeting() {
    if (!aiActiveRef.current || aiBusyRef.current) return;
    aiBusyRef.current = true;
    aiListenerRef.current?.cancel();
    try {
      const greetingPrompt = aiPurposeRef.current
        ? `The caller just answered the WhatsApp call. Greet them warmly in 1 short sentence and mention: ${aiPurposeRef.current}`
        : 'The caller just answered the WhatsApp call. Greet them warmly in 1 short sentence and ask how you can help.';
      const greeting = await fetchAiReply(greetingPrompt, null);
      if (greeting && aiActiveRef.current) {
        appendLiveTurn('ai', greeting);
        await speakThroughBridge(greeting);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Greeting failed.');
    } finally {
      aiBusyRef.current = false;
      if (aiActiveRef.current) scheduleNextCallerTurn();
    }
  }

  async function maybeStartAiBridge() {
    if (!aiActiveRef.current || aiStartedLoopRef.current) return;
    const remote = aiRemoteStreamRef.current;
    if (!remote) return;
    aiStartedLoopRef.current = true;
    try {
      const listener = new CallerListener();
      await listener.open(remote);
      aiListenerRef.current = listener;

      // Meta connects WebRTC while the phone is STILL ringing, so do NOT speak yet.
      // Wait silently until the caller actually picks up and says "Hello?" (or tap "Greet").
      setLiveCallStatus('Ringing · AI waits for caller to say Hello');
      scheduleNextCallerTurn();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not start AI voice bridge.'
      );
    }
  }

  async function takeOverHumanAudio() {
    if (!livePcRef.current) return;
    try {
      aiActiveRef.current = false;
      try {
        aiSourceRef.current?.stop();
      } catch {
        // ignore
      }
      aiListenerRef.current?.close();
      aiListenerRef.current = null;
      const micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      liveStreamRef.current = micStream;
      const micTrack = micStream.getAudioTracks()[0];
      if (micTrack && aiSenderRef.current) {
        await aiSenderRef.current.replaceTrack(micTrack);
      }
      setLiveAiMode(false);
      setLiveAiSpeaking(false);
      setLiveMuted(false);
      setLiveCallStatus('Live human audio (you are speaking)');
      toast.success('You took over the call! Your mic is now live.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not access microphone.');
    }
  }

  async function finishAndSaveCall(callId: string | null) {
    const turns = [...liveTranscriptRef.current];
    const started = liveCallStartedAtRef.current;
    const durationSeconds = started ? Math.round((Date.now() - started) / 1000) : undefined;
    cleanupLiveCall();
    if (!callId) return;
    // ALWAYS tell Meta Graph API to hang up the real WhatsApp call first!
    try {
      await fetch(`/api/voice/calls/${encodeURIComponent(callId)}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'terminate' }),
      });
    } catch {
      // Ignore if Meta already terminated the call
    }
    // Then save the transcript & generate AI summary + post Inbox card.
    if (turns.length > 0) {
      try {
        const res = await fetch(`/api/voice/calls/${encodeURIComponent(callId)}/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transcript: turns, durationSeconds }),
        });
        if (res.ok) {
          toast.success('Call ended · transcript & AI summary saved.');
        }
      } catch {
        // Non-fatal
      }
    }
    await loadAll();
  }

  useEffect(() => {
    return () => {
      cleanupLiveCall();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (recordTimerRef.current) window.clearInterval(recordTimerRef.current);
      recordStreamRef.current?.getTracks().forEach((t) => t.stop());
      if (recordedPreviewUrl) URL.revokeObjectURL(recordedPreviewUrl);
    };
  }, [recordedPreviewUrl]);

  async function toggleRecordSample() {
    if (recording) {
      recorderRef.current?.stop();
      setRecording(false);
      if (recordTimerRef.current) {
        window.clearInterval(recordTimerRef.current);
        recordTimerRef.current = null;
      }
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      recordStreamRef.current = stream;
      recordChunksRef.current = [];
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/mp4')
          ? 'audio/mp4'
          : '';
      const rec = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      recorderRef.current = rec;
      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) recordChunksRef.current.push(ev.data);
      };
      rec.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        recordStreamRef.current = null;
        const type = rec.mimeType || 'audio/webm';
        const ext = type.includes('mp4') ? 'm4a' : 'webm';
        const blob = new Blob(recordChunksRef.current, { type });
        const file = new File([blob], `voice-sample.${ext}`, { type });
        setCloneFile(file);
        if (recordedPreviewUrl) URL.revokeObjectURL(recordedPreviewUrl);
        setRecordedPreviewUrl(URL.createObjectURL(blob));
        toast.success('Voice sample recorded! Listen below, then click Clone Instantly.');
      };
      rec.start();
      setRecordSeconds(0);
      setRecording(true);
      recordTimerRef.current = window.setInterval(
        () => setRecordSeconds((s) => s + 1),
        1000
      );
    } catch {
      toast.error('Microphone access denied. Allow mic permission in your browser.');
    }
  }

  async function loadAll() {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [cRes, sRes] = await Promise.all([
        fetch('/api/voice/calls', { cache: 'no-store' }),
        fetch('/api/voice/settings', { cache: 'no-store' }),
      ]);
      if (cRes.ok) {
        const cJson = (await cRes.json()) as { calls?: CallRow[] };
        setCalls(cJson.calls ?? []);
      }
      if (sRes.ok) {
        const sJson = (await sRes.json()) as { settings?: CallingSettings };
        if (sJson.settings) setSettings(sJson.settings);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to load calling data'
      );
    } finally {
      setLoading(false);
    }
  }

  async function answerInboundCall(call: CallRow) {
    if (!call.sdpOffer || livePcRef.current) return;
    autoAnsweredIdsRef.current.add(call.id);
    liveTranscriptRef.current = [];
    setLiveTranscript([]);
    aiPurposeRef.current = 'Incoming WhatsApp call from a customer.';
    aiMessagesRef.current = [];
    aiCallerLangRef.current = null;
    aiStartedLoopRef.current = false;
    liveCallIdRef.current = call.id;
    setLiveCallId(call.id);
    setLiveCallStatus(`Answering ${call.contactName || call.fromNumber || 'caller'}...`);

    try {
      const pc = new RTCPeerConnection({
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      });
      livePcRef.current = pc;

      const ctx = new AudioContext();
      await ctx.resume().catch(() => {});
      const dest = ctx.createMediaStreamDestination();
      const keepOsc = ctx.createOscillator();
      const keepGain = ctx.createGain();
      keepGain.gain.value = 0.0001;
      keepOsc.connect(keepGain);
      keepGain.connect(dest);
      keepOsc.start();
      aiAudioCtxRef.current = ctx;
      aiDestRef.current = dest;
      aiActiveRef.current = true;
      setLiveAiMode(true);
      const aiTrack = dest.stream.getAudioTracks()[0];
      if (aiTrack) {
        aiSenderRef.current = pc.addTrack(aiTrack, dest.stream);
      }

      pc.ontrack = (ev) => {
        if (ev.streams[0]) {
          aiRemoteStreamRef.current = ev.streams[0];
          if (liveAudioRef.current) {
            liveAudioRef.current.srcObject = ev.streams[0];
            void liveAudioRef.current.play().catch(() => {});
          }
        }
      };
      pc.onconnectionstatechange = () => {
        if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {
          void finishAndSaveCall(liveCallIdRef.current);
        }
      };

      await pc.setRemoteDescription({ type: 'offer', sdp: call.sdpOffer });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (pc.iceGatheringState !== 'complete') {
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, 3500);
          const onChange = () => {
            if (pc.iceGatheringState === 'complete') {
              window.clearTimeout(timer);
              pc.removeEventListener('icegatheringstatechange', onChange);
              resolve();
            }
          };
          pc.addEventListener('icegatheringstatechange', onChange);
        });
      }

      const res = await fetch(`/api/voice/calls/${encodeURIComponent(call.id)}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'accept',
          sdp: pc.localDescription?.sdp ?? answer.sdp,
        }),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errJson.error || `Accept failed (${res.status})`);
      }

      liveCallStartedAtRef.current = Date.now();
      toast.success(`AI answered incoming call from ${call.contactName || call.fromNumber || 'caller'}!`);

      // Watch server status so if caller hangs up on WhatsApp, we end cleanly.
      if (liveStatusPollRef.current) window.clearInterval(liveStatusPollRef.current);
      liveStatusPollRef.current = window.setInterval(() => {
        if (!liveCallIdRef.current) return;
        void fetch(`/api/voice/calls/${encodeURIComponent(liveCallIdRef.current)}`, {
          cache: 'no-store',
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((data: { call?: { status?: string | null } } | null) => {
            const st = data?.call?.status;
            if (st === 'completed' || st === 'rejected' || st === 'failed') {
              const endingId = liveCallIdRef.current;
              if (endingId) void finishAndSaveCall(endingId);
            }
          })
          .catch(() => {});
      }, 2500);

      // Start AI greeting immediately (inbound caller is already on the line!).
      await new Promise((r) => setTimeout(r, 700));
      if (!aiActiveRef.current) return;
      if (aiRemoteStreamRef.current) {
        const listener = new CallerListener();
        await listener.open(aiRemoteStreamRef.current);
        aiListenerRef.current = listener;
        aiStartedLoopRef.current = true;
      }
      await triggerAiGreeting();
    } catch (err) {
      cleanupLiveCall();
      toast.error(err instanceof Error ? err.message : 'Failed to auto-answer incoming call.');
    }
  }

  // Auto-answer incoming WhatsApp calls when AI or Hybrid mode is active.
  useEffect(() => {
    const mode = settings.routingMode;
    if (mode !== 'ai' && mode !== 'hybrid') return;
    const timer = window.setInterval(() => {
      if (livePcRef.current) return;
      void fetch('/api/voice/calls', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { calls?: CallRow[] } | null) => {
          const incoming = (data?.calls ?? []).find(
            (c) =>
              c.direction === 'inbound' &&
              c.status === 'ringing' &&
              Boolean(c.sdpOffer) &&
              !autoAnsweredIdsRef.current.has(c.id)
          );
          if (incoming) {
            void answerInboundCall(incoming);
          }
        })
        .catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.routingMode]);

  useEffect(() => {
    void loadAll();
  }, []);

  async function saveSettings() {
    setSaving(true);
    try {
      const payload: Record<string, unknown> = { ...settings };
      if (voiceAiKeyInput.trim()) payload.voiceAiApiKey = voiceAiKeyInput.trim();
      if (elevenKeyInput.trim()) payload.elevenLabsApiKey = elevenKeyInput.trim();
      if (sarvamKeyInput.trim()) payload.sarvamApiKey = sarvamKeyInput.trim();
      const res = await fetch('/api/voice/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as {
        settings?: CallingSettings;
        error?: string;
      };
      if (!res.ok)
        throw new Error(json.error || 'Could not save calling settings.');
      if (json.settings) setSettings(json.settings);
      setVoiceAiKeyInput('');
      setElevenKeyInput('');
      setSarvamKeyInput('');
      toast.success('Calling & Voice AI settings saved.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Save failed.');
    } finally {
      setSaving(false);
    }
  }

  async function loadElevenVoices() {
    setLoadingVoices(true);
    try {
      const res = await fetch('/api/voice/elevenlabs/voices', {
        cache: 'no-store',
      });
      const json = (await res.json()) as {
        voices?: ElevenVoice[];
        error?: string;
      };
      if (!res.ok)
        throw new Error(json.error || 'Could not load ElevenLabs voices.');
      setElevenVoices(json.voices ?? []);
      toast.success(`Loaded ${json.voices?.length ?? 0} voices.`);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to load voices.'
      );
    } finally {
      setLoadingVoices(false);
    }
  }

  async function cloneVoice() {
    if (!cloneName.trim() || !cloneFile) {
      toast.error('Enter a voice name and choose a 10–30s audio sample.');
      return;
    }
    setCloning(true);
    try {
      const fd = new FormData();
      fd.append('name', cloneName.trim());
      fd.append('sample', cloneFile);
      const res = await fetch('/api/voice/elevenlabs/clone', {
        method: 'POST',
        body: fd,
      });
      const json = (await res.json()) as {
        voiceId?: string;
        name?: string;
        error?: string;
      };
      if (!res.ok || !json.voiceId)
        throw new Error(json.error || 'Voice cloning failed.');
      setSettings((prev) => ({
        ...prev,
        elevenLabsVoiceId: json.voiceId ?? null,
      }));
      setCloneName('');
      setCloneFile(null);
      toast.success(
        `Cloned voice "${json.name}" instantly! Click Save to keep it selected.`
      );
      void loadElevenVoices();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Clone failed.');
    } finally {
      setCloning(false);
    }
  }

  async function previewSarvamVoice() {
    setSarvamPreviewing(true);
    try {
      const res = await fetch('/api/voice/sarvam/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: previewText,
          speaker: settings.sarvamVoice,
          language: settings.sarvamLanguage,
          model: settings.sarvamModel,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error || 'Sarvam preview failed.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.onended = () => URL.revokeObjectURL(url);
      await audio.play();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Sarvam preview failed.');
    } finally {
      setSarvamPreviewing(false);
    }
  }

  async function previewVoice() {
    setPreviewing(true);
    try {
      const res = await fetch('/api/voice/elevenlabs/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: previewText,
          voiceId: settings.elevenLabsVoiceId,
          modelId: settings.elevenLabsModelId,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error || 'Preview failed.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.onended = () => URL.revokeObjectURL(url);
      await audio.play();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Preview failed.');
    } finally {
      setPreviewing(false);
    }
  }

  async function placeCall() {
    const rawNum = dialNumber.trim().replace(/[^\d+]/g, '');
    const normalizedDial =
      /^[6-9]\d{9}$/.test(rawNum) ? `+91${rawNum}` : rawNum.startsWith('+') ? rawNum : `+${rawNum}`;
    if (!/^\+\d{7,15}$/.test(normalizedDial)) {
      toast.error(
        'Enter a valid phone number (e.g. +917200156361 or 7200156361).'
      );
      return;
    }
    const useAiBridge = settings.routingMode === 'ai' || settings.routingMode === 'hybrid';
    setCalling(true);
    liveTranscriptRef.current = [];
    setLiveTranscript([]);
    aiPurposeRef.current = dialNote.trim();
    aiMessagesRef.current = [];
    aiCallerLangRef.current = null;
    aiStartedLoopRef.current = false;
    try {
      const pc = new RTCPeerConnection({
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      });
      livePcRef.current = pc;

      if (useAiBridge) {
        // Silent Con-call Monitor: send AI TTS audio ONLY to WhatsApp (human mic stays completely OFF).
        const ctx = new AudioContext();
        // Unlock AudioContext immediately inside the user's Call button click gesture.
        await ctx.resume().catch(() => {});
        const dest = ctx.createMediaStreamDestination();
        // Keep the outbound WebRTC audio track continuously clocked with near-silent signal.
        const keepOsc = ctx.createOscillator();
        const keepGain = ctx.createGain();
        keepGain.gain.value = 0.0001;
        keepOsc.connect(keepGain);
        keepGain.connect(dest);
        keepOsc.start();
        aiAudioCtxRef.current = ctx;
        aiDestRef.current = dest;
        aiActiveRef.current = true;
        setLiveAiMode(true);
        const aiTrack = dest.stream.getAudioTracks()[0];
        if (aiTrack) {
          aiSenderRef.current = pc.addTrack(aiTrack, dest.stream);
        }
      } else {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        liveStreamRef.current = stream;
        stream.getTracks().forEach((track) => {
          aiSenderRef.current = pc.addTrack(track, stream);
        });
        setLiveAiMode(false);
      }

      pc.ontrack = (ev) => {
        if (ev.streams[0]) {
          aiRemoteStreamRef.current = ev.streams[0];
          if (liveAudioRef.current) {
            liveAudioRef.current.srcObject = ev.streams[0];
            void liveAudioRef.current.play().catch(() => {});
          }
          // Only start the AI greeting once the peer connection is actually connected (user answered).
          if (pc.connectionState === 'connected' && useAiBridge) {
            void maybeStartAiBridge();
          }
        }
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          liveCallStartedAtRef.current = Date.now();
          if (useAiBridge) {
            setLiveCallStatus('Connected · Starting AI Voice...');
            void maybeStartAiBridge();
          } else {
            setLiveCallStatus('Live human audio');
          }
        }
        if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {
          void finishAndSaveCall(liveCallIdRef.current);
        }
      };

      const offer = await pc.createOffer({ offerToReceiveAudio: true });
      await pc.setLocalDescription(offer);
      if (pc.iceGatheringState !== 'complete') {
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, 4000);
          const onChange = () => {
            if (pc.iceGatheringState === 'complete') {
              window.clearTimeout(timer);
              pc.removeEventListener('icegatheringstatechange', onChange);
              resolve();
            }
          };
          pc.addEventListener('icegatheringstatechange', onChange);
        });
      }

      setLiveCallStatus('Dialing WhatsApp...');
      const res = await fetch('/api/voice/calls', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toNumber: normalizedDial,
          message: dialNote.trim() || 'Outbound WhatsApp call',
          handledBy: settings.routingMode,
          sdpOffer: pc.localDescription?.sdp ?? offer.sdp,
        }),
      });
      const json = (await res.json()) as {
        call?: CallRow;
        sdpAnswer?: string | null;
        error?: string;
      };
      if (!res.ok) {
        cleanupLiveCall();
        throw new Error(json.error || 'Failed to initiate WhatsApp call.');
      }

      if (json.call?.id) {
        const activeId = json.call.id;
        liveCallIdRef.current = activeId;
        setLiveCallId(activeId);
        // Watch server-side call status every 2.5s so if the caller hangs up on WhatsApp,
        // the UI stops "Thinking..." and saves the summary right away!
        if (liveStatusPollRef.current) window.clearInterval(liveStatusPollRef.current);
        liveStatusPollRef.current = window.setInterval(() => {
          if (!liveCallIdRef.current) return;
          void fetch(`/api/voice/calls/${encodeURIComponent(liveCallIdRef.current)}`, {
            cache: 'no-store',
          })
            .then((r) => (r.ok ? r.json() : null))
            .then((data: { call?: { status?: string | null } } | null) => {
              const st = data?.call?.status;
              if (st === 'completed' || st === 'rejected' || st === 'failed') {
                const endingId = liveCallIdRef.current;
                if (endingId) void finishAndSaveCall(endingId);
              }
            })
            .catch(() => {});
        }, 2500);
      }
      if (json.sdpAnswer) {
        await pc.setRemoteDescription({ type: 'answer', sdp: json.sdpAnswer });
        setLiveCallStatus('Ringing... (waiting for caller to answer)');
        toast.success('WhatsApp call ringing!');
      } else if (json.call?.id) {
        setLiveCallStatus('Ringing... (waiting for answer)');
        const targetId = json.call.id;
        // Poll briefly for Meta's async SDP answer delivered via the `calls` webhook.
        void (async () => {
          for (let attempt = 0; attempt < 40; attempt++) {
            await new Promise((r) => setTimeout(r, 750));
            if (livePcRef.current !== pc) return;
            try {
              const pr = await fetch(`/api/voice/calls/${encodeURIComponent(targetId)}`, {
                cache: 'no-store',
              });
              if (!pr.ok) continue;
              const pj = (await pr.json()) as {
                call?: { status?: string | null; sdpAnswer?: string | null };
              };
              if (pj.call?.status === 'completed' || pj.call?.status === 'rejected') {
                void finishAndSaveCall(targetId);
                return;
              }
              if (pj.call?.sdpAnswer && !pc.currentRemoteDescription) {
                await pc.setRemoteDescription({
                  type: 'answer',
                  sdp: pj.call.sdpAnswer,
                });
                setLiveCallStatus('Connecting audio... (waiting for caller)');
                return;
              }
            } catch {
              // Retry silently
            }
          }
        })();
      }
      setDialNumber('');
      setDialNote('');
      await loadAll();
    } catch (err) {
      cleanupLiveCall();
      toast.error(err instanceof Error ? err.message : 'Call failed.');
    } finally {
      setCalling(false);
    }
  }

  async function runCallAction(
    callId: string,
    action: 'accept' | 'reject' | 'terminate' | 'transfer'
  ) {
    try {
      const res = await fetch(`/api/voice/calls/${callId}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const json = (await res.json()) as { call?: CallRow; error?: string };
      if (!res.ok)
        throw new Error(json.error || `Failed to ${action} call.`);
      toast.success(`Call ${action}ed.`);
      if (json.call) {
        setCalls((prev) => prev.map((c) => (c.id === callId ? json.call! : c)));
        if (selectedCall?.id === callId) setSelectedCall(json.call);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Action failed.');
    }
  }

  function copyText(value: string, label: string) {
    void navigator.clipboard.writeText(value);
    toast.success(`${label} copied.`);
  }

  return (
    <div className="space-y-6">
      <audio ref={liveAudioRef} autoPlay playsInline className="hidden" />
      {liveCallStatus && (
        <div className="fixed right-4 bottom-4 z-50 w-[340px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
          <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
             <div className="flex min-w-0 items-center gap-2">
              {liveAiMode ? (
                <Bot className={cn('h-4 w-4 shrink-0 text-primary', liveAiSpeaking && 'animate-pulse')} />
              ) : (
                <Phone className="h-4 w-4 shrink-0 animate-pulse text-emerald-600" />
              )}
              <span className="truncate text-xs font-semibold text-foreground" title={liveCallStatus}>
                {liveCallStatus}
              </span>
             </div>
             {liveAiMode && (liveDetectedLang || liveSttProvider) && (
              <div className="flex items-center gap-1.5 pl-6">
              {liveAiMode && liveDetectedLang && (
                <span className="bg-primary/10 text-primary shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium">
                  {liveDetectedLang}
                </span>
              )}
              {liveAiMode && liveSttProvider && (
                <span
                  className={cn(
                    'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
                    liveSttProvider === 'local' ||
                    liveSttProvider === 'elevenlabs' ||
                    liveSttProvider === 'gemini'
                      ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                      : 'bg-amber-500/10 text-amber-700 dark:text-amber-400'
                  )}
                  title="Speech-to-text service hearing the caller"
                >
                  {liveSttProvider === 'local'
                    ? 'Ear: Local Whisper'
                    : liveSttProvider === 'gemini'
                      ? 'Ear: Gemini'
                      : liveSttProvider === 'elevenlabs'
                        ? 'Ear: ElevenLabs'
                        : 'Ear: Whisper'}
                </span>
              )}
              </div>
             )}
            </div>
            <div className="flex items-center gap-1.5">
              {liveAiMode ? (
                <>
                  {liveTranscript.length === 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 px-2 text-xs"
                      onClick={() => void triggerAiGreeting()}
                      title="Play AI greeting right now (if caller answered silently)"
                    >
                      Greet
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-xs"
                    onClick={() => void takeOverHumanAudio()}
                    title="Switch from silent AI monitor to your mic"
                  >
                    <Mic className="mr-1 h-3 w-3" />
                    Take Over
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 w-7 p-0"
                  onClick={() => {
                    const next = !liveMuted;
                    liveStreamRef.current?.getAudioTracks().forEach((t) => {
                      t.enabled = !next;
                    });
                    setLiveMuted(next);
                  }}
                >
                  {liveMuted ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
                </Button>
              )}
              <Button
                size="sm"
                variant="destructive"
                className="h-7 w-7 p-0"
                title="End call & save summary"
                onClick={() => void finishAndSaveCall(liveCallId)}
              >
                <PhoneOff className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
          {liveAiMode && (() => {
            const st = liveCallStatus.toLowerCase();
            const orbState = liveAiSpeaking
              ? 'speaking'
              : st.includes('thinking')
                ? 'thinking'
                : st.includes('caller speaking') || st.includes('interrupted')
                  ? 'caller'
                  : st.includes('listening')
                    ? 'listening'
                    : 'ringing';
            const orbColor =
              orbState === 'speaking'
                ? 'bg-primary text-primary-foreground shadow-primary/40 shadow-lg'
                : orbState === 'thinking'
                  ? 'bg-amber-500 text-white shadow-amber-500/40 shadow-lg'
                  : orbState === 'caller'
                    ? 'bg-sky-500 text-white shadow-sky-500/40 shadow-lg'
                    : orbState === 'listening'
                      ? 'bg-emerald-500 text-white shadow-emerald-500/40 shadow-lg'
                      : 'bg-muted text-muted-foreground';
            const orbLabel =
              orbState === 'speaking'
                ? 'AI speaking...'
                : orbState === 'thinking'
                  ? 'Thinking...'
                  : orbState === 'caller'
                    ? 'Hearing caller...'
                    : orbState === 'listening'
                      ? 'Listening live'
                      : 'Waiting for answer';
            return (
              <>
                <div className="bg-muted/20 border-border flex items-center gap-3 border-b px-3.5 py-2.5">
                  <div className="relative flex h-9 w-9 shrink-0 items-center justify-center">
                    {(orbState === 'speaking' || orbState === 'caller' || orbState === 'listening') && (
                      <span
                        className={cn(
                          'absolute inset-0 animate-ping rounded-full opacity-35',
                          orbState === 'speaking'
                            ? 'bg-primary'
                            : orbState === 'caller'
                              ? 'bg-sky-500'
                              : 'bg-emerald-500'
                        )}
                      />
                    )}
                    {orbState === 'thinking' && (
                      <span className="absolute -inset-0.5 animate-spin rounded-full border-2 border-amber-500 border-t-transparent" />
                    )}
                    <span
                      className={cn(
                        'relative flex h-7 w-7 items-center justify-center rounded-full transition-all duration-300',
                        orbColor
                      )}
                    >
                      <Bot className="h-3.5 w-3.5" />
                    </span>
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-foreground text-xs font-semibold">{orbLabel}</div>
                    <div className="text-muted-foreground text-[10px]">
                      Silent monitor active · your mic is muted
                    </div>
                  </div>
                </div>
                <div className="bg-muted/30 max-h-48 space-y-2 overflow-y-auto px-3.5 py-2.5 text-xs">
                  {liveTranscript.length === 0 ? (
                    <p className="text-muted-foreground">
                      You hear both sides while muted. Live transcript appears here as soon as the call begins.
                    </p>
                  ) : (
                    liveTranscript.map((turn, idx) => (
                      <div
                        key={idx}
                        className={cn(
                          'rounded-lg px-2.5 py-1.5',
                          turn.role === 'ai'
                            ? 'bg-primary/10 text-foreground'
                            : 'bg-background border border-border text-foreground'
                        )}
                      >
                        <span className="font-semibold">
                          {turn.role === 'ai' ? 'AI' : 'Caller'}:
                        </span>{' '}
                        {turn.text}
                      </div>
                    ))
                  )}
                  <div ref={transcriptEndRef} />
                </div>
              </>
            );
          })()}
        </div>
      )}
      {/* Header — matches AI Agents & Reports layout 1:1 */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">
            WhatsApp Call Center
          </h1>
          <p className="text-muted-foreground mt-1 max-w-2xl text-sm">
            Inbound &amp; outbound WhatsApp Cloud Calling, Hybrid AI routing,
            voice cloning, and REST API.
          </p>
        </div>
        <div className="flex items-center gap-2 self-start sm:self-auto">
          <div className="bg-primary/10 text-primary inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium">
            <Sparkles className="h-3.5 w-3.5" />
            <span>
              Mode:{' '}
              {settings.routingMode === 'hybrid'
                ? 'Hybrid AI'
                : settings.routingMode === 'ai'
                  ? 'AI Agent'
                  : 'Human'}
            </span>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void runSelfTest()}
            disabled={selfTesting}
            title="Tests AI brain, ElevenLabs voice and ElevenLabs hearing without a phone call"
          >
            {selfTesting ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />
            )}
            Run AI Self-Test
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void loadAll()}
            disabled={loading}
          >
            <RefreshCw
              className={cn('mr-1.5 h-3.5 w-3.5', loading && 'animate-spin')}
            />
            Refresh
          </Button>
        </div>
      </div>

      {errorMsg && (
        <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
          <AlertCircle className="h-4 w-4 shrink-0" />
          {errorMsg}
        </div>
      )}

      {selfTest && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">AI Call Self-Test</CardTitle>
            <CardDescription>
              Checks the same AI brain, voice and hearing a live call uses — no phone call needed.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {selfTest.map((c) => (
              <div
                key={c.step}
                className={cn(
                  'flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm',
                  c.ok
                    ? 'border-emerald-200 bg-emerald-50/60 dark:border-emerald-900/50 dark:bg-emerald-950/20'
                    : 'border-red-200 bg-red-50/60 dark:border-red-900/50 dark:bg-red-950/20'
                )}
              >
                {c.ok ? (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                ) : (
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
                )}
                <div className="min-w-0">
                  <div className="text-foreground font-medium">
                    {c.step} <span className="text-muted-foreground text-xs font-normal">· {c.ms} ms</span>
                  </div>
                  <div className="text-muted-foreground break-words text-xs">{c.detail}</div>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {/* Pill Tabs — matches AI Agents 1:1 */}
      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as Tab)}
        className="mt-2 space-y-6"
      >
        <div className="[scrollbar-width:none] overflow-x-auto">
          <TabsList className="bg-muted/60 border-border inline-flex h-auto gap-1 rounded-xl border p-1">
            <TabsTrigger
              value="history"
              className="data-active:bg-background data-active:text-foreground data-active:shadow-xs rounded-lg px-3.5 py-1.5 text-sm font-medium"
            >
              <Phone className="mr-1.5 h-3.5 w-3.5" />
              Call Log
            </TabsTrigger>
            <TabsTrigger
              value="voice"
              className="data-active:bg-background data-active:text-foreground data-active:shadow-xs rounded-lg px-3.5 py-1.5 text-sm font-medium"
            >
              <Mic className="mr-1.5 h-3.5 w-3.5" />
              Voice &amp; AI Cloning
            </TabsTrigger>
            <TabsTrigger
              value="settings"
              className="data-active:bg-background data-active:text-foreground data-active:shadow-xs rounded-lg px-3.5 py-1.5 text-sm font-medium"
            >
              <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />
              Routing &amp; Consent
            </TabsTrigger>
            <TabsTrigger
              value="api"
              className="data-active:bg-background data-active:text-foreground data-active:shadow-xs rounded-lg px-3.5 py-1.5 text-sm font-medium"
            >
              <Code2 className="mr-1.5 h-3.5 w-3.5" />
              API &amp; Playground
            </TabsTrigger>
          </TabsList>
        </div>

        {/* ==================== CALL LOG ==================== */}
        <TabsContent value="history" className="mt-0 space-y-6">
          <div className="grid gap-6 lg:grid-cols-3">
            <div className="space-y-4 lg:col-span-2">
              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="text-base">
                    Place Outbound WhatsApp Call
                  </CardTitle>
                  <CardDescription>
                    Dial a contact directly using your connected WhatsApp Cloud
                    API number.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input
                      value={dialNumber}
                      onChange={(e) => setDialNumber(e.target.value)}
                      placeholder="+919876543210"
                      className="flex-1"
                    />
                    <Input
                      value={dialNote}
                      onChange={(e) => setDialNote(e.target.value)}
                      placeholder="Purpose / AI instructions (optional)"
                      className="flex-1"
                    />
                    <Button
                      onClick={() => void placeCall()}
                      disabled={calling}
                    >
                      {calling ? (
                        <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                      ) : (
                        <PhoneOutgoing className="mr-1.5 h-4 w-4" />
                      )}
                      Call
                    </Button>
                  </div>
                </CardContent>
              </Card>

              <Card className="overflow-hidden">
                <CardHeader className="border-b border-border pb-3">
                  <CardTitle className="text-base">
                    Recent Calls ({calls.length})
                  </CardTitle>
                </CardHeader>
                {loading ? (
                  <div className="text-muted-foreground flex items-center justify-center py-12 text-sm">
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Loading calls...
                  </div>
                ) : calls.length === 0 ? (
                  <div className="text-muted-foreground px-6 py-12 text-center text-sm">
                    No WhatsApp calls logged yet. Inbound and outbound calls
                    will appear here automatically.
                  </div>
                ) : (
                  <div className="divide-y divide-border">
                    {calls.map((call) => (
                      <button
                        key={call.id}
                        type="button"
                        onClick={() => setSelectedCall(call)}
                        className={cn(
                          'hover:bg-muted/50 flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors',
                          selectedCall?.id === call.id && 'bg-primary/5'
                        )}
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="bg-muted flex h-9 w-9 shrink-0 items-center justify-center rounded-full">
                            {call.direction === 'inbound' ? (
                              <PhoneIncoming className="h-4 w-4 text-emerald-600" />
                            ) : (
                              <PhoneOutgoing className="text-primary h-4 w-4" />
                            )}
                          </div>
                          <div className="min-w-0">
                            <div className="text-foreground flex items-center gap-2 truncate text-sm font-medium">
                              <span>{call.contactName || call.toNumber}</span>
                              {call.isVip && (
                                <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                                  VIP
                                </span>
                              )}
                            </div>
                            <div className="text-muted-foreground truncate text-xs">
                              {call.channel.toUpperCase()} ·{' '}
                              {call.handledBy.toUpperCase()} ·{' '}
                              {call.status || 'unknown'}
                            </div>
                          </div>
                        </div>
                        <div className="text-muted-foreground shrink-0 text-right text-xs">
                          <div>
                            {call.durationSeconds
                              ? `${call.durationSeconds}s`
                              : '-'}
                          </div>
                          <div>{new Date(call.createdAt).toLocaleString()}</div>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </Card>
            </div>

            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base">Call Details</CardTitle>
                <CardDescription>
                  Recording playback, AI summary, transcript &amp; actions.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {!selectedCall ? (
                  <p className="text-muted-foreground text-sm">
                    Select a call from the list to inspect details and live call
                    controls.
                  </p>
                ) : (
                  <div className="space-y-4 text-sm">
                    <div>
                      <div className="text-foreground font-medium">
                        {selectedCall.contactName || selectedCall.toNumber}
                      </div>
                      <div className="text-muted-foreground text-xs">
                        {selectedCall.toNumber}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        className="bg-emerald-600 text-white hover:bg-emerald-700"
                        onClick={() =>
                          void runCallAction(selectedCall.id, 'accept')
                        }
                      >
                        Accept
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          void runCallAction(selectedCall.id, 'transfer')
                        }
                      >
                        Transfer
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive"
                        onClick={() =>
                          void runCallAction(selectedCall.id, 'terminate')
                        }
                      >
                        <PhoneOff className="mr-1 h-3.5 w-3.5" />
                        End
                      </Button>
                    </div>
                    {selectedCall.recordingUrl && (
                      <div className="space-y-1.5">
                        <div className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
                          <Volume2 className="h-3.5 w-3.5" /> Recording
                        </div>
                        <audio
                          controls
                          src={selectedCall.recordingUrl}
                          className="w-full"
                        />
                      </div>
                    )}
                    <div className="space-y-1.5">
                      <div className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
                        <FileText className="h-3.5 w-3.5" /> AI Summary
                      </div>
                      <p className="bg-muted text-foreground rounded-lg p-3 text-xs">
                        {selectedCall.summary || 'No summary generated yet.'}
                      </p>
                    </div>
                    <div className="space-y-1.5">
                      <div className="text-muted-foreground text-xs font-medium">
                        Transcript
                      </div>
                      <p className="bg-muted text-foreground max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg p-3 text-xs">
                        {selectedCall.transcript ||
                          'No transcript available yet.'}
                      </p>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {/* ==================== VOICE & AI CLONING ==================== */}
        <TabsContent value="voice" className="mt-0 space-y-6">
          <div className="grid gap-6 lg:grid-cols-2">
            {/* Left column: Dedicated Voice AI Key + Call Instructions */}
            <div className="space-y-6">
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">
                    Dedicated Voice AI Key
                  </CardTitle>
                  <CardDescription>
                    Separate from chat Setup. Leave blank to reuse AI Agents →
                    Setup automatically.
                  </CardDescription>
                </CardHeader>
                <CardContent className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="voice-provider">Provider</Label>
                    <SelectField
                      id="voice-provider"
                      value={matchVoicePreset(settings)}
                      onChange={(val) => {
                        if (!val) {
                          setSettings({
                            ...settings,
                            voiceAiProvider: null,
                            voiceAiModel: '',
                            voiceAiBaseUrl: '',
                          });
                          return;
                        }
                        const preset = VOICE_AI_PRESETS.find((p) => p.id === val);
                        if (!preset) return;
                        setSettings({
                          ...settings,
                          voiceAiProvider: preset.provider,
                          voiceAiBaseUrl: preset.baseUrl,
                          voiceAiModel: preset.models[0] ?? '',
                        });
                        setVoiceAiKeyInput('');
                      }}
                    >
                      <option value="">Use default Setup key</option>
                      {VOICE_AI_PRESETS.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </SelectField>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="voice-model">Model</Label>
                    <Input
                      id="voice-model"
                      value={settings.voiceAiModel ?? ''}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          voiceAiModel: e.target.value,
                        })
                      }
                      placeholder="openai/gpt-oss-20b"
                    />
                  </div>
                  {(() => {
                    const activePreset = VOICE_AI_PRESETS.find(
                      (p) => p.id === matchVoicePreset(settings)
                    );
                    if (!activePreset || activePreset.models.length === 0) return null;
                    return (
                      <div className="flex flex-wrap gap-1.5 sm:col-span-2">
                        {activePreset.models.map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() =>
                              setSettings({ ...settings, voiceAiModel: m })
                            }
                            className={cn(
                              'rounded-md border px-2.5 py-1 text-xs font-medium transition',
                              settings.voiceAiModel === m
                                ? 'border-primary bg-primary text-primary-foreground'
                                : 'border-border bg-muted/50 text-foreground hover:bg-muted'
                            )}
                          >
                            {m}
                          </button>
                        ))}
                      </div>
                    );
                  })()}
                  <div className="space-y-1.5">
                    <Label htmlFor="voice-base-url">Base URL</Label>
                    <Input
                      id="voice-base-url"
                      value={settings.voiceAiBaseUrl ?? ''}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          voiceAiBaseUrl: e.target.value,
                        })
                      }
                      placeholder="https://api.groq.com/openai/v1"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="voice-api-key">
                      API Key{' '}
                      {settings.hasVoiceAiApiKey ? (
                        <span className="text-emerald-600">(Saved)</span>
                      ) : null}
                    </Label>
                    <Input
                      id="voice-api-key"
                      type="password"
                      value={voiceAiKeyInput}
                      onChange={(e) => setVoiceAiKeyInput(e.target.value)}
                      placeholder={
                        settings.hasVoiceAiApiKey
                          ? '••••••••••••••••'
                          : 'gsk_... / AIza... / sk-...'
                      }
                    />
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Call Instructions</CardTitle>
                  <CardDescription>
                    Rules the AI follows during Voice Test and live WhatsApp
                    calls (greeting, tone, pricing rules, escalation).
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <Textarea
                    value={settings.callInstructions ?? ''}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        callInstructions: e.target.value,
                      })
                    }
                    rows={6}
                    placeholder="Example: Greet warmly as VRM Structures. Keep answers short (1–2 sentences). Always use English numbers (1, 2, 3) and casual Tanglish if caller speaks Tamil..."
                  />
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-base">
                    Sarvam AI (Native Tamil / Indian Voices)
                  </CardTitle>
                  <CardDescription>
                    Built specifically for natural Tamil, Tanglish, Hindi,
                    Telugu, Malayalam, Kannada, and Indian English voices.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="sarvam-key">
                        API Key{' '}
                        {settings.hasSarvamApiKey ? (
                          <span className="text-emerald-600">(Saved)</span>
                        ) : null}
                      </Label>
                      <Input
                        id="sarvam-key"
                        type="password"
                        value={sarvamKeyInput}
                        onChange={(e) => setSarvamKeyInput(e.target.value)}
                        placeholder={
                          settings.hasSarvamApiKey
                            ? '••••••••••••••••'
                            : 'sk_...'
                        }
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="sarvam-model">Model</Label>
                      <SelectField
                        id="sarvam-model"
                        value={settings.sarvamModel}
                        onChange={(val) =>
                          setSettings({ ...settings, sarvamModel: val })
                        }
                      >
                        <option value="bulbul:v3">Bulbul v3 (Default)</option>
                        <option value="bulbul:v4-flash">
                          Bulbul v4 Flash (200+ voices)
                        </option>
                      </SelectField>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="sarvam-lang">Language</Label>
                      <SelectField
                        id="sarvam-lang"
                        value={settings.sarvamLanguage}
                        onChange={(val) =>
                          setSettings({ ...settings, sarvamLanguage: val })
                        }
                      >
                        <option value="ta-IN">Tamil (ta-IN)</option>
                        <option value="en-IN">English India (en-IN)</option>
                        <option value="hi-IN">Hindi (hi-IN)</option>
                        <option value="te-IN">Telugu (te-IN)</option>
                        <option value="ml-IN">Malayalam (ml-IN)</option>
                        <option value="kn-IN">Kannada (kn-IN)</option>
                      </SelectField>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="sarvam-voice">Speaker</Label>
                      <Input
                        id="sarvam-voice"
                        value={settings.sarvamVoice}
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            sarvamVoice: e.target.value,
                          })
                        }
                        placeholder="shubh / anbu_ta_news"
                      />
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <Input
                      value={previewText}
                      onChange={(e) => setPreviewText(e.target.value)}
                      placeholder="Type Tamil / Tanglish / English text to preview..."
                      className="flex-1"
                    />
                    <Button
                      size="sm"
                      onClick={() => void previewSarvamVoice()}
                      disabled={sarvamPreviewing}
                    >
                      {sarvamPreviewing ? (
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Volume2 className="mr-1.5 h-3.5 w-3.5" />
                      )}
                      Preview
                    </Button>
                  </div>
                </CardContent>
              </Card>
            </div>

            {/* Right column: ElevenLabs 50-100+ Voices & Instant Voice Cloning */}
            <div className="space-y-6">
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">
                    Voices Library (ElevenLabs)
                  </CardTitle>
                  <CardDescription>
                    Connect your ElevenLabs API key for 50–100+ realistic
                    multilingual voices (English, Hindi, Tamil, and more).
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="eleven-key">
                        API Key{' '}
                        {settings.hasElevenLabsApiKey ? (
                          <span className="text-emerald-600">(Saved)</span>
                        ) : null}
                      </Label>
                      <Input
                        id="eleven-key"
                        type="password"
                        value={elevenKeyInput}
                        onChange={(e) => setElevenKeyInput(e.target.value)}
                        placeholder={
                          settings.hasElevenLabsApiKey
                            ? '••••••••••••••••'
                            : 'sk_...'
                        }
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="eleven-model">Voice Model</Label>
                      <SelectField
                        id="eleven-model"
                        value={settings.elevenLabsModelId}
                        onChange={(val) =>
                          setSettings({
                            ...settings,
                            elevenLabsModelId: val,
                          })
                        }
                      >
                        <option value="eleven_multilingual_v2">
                          Multilingual v2 (EN, HI, TA+)
                        </option>
                        <option value="eleven_flash_v2_5">
                          Flash v2.5 (Ultra-fast)
                        </option>
                        <option value="eleven_turbo_v2_5">
                          Turbo v2.5 (Balanced)
                        </option>
                      </SelectField>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void loadElevenVoices()}
                      disabled={loadingVoices}
                    >
                      {loadingVoices && (
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      )}
                      Load All Voices ({elevenVoices.length})
                    </Button>
                    <SelectField
                      value={settings.elevenLabsVoiceId ?? ''}
                      onChange={(val) =>
                        setSettings({
                          ...settings,
                          elevenLabsVoiceId: val || null,
                        })
                      }
                      className="min-w-[200px] flex-1"
                    >
                      <option value="">Select a voice...</option>
                      {elevenVoices.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name} ({v.category})
                        </option>
                      ))}
                    </SelectField>
                  </div>

                  <div className="flex gap-2">
                    <Input
                      value={previewText}
                      onChange={(e) => setPreviewText(e.target.value)}
                      placeholder="Type sample text to preview voice..."
                      className="flex-1"
                    />
                    <Button
                      size="sm"
                      onClick={() => void previewVoice()}
                      disabled={previewing}
                    >
                      {previewing ? (
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Volume2 className="mr-1.5 h-3.5 w-3.5" />
                      )}
                      Preview
                    </Button>
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-base">
                    Instant Voice Cloning
                  </CardTitle>
                  <CardDescription>
                    Upload a clear 10–30s recording (MP3, WAV, M4A, or OGG, max
                    16 MB). Only clone voices with explicit consent.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="clone-name">New Voice Name</Label>
                    <Input
                      id="clone-name"
                      value={cloneName}
                      onChange={(e) => setCloneName(e.target.value)}
                      placeholder="e.g. VRM Sales Voice"
                    />
                  </div>
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                    <Button
                      type="button"
                      variant={recording ? 'destructive' : 'outline'}
                      onClick={() => void toggleRecordSample()}
                    >
                      <Mic className={cn('mr-1.5 h-4 w-4', recording && 'animate-pulse')} />
                      {recording
                        ? `Stop (${String(Math.floor(recordSeconds / 60)).padStart(2, '0')}:${String(recordSeconds % 60).padStart(2, '0')})`
                        : 'Record Sample'}
                    </Button>
                    <Input
                      type="file"
                      accept="audio/mpeg,audio/wav,audio/mp4,audio/x-m4a,audio/ogg,audio/webm"
                      onChange={(e) => {
                        const f = e.target.files?.[0] ?? null;
                        setCloneFile(f);
                        if (recordedPreviewUrl) {
                          URL.revokeObjectURL(recordedPreviewUrl);
                          setRecordedPreviewUrl(null);
                        }
                      }}
                      className="flex-1"
                    />
                    <Button
                      className="bg-emerald-600 text-white hover:bg-emerald-700"
                      onClick={() => void cloneVoice()}
                      disabled={cloning || recording}
                    >
                      {cloning ? (
                        <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                      ) : (
                        <Mic className="mr-1.5 h-4 w-4" />
                      )}
                      Clone Instantly
                    </Button>
                  </div>
                  {recordedPreviewUrl && (
                    <audio controls src={recordedPreviewUrl} className="w-full" />
                  )}
                </CardContent>
              </Card>
            </div>
          </div>

          <div className="flex justify-end">
            <Button onClick={() => void saveSettings()} disabled={saving}>
              {saving ? (
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
              ) : (
                <Save className="mr-1.5 h-4 w-4" />
              )}
              Save Voice &amp; AI Settings
            </Button>
          </div>
        </TabsContent>

        {/* ==================== ROUTING & CONSENT ==================== */}
        <TabsContent value="settings" className="mt-0 space-y-6">
          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Call Routing Mode</CardTitle>
                <CardDescription>
                  Choose who answers incoming WhatsApp calls first.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-3">
                  {[
                    {
                      id: 'human',
                      label: 'Human',
                      desc: 'Ring online agents',
                      icon: Users,
                    },
                    {
                      id: 'ai',
                      label: 'AI Agent',
                      desc: 'Autonomous AI',
                      icon: Bot,
                    },
                    {
                      id: 'hybrid',
                      label: 'Hybrid',
                      desc: 'AI first → transfer',
                      icon: CheckCircle2,
                    },
                  ].map((mode) => {
                    const Icon = mode.icon;
                    const active = settings.routingMode === mode.id;
                    return (
                      <button
                        key={mode.id}
                        type="button"
                        onClick={() =>
                          setSettings({
                            ...settings,
                            routingMode: mode.id as RoutingMode,
                          })
                        }
                        className={cn(
                          'rounded-xl border p-3.5 text-left transition',
                          active
                            ? 'border-primary bg-primary/5 ring-primary/20 ring-1'
                            : 'border-border hover:bg-muted/40'
                        )}
                      >
                        <Icon
                          className={cn(
                            'h-4 w-4',
                            active ? 'text-primary' : 'text-muted-foreground'
                          )}
                        />
                        <div className="text-foreground mt-2 text-sm font-semibold">
                          {mode.label}
                        </div>
                        <div className="text-muted-foreground text-xs">
                          {mode.desc}
                        </div>
                      </button>
                    );
                  })}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="fallback">No-Agent Fallback</Label>
                  <SelectField
                    id="fallback"
                    value={settings.noAgentFallback}
                    onChange={(val) =>
                      setSettings({
                        ...settings,
                        noAgentFallback: val as FallbackMode,
                      })
                    }
                  >
                    <option value="ai">AI Agent</option>
                    <option value="queue">Wait in Queue</option>
                    <option value="voicemail">Voicemail</option>
                    <option value="callback">Callback Request</option>
                  </SelectField>
                </div>

                <div className="flex items-center justify-between gap-4 rounded-lg border border-border p-3">
                  <div>
                    <div className="text-foreground text-sm font-medium">
                      Auto-grant 7-day callback permission
                    </div>
                    <div className="text-muted-foreground text-xs">
                      Automatically allow callbacks when a customer calls you.
                    </div>
                  </div>
                  <Switch
                    checked={settings.autoGrantCallbackPermission}
                    onCheckedChange={(checked) =>
                      setSettings({
                        ...settings,
                        autoGrantCallbackPermission: checked,
                      })
                    }
                  />
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">
                  Recording Consent Announcement
                </CardTitle>
                <CardDescription>
                  Played before connecting recorded WhatsApp calls.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex items-center justify-between gap-4 rounded-lg border border-border p-3">
                  <div>
                    <div className="text-foreground text-sm font-medium">
                      Enable consent notice
                    </div>
                    <div className="text-muted-foreground text-xs">
                      Mandatory for recorded calls in most regions.
                    </div>
                  </div>
                  <Switch
                    checked={settings.consentEnabled}
                    onCheckedChange={(checked) =>
                      setSettings({ ...settings, consentEnabled: checked })
                    }
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="consent-text">Announcement Text</Label>
                  <Textarea
                    id="consent-text"
                    value={settings.consentText}
                    onChange={(e) =>
                      setSettings({ ...settings, consentText: e.target.value })
                    }
                    rows={3}
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="consent-audio">
                    Custom Audio URL (optional)
                  </Label>
                  <Input
                    id="consent-audio"
                    value={settings.consentAudioUrl ?? ''}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        consentAudioUrl: e.target.value || null,
                      })
                    }
                    placeholder="https://.../consent.mp3 (MP3/WAV/OGG)"
                  />
                </div>
              </CardContent>
            </Card>
          </div>

          <div className="flex justify-end">
            <Button onClick={() => void saveSettings()} disabled={saving}>
              {saving ? (
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
              ) : (
                <Save className="mr-1.5 h-4 w-4" />
              )}
              Save Routing &amp; Consent
            </Button>
          </div>
        </TabsContent>

        {/* ==================== API & PLAYGROUND ==================== */}
        <TabsContent value="api" className="mt-0 space-y-6">
          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader className="flex flex-row items-start justify-between gap-2">
                <div>
                  <CardTitle className="text-base">
                    Outbound AI / Human Call
                  </CardTitle>
                  <CardDescription>
                    POST /api/v1/calls/outbound
                  </CardDescription>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    copyText(
                      `curl -X POST https://calls.businz.com/api/v1/calls/outbound \\\n  -H "Authorization: Bearer YOUR_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"toNumber":"+919876543210","agentType":"ai","instructions":"Confirm delivery slot","callerLanguage":"auto"}'`,
                      'cURL snippet'
                    )
                  }
                >
                  <Copy className="mr-1.5 h-3.5 w-3.5" />
                  Copy
                </Button>
              </CardHeader>
              <CardContent>
                <pre className="bg-muted text-foreground overflow-x-auto rounded-lg p-4 text-xs">
{`curl -X POST https://calls.businz.com/api/v1/calls/outbound \\
  -H "Authorization: Bearer YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "toNumber": "+919876543210",
    "agentType": "ai",
    "instructions": "Confirm delivery slot",
    "callerLanguage": "auto"
  }'`}
                </pre>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-row items-start justify-between gap-2">
                <div>
                  <CardTitle className="text-base">Announcement Call</CardTitle>
                  <CardDescription>
                    POST /api/v1/calls/announce
                  </CardDescription>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    copyText(
                      `curl -X POST https://calls.businz.com/api/v1/calls/announce \\\n  -H "Authorization: Bearer YOUR_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"toNumber":"+919876543210","script":"Your order has been dispatched today.","afterPlayback":"hangup"}'`,
                      'cURL snippet'
                    )
                  }
                >
                  <Copy className="mr-1.5 h-3.5 w-3.5" />
                  Copy
                </Button>
              </CardHeader>
              <CardContent>
                <pre className="bg-muted text-foreground overflow-x-auto rounded-lg p-4 text-xs">
{`curl -X POST https://calls.businz.com/api/v1/calls/announce \\
  -H "Authorization: Bearer YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "toNumber": "+919876543210",
    "script": "Your order has been dispatched today.",
    "afterPlayback": "hangup"
  }'`}
                </pre>
              </CardContent>
            </Card>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
