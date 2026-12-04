import { query } from '@/lib/db/pool';
import type { DashboardOverview, OverviewRange } from './overview-utils';

export {
  DEFAULT_OVERVIEW_RANGE,
  OVERVIEW_RANGES,
  browserTimeZone,
  bucketDate,
  busiestBucket,
  busiestHours,
  compare,
  isOverviewRange,
  minutesBetween,
  needsSetup,
  parseOverviewRange,
  ratio,
  seriesValues,
  setupSteps,
  splitDuration,
  waitTone,
  type Change,
  type DashboardOverview,
  type DurationParts,
  type FailedMessage,
  type LatestBroadcast,
  type OverviewAttention,
  type OverviewCampaigns,
  type OverviewKpis,
  type OverviewPipeline,
  type OverviewRange,
  type OverviewReplies,
  type OverviewSetup,
  type OverviewVolume,
  type PipelineStageStat,
  type PipelineStats,
  type QueueItem,
  type SeriesPoint,
  type SetupStep,
  type TeamMemberStat,
  type Trend,
  type TrendTone,
  type WaitTone,
} from './overview-utils';

export async function loadOverview(
  accountId: string,
  days: OverviewRange,
  timeZone: string,
  whatsappConfigId: string | null = null
): Promise<DashboardOverview> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  const prevCutoff = new Date(
    now.getTime() - days * 2 * 86_400_000
  ).toISOString();

  const [acctRes, convRes, kpiRes, setupRes, aiRes] = await Promise.all([
    query<{ reply_target_minutes: number }>(
      `SELECT reply_target_minutes FROM public.accounts WHERE id = $1 LIMIT 1`,
      [accountId]
    ),
    query<{
      waiting: string;
      unassigned: string;
      oldest_waiting_since: string | null;
    }>(
      whatsappConfigId
        ? `SELECT
             COUNT(*) FILTER (WHERE status = 'open' AND unread_count > 0)::text AS waiting,
             COUNT(*) FILTER (WHERE status = 'open' AND assigned_agent_id IS NULL)::text AS unassigned,
             MIN(last_inbound_at) FILTER (WHERE status = 'open' AND unread_count > 0)::text AS oldest_waiting_since
           FROM public.conversations
           WHERE account_id = $1 AND whatsapp_config_id = $2`
        : `SELECT
             COUNT(*) FILTER (WHERE status = 'open' AND unread_count > 0)::text AS waiting,
             COUNT(*) FILTER (WHERE status = 'open' AND assigned_agent_id IS NULL)::text AS unassigned,
             MIN(last_inbound_at) FILTER (WHERE status = 'open' AND unread_count > 0)::text AS oldest_waiting_since
           FROM public.conversations
           WHERE account_id = $1`,
      whatsappConfigId ? [accountId, whatsappConfigId] : [accountId]
    ),
    query<{
      new_curr: string;
      new_prev: string;
      res_curr: string;
      res_prev: string;
    }>(
      whatsappConfigId
        ? `SELECT
             COUNT(*) FILTER (WHERE created_at >= $2)::text AS new_curr,
             COUNT(*) FILTER (WHERE created_at >= $3 AND created_at < $2)::text AS new_prev,
             COUNT(*) FILTER (WHERE closed_at >= $2)::text AS res_curr,
             COUNT(*) FILTER (WHERE closed_at >= $3 AND closed_at < $2)::text AS res_prev
           FROM public.conversations
           WHERE account_id = $1 AND whatsapp_config_id = $4`
        : `SELECT
             COUNT(*) FILTER (WHERE created_at >= $2)::text AS new_curr,
             COUNT(*) FILTER (WHERE created_at >= $3 AND created_at < $2)::text AS new_prev,
             COUNT(*) FILTER (WHERE closed_at >= $2)::text AS res_curr,
             COUNT(*) FILTER (WHERE closed_at >= $3 AND closed_at < $2)::text AS res_prev
           FROM public.conversations
           WHERE account_id = $1`,
      whatsappConfigId
        ? [accountId, cutoff, prevCutoff, whatsappConfigId]
        : [accountId, cutoff, prevCutoff]
    ),
    query<{
      has_wa: boolean;
      has_contacts: boolean;
      has_templates: boolean;
      has_convs: boolean;
      member_count: string;
    }>(
      `SELECT
         EXISTS(SELECT 1 FROM public.whatsapp_config WHERE account_id = $1 AND status = 'connected') AS has_wa,
         EXISTS(SELECT 1 FROM public.contacts WHERE account_id = $1) AS has_contacts,
         EXISTS(SELECT 1 FROM public.message_templates WHERE account_id = $1 AND upper(status) = 'APPROVED') AS has_templates,
         EXISTS(SELECT 1 FROM public.conversations WHERE account_id = $1) AS has_convs,
         (SELECT COUNT(*)::text FROM public.profiles WHERE account_id = $1) AS member_count`,
      [accountId]
    ),
    query<{ ai_replies: string }>(
      whatsappConfigId
        ? `SELECT COUNT(*)::text AS ai_replies
           FROM public.ai_reply_logs
           WHERE account_id = $1 AND whatsapp_config_id = $2
             AND reply_status = 'sent' AND created_at >= $3`
        : `SELECT COUNT(*)::text AS ai_replies
           FROM public.ai_reply_logs
           WHERE account_id = $1
             AND reply_status = 'sent' AND created_at >= $2`,
      whatsappConfigId ? [accountId, whatsappConfigId, cutoff] : [accountId, cutoff]
    ).catch(() => ({ rows: [{ ai_replies: '0' }] })),
  ]);

  const acct = acctRes.rows[0];
  const conv = convRes.rows[0];
  const kpi = kpiRes.rows[0];
  const setup = setupRes.rows[0];
  const aiReplies = Number(aiRes.rows[0]?.ai_replies ?? 0);

  return {
    generatedAt: now.toISOString(),
    timeZone: timeZone || 'UTC',
    days,
    unit: days === 1 ? 'hour' : 'day',
    periodStart: cutoff,
    previousStart: prevCutoff,
    previousEnd: cutoff,
    replyTargetMinutes: acct?.reply_target_minutes ?? 5,
    attention: {
      waiting: Number(conv?.waiting ?? 0),
      oldestWaitingSince: conv?.oldest_waiting_since ?? null,
      waitingOverTarget: 0,
      unassigned: Number(conv?.unassigned ?? 0),
      windowsClosing: 0,
      failed: 0,
      failedMessages: [],
      queue: [],
    },
    replies: {
      medianHuman: null,
      medianHumanPrevious: null,
      team: [],
      ai: { replies: aiReplies, medianMinutes: null },
    },
    volume: { series: [], hourly: new Array(24).fill(0) },
    kpis: {
      newConversations: Number(kpi?.new_curr ?? 0),
      newConversationsPrevious: Number(kpi?.new_prev ?? 0),
      resolved: Number(kpi?.res_curr ?? 0),
      resolvedPrevious: Number(kpi?.res_prev ?? 0),
      dealsWon: 0,
      dealsWonPrevious: 0,
      dealsWonValue: 0,
      broadcastDelivered: 0,
      broadcastRead: 0,
      broadcastDeliveredPrevious: 0,
      broadcastReadPrevious: 0,
    },
    pipeline: {
      pipelines: [],
      stages: [],
      stats: [],
    },
    campaigns: {
      latestBroadcast: null,
      automationRuns: 0,
      automationFailed: 0,
      flowFailed: 0,
      topFailingFlow: null,
      templatesApproved: 0,
      templatesRejected: 0,
    },
    setup: {
      whatsappConnected: Boolean(setup?.has_wa),
      hasContacts: Boolean(setup?.has_contacts),
      hasApprovedTemplate: Boolean(setup?.has_templates),
      hasConversations: Boolean(setup?.has_convs),
      memberCount: Number(setup?.member_count ?? 1),
    },
  };
}



