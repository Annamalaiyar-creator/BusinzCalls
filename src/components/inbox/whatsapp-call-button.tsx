'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Phone, PhoneOff, Mic, MicOff, ShieldCheck, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';

type PermissionState = 'none' | 'requested' | 'granted' | 'denied' | 'expired';

interface WhatsAppCallButtonProps {
  contactId: string;
  contactPhone: string;
  contactName?: string | null;
  whatsappConfigId?: string | null;
}

function waitForIceComplete(pc: RTCPeerConnection, timeoutMs = 4000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, timeoutMs);
    const handler = () => {
      if (pc.iceGatheringState === 'complete') {
        window.clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', handler);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', handler);
  });
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function WhatsAppCallButton({
  contactId,
  contactPhone,
  contactName,
  whatsappConfigId,
}: WhatsAppCallButtonProps) {
  const [permStatus, setPermStatus] = useState<PermissionState>('none');
  const [doNotCall, setDoNotCall] = useState(false);
  const [busy, setBusy] = useState(false);
  const [inCall, setInCall] = useState(false);
  const [callId, setCallId] = useState<string | null>(null);
  const [callStatus, setCallStatus] = useState<string>('Connecting...');
  const [muted, setMuted] = useState(false);
  const [elapsed, setElapsed] = useState(0);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const timerRef = useRef<number | null>(null);

  const cleanupCall = useCallback(() => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (pcRef.current) {
      pcRef.current.close();
      pcRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (audioRef.current) {
      audioRef.current.srcObject = null;
    }
    setInCall(false);
    setMuted(false);
    setElapsed(0);
    setCallId(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function loadPrefs() {
      try {
        const res = await fetch(`/api/contacts/${encodeURIComponent(contactId)}`, {
          cache: 'no-store',
        });
        if (!res.ok || cancelled) return;
        const json = (await res.json()) as {
          contact?: {
            do_not_call?: boolean;
            call_permission_status?: PermissionState;
          };
        };
        if (json.contact && !cancelled) {
          setDoNotCall(Boolean(json.contact.do_not_call));
          setPermStatus(json.contact.call_permission_status ?? 'none');
        }
      } catch {
        // Non-fatal
      }
    }
    void loadPrefs();
    return () => {
      cancelled = true;
    };
  }, [contactId]);

  useEffect(() => cleanupCall, [cleanupCall]);

  async function requestPermission() {
    setBusy(true);
    try {
      const res = await fetch('/api/voice/permission', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId, whatsappConfigId }),
      });
      const json = (await res.json()) as {
        error?: string;
        requestsThisWeek?: number;
        maxPerWeek?: number;
      };
      if (!res.ok) throw new Error(json.error || 'Could not request call permission.');
      setPermStatus('requested');
      toast.success(
        `Call permission sent (${json.requestsThisWeek ?? 1}/${json.maxPerWeek ?? 5} used this week).`
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Permission request failed.');
    } finally {
      setBusy(false);
    }
  }

  async function startWebRtcCall() {
    if (!contactPhone) {
      toast.error('This contact has no phone number.');
      return;
    }
    setBusy(true);
    setCallStatus('Requesting microphone...');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const pc = new RTCPeerConnection({
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      });
      pcRef.current = pc;

      stream.getTracks().forEach((track) => pc.addTrack(track, stream));

      pc.ontrack = (event) => {
        if (audioRef.current && event.streams[0]) {
          audioRef.current.srcObject = event.streams[0];
          void audioRef.current.play().catch(() => {});
        }
      };

      pc.onconnectionstatechange = () => {
        const st = pc.connectionState;
        if (st === 'connected') {
          setCallStatus('Live call');
          if (!timerRef.current) {
            timerRef.current = window.setInterval(() => setElapsed((s) => s + 1), 1000);
          }
        } else if (st === 'failed' || st === 'disconnected' || st === 'closed') {
          cleanupCall();
        }
      };

      const offer = await pc.createOffer({ offerToReceiveAudio: true });
      await pc.setLocalDescription(offer);
      await waitForIceComplete(pc);

      setCallStatus('Calling on WhatsApp...');
      setInCall(true);

      const res = await fetch('/api/voice/calls', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toNumber: contactPhone,
          message: `Browser WhatsApp call to ${contactName || contactPhone}`,
          whatsappConfigId,
          handledBy: 'human',
          sdpOffer: pc.localDescription?.sdp ?? offer.sdp,
        }),
      });
      const json = (await res.json()) as {
        call?: { id?: string; status?: string };
        sdpAnswer?: string | null;
        error?: string;
      };
      if (!res.ok) {
        cleanupCall();
        throw new Error(json.error || 'Meta WhatsApp call could not connect.');
      }

      if (json.call?.id) setCallId(json.call.id);

      if (json.sdpAnswer) {
        await pc.setRemoteDescription({ type: 'answer', sdp: json.sdpAnswer });
        setCallStatus('Ringing...');
      } else if (json.call?.id) {
        setCallStatus('Ringing...');
        const targetId = json.call.id;
        void (async () => {
          for (let attempt = 0; attempt < 40; attempt++) {
            await new Promise((r) => setTimeout(r, 750));
            if (pcRef.current !== pc) return;
            try {
              const pr = await fetch(`/api/voice/calls/${encodeURIComponent(targetId)}`, {
                cache: 'no-store',
              });
              if (!pr.ok) continue;
              const pj = (await pr.json()) as {
                call?: { status?: string | null; sdpAnswer?: string | null };
              };
              if (pj.call?.status === 'completed' || pj.call?.status === 'rejected') {
                cleanupCall();
                return;
              }
              if (pj.call?.sdpAnswer && !pc.currentRemoteDescription) {
                await pc.setRemoteDescription({
                  type: 'answer',
                  sdp: pj.call.sdpAnswer,
                });
                setCallStatus('Connected');
                return;
              }
            } catch {
              // Retry silently
            }
          }
        })();
      }
    } catch (err) {
      cleanupCall();
      toast.error(err instanceof Error ? err.message : 'Unable to start call.');
    } finally {
      setBusy(false);
    }
  }

  async function endCall() {
    const id = callId;
    cleanupCall();
    if (!id) return;
    await fetch(`/api/voice/calls/${encodeURIComponent(id)}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'terminate' }),
    }).catch(() => {});
  }

  function toggleMute() {
    const next = !muted;
    streamRef.current?.getAudioTracks().forEach((t) => {
      t.enabled = !next;
    });
    setMuted(next);
  }

  const isGranted = permStatus === 'granted';

  return (
    <>
      <audio ref={audioRef} autoPlay playsInline className="hidden" />

      {doNotCall ? (
        <span
          title="Do not call is enabled for this contact"
          className="inline-flex h-7 items-center gap-1 rounded-md border border-red-200 bg-red-50 px-2 text-[11px] font-medium text-red-700"
        >
          <PhoneOff className="h-3.5 w-3.5" />
          DNC
        </span>
      ) : isGranted ? (
        <button
          type="button"
          onClick={() => void startWebRtcCall()}
          disabled={busy || inCall}
          title="Call permission granted — click to call on WhatsApp"
          className="inline-flex h-7 items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 text-[11px] font-medium text-emerald-700 transition hover:bg-emerald-100 disabled:opacity-50"
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Phone className="h-3.5 w-3.5" />}
          <span className="hidden sm:inline">Call</span>
        </button>
      ) : (
        <button
          type="button"
          onClick={() => void requestPermission()}
          disabled={busy}
          title={
            permStatus === 'requested'
              ? 'Call permission requested — click to resend if needed'
              : 'Request WhatsApp call permission (#callpermission)'
          }
          className={cn(
            'inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition disabled:opacity-50',
            'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
          )}
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <ShieldCheck className="h-3.5 w-3.5" />
          )}
          <span className="hidden sm:inline">
            {permStatus === 'requested' ? 'Pending' : 'Call perm'}
          </span>
        </button>
      )}

      {/* Floating active WebRTC call bar */}
      {inCall && (
        <div className="fixed bottom-4 right-4 z-50 flex items-center gap-3 rounded-xl border border-border bg-card px-4 py-3 shadow-xl">
          <div className="flex h-9 w-9 items-center justify-center rounded-full bg-emerald-100 text-emerald-700">
            <Phone className="h-4 w-4 animate-pulse" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-foreground">
              {contactName || contactPhone}
            </div>
            <div className="text-xs text-muted-foreground">
              {callStatus} {elapsed > 0 ? `· ${formatDuration(elapsed)}` : ''}
            </div>
          </div>
          <button
            type="button"
            onClick={toggleMute}
            className={cn(
              'rounded-lg border border-border p-2 transition',
              muted ? 'bg-amber-100 text-amber-800' : 'bg-muted text-foreground hover:bg-muted/80'
            )}
            title={muted ? 'Unmute' : 'Mute'}
          >
            {muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
          </button>
          <button
            type="button"
            onClick={() => void endCall()}
            className="rounded-lg bg-red-600 p-2 text-white transition hover:bg-red-700"
            title="End call"
          >
            <PhoneOff className="h-4 w-4" />
          </button>
        </div>
      )}
    </>
  );
}
