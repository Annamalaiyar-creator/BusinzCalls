'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Check, Copy, Eye, EyeOff, Loader2, ShieldCheck } from 'lucide-react';
import { BrandMark } from '@/components/layout/brand-mark';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

type Step = 'login' | 'enroll' | 'recovery' | 'verify';

export default function AdminLoginPage() {
  const router = useRouter();
  const [step, setStep] = useState<Step>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [mfaCode, setMfaCode] = useState('');
  const [setupLoading, setSetupLoading] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [manualSecret, setManualSecret] = useState<string | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [codesSaved, setCodesSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const initiateMfaSetup = async () => {
    setSetupLoading(true);
    setError(null);
    setQrDataUrl(null);
    setManualSecret(null);
    try {
      const res = await fetch('/api/admin/auth/mfa/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || 'Failed to initialize MFA setup. Please retry.');
        return;
      }
      setQrDataUrl(typeof data.qrDataUrl === 'string' ? data.qrDataUrl : null);
      setManualSecret(typeof data.secret === 'string' ? data.secret : null);
    } catch {
      setError('Network error while initializing MFA setup. Please retry.');
    } finally {
      setSetupLoading(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/admin/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || 'Authentication failed');
        return;
      }
      if (data.mfaRequired && data.mfaSetupRequired) {
        setMfaCode('');
        setStep('enroll');
        await initiateMfaSetup();
        return;
      }
      if (data.mfaRequired) {
        setMfaCode('');
        setStep('verify');
        return;
      }
      router.replace('/admin');
    } finally {
      setBusy(false);
    }
  };

  const handleMfaVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const isEnroll = step === 'enroll';
      const res = await fetch('/api/admin/auth/mfa/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isEnroll ? { code: mfaCode, mode: 'enroll' } : { code: mfaCode }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || 'Invalid MFA code');
        return;
      }
      if (isEnroll && Array.isArray(data.recoveryCodes) && data.recoveryCodes.length > 0) {
        setRecoveryCodes(data.recoveryCodes);
        setCodesSaved(false);
        setQrDataUrl(null);
        setManualSecret(null);
        setStep('recovery');
        return;
      }
      router.replace('/admin');
    } finally {
      setBusy(false);
    }
  };

  const handleCopyCodes = async () => {
    try {
      await navigator.clipboard.writeText(recoveryCodes.join('\n'));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard API may be unavailable; user can select text directly.
    }
  };

  return (
    <div className="bg-background flex min-h-dvh items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="space-y-2 text-center">
          <div className="mx-auto flex items-center gap-2">
            <BrandMark />
            <span className="text-lg font-semibold">BusinzCalls</span>
          </div>
          <CardTitle className="flex items-center justify-center gap-2 text-xl">
            <ShieldCheck className="text-primary h-5 w-5" />
            Super Admin Portal
          </CardTitle>
          <p className="text-muted-foreground text-xs">
            Platform control plane. Workspace owners and employees cannot sign in here.
          </p>
        </CardHeader>
        <CardContent>
          {step === 'login' && (
            <form onSubmit={handleLogin} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="admin-email">Platform Admin Email</Label>
                <Input
                  id="admin-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="Enter email"
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="admin-password">Password</Label>
                <div className="relative">
                  <Input
                    id="admin-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    className="pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="text-muted-foreground hover:text-foreground absolute inset-y-0 right-0 flex items-center px-3"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
              {error && <p className="text-xs text-rose-600">{error}</p>}
              <Button type="submit" className="w-full" disabled={busy}>
                {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Sign in to Admin Portal
              </Button>
            </form>
          )}

          {step === 'enroll' && (
            <div className="space-y-4">
              <div className="space-y-1 text-center">
                <h2 className="text-sm font-semibold">Set Up Two-Factor Authentication</h2>
                <p className="text-muted-foreground text-xs">
                  Scan this QR code with your authenticator app, then enter the 6-digit code below.
                </p>
              </div>

              {setupLoading ? (
                <div className="flex flex-col items-center gap-2 py-6">
                  <Loader2 className="text-primary h-6 w-6 animate-spin" />
                  <p className="text-muted-foreground text-xs">Generating authenticator QR code...</p>
                </div>
              ) : qrDataUrl && manualSecret ? (
                <>
                  <div className="flex justify-center">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={qrDataUrl}
                      alt="MFA Authenticator QR Code"
                      className="h-44 w-44 rounded-lg border bg-white p-2"
                    />
                  </div>
                  <div className="bg-muted space-y-1 rounded-md border p-3 text-center">
                    <p className="text-muted-foreground text-[11px] font-medium">
                      Manual setup key (if you cannot scan the QR code)
                    </p>
                    <p className="font-mono text-xs break-all select-all">{manualSecret}</p>
                  </div>
                  <form onSubmit={handleMfaVerify} className="space-y-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="mfa-enroll-code">First 6-Digit Authenticator Code</Label>
                      <Input
                        id="mfa-enroll-code"
                        value={mfaCode}
                        onChange={(e) => setMfaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="Enter code"
                        inputMode="numeric"
                        maxLength={6}
                        autoFocus
                        required
                      />
                    </div>
                    {error && <p className="text-xs text-rose-600">{error}</p>}
                    <Button type="submit" className="w-full" disabled={busy || mfaCode.length !== 6}>
                      {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                      Enable MFA & Verify
                    </Button>
                  </form>
                </>
              ) : (
                <div className="space-y-3 text-center">
                  {error && <p className="text-xs text-rose-600">{error}</p>}
                  <Button
                    type="button"
                    variant="outline"
                    className="w-full"
                    onClick={() => void initiateMfaSetup()}
                  >
                    Retry MFA Setup
                  </Button>
                </div>
              )}
            </div>
          )}

          {step === 'recovery' && (
            <div className="space-y-4">
              <div className="space-y-1 text-center">
                <h2 className="text-sm font-semibold">Save Your Recovery Codes</h2>
                <p className="text-muted-foreground text-xs">
                  Each single-use code can recover your account if you lose access to your authenticator app. Store them securely — they will not be shown again.
                </p>
              </div>
              <div className="bg-muted grid grid-cols-2 gap-2 rounded-md border p-3 font-mono text-xs">
                {recoveryCodes.map((code) => (
                  <div key={code} className="rounded bg-white/80 px-2 py-1 text-center select-all">
                    {code}
                  </div>
                ))}
              </div>
              <Button type="button" variant="outline" size="sm" className="w-full" onClick={() => void handleCopyCodes()}>
                {copied ? <Check className="mr-2 h-3.5 w-3.5" /> : <Copy className="mr-2 h-3.5 w-3.5" />}
                {copied ? 'Copied' : 'Copy recovery codes'}
              </Button>
              <label className="flex cursor-pointer items-center gap-2 text-xs">
                <input
                  id="recovery-codes-saved"
                  type="checkbox"
                  checked={codesSaved}
                  onChange={(e) => setCodesSaved(e.target.checked)}
                  className="h-4 w-4 rounded border"
                />
                <span>I have saved these 8 recovery codes in a secure place.</span>
              </label>
              <Button
                type="button"
                className="w-full"
                disabled={!codesSaved}
                onClick={() => router.replace('/admin')}
              >
                Continue to Admin Dashboard
              </Button>
            </div>
          )}

          {step === 'verify' && (
            <form onSubmit={handleMfaVerify} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="mfa-code">Authenticator 6-Digit Code</Label>
                <Input
                  id="mfa-code"
                  value={mfaCode}
                  onChange={(e) => setMfaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="Enter code"
                  inputMode="numeric"
                  maxLength={6}
                  autoFocus
                  required
                />
              </div>
              {error && <p className="text-xs text-rose-600">{error}</p>}
              <Button type="submit" className="w-full" disabled={busy || mfaCode.length !== 6}>
                {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Verify MFA & Continue
              </Button>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
