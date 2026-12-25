'use client';

import { Suspense, useEffect, useState } from 'react';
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
import { toPeekResult, type PeekResult } from '@/lib/auth/peek-result';
import {
  MessageSquare,
  CheckCircle,
  UsersRound,
  AlertTriangle,
  Building2,
} from 'lucide-react';

export default function SignupPage() {
  return (
    <Suspense fallback={null}>
      <SignupPageInner />
    </Suspense>
  );
}

function SignupPageInner() {
  const searchParams = useSearchParams();
  const inviteToken = searchParams.get('invite');
  const t = useTranslations('SignupPage');

  const [peekLoading, setPeekLoading] = useState(Boolean(inviteToken));
  const [peekResult, setPeekResult] = useState<PeekResult | null>(null);

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState(false);

  useEffect(() => {
    if (!inviteToken) {
      return;
    }
    let cancelled = false;
    fetch(`/api/invitations/${encodeURIComponent(inviteToken)}/peek`, {
      cache: 'no-store',
    })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        return toPeekResult(res.status, body);
      })
      .then((parsed) => {
        if (cancelled) return;
        setPeekResult(parsed);
        if (parsed.ok) {
          if (parsed.email) setEmail(parsed.email);
          if (parsed.invitee_name) setFullName(parsed.invitee_name);
        }
      })
      .catch(() => {
        if (!cancelled) setPeekResult({ ok: false, reason: 'server_error' });
      })
      .finally(() => {
        if (!cancelled) setPeekLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [inviteToken]);

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setError(null);

    if (password !== confirmPassword) {
      setError(t('passwordsMismatch'));
      return;
    }

    if (password.length < 8) {
      setError(t('passwordTooShort'));
      return;
    }

    setLoading(true);

    const endpoint = inviteToken
      ? '/api/native-auth/invitations/redeem'
      : '/api/native-auth/signup';
    const payload = inviteToken
      ? {
          token: inviteToken,
          email,
          password,
          full_name: fullName,
        }
      : {
          email,
          password,
          full_name: fullName,
        };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => null);

    if (!res.ok) {
      setError(data?.error || 'Could not create account.');
      setLoading(false);
      return;
    }

    setSuccess(true);
    setLoading(false);
    window.location.href = '/dashboard';
  };

  if (inviteToken && peekLoading) {
    return (
      <div className="flex w-full justify-center">
        <Card className="w-full max-w-sm overflow-visible rounded-none py-0 shadow-none ring-0">
          <CardHeader className="px-0">
            <CardTitle className="text-foreground text-xl">
              Validating invitation...
            </CardTitle>
            <CardDescription className="text-muted-foreground">
              Verifying workspace invitation details.
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  if (inviteToken && peekResult && !peekResult.ok) {
    const reasonLabel: Record<string, string> = {
      not_found: 'This invitation link is invalid or does not exist.',
      revoked: 'This invitation has been revoked by an administrator.',
      used: 'This invitation has already been accepted.',
      expired: 'This invitation has expired. Please request a new invitation.',
      rate_limited: 'Too many attempts. Please wait a moment and try again.',
      server_error: 'Unable to validate this invitation right now.',
    };
    return (
      <div className="flex w-full justify-center">
        <Card className="w-full max-w-sm overflow-visible rounded-none py-0 shadow-none ring-0">
          <CardHeader className="mb-4 px-0">
            <div className="mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-red-500/10">
              <AlertTriangle className="h-6 w-6 text-red-600" />
            </div>
            <CardTitle className="text-foreground text-xl">
              Invitation Unavailable
            </CardTitle>
            <CardDescription className="text-muted-foreground">
              {reasonLabel[peekResult.reason] ?? reasonLabel.not_found}
            </CardDescription>
          </CardHeader>
          <CardContent className="px-0">
            <Link href="/login">
              <Button variant="outline" className="w-full">
                {t('backToSignIn')}
              </Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (success) {
    return (
      <div className="flex w-full justify-center">
        <Card className="w-full max-w-sm overflow-visible rounded-none py-0 shadow-none ring-0">
          <CardHeader className="mb-4 px-0">
            <div className="bg-primary/10 mb-2 flex h-12 w-12 items-center justify-center rounded-xl">
              <CheckCircle className="text-primary h-6 w-6" />
            </div>
            <CardTitle className="text-foreground text-2xl">
              Workspace Ready
            </CardTitle>
            <CardDescription className="text-muted-foreground">
              Redirecting you to your workspace dashboard...
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  const validInvite = inviteToken && peekResult?.ok ? peekResult : null;
  const formattedExpiry =
    validInvite && validInvite.expires_at
      ? (() => {
          const d = new Date(validInvite.expires_at);
          return Number.isNaN(d.getTime()) ? null : d.toLocaleString();
        })()
      : null;

  return (
    <div className="flex w-full justify-center">
      <Card className="w-full max-w-sm overflow-visible rounded-none py-0 shadow-none ring-0">
        <CardHeader className="mb-4 px-0">
          <div className="bg-primary/10 mb-2 flex h-12 w-12 items-center justify-center rounded-xl">
            {inviteToken ? (
              <UsersRound className="text-primary h-6 w-6" />
            ) : (
              <MessageSquare className="text-primary h-6 w-6" />
            )}
          </div>
          <CardTitle className="text-foreground text-2xl">
            {inviteToken ? t('titleJoin') : t('title')}
          </CardTitle>
          <CardDescription className="text-muted-foreground">
            {inviteToken ? t('descJoin') : t('desc')}
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0">
          {validInvite && (
            <div className="mb-4 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
              <div className="flex items-center gap-1.5 font-semibold text-slate-900">
                <Building2 className="h-3.5 w-3.5 text-slate-600" />
                <span>{validInvite.account_name}</span>
              </div>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-slate-600">
                <span>
                  Role: <strong className="capitalize">{validInvite.role}</strong>
                </span>
                {formattedExpiry && <span>Expires: {formattedExpiry}</span>}
              </div>
            </div>
          )}

          <form onSubmit={handleSignup} className="flex flex-col gap-4">
            {error && (
              <div className="rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-400">
                {error}
              </div>
            )}

            <div className="flex flex-col gap-2">
              <Label htmlFor="fullName" className="text-foreground">
                {t('fullNameLabel')}
              </Label>
              <Input
                id="fullName"
                type="text"
                placeholder={t('fullNamePlaceholder')}
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                required
                className="text-foreground placeholder:text-muted-foreground/50 focus-visible:border-primary focus-visible:ring-primary/20 h-10"
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="email" className="text-foreground">
                {t('emailLabel')}
              </Label>
              <Input
                id="email"
                type="email"
                placeholder={t('emailPlaceholder')}
                value={email}
                onChange={(e) => {
                  if (!validInvite?.email) setEmail(e.target.value);
                }}
                readOnly={Boolean(validInvite?.email)}
                required
                className={`text-foreground placeholder:text-muted-foreground/50 focus-visible:border-primary focus-visible:ring-primary/20 h-10 ${
                  validInvite?.email ? 'bg-muted cursor-not-allowed' : ''
                }`}
              />
              {validInvite?.email && (
                <p className="text-muted-foreground text-xs">
                  Locked to the invited email address.
                </p>
              )}
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="password" className="text-foreground">
                {t('passwordLabel')}
              </Label>
              <Input
                id="password"
                type="password"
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
                placeholder={t('confirmPasswordPlaceholder')}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
                className="text-foreground placeholder:text-muted-foreground/50 focus-visible:border-primary focus-visible:ring-primary/20 h-10"
              />
            </div>

            <Button
              type="submit"
              disabled={loading}
              className="bg-primary text-primary-foreground hover:bg-primary-hover mt-2 h-10 w-full disabled:opacity-50"
            >
              {loading ? t('creating') : validInvite ? 'Create Account & Join' : t('submit')}
            </Button>
          </form>

          <p className="text-muted-foreground mt-6 text-sm">
            {t('haveAccount')}{' '}
            <Link
              href={
                inviteToken
                  ? `/login?invite=${encodeURIComponent(inviteToken)}`
                  : '/login'
              }
              className="text-primary hover:text-primary/80"
            >
              {t('signIn')}
            </Link>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
