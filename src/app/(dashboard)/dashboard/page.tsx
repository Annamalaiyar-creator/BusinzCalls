'use client';

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { useRealtime } from '@/hooks/use-realtime';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { ActivityItem } from '@/lib/dashboard/types';
import {
  browserTimeZone,
  needsSetup,
  parseOverviewRange,
  type DashboardOverview,
  type OverviewRange,
} from '@/lib/dashboard/overview-utils';
import { derivePresence } from '@/lib/presence';
import { formatWhatsAppConnectionLabel } from '@/lib/whatsapp/connection-label';

import { ActivityFeed } from '@/components/dashboard/activity-feed';
import { AttentionRow } from '@/components/dashboard/attention-row';
import { CampaignsCard } from '@/components/dashboard/campaigns-card';
import { KpiRow } from '@/components/dashboard/kpi-row';
import { MessageVolumeCard } from '@/components/dashboard/message-volume-card';
import { OverviewHeader } from '@/components/dashboard/overview-header';
import { PipelineCard } from '@/components/dashboard/pipeline-card';
import { ReplyQueueCard } from '@/components/dashboard/reply-queue-card';
import { SetupChecklist } from '@/components/dashboard/setup-checklist';
import { TeamCard } from '@/components/dashboard/team-card';

const POLL_MS = 60_000;
const REALTIME_DEBOUNCE_MS = 2_000;

export default function DashboardPage() {
  return (
    <Suspense fallback={null}>
      <DashboardPageInner />
    </Suspense>
  );
}

function DashboardPageInner() {
  const t = useTranslations('Dashboard.overview');
  const router = useRouter();
  const searchParams = useSearchParams();
  const range = parseOverviewRange(searchParams.get('range'));
  const { defaultCurrency, profile } = useAuth();

  const [overview, setOverview] = useState<DashboardOverview | null>(null);
  const [failed, setFailed] = useState(false);
  const [activity, setActivity] = useState<ActivityItem[] | null>(null);
  const [activityLoading, setActivityLoading] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const [waAccounts, setWaAccounts] = useState<
    Array<{
      id: string;
      display_name: string | null;
      display_phone_number: string | null;
      phone_number_id: string;
    }>
  >([]);
  const [selectedWaAccountId, setSelectedWaAccountId] = useState<string>('all');
  const requestRef = useRef(0);
  const debounceRef = useRef<number | null>(null);

  useEffect(() => {
    if (!profile?.account_id) return;
    let cancelled = false;
    fetch('/api/whatsapp/accounts', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data || !Array.isArray(data.accounts)) return;
        setWaAccounts(data.accounts);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [profile?.account_id]);

  const refresh = useCallback(
    (days: OverviewRange, waId: string = selectedWaAccountId) => {
      const request = ++requestRef.current;
      const tz = browserTimeZone();
      const waParam =
        waId && waId !== 'all'
          ? `&whatsapp_config_id=${encodeURIComponent(waId)}`
          : '';
      fetch(
        `/api/dashboard/overview?range=${encodeURIComponent(String(days))}&tz=${encodeURIComponent(tz)}${waParam}`
      )
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return (await res.json()) as DashboardOverview;
        })
        .then((data) => {
          if (request !== requestRef.current) return;
          setOverview(data);
          setFailed(false);
          setNow(Date.now());
        })
        .catch((err) => {
          if (request !== requestRef.current) return;
          console.error('[dashboard] overview failed:', err);
          setFailed(true);
        });
    },
    [selectedWaAccountId]
  );

  useEffect(() => {
    refresh(range, selectedWaAccountId);
  }, [range, selectedWaAccountId, refresh]);

  useEffect(() => {
    fetch('/api/dashboard/activity?limit=50')
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as ActivityItem[];
      })
      .then(setActivity)
      .catch((err) => console.error('[dashboard] activity failed:', err))
      .finally(() => setActivityLoading(false));
  }, []);

  useEffect(() => {
    const tick = window.setInterval(() => {
      setNow(Date.now());
      if (document.visibilityState === 'visible') refresh(range);
    }, POLL_MS);
    return () => window.clearInterval(tick);
  }, [range, refresh]);

  useEffect(
    () => () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
    },
    []
  );

  const scheduleRefresh = useCallback(() => {
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(
      () => refresh(range),
      REALTIME_DEBOUNCE_MS
    );
  }, [range, refresh]);

  useRealtime({
    channelName: 'dashboard-overview',
    onMessageEvent: scheduleRefresh,
    onConversationEvent: scheduleRefresh,
  });

  const handleRangeChange = useCallback(
    (next: OverviewRange) => {
      const params = new URLSearchParams(searchParams.toString());
      params.set('range', String(next));
      setFailed(false);
      router.replace(`/dashboard?${params.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

  const data = overview?.days === range ? overview : null;

  const onlineCount = useMemo(
    () =>
      (overview?.replies.team ?? []).filter(
        (m) =>
          derivePresence(m.presence ?? undefined, m.lastSeenAt, now) ===
          'online'
      ).length,
    [overview, now]
  );

  if (failed && !data) {
    return (
      <div className="border-border flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed py-16 text-center">
        <p className="text-muted-foreground text-sm">{t('loadFailed')}</p>
        <Button variant="outline" size="sm" onClick={() => refresh(range)}>
          {t('retry')}
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <OverviewHeader
            data={data}
            now={now}
            name={profile?.full_name ?? null}
            range={range}
            onRangeChange={handleRangeChange}
          />
        </div>
        {waAccounts.length > 0 && (
          <div className="shrink-0 sm:pt-1">
            <Select
              value={selectedWaAccountId}
              onValueChange={(v) => setSelectedWaAccountId(v || 'all')}
            >
              <SelectTrigger className="w-[220px] bg-card">
                <SelectValue placeholder="All WhatsApp Accounts">
                  {selectedWaAccountId === 'all'
                    ? 'All WhatsApp Accounts'
                    : (() => {
                        const acc = waAccounts.find((a) => a.id === selectedWaAccountId);
                        return acc ? formatWhatsAppConnectionLabel(acc) : 'All WhatsApp Accounts';
                      })()}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All WhatsApp Accounts</SelectItem>
                {waAccounts.map((acc) => (
                  <SelectItem key={acc.id} value={acc.id}>
                    {formatWhatsAppConnectionLabel(acc)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
      </div>

      {data && needsSetup(data.setup) ? (
        <SetupChecklist setup={data.setup} />
      ) : (
        <div className="space-y-6">
          <AttentionRow data={data} now={now} onlineCount={onlineCount} />
          <KpiRow data={data} currency={defaultCurrency} />

          <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
            <MessageVolumeCard data={data} />
            <ReplyQueueCard data={data} now={now} />
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 2xl:grid-cols-3">
            <PipelineCard data={data} currency={defaultCurrency} />
            <TeamCard data={data} now={now} />
            <div className="lg:col-span-2 2xl:col-span-1">
              <CampaignsCard data={data} />
            </div>
          </div>

          <ActivityFeed items={activity} loading={activityLoading} />
        </div>
      )}
    </div>
  );
}
