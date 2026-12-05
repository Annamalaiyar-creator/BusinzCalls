'use client';

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import {
  BarChart3,
  Bot,
  GitBranch,
  MessageSquare,
  Radio,
  Users,
} from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { useRealtime } from '@/hooks/use-realtime';
import { Button } from '@/components/ui/button';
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
    <div className="mx-auto max-w-[1600px] space-y-5">
      {waAccounts.length > 0 && (
        <div className="flex items-center justify-end gap-2">
          <label
            htmlFor="dashboard-wa-filter"
            className="text-muted-foreground text-xs font-medium"
          >
            WhatsApp Account
          </label>
          <select
            id="dashboard-wa-filter"
            value={selectedWaAccountId}
            onChange={(e) => setSelectedWaAccountId(e.target.value)}
            className="border-border bg-card text-foreground h-8 rounded-md border px-2.5 text-xs"
          >
            <option value="all">All WhatsApp Accounts</option>
            {waAccounts.map((acc) => (
              <option key={acc.id} value={acc.id}>
                {formatWhatsAppConnectionLabel(acc)}
              </option>
            ))}
          </select>
        </div>
      )}

      <OverviewHeader
        data={data}
        now={now}
        name={profile?.full_name ?? null}
        range={range}
        onRangeChange={handleRangeChange}
      />

      {data && needsSetup(data.setup) ? (
        <SetupChecklist setup={data.setup} />
      ) : (
        <>
          <AttentionRow data={data} now={now} onlineCount={onlineCount} />
          <KpiRow data={data} currency={defaultCurrency} />

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
            <MessageVolumeCard data={data} />
            <ReplyQueueCard data={data} now={now} />
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 2xl:grid-cols-3">
            <PipelineCard data={data} currency={defaultCurrency} />
            <TeamCard data={data} now={now} />
            <div className="lg:col-span-2 2xl:col-span-1">
              <CampaignsCard data={data} />
            </div>
          </div>

          <ActivityFeed items={activity} loading={activityLoading} />

          {/* Reports & Analytics Shortcuts Grid */}
          <section className="space-y-3 pt-2">
            <div>
              <h2 className="text-foreground text-base font-semibold">
                Reports &amp; Insights
              </h2>
              <p className="text-muted-foreground text-xs">
                Jump directly into your pipeline, inbox, campaign, and AI
                performance views.
              </p>
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
              {[
                {
                  href: '/pipelines',
                  title: 'Pipeline Overview',
                  description:
                    'How many deals sit in each stage and the open value riding on them.',
                  icon: GitBranch,
                  tint: 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400',
                },
                {
                  href: '/inbox?filter=unread',
                  title: 'Inbox Reply Queue',
                  description:
                    'Unread and waiting WhatsApp conversations needing agent attention.',
                  icon: MessageSquare,
                  tint: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
                },
                {
                  href: '/broadcasts',
                  title: 'Campaign Delivery',
                  description:
                    'Delivery and read performance across scheduled and sent WhatsApp broadcasts.',
                  icon: Radio,
                  tint: 'bg-sky-500/10 text-sky-600 dark:text-sky-400',
                },
                {
                  href: '/agents',
                  title: 'AI Agent Activity',
                  description:
                    'Configure multi-agent routing, reply modes, knowledge links, and logs.',
                  icon: Bot,
                  tint: 'bg-violet-500/10 text-violet-600 dark:text-violet-400',
                },
                {
                  href: '/contacts',
                  title: 'Contacts & Segments',
                  description:
                    'Browse CRM contacts, tags, custom fields, and deal associations.',
                  icon: Users,
                  tint: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
                },
                {
                  href: '/automations',
                  title: 'Automation Runs',
                  description:
                    'Monitor active triggers, branch conditions, and execution history.',
                  icon: BarChart3,
                  tint: 'bg-rose-500/10 text-rose-600 dark:text-rose-400',
                },
              ].map((report) => (
                <Link
                  key={report.href}
                  href={report.href}
                  className="border-border/80 bg-card hover:border-border group rounded-xl border p-4 shadow-xs transition-all hover:shadow-sm"
                >
                  <div
                    className={`inline-flex h-9 w-9 items-center justify-center rounded-lg ${report.tint}`}
                  >
                    <report.icon className="h-4.5 w-4.5" />
                  </div>
                  <h3 className="text-foreground group-hover:text-primary mt-3 text-sm font-semibold transition-colors">
                    {report.title}
                  </h3>
                  <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
                    {report.description}
                  </p>
                </Link>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
