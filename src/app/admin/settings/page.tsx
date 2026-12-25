'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Copy, Loader2, ShieldCheck } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export default function AdminSettingsPage() {
  const [mfaEnabled, setMfaEnabled] = useState<boolean>(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [setupData, setSetupData] = useState<{
    mode: 'enroll' | 'rotate';
    secret: string;
    otpauthUri: string;
    qrDataUrl: string;
  } | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch('/api/admin/auth/me')
      .then((r) => r.json())
      .then((d) => {
        if (d?.admin) setMfaEnabled(Boolean(d.admin.mfaEnabled));
      })
      .catch(() => {});
  }, []);

  const startMfaSetup = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fetch('/api/admin/auth/mfa/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(mfaEnabled ? { currentPassword } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Failed to start MFA setup');
        return;
      }
      setSetupData(data);
      setRecoveryCodes(null);
    } finally {
      setBusy(false);
    }
  };

  const cancelPendingSetup = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await fetch('/api/admin/auth/mfa/setup', { method: 'DELETE' });
      setSetupData(null);
      setCode('');
      toast.info('Pending MFA setup cancelled; existing MFA remains active.');
    } finally {
      setBusy(false);
    }
  };

  const verifyMfaSetup = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fetch('/api/admin/auth/mfa/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, mode: setupData?.mode ?? 'enroll' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Invalid verification code');
        return;
      }
      toast.success(
        setupData?.mode === 'rotate'
          ? 'TOTP MFA rotated successfully'
          : 'TOTP MFA enabled for your Super Admin account'
      );
      setMfaEnabled(true);
      setSetupData(null);
      setCode('');
      setCurrentPassword('');
      if (Array.isArray(data.recoveryCodes)) {
        setRecoveryCodes(data.recoveryCodes);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
          <ShieldCheck className="text-primary h-6 w-6" />
          Admin Security & MFA Settings
        </h1>
        <p className="text-muted-foreground text-sm">
          Configure or rotate TOTP Multi-Factor Authentication for privileged Super Admin sessions.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            {mfaEnabled ? 'Rotate Two-Factor Authentication (TOTP)' : 'Enable Two-Factor Authentication (TOTP)'}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {recoveryCodes && (
            <div className="space-y-3 rounded-lg border border-amber-300 bg-amber-50/70 p-4">
              <p className="text-xs font-medium text-amber-900">
                Save these single-use recovery codes now. They will not be shown again.
              </p>
              <div className="grid grid-cols-2 gap-1.5 font-mono text-xs text-slate-900">
                {recoveryCodes.map((rc) => (
                  <div key={rc}>{rc}</div>
                ))}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  navigator.clipboard?.writeText(recoveryCodes.join('\n'));
                  toast.success('Recovery codes copied');
                }}
              >
                <Copy className="mr-1.5 h-3.5 w-3.5" />
                Copy Recovery Codes
              </Button>
            </div>
          )}

          {!setupData ? (
            <div className="space-y-3">
              {mfaEnabled && (
                <div className="max-w-xs space-y-1">
                  <Label className="text-xs">Current Password (Required to Rotate MFA)</Label>
                  <Input
                    type="password"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    placeholder="Enter current password"
                  />
                </div>
              )}
              <Button onClick={startMfaSetup} disabled={busy || (mfaEnabled && !currentPassword)}>
                {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {mfaEnabled ? 'Rotate MFA Secret' : 'Enable MFA'}
              </Button>
            </div>
          ) : (
            <div className="space-y-4 rounded-lg border p-4">
              <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={setupData.qrDataUrl}
                  alt="TOTP MFA QR Code"
                  className="h-40 w-40 rounded-lg border bg-white p-2"
                />
                <div className="flex-1 space-y-2">
                  <Label className="text-xs">Manual Authenticator Secret (Base32)</Label>
                  <div className="flex items-center gap-2">
                    <p className="bg-muted flex-1 rounded px-3 py-2 font-mono text-xs select-all">
                      {setupData.secret}
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        navigator.clipboard?.writeText(setupData.secret);
                        toast.success('Secret copied');
                      }}
                    >
                      <Copy className="mr-1 h-3.5 w-3.5" />
                      Copy
                    </Button>
                  </div>
                  <p className="text-muted-foreground text-xs">
                    Your existing MFA remains active until you verify a code from the new secret.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-44 flex-1 space-y-1">
                  <Label>Enter 6-Digit Code to Activate</Label>
                  <Input
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    placeholder="Enter code"
                    maxLength={6}
                  />
                </div>
                <Button type="button" variant="outline" onClick={cancelPendingSetup} disabled={busy}>
                  Cancel
                </Button>
                <Button onClick={verifyMfaSetup} disabled={busy || code.trim().length < 6}>
                  {setupData.mode === 'rotate' ? 'Verify & Rotate MFA' : 'Verify & Enable MFA'}
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
