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
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronRight,
  MessageSquare,
  Sparkles,
  X,
} from 'lucide-react';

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
import { formatWhatsAppConnectionLabel } from '@/lib/whatsapp/connection-label';
import { SetupChecklist } from '@/components/dashboard/setup-checklist';

const POLL_MS = 60_000;
const REALTIME_DEBOUNCE_MS = 2_000;

const STAGE_BAR_COLORS = [
  'bg-violet-400',
  'bg-blue-400',
  'bg-emerald-400',
  'bg-amber-300',
  'bg-pink-300',
  'bg-sky-300',
];

const STAGE_DOT_COLORS = [
  'bg-violet-400',
  'bg-blue-400',
  'bg-emerald-400',
  'bg-amber-300',
  'bg-pink-300',
  'bg-sky-300',
];

function formatInr(amount: number, currency = 'INR'): string {
  try {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency,
      maximumFractionDigits: 0,
    }).format(amount);
  } catch {
    return `₹${Math.round(amount).toLocaleString('en-IN')}`;
  }
}

function formatShortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(5, 10);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

function formatWaitShort(iso: string, nowMs: number): string {
  const mins = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 60_000));
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export default function DashboardPage() {
  return (
    <Suspense fallback={null}>
      <DashboardPageInner />
    </Suspense>
  );
}

function DashboardPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const range = parseOverviewRange(searchParams.get('range'));
  const { defaultCurrency, profile } = useAuth();

  const [overview, setOverview] = useState<DashboardOverview | null>(null);
  const [failed, setFailed] = useState(false);
  const [insightDismissed, setInsightDismissed] = useState(false);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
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
        .catch(() => {
          if (request !== requestRef.current) return;
          setFailed(true);
        });
    },
    [selectedWaAccountId]
  );

  useEffect(() => {
    refresh(range, selectedWaAccountId);
  }, [range, selectedWaAccountId, refresh]);

  useEffect(() => {
    fetch('/api/dashboard/activity?limit=10')
      .then(async (res) => (res.ok ? ((await res.json()) as ActivityItem[]) : []))
      .then((rows) => setActivity(Array.isArray(rows) ? rows : []))
      .catch(() => {});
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
  const stages = data?.pipeline.stages ?? [];
  const totalPipelineValue = useMemo(
    () => stages.reduce((sum, s) => sum + Number(s.totalValue || 0), 0),
    [stages]
  );
  const totalPipelineDeals = useMemo(
    () => stages.reduce((sum, s) => sum + Number(s.dealCount || 0), 0),
    [stages]
  );
  const series = data?.volume.series ?? [];
  const maxVal = useMemo(
    () =>
      Math.max(
        4,
        ...series.flatMap((pt) => [pt.incoming, pt.outgoing])
      ),
    [series]
  );
  const queue = data?.attention.queue ?? [];
  const failedCount = data?.attention.failed ?? 0;
  const latestActivity = activity[0] ?? null;

  if (failed && !data) {
    return (
      <div className="border-border flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed py-16 text-center">
        <p className="text-muted-foreground text-sm">Couldn&apos;t load dashboard data.</p>
        <Button variant="outline" size="sm" onClick={() => refresh(range)}>
          Retry
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Header row */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">
            Dashboard
          </h1>
          <p className="text-muted-foreground mt-0.5 text-sm">
            Track conversations, team replies, and your sales pipeline in one place.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {waAccounts.length > 0 && (
            <Select
              value={selectedWaAccountId}
              onValueChange={(v) => setSelectedWaAccountId(v || 'all')}
            >
              <SelectTrigger className="bg-card h-9 w-[210px] rounded-xl text-xs">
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
          )}
        </div>
      </div>

      {data && needsSetup(data.setup) ? (
        <SetupChecklist setup={data.setup} />
      ) : (
        <>
          {/* Soft Emerald Insight Banner */}
          {!insightDismissed && (
            <div className="flex flex-col gap-3 rounded-2xl border border-emerald-200/80 bg-emerald-50/60 px-4 py-3 sm:flex-row sm:items-center sm:justify-between dark:border-emerald-900/50 dark:bg-emerald-950/30">
              <div className="flex items-center gap-3">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-xs">
                  <Sparkles className="h-4.5 w-4.5" />
                </div>
                <div className="min-w-0">
                  <p className="text-foreground text-sm font-semibold">
                    {data
                      ? `Live Overview: ${data.kpis.newConversations} active conversations, ${data.attention.waiting} waiting for reply, ${formatInr(totalPipelineValue, defaultCurrency)} open pipeline.`
                      : 'Loading your live workspace insight...'}
                  </p>
                  <p className="text-muted-foreground text-xs">
                    {failedCount > 0
                      ? `${failedCount} message(s) failed in the last 24 hours — check delivery status.`
                      : 'All recent messages healthy. Keep response times under 5 minutes.'}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 self-end sm:self-auto">
                <Link
                  href="/inbox"
                  className="inline-flex h-8 items-center gap-1 rounded-lg border border-emerald-200 bg-white px-3 text-xs font-medium text-emerald-700 transition-colors hover:bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-300"
                >
                  Open Inbox
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </Link>
                <button
                  type="button"
                  onClick={() => setInsightDismissed(true)}
                  className="text-muted-foreground hover:text-foreground inline-flex h-8 w-8 items-center justify-center rounded-lg border border-transparent hover:border-border"
                  aria-label="Dismiss insight"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          {/* 2x2 Executive Card Grid */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            {/* TOP-LEFT: Message Volume Over Time */}
            <div className="border-border/80 bg-card flex flex-col rounded-2xl border p-5 shadow-2xs">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="text-foreground text-[15px] font-semibold">
                    Message Volume Over Time
                  </h2>
                  <p className="text-muted-foreground mt-0.5 text-xs">
                    Incoming customer messages vs outgoing replies
                  </p>
                </div>
                <div className="bg-muted/60 inline-flex shrink-0 items-center rounded-lg p-0.5">
                  {(
                    [
                      { value: 1 as OverviewRange, label: 'D' },
                      { value: 7 as OverviewRange, label: 'W' },
                      { value: 30 as OverviewRange, label: 'M' },
                    ]
                  ).map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => handleRangeChange(opt.value)}
                      className={`h-7 w-7 rounded-md text-xs font-medium transition-all ${
                        range === opt.value
                          ? 'bg-background text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="mt-5 flex-1">
                {series.length === 0 ? (
                  <div className="text-muted-foreground flex h-[210px] flex-col items-center justify-center gap-1.5 text-xs">
                    <MessageSquare className="h-6 w-6 opacity-40" />
                    <span>No messages in this period</span>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="relative h-[190px] w-full">
                      <svg
                        viewBox="0 0 560 190"
                        className="h-full w-full overflow-visible"
                        preserveAspectRatio="none"
                      >
                        {[0, 0.25, 0.5, 0.75, 1].map((t) => {
                          const y = 16 + t * 144;
                          return (
                            <line
                              key={t}
                              x1="36"
                              y1={y}
                              x2="548"
                              y2={y}
                              stroke="currentColor"
                              strokeOpacity="0.08"
                              strokeWidth="1"
                            />
                          );
                        })}
                        {/* Y-axis labels */}
                        {[1, 0.5, 0].map((t) => {
                          const y = 16 + (1 - t) * 144;
                          const label = Math.round(maxVal * t);
                          return (
                            <text
                              key={t}
                              x="28"
                              y={y + 4}
                              textAnchor="end"
                              fontSize="10"
                              fill="currentColor"
                              opacity="0.45"
                            >
                              {label}
                            </text>
                          );
                        })}
                        {/* Incoming polyline (blue) */}
                        {(() => {
                          const pts = series.map((pt, idx) => {
                            const x =
                              series.length > 1
                                ? 44 + (idx * 496) / (series.length - 1)
                                : 292;
                            const y = 160 - (pt.incoming / maxVal) * 144;
                            return `${x},${y}`;
                          });
                          return (
                            <>
                              <polyline
                                fill="none"
                                stroke="#60A5FA"
                                strokeWidth="2.5"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                points={pts.join(' ')}
                              />
                              {series.map((pt, idx) => {
                                const x =
                                  series.length > 1
                                    ? 44 + (idx * 496) / (series.length - 1)
                                    : 292;
                                const y = 160 - (pt.incoming / maxVal) * 144;
                                return (
                                  <circle
                                    key={`in-${idx}`}
                                    cx={x}
                                    cy={y}
                                    r="3.5"
                                    fill="#60A5FA"
                                  />
                                );
                              })}
                            </>
                          );
                        })()}
                        {/* Outgoing polyline (emerald) */}
                        {(() => {
                          const pts = series.map((pt, idx) => {
                            const x =
                              series.length > 1
                                ? 44 + (idx * 496) / (series.length - 1)
                                : 292;
                            const y = 160 - (pt.outgoing / maxVal) * 144;
                            return `${x},${y}`;
                          });
                          return (
                            <>
                              <polyline
                                fill="none"
                                stroke="#4ADE80"
                                strokeWidth="2.5"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                points={pts.join(' ')}
                              />
                              {series.map((pt, idx) => {
                                const x =
                                  series.length > 1
                                    ? 44 + (idx * 496) / (series.length - 1)
                                    : 292;
                                const y = 160 - (pt.outgoing / maxVal) * 144;
                                return (
                                  <circle
                                    key={`out-${idx}`}
                                    cx={x}
                                    cy={y}
                                    r="3.5"
                                    fill="#4ADE80"
                                  />
                                );
                              })}
                            </>
                          );
                        })()}
                        {/* X-axis labels */}
                        {series.map((pt, idx) => {
                          if (series.length > 8 && idx % 2 === 1 && idx !== series.length - 1) {
                            return null;
                          }
                          const x =
                            series.length > 1
                              ? 44 + (idx * 496) / (series.length - 1)
                              : 292;
                          return (
                            <text
                              key={`lbl-${idx}`}
                              x={x}
                              y="182"
                              textAnchor="middle"
                              fontSize="10"
                              fill="currentColor"
                              opacity="0.5"
                            >
                              {formatShortDate(pt.t)}
                            </text>
                          );
                        })}
                      </svg>
                    </div>
                    <div className="text-muted-foreground flex items-center justify-center gap-5 text-xs">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="h-2.5 w-2.5 rounded-sm bg-blue-400" />
                        Incoming
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="h-2.5 w-2.5 rounded-sm bg-emerald-400" />
                        Outgoing
                      </span>
                      {data?.replies.ai.replies ? (
                        <span className="inline-flex items-center gap-1.5">
                          <span className="h-2.5 w-2.5 rounded-sm bg-violet-400" />
                          AI Replies ({data.replies.ai.replies})
                        </span>
                      ) : null}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* TOP-RIGHT: Pipeline Leaderboard */}
            <div className="border-border/80 bg-card flex flex-col rounded-2xl border p-5 shadow-2xs">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="text-foreground text-[15px] font-semibold">
                    Pipeline Performance
                  </h2>
                  <p className="text-muted-foreground mt-0.5 text-xs">
                    {totalPipelineDeals} deals · {formatInr(totalPipelineValue, defaultCurrency)} total value
                  </p>
                </div>
                <Link
                  href="/pipelines"
                  className="text-foreground/80 hover:text-foreground inline-flex items-center gap-0.5 text-xs font-medium"
                >
                  View pipeline
                  <ChevronRight className="h-3.5 w-3.5" />
                </Link>
              </div>

              <div className="mt-4 overflow-x-auto">
                {stages.length === 0 ? (
                  <p className="text-muted-foreground py-12 text-center text-xs">
                    No pipeline stages yet.
                  </p>
                ) : (
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="text-muted-foreground border-border/60 border-b text-xs font-medium">
                        <th className="py-2 pr-2 font-medium">#</th>
                        <th className="py-2 pr-2 font-medium">Stage</th>
                        <th className="py-2 pr-2 text-right font-medium">Deals</th>
                        <th className="py-2 pr-2 text-right font-medium">Share</th>
                        <th className="py-2 text-right font-medium">Value</th>
                      </tr>
                    </thead>
                    <tbody className="divide-border/40 divide-y">
                      {stages.slice(0, 6).map((st, idx) => {
                        const share =
                          totalPipelineValue > 0
                            ? Math.round((Number(st.totalValue || 0) / totalPipelineValue) * 100)
                            : 0;
                        return (
                          <tr key={st.id} className="hover:bg-muted/30 transition-colors">
                            <td className="text-muted-foreground py-2.5 pr-2 text-xs">
                              {idx + 1}
                            </td>
                            <td className="py-2.5 pr-2 font-medium">
                              <span className="inline-flex items-center gap-2">
                                <span
                                  className={`h-2.5 w-2.5 rounded-full ${STAGE_DOT_COLORS[idx % STAGE_DOT_COLORS.length]}`}
                                />
                                {st.name}
                              </span>
                            </td>
                            <td className="py-2.5 pr-2 text-right tabular-nums">
                              {st.dealCount}
                            </td>
                            <td className="py-2.5 pr-2 text-right">
                              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                                {share}%
                              </span>
                            </td>
                            <td className="py-2.5 text-right font-medium tabular-nums">
                              {formatInr(Number(st.totalValue || 0), defaultCurrency)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>

            {/* BOTTOM-LEFT: Active Conversations / Reply Queue */}
            <div className="border-border/80 bg-card flex flex-col rounded-2xl border p-5 shadow-2xs">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="text-foreground text-[15px] font-semibold">
                    Reply Queue
                  </h2>
                  <p className="text-muted-foreground mt-0.5 text-xs">
                    Customers waiting for a response, longest wait first
                  </p>
                </div>
                <Link
                  href="/inbox"
                  className="text-foreground/80 hover:text-foreground inline-flex items-center gap-0.5 text-xs font-medium"
                >
                  View all
                  <ChevronRight className="h-3.5 w-3.5" />
                </Link>
              </div>

              <div className="mt-4 overflow-x-auto">
                {queue.length === 0 ? (
                  <p className="text-muted-foreground py-12 text-center text-xs">
                    You&apos;re all caught up — no customer is waiting.
                  </p>
                ) : (
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="text-muted-foreground border-border/60 border-b text-xs font-medium">
                        <th className="py-2 pr-2 font-medium">Customer</th>
                        <th className="py-2 pr-2 text-right font-medium">Wait</th>
                        <th className="py-2 text-right font-medium">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-border/40 divide-y">
                      {queue.slice(0, 6).map((item) => (
                        <tr key={item.conversationId} className="hover:bg-muted/30 transition-colors">
                          <td className="max-w-[240px] py-2.5 pr-2">
                            <Link
                              href={`/inbox?c=${item.conversationId}`}
                              className="hover:text-primary block truncate font-medium"
                            >
                              {item.contactName || item.contactPhone || 'Customer'}
                            </Link>
                            <p className="text-muted-foreground truncate text-xs">
                              {item.preview || item.contactPhone || ''}
                            </p>
                          </td>
                          <td className="text-muted-foreground py-2.5 pr-2 text-right text-xs tabular-nums">
                            {formatWaitShort(item.waitingSince, now)}
                          </td>
                          <td className="py-2.5 text-right">
                            <span
                              className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                                item.handedOff
                                  ? 'bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300'
                                  : item.assignedAgentId
                                    ? 'bg-blue-50 text-blue-700 dark:bg-blue-950/40 dark:text-blue-300'
                                    : 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300'
                              }`}
                            >
                              {item.handedOff
                                ? 'Handoff'
                                : item.assignedAgentId
                                  ? 'Assigned'
                                  : 'Waiting'}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>

            {/* BOTTOM-RIGHT: Workspace Breakdown (distinct operational bars + latest alert) */}
            <div className="border-border/80 bg-card flex flex-col justify-between rounded-2xl border p-5 shadow-2xs">
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h2 className="text-foreground text-[15px] font-semibold">
                      Workspace Breakdown
                    </h2>
                    <p className="text-muted-foreground mt-0.5 text-xs">
                      Conversations, AI activity, and team load
                    </p>
                  </div>
                  <Link
                    href="/reports"
                    className="text-foreground/80 hover:text-foreground inline-flex items-center gap-0.5 text-xs font-medium"
                  >
                    View reports
                    <ChevronRight className="h-3.5 w-3.5" />
                  </Link>
                </div>

                <div className="mt-5 space-y-3.5">
                  {(() => {
                    const totalIncoming = series.reduce((s, pt) => s + pt.incoming, 0);
                    const totalOutgoing = series.reduce((s, pt) => s + pt.outgoing, 0);
                    const rows = [
                      {
                        label: 'Incoming Messages',
                        value: totalIncoming,
                        bar: 'bg-sky-400',
                        dot: 'bg-sky-400',
                      },
                      {
                        label: 'Outgoing Replies',
                        value: totalOutgoing,
                        bar: 'bg-emerald-400',
                        dot: 'bg-emerald-400',
                      },
                      {
                        label: 'AI Auto-Replies',
                        value: data?.replies.ai.replies ?? 0,
                        bar: 'bg-violet-400',
                        dot: 'bg-violet-400',
                      },
                      {
                        label: 'New Conversations',
                        value: data?.kpis.newConversations ?? 0,
                        bar: 'bg-amber-400',
                        dot: 'bg-amber-400',
                      },
                      {
                        label: 'Unassigned Chats',
                        value: data?.attention.unassigned ?? 0,
                        bar: 'bg-pink-400',
                        dot: 'bg-pink-400',
                      },
                      {
                        label: 'Templates Approved',
                        value: data?.campaigns.templatesApproved ?? 0,
                        bar: 'bg-cyan-400',
                        dot: 'bg-cyan-400',
                      },
                    ];
                    const maxRowVal = Math.max(1, ...rows.map((r) => r.value));
                    return rows.map((row) => {
                      const pct = Math.round((row.value / maxRowVal) * 100);
                      return (
                        <div
                          key={row.label}
                          className="grid grid-cols-[140px_1fr_44px] items-center gap-3 text-xs"
                        >
                          <span className="text-foreground flex items-center gap-2 truncate font-medium">
                            <span className={`h-2 w-2 shrink-0 rounded-xs ${row.dot}`} />
                            <span className="truncate">{row.label}</span>
                          </span>
                          <div
                            className="bg-muted/50 h-3 w-full overflow-hidden rounded-full"
                            style={{
                              backgroundImage:
                                'repeating-linear-gradient(90deg, rgba(148,163,184,0.18) 0px, rgba(148,163,184,0.18) 2px, transparent 2px, transparent 6px)',
                            }}
                          >
                            <div
                              className={`h-full rounded-full transition-all ${row.bar}`}
                              style={{ width: `${row.value > 0 ? Math.max(pct, 6) : 0}%` }}
                            />
                          </div>
                          <span className="text-foreground text-right font-semibold tabular-nums">
                            {row.value}
                          </span>
                        </div>
                      );
                    });
                  })()}
                </div>
              </div>

              {/* Bottom soft highlight strip */}
              <div className="bg-muted/40 mt-5 rounded-xl p-3">
                {failedCount > 0 ? (
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2.5">
                      <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
                      <div>
                        <p className="text-foreground font-medium">
                          {failedCount} failed message{failedCount > 1 ? 's' : ''} (last 24h)
                        </p>
                        <p className="text-muted-foreground">
                          {data?.attention.failedMessages[0]?.errorTitle || 'Check Inbox for delivery error'}
                        </p>
                      </div>
                    </div>
                    <Link href="/reports" className="text-primary shrink-0 font-medium hover:underline">
                      Inspect
                    </Link>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0">
                      <p className="text-foreground font-medium capitalize">
                        {latestActivity ? `Latest ${latestActivity.kind}` : 'Latest activity'}
                      </p>
                      <p className="text-muted-foreground truncate">
                        {latestActivity
                          ? latestActivity.text
                          : 'All recent messages delivered cleanly.'}
                      </p>
                    </div>
                    {latestActivity?.at && (
                      <span className="text-muted-foreground shrink-0">
                        {formatWaitShort(latestActivity.at, now)}
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
