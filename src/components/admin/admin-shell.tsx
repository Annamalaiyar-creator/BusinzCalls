'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Building2,
  Clock,
  CreditCard,
  FileSearch,
  Headphones,
  Layers,
  LayoutDashboard,
  Loader2,
  LogOut,
  Menu,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { BrandMark } from '@/components/layout/brand-mark';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

interface AdminUser {
  adminId: string;
  email: string;
  fullName: string;
  role: string;
  mfaEnabled: boolean;
  mfaVerified: boolean;
}

interface AdminNavItem {
  id: string;
  label: string;
  href?: string;
  icon: typeof LayoutDashboard;
  pendingLabel?: string;
}

const ADMIN_NAV_ITEMS: AdminNavItem[] = [
  { id: 'dashboard', label: 'Dashboard', href: '/admin', icon: LayoutDashboard },
  { id: 'companies', label: 'Companies', href: '/admin/companies', icon: Building2 },
  { id: 'trials', label: 'Trials', href: '/admin/trials', icon: Clock },
  { id: 'plans', label: 'Plans', href: '/admin/plans', icon: Layers },
  { id: 'subscriptions', label: 'Subscriptions', href: '/admin/subscriptions', icon: CreditCard },
  { id: 'monitoring', label: 'Monitoring', href: '/admin/monitoring', icon: Activity },
  { id: 'admin-users', label: 'Admin Users', href: '/admin/users', icon: Users },
  { id: 'support', label: 'Support', icon: Headphones, pendingLabel: 'Planned' },
  { id: 'audit-logs', label: 'Audit Logs', href: '/admin/audit-logs', icon: FileSearch },
  { id: 'settings', label: 'Settings', href: '/admin/settings', icon: Settings },
];

