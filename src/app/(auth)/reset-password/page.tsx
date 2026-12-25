'use client';

// ============================================================
// /reset-password — the form the password-reset email leads to.
//
// The emailed link lands on /auth/callback, which exchanges it for a
// session and 303s here. So on arrival the visitor either has a
// recovery session (show the form) or doesn't (the link was spent,
// expired, or opened in a browser without the PKCE verifier cookie —
// say so, with a way to request a new one). Bouncing to /login with
// no explanation was the locked-out experience issue #592 describes.
//
// Not gated by the middleware on purpose: the "expired" state must be
// reachable signed-out, and a signed-in visitor must not be redirected
// away from the very page they need.
// ============================================================

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { CheckCircle, KeyRound, Loader2, MailX } from 'lucide-react';

type Status = 'checking' | 'ready' | 'expired' | 'done';

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={null}>
      <ResetPasswordPageInner />
    </Suspense>
  );
}

function ResetPasswordPageInner() {
  const t = useTranslations('ResetPasswordPage');
  const searchParams = useSearchParams();
  const token = searchParams.get('token')?.trim() ?? '';

  const [status, setStatus] = useState<Status>(token ? 'ready' : 'expired');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (password !== confirmPassword) {
      setError(t('passwordsMismatch'));
      return;
    }
    if (password.length < 8) {
      setError(t('passwordTooShort'));
      return;
    }

    setSaving(true);
    const res = await fetch('/api/native-auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ token, password }),
    });
    const data = await res.json().catch(() => null);
    setSaving(false);

    if (!res.ok) {
      setError(data?.error || 'Invalid or expired reset token.');
      return;
    }
    setStatus('done');
  };

  if (status === 'checking') {
    return (
      <div className="flex w-full justify-center">
        <div className="text-muted-foreground flex items-center gap-2 text-sm">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('checking')}
        </div>
      </div>
    );
  }

  if (status === 'expired') {
    return (
      <div className="flex w-full justify-center">
        <Card className="w-full max-w-sm overflow-visible rounded-none py-0 shadow-none ring-0">
          <CardHeader className="mb-4 px-0">
            <div className="mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-amber-500/10">
              <MailX className="h-6 w-6 text-amber-700 dark:text-amber-400" />
            </div>
            <CardTitle className="text-foreground text-2xl">
              {t('expiredTitle')}
            </CardTitle>
            <CardDescription className="text-muted-foreground">
              {t('expiredDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 px-0">
            <Link href="/forgot-password">
              <Button className="bg-primary text-primary-foreground hover:bg-primary-hover h-10 w-full">
                {t('requestNewLink')}
              </Button>
            </Link>
            <Link href="/login">
              <Button
                variant="outline"
                className="border-border text-muted-foreground hover:bg-muted hover:text-foreground w-full"
              >
                {t('backToSignIn')}
              </Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (status === 'done') {
    return (
      <div className="flex w-full justify-center">
        <Card className="w-full max-w-sm overflow-visible rounded-none py-0 shadow-none ring-0">
          <CardHeader className="mb-4 px-0">
            <div className="bg-primary/10 mb-2 flex h-12 w-12 items-center justify-center rounded-xl">
              <CheckCircle className="text-primary h-6 w-6" />
            </div>
            <CardTitle className="text-foreground text-2xl">
              {t('successTitle')}
            </CardTitle>
            <CardDescription className="text-muted-foreground">
              {t('successDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent className="px-0">
            <Button
              className="bg-primary text-primary-foreground hover:bg-primary-hover h-10 w-full"
              onClick={() => {
                // Full-page navigation, like /login: the middleware
                // gating /dashboard must see the session cookies on a
                // fresh top-level request, which a soft router.push
                // can race (issue #365).
                // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- deliberate full reload so the auth cookies reach the middleware
                window.location.href = '/dashboard';
              }}
            >
              {t('continueToDashboard')}
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="flex w-full justify-center">
      <Card className="w-full max-w-sm overflow-visible rounded-none py-0 shadow-none ring-0">
        <CardHeader className="mb-4 px-0">
          <div className="bg-primary/10 mb-2 flex h-12 w-12 items-center justify-center rounded-xl">
            <KeyRound className="text-primary h-6 w-6" />
          </div>
          <CardTitle className="text-foreground text-2xl">
            {t('title')}
          </CardTitle>
          <CardDescription className="text-muted-foreground">
            {t('desc')}
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0">
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            {error && (
              <div className="rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-400">
                {error}
              </div>
            )}

            <div className="flex flex-col gap-2">
              <Label htmlFor="password" className="text-foreground">
                {t('passwordLabel')}
              </Label>
              <Input
                id="password"
                type="password"
                autoComplete="new-password"
                placeholder={t('passwordPlaceholder')}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                className="text-foreground placeholder:text-muted-foreground/50 focus-visible:border-primary focus-visible:ring-primary/20 h-10"
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label
                htmlFor="confirmPassword"
                className="text-muted-foreground"
              >
                {t('confirmPasswordLabel')}
              </Label>
              <Input
                id="confirmPassword"
                type="password"
                autoComplete="new-password"
                placeholder={t('confirmPasswordPlaceholder')}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
                className="text-foreground placeholder:text-muted-foreground/50 focus-visible:border-primary focus-visible:ring-primary/20 h-10"
              />
            </div>

            <Button
              type="submit"
              disabled={saving}
              className="bg-primary text-primary-foreground hover:bg-primary-hover mt-2 h-10 w-full disabled:opacity-50"
            >
              {saving ? t('saving') : t('submit')}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
