'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { AlertTriangle, Clock } from 'lucide-react';
import { cn } from '@/lib/utils';

interface EntitlementSummary {
  effectiveState: string;
  isExpired: boolean;
  isReadOnly: boolean;
  isBlocked: boolean;
  daysRemaining: number | null;
  graceDaysRemaining: number | null;
}

export function TrialStatusBadge() {
  const [summary, setSummary] = useState<EntitlementSummary | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/account/entitlement', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data?.entitlement) return;
        setSummary(data.entitlement);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  if (!summary) return null;

  const state = summary.effectiveState;
  const shouldShow =
    state === 'pending_activation' ||
    state === 'trial_active' ||
    state === 'trial_expiring_soon' ||
    state === 'trial_grace_period' ||
    state === 'trial_expired' ||
    state === 'subscription_expired';

  if (!shouldShow) return null;

  let label = 'Trial account';
  let tone = 'bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/20';

  if (state === 'pending_activation') {
    label = 'Trial pending activation';
  } else if (state === 'trial_active') {
    label =
      summary.daysRemaining !== null
        ? `Trial account — ${summary.daysRemaining} day${summary.daysRemaining === 1 ? '' : 's'} remaining`
        : 'Trial account';
  } else if (state === 'trial_expiring_soon') {
    label = `Trial expiring — ${summary.daysRemaining ?? 1} day${summary.daysRemaining === 1 ? '' : 's'} left`;
    tone = 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/30';
  } else if (state === 'trial_grace_period') {
    label = `Grace period — ${summary.graceDaysRemaining ?? 0} day${summary.graceDaysRemaining === 1 ? '' : 's'} left`;
    tone = 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/30';
  } else if (summary.isExpired) {
    label = summary.isBlocked ? 'Trial expired — Blocked' : 'Trial expired — Read-only';
    tone = 'bg-destructive/10 text-destructive border-destructive/30';
  }

  return (
    <Link
      href="/settings?tab=subscription"
      className={cn(
        'hidden items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-opacity hover:opacity-85 sm:inline-flex',
        tone
      )}
    >
      {summary.isExpired || state === 'trial_expiring_soon' ? (
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
      ) : (
        <Clock className="h-3.5 w-3.5 shrink-0" />
      )}
      <span className="truncate max-w-[220px]">{label}</span>
    </Link>
  );
}