export function AdminShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [admin, setAdmin] = useState<AdminUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [mfaCode, setMfaCode] = useState('');
  const [mfaError, setMfaError] = useState<string | null>(null);
  const [mfaBusy, setMfaBusy] = useState(false);
  const [mfaMode, setMfaMode] = useState<'totp' | 'recovery'>('totp');
  const [recoveryInput, setRecoveryInput] = useState('');
  const [enrollData, setEnrollData] = useState<{
    secret: string;
    otpauthUri: string;
    qrDataUrl: string;
  } | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);

  const loadMe = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/auth/me', { cache: 'no-store' });
      if (!res.ok) {
        router.replace('/admin/login');
        return;
      }
      const data = await res.json();
      setAdmin(data.admin ?? null);
    } finally {
      setLoading(false);
    }
  }, [router]);

  useEffect(() => {
    if (pathname === '/admin/login') {
      setLoading(false);
      return;
    }
    void loadMe();
  }, [pathname, loadMe]);

  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  if (pathname === '/admin/login') {
    return <>{children}</>;
  }

  if (loading) {
    return (
      <div className="bg-background flex h-dvh items-center justify-center">
        <Loader2 className="text-primary h-7 w-7 animate-spin" />
      </div>
    );
  }

  if (!admin) return null;

  const handleMfaVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mfaBusy) return;
    setMfaBusy(true);
    setMfaError(null);
    try {
      if (mfaMode === 'recovery') {
        const res = await fetch('/api/admin/auth/mfa/recover', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ recoveryCode: recoveryInput }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const retryMsg = data.retry_after_seconds
            ? ` (retry in ${data.retry_after_seconds}s)`
            : '';
          setMfaError((data.error || 'Invalid recovery code') + retryMsg);
          return;
        }
        await loadMe();
        return;
      }

      const res = await fetch('/api/admin/auth/mfa/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: mfaCode,
          mode: !admin.mfaEnabled ? 'enroll' : 'verify',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const retryMsg = data.retry_after_seconds
          ? ` (retry in ${data.retry_after_seconds}s)`
          : '';
        setMfaError((data.error || 'Invalid MFA code') + retryMsg);
        return;
      }
      if (Array.isArray(data.recoveryCodes) && data.recoveryCodes.length > 0) {
        setRecoveryCodes(data.recoveryCodes);
        setEnrollData(null);
        return;
      }
      await loadMe();
    } finally {
      setMfaBusy(false);
    }
  };

  const handleStartEnroll = async () => {
    if (mfaBusy) return;
    setMfaBusy(true);
    setMfaError(null);
    try {
      const res = await fetch('/api/admin/auth/mfa/setup', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMfaError(data.error || 'Failed to start MFA enrollment');
        return;
      }
      setEnrollData(data);
    } finally {
      setMfaBusy(false);
    }
  };

  const handleLogout = async () => {
    await fetch('/api/admin/auth/logout', { method: 'POST' });
    router.replace('/admin/login');
  };

  if (recoveryCodes) {
    return (
      <div className="bg-background flex min-h-dvh items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-lg">
              <ShieldAlert className="text-primary h-5 w-5" />
              Save Your Single-Use Recovery Codes
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-muted-foreground text-sm">
              MFA is now enabled. Store these recovery codes safely — they are shown only once.
            </p>
            <div className="bg-muted grid grid-cols-2 gap-2 rounded-lg p-3 font-mono text-xs">
              {recoveryCodes.map((c) => (
                <div key={c}>{c}</div>
              ))}
            </div>
            <div className="flex items-center justify-between gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => navigator.clipboard?.writeText(recoveryCodes.join('\n'))}
              >
                Copy Codes
              </Button>
              <Button
                type="button"
                onClick={() => {
                  setRecoveryCodes(null);
                  void loadMe();
                }}
              >
                Continue to Admin Portal
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!admin.mfaVerified) {
    return (
      <div className="bg-background flex min-h-dvh items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-lg">
              <ShieldAlert className="text-primary h-5 w-5" />
              {admin.mfaEnabled
                ? 'Super Admin MFA Verification Required'
                : 'Mandatory Super Admin MFA Enrollment'}
            </CardTitle>
          </CardHeader>
          <CardContent>
            {!admin.mfaEnabled ? (
              <div className="space-y-4">
                <p className="text-muted-foreground text-sm">
                  Platform administrators must enroll TOTP MFA for <strong>{admin.email}</strong> before accessing administrative controls.
                </p>
                {!enrollData ? (
                  <div className="flex items-center justify-between gap-2">
                    <Button type="button" variant="ghost" onClick={handleLogout}>
                      Sign out
                    </Button>
                    <Button type="button" onClick={handleStartEnroll} disabled={mfaBusy}>
                      {mfaBusy && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                      Enable MFA
                    </Button>
                  </div>
                ) : (
                  <form onSubmit={handleMfaVerify} className="space-y-4">
                    <div className="flex justify-center">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={enrollData.qrDataUrl}
                        alt="TOTP MFA QR Code"
                        className="h-44 w-44 rounded-lg border bg-white p-2"
                      />
                    </div>
                    <div className="space-y-1">
                      <p className="text-muted-foreground text-xs">Manual Setup Key (Base32)</p>
                      <div className="flex items-center gap-2">
                        <code className="bg-muted flex-1 rounded px-2.5 py-1.5 font-mono text-xs select-all">
                          {enrollData.secret}
                        </code>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => navigator.clipboard?.writeText(enrollData.secret)}
                        >
                          Copy
                        </Button>
                      </div>
                    </div>
                    <Input
                      value={mfaCode}
                      onChange={(e) => setMfaCode(e.target.value)}
                      placeholder="Enter 6-digit code"
                      maxLength={6}
                      autoFocus
                    />
                    {mfaError && <p className="text-xs text-rose-600">{mfaError}</p>}
                    <div className="flex items-center justify-between gap-2">
                      <Button type="button" variant="ghost" onClick={handleLogout}>
                        Sign out
                      </Button>
                      <Button type="submit" disabled={mfaBusy}>
                        {mfaBusy && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                        Verify & Enable MFA
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            ) : (
              <form onSubmit={handleMfaVerify} className="space-y-4">
                <p className="text-muted-foreground text-sm">
                  {mfaMode === 'totp'
                    ? `Enter the 6-digit authenticator code for ${admin.email}.`
                    : `Enter a single-use recovery code for ${admin.email}.`}
                </p>
                {mfaMode === 'totp' ? (
                  <Input
                    value={mfaCode}
                    onChange={(e) => setMfaCode(e.target.value)}
                    placeholder="Enter code"
                    maxLength={6}
                    autoFocus
                  />
                ) : (
                  <Input
                    value={recoveryInput}
                    onChange={(e) => setRecoveryInput(e.target.value)}
                    placeholder="Enter recovery code"
                    autoFocus
                  />
                )}
                {mfaError && <p className="text-xs text-rose-600">{mfaError}</p>}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    <Button type="button" variant="ghost" size="sm" onClick={handleLogout}>
                      Sign out
                    </Button>
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      onClick={() => {
                        setMfaError(null);
                        setMfaMode(mfaMode === 'totp' ? 'recovery' : 'totp');
                      }}
                    >
                      {mfaMode === 'totp' ? 'Use recovery code' : 'Use TOTP code'}
                    </Button>
                  </div>
                  <Button type="submit" disabled={mfaBusy}>
                    {mfaBusy && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                    Verify
                  </Button>
                </div>
              </form>
            )}
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="bg-background flex h-dvh overflow-hidden">
      {/* Mobile backdrop */}
      {mobileOpen && (
        <button
          type="button"
          aria-label="Close navigation"
          onClick={() => setMobileOpen(false)}
          className="bg-background/70 fixed inset-0 z-30 backdrop-blur-sm lg:hidden"
        />
      )}

      {/* Sidebar */}
      <aside
        className={cn(
          'bg-sidebar text-sidebar-foreground border-sidebar-border fixed inset-y-0 left-0 z-40 flex w-64 flex-col border-r transition-transform duration-200 lg:static lg:z-0 lg:translate-x-0',
          mobileOpen ? 'translate-x-0' : '-translate-x-full'
        )}
      >
        <div className="border-border/60 flex h-16 items-center justify-between border-b px-5">
          <Link href="/admin" className="flex items-center gap-3">
            <div className="bg-primary/10 ring-primary/20 flex h-9 w-9 items-center justify-center rounded-xl ring-1">
              <BrandMark />
            </div>
            <div className="leading-tight">
              <span className="block text-sm font-semibold tracking-tight">BusinzCalls</span>
              <span className="text-muted-foreground block text-[10px] font-semibold tracking-widest uppercase">
                Control Plane
              </span>
            </div>
          </Link>
          <button
            type="button"
            onClick={() => setMobileOpen(false)}
            className="text-muted-foreground hover:text-foreground rounded-lg p-1 lg:hidden"
            aria-label="Close sidebar"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-5">
          {[
            {
              title: 'Overview',
              ids: ['dashboard'],
            },
            {
              title: 'Tenants & Billing',
              ids: ['companies', 'trials', 'plans', 'subscriptions'],
            },
            {
              title: 'Operations',
              ids: ['monitoring', 'admin-users', 'support'],
            },
            {
              title: 'Governance',
              ids: ['audit-logs', 'settings'],
            },
          ].map((group) => (
            <div key={group.title} className="space-y-1">
              <p className="text-muted-foreground/70 px-3 pb-1 text-[10px] font-semibold tracking-wider uppercase">
                {group.title}
              </p>
              {ADMIN_NAV_ITEMS.filter((item) => group.ids.includes(item.id)).map((item) => {
                const Icon = item.icon;
                if (!item.href) {
                  return (
                    <div
                      key={item.id}
                      title="Pending implementation in a future phase"
                      className="text-sidebar-foreground/40 flex cursor-not-allowed items-center justify-between rounded-xl px-3 py-2 text-sm"
                    >
                      <span className="flex items-center gap-2.5">
                        <Icon className="h-4 w-4 shrink-0" />
                        <span>{item.label}</span>
                      </span>
                      <Badge variant="outline" className="text-[10px] font-normal opacity-70">
                        {item.pendingLabel}
                      </Badge>
                    </div>
                  );
                }

                const active =
                  item.href === '/admin'
                    ? pathname === '/admin'
                    : pathname.startsWith(item.href);

                return (
                  <Link
                    key={item.id}
                    href={item.href}
                    className={cn(
                      'group flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm transition-all',
                      active
                        ? 'bg-primary/10 text-primary font-semibold shadow-2xs ring-1 ring-primary/15'
                        : 'text-sidebar-foreground/75 hover:bg-muted/70 hover:text-foreground'
                    )}
                  >
                    <Icon
                      className={cn(
                        'h-4 w-4 shrink-0 transition-colors',
                        active ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground'
                      )}
                    />
                    <span>{item.label}</span>
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="border-border/60 bg-muted/20 border-t p-3">
          <div className="mb-2.5 flex items-center gap-2.5 rounded-xl bg-background/80 px-2.5 py-2 ring-1 ring-border/60">
            <div className="bg-primary/15 text-primary flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-bold uppercase">
              {(admin.fullName || admin.email).slice(0, 2)}
            </div>
            <div className="min-w-0">
              <p className="truncate text-xs font-semibold">{admin.fullName}</p>
              <p className="text-muted-foreground truncate text-[11px]">{admin.email}</p>
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground hover:text-foreground w-full justify-start rounded-xl text-xs"
            onClick={handleLogout}
          >
            <LogOut className="mr-2 h-3.5 w-3.5" />
            Sign out of Admin
          </Button>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-muted/25">
        <header className="border-border/60 bg-background/95 flex h-16 shrink-0 items-center justify-between border-b px-4 backdrop-blur sm:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="text-muted-foreground hover:text-foreground rounded-lg p-1.5 lg:hidden"
              aria-label="Open sidebar"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="flex items-center gap-2">
              <span className="inline-block h-2 w-2 rounded-full bg-emerald-500" />
              <span className="text-muted-foreground text-xs font-semibold tracking-wider uppercase">
                Platform Control Plane
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="rounded-full px-3 py-0.5 text-xs font-medium capitalize">
              <ShieldCheck className="text-primary mr-1.5 h-3.5 w-3.5" />
              {admin.role.replace('_', ' ')}
            </Badge>
            {admin.mfaEnabled && (
              <Badge variant="default" className="rounded-full px-2.5 py-0.5 text-xs">
                MFA Active
              </Badge>
            )}
          </div>
        </header>

        <main className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8">
          {children}
        </main>
      </div>
    </div>
  );
}
