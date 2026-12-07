'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { Loader2, ShieldCheck } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export default function AdminSettingsPage() {
  const [setupData, setSetupData] = useState<{
    secret: string;
    otpauthUri: string;
  } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);

  const startMfaSetup = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/admin/auth/mfa/setup', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Failed to start MFA setup');
        return;
      }
      setSetupData(data);
    } finally {
      setBusy(false);
    }
  };

  const verifyMfaSetup = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/admin/auth/mfa/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Invalid verification code');
        return;
      }
      toast.success('TOTP MFA enabled for your Super Admin account');
      setSetupData(null);
      setCode('');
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
          Configure TOTP Multi-Factor Authentication for privileged Super Admin sessions.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Two-Factor Authentication (TOTP)</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {!setupData ? (
            <Button onClick={startMfaSetup} disabled={busy}>
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Configure / Rotate TOTP MFA
            </Button>
          ) : (
            <div className="space-y-4 rounded-lg border p-4">
              <div className="space-y-1">
                <Label className="text-xs">Manual Authenticator Secret (Base32)</Label>
                <p className="bg-muted rounded px-3 py-2 font-mono text-xs select-all">
                  {setupData.secret}
                </p>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">OTPAuth URI</Label>
                <p className="bg-muted break-all rounded px-3 py-2 font-mono text-[11px] select-all">
                  {setupData.otpauthUri}
                </p>
              </div>
              <div className="flex items-end gap-2">
                <div className="flex-1 space-y-1">
                  <Label>Enter 6-Digit Code to Activate</Label>
                  <Input
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    placeholder="123456"
                    maxLength={6}
                  />
                </div>
                <Button onClick={verifyMfaSetup} disabled={busy}>
                  Verify & Enable
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
